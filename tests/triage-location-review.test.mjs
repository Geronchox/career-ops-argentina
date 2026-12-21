import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTriageConfig } from '../lib/triage-config.mjs';
import { applyTriagePolicy } from '../lib/triage-policy.mjs';
import { createTriageRunner } from '../lib/triage-engine.mjs';
import { extractRequiredCompensationFacts } from '../lib/compensation-requirements.mjs';
import { buildLinkedInPipelineBridge } from '../lib/linkedin-pipeline-bridge.mjs';

// Synthetic candidate policy; no personal data or currency conversion.
function config(extra = {}) {
  return parseTriageConfig({ triage: {
    blocked_title_terms: [],
    experience: { soft_required_years: null, soft_preferred_years: null, hard_required_years: null },
    compensation_requirements: { monthly_fixed_net_floors: { ARS: { full_time: 1_400_000 } } },
    ...extra,
  } });
}
const base = {
  company: 'Example', role: 'Operations manager', reason: 'Relevant experience.',
  archetype_score: 5, cv_match_score: 5, location_score: 5,
  listing_location: 'Salta, Argentina', workplace_type: 'onsite',
  compensation_facts: extractRequiredCompensationFacts('Jornada completa. Sueldo fijo ARS 2000000 netos mensuales.'),
  required_experience_years: 10, preferred_experience_years: null,
  soft_red_flags: [], hard_dq_flags: [],
};

test('location review is opt-in and accepts only a boolean', () => {
  assert.equal(config().locationReviewRequired, undefined);
  assert.equal(config({ location_review_required: true }).locationReviewRequired, true);
  assert.equal(config({ location_review_required: false }).locationReviewRequired, false);
  for (const invalid of [null, 'true', 'false', 0, 1, [], {}]) {
    assert.throws(() => config({ location_review_required: invalid }), /expected a boolean/);
  }
});

test('omitted or false retains the existing city exclusion and original result shape', () => {
  const normal = applyTriagePolicy(base, config());
  assert.equal(normal.verdict, 'FAIL');
  assert.ok(normal.signals.hard_dq_flags.includes('onsite_outside_cordoba'));
  assert.deepEqual(applyTriagePolicy(base, config({ location_review_required: false })), normal);
  const local = { ...base, listing_location: 'Córdoba, Argentina' };
  assert.equal(applyTriagePolicy(local, config()).verdict, 'PASS');
});

for (const [label, listing_location, workplace_type] of [
  ['outside home city', 'Salta, Argentina', 'onsite'],
  ['hybrid outside home city', 'Buenos Aires, Argentina', 'hybrid'],
  ['country-wide unknown modality', 'Argentina', 'unknown'],
  ['local onsite', 'Córdoba, Argentina', 'onsite'],
  ['remote', 'Argentina', 'remote'],
]) {
  test(`${label}: manual location review stays neutral and preserves a suitable offer without auto-queuing`, () => {
    const result = applyTriagePolicy({ ...base, listing_location, workplace_type }, config({ location_review_required: true }));
    assert.equal(result.verdict, 'MARGINAL');
    assert.equal(result.finalScore, 3.4);
    assert.equal(result.signals.location_score, 3);
    assert.equal(result.signals.hard_dq, false);
    assert.equal(result.signals.compensation_status, 'meets_floor');
    assert.equal(result.signals.review_required, true);
    assert.equal(result.signals.location_review_required, true);
    assert.match(result.reason, /travel conditions require manual review/);
    const bridge = buildLinkedInPipelineBridge([{ job: {
      title: base.role, company: base.company, location: listing_location,
      url: 'https://jobs.example.com/42', jdText: 'Saved posting text',
    }, result }]);
    assert.equal(bridge.summary.review, 1);
    assert.equal(bridge.items[0].pipelineOffer, null);
  });
}

test('model location rejection is recalculated, not retained as a hard exclusion', () => {
  const result = applyTriagePolicy({ ...base, hard_dq_flags: ['onsite_outside_cordoba', 'onsite_outside_allowed_cities'] }, config({ location_review_required: true }));
  assert.equal(result.verdict, 'MARGINAL');
  assert.deepEqual(result.signals.hard_dq_flags, []);
  assert.match(result.reason, /instead of automatic city disqualification/);
});

test('salary review and location review remain visible together', () => {
  const result = applyTriagePolicy({ ...base, compensation_facts: {} }, config({ location_review_required: true }));
  assert.equal(result.verdict, 'MARGINAL');
  assert.equal(result.signals.compensation_status, 'needs_review');
  assert.equal(result.signals.review_required, true);
  assert.match(result.reason, /compensation needs confirmation/);
  assert.match(result.reason, /travel conditions require manual review/);
});

test('manual location review also works without the strict compensation option', () => {
  const result = applyTriagePolicy({ ...base, compensation_min: 2_000_000, compensation_max: 2_000_000, compensation_currency: 'ARS', compensation_period: 'month' }, parseTriageConfig({ triage: {
    blocked_title_terms: [], location_review_required: true,
    experience: { soft_required_years: null, soft_preferred_years: null, hard_required_years: null },
  } }));
  assert.equal(result.verdict, 'MARGINAL');
  assert.equal(result.signals.review_required, true);
});

test('manual location review does not rescue low salary, missing credentials, seniority exclusions or poor fit', () => {
  const manual = config({ location_review_required: true });
  const low = applyTriagePolicy({ ...base, compensation_facts: extractRequiredCompensationFacts('Jornada completa. Sueldo fijo ARS 1000000 netos mensuales.') }, manual);
  assert.equal(low.verdict, 'FAIL');
  assert.ok(low.signals.hard_dq_flags.includes('compensation_below_floor'));
  assert.equal(applyTriagePolicy({ ...base, hard_dq_flags: ['missing_required_credential'] }, manual).verdict, 'FAIL');
  assert.equal(applyTriagePolicy({ ...base, role: 'Senior Engineer' }, config({ location_review_required: true, blocked_title_terms: ['senior'] })).verdict, 'FAIL');
  assert.equal(applyTriagePolicy({ ...base, archetype_score: 1, cv_match_score: 1 }, manual).verdict, 'FAIL');
});

test('the runner preserves a known onsite destination as a review capture despite a model location rejection', async () => {
  const originalFetch = globalThis.fetch;
  const raw = { ...base,
    compensation_min: 2_000_000, compensation_max: 2_000_000,
    compensation_currency: 'ARS', compensation_period: 'month',
    hard_dq_flags: ['onsite_outside_cordoba'],
  };
  globalThis.fetch = async url => String(url).endsWith('/api/tags')
    ? { ok: true }
    : { ok: true, json: async () => ({ message: { content: JSON.stringify(raw) } }) };
  try {
    const runner = await createTriageRunner({
      triageConfig: config({ location_review_required: true }),
      briefPath: join(dirname(fileURLToPath(import.meta.url)), '..', 'modes', '_brief.template.md'),
    });
    const result = await runner.triageJob('Operations manager\nExample\nJornada completa. Sueldo fijo ARS 2000000 netos mensuales.', {
      company: 'Example', role: 'Operations manager', listingLocation: 'Salta, Argentina', workplaceType: 'onsite',
    });
    assert.equal(result.verdict, 'MARGINAL');
    assert.equal(result.signals.listing_location, 'Salta, Argentina');
    assert.equal(result.signals.workplace_type, 'onsite');
    assert.equal(result.signals.review_required, true);
    assert.equal(result.signals.location_review_required, true);
    assert.deepEqual(result.signals.hard_dq_flags, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
