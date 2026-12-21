import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTriageConfig } from '../lib/triage-config.mjs';
import { applyTriagePolicy } from '../lib/triage-policy.mjs';
import { createTriageRunner } from '../lib/triage-engine.mjs';
import { buildLinkedInPipelineBridge } from '../lib/linkedin-pipeline-bridge.mjs';
import { extractRequiredCompensationFacts, evaluateRequiredCompensation } from '../lib/compensation-requirements.mjs';

// Synthetic profile: no candidate facts or shared default amounts.
const config = parseTriageConfig({ triage: {
  blocked_title_terms: [],
  experience: { soft_required_years: null, soft_preferred_years: null, hard_required_years: null },
  compensation_requirements: {
    monthly_fixed_net_floors: { ARS: { part_time: 600_000, full_time: 1_400_000 } },
  },
} });
const base = {
  company: 'Example', role: 'Recepcionista', reason: 'Relevant customer service work.',
  archetype_score: 5, cv_match_score: 5, location_score: 5,
  listing_location: 'Córdoba, Argentina', workplace_type: 'onsite',
  required_experience_years: null, preferred_experience_years: null,
  soft_red_flags: [], hard_dq_flags: [],
};
function evaluate(text) {
  return applyTriagePolicy({ ...base, compensation_facts: extractRequiredCompensationFacts(text) }, config);
}

for (const [schedule, salary, expected] of [
  ['Jornada parcial', 600_000, 'meets_floor'],
  ['Jornada completa', 600_000, 'below_floor'],
  ['Jornada completa', 1_400_000, 'meets_floor'],
  ['Jornada parcial', 599_999, 'below_floor'],
  ['Jornada completa', 1_399_999, 'below_floor'],
]) {
  test(`${schedule}: explicit fixed net monthly ${salary} is ${expected}`, () => {
    const result = evaluate(`${schedule}. Sueldo fijo ARS ${salary} netos mensuales.`);
    assert.equal(result.signals.compensation_status, expected);
    assert.equal(result.signals.comp_score, expected === 'meets_floor' ? 4 : 1);
    assert.equal(result.verdict, expected === 'meets_floor' ? 'PASS' : 'FAIL');
    assert.equal(result.signals.review_required, false);
  });
}

for (const [name, text, pending] of [
  ['undisclosed salary', 'Jornada parcial. Atención al cliente.', 'salary_amount'],
  ['no schedule', 'Sueldo fijo ARS 2000000 netos mensuales.', 'work_schedule'],
  ['bare dollars', 'Jornada parcial. Sueldo fijo $2000000 netos mensuales.', 'salary_currency'],
  ['no currency', 'Jornada parcial. Sueldo fijo 2000000 netos mensuales.', 'salary_currency'],
  ['gross salary above floor', 'Jornada parcial. Sueldo fijo ARS 2000000 brutos mensuales.', 'salary_tax_basis'],
  ['gross salary below floor', 'Jornada parcial. Sueldo fijo ARS 100000 brutos mensuales.', 'salary_tax_basis'],
  ['no net qualifier', 'Jornada parcial. Sueldo fijo ARS 2000000 mensuales.', 'salary_tax_basis'],
  ['no fixed qualifier', 'Jornada parcial. Sueldo ARS 2000000 netos mensuales.', 'salary_fixed_component'],
  ['hourly pay', 'Jornada parcial. Sueldo fijo ARS 10000 netos por hora.', 'salary_period'],
  ['annual pay', 'Jornada parcial. Sueldo fijo ARS 24000000 netos por año.', 'salary_period'],
  ['no period', 'Jornada parcial. Sueldo fijo ARS 2000000 netos.', 'salary_period'],
  ['commission total', 'Jornada parcial. Sueldo fijo y comisiones ARS 2000000 netos mensuales.', 'salary_fixed_component'],
  ['unsupported currency', 'Jornada parcial. Sueldo fijo USD 2000 netos mensuales.', 'salary_currency'],
  ['alternative schedules', 'Jornada parcial o jornada completa. Sueldo fijo ARS 2000000 netos mensuales.', 'work_schedule'],
  ['hours alone', '4 a 6 horas por día. Sueldo fijo ARS 2000000 netos mensuales.', 'work_schedule'],
  ['no fixed guarantee', 'Jornada parcial. Sueldo no fijo ARS 2000000 netos mensuales.', 'salary_fixed_component'],
  ['conflicting net/gross', 'Jornada parcial. Sueldo fijo ARS 2000000 brutos/netos mensuales.', 'salary_tax_basis'],
  ['lower bound below floor', 'Jornada parcial. Sueldo fijo desde ARS 400000 netos mensuales.', 'salary_guarantee'],
  ['upper bound above floor', 'Jornada parcial. Sueldo fijo hasta ARS 900000 netos mensuales.', 'salary_guarantee'],
  ['range crosses floor', 'Jornada parcial. Sueldo fijo ARS 400000 a 900000 netos mensuales.', 'salary_guarantee'],
  ['technology is not a net-pay qualifier', 'Jornada parcial. Sueldo fijo ARS 700000 mensuales, experiencia en .NET.', 'salary_tax_basis'],
  ['negated net pay', 'Jornada parcial. Sueldo fijo ARS 700000 no netos mensuales.', 'salary_tax_basis'],
  ['estimated fixed income', 'Jornada parcial. Sueldo fijo estimado ARS 700000 netos mensuales.', 'salary_fixed_component'],
  ['contradicted guarantee', 'Jornada parcial. Sueldo fijo ARS 700000 netos mensuales. No se garantiza sueldo neto.', 'salary_alternatives'],
  ['another position salary', 'Jornada parcial. Sueldo fijo ARS 700000 netos mensuales para otra sucursal.', 'salary_amount'],
  ['fixed schedule is not fixed salary', 'Part-time. Salary ARS 700000 net per month, fixed schedule.', 'salary_fixed_component'],
]) {
  test(`${name} requires review without a salary rejection or automatic PASS`, () => {
    const result = evaluate(text);
    assert.equal(result.verdict, 'MARGINAL');
    assert.equal(result.finalScore, 3.4);
    assert.equal(result.signals.comp_score, 3);
    assert.equal(result.signals.hard_dq, false);
    assert.equal(result.signals.review_required, true);
    assert.ok(result.signals.compensation_pending_checks.includes(pending));
    assert.match(result.reason, /needs confirmation/);
  });
}

test('commissions cannot rescue a fixed net base below the floor', () => {
  const result = evaluate('Jornada parcial. Sueldo fijo ARS 400000 netos mensuales + comisiones ARS 1800000 mensuales.');
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.signals.compensation_status, 'below_floor');
  assert.equal(result.signals.compensation_monthly_max, 400000);
});

test('a separately stated commission does not spoil a sufficient base', () => {
  const result = evaluate('Jornada parcial. Sueldo fijo ARS 700000 netos mensuales más comisiones.');
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.signals.compensation_monthly_min, 700000);
  assert.equal(result.signals.comp_score, 4);
});

test('an explicit ceiling entirely below the floor is sufficient to reject', () => {
  const result = evaluate('Jornada parcial. Sueldo fijo hasta ARS 500000 netos mensuales.');
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.signals.compensation_monthly_min, null);
});

test('a guaranteed lower bound above the floor is sufficient to meet it', () => {
  const result = evaluate('Jornada parcial. Sueldo fijo desde ARS 700000 netos mensuales.');
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.signals.compensation_monthly_max, null);
});

test('conflicting salary statements need review', () => {
  const result = evaluate('Jornada parcial. Sueldo fijo ARS 700000 netos mensuales. Sueldo fijo ARS 400000 netos mensuales.');
  assert.equal(result.verdict, 'MARGINAL');
  assert.ok(result.signals.compensation_pending_checks.includes('salary_alternatives'));
});

test('a neighboring net qualifier cannot relabel a gross amount', () => {
  const result = evaluate('Jornada parcial. Sueldo fijo ARS 400000 brutos mensuales. El bono se paga neto.');
  assert.equal(result.verdict, 'MARGINAL');
  assert.equal(result.signals.hard_dq, false);
});

test('known location disqualification still wins over pending salary', () => {
  const result = applyTriagePolicy({ ...base, listing_location: 'CABA, Argentina', workplace_type: 'hybrid' }, config);
  assert.equal(result.verdict, 'FAIL');
  assert.ok(result.signals.hard_dq_flags.includes('onsite_outside_cordoba'));
});

test('pending salary remains a review capture and never enters the automatic pipeline', () => {
  const bridge = buildLinkedInPipelineBridge([{
    job: { company: 'Example', title: 'Recepcionista', location: 'Córdoba',
      url: 'https://www.linkedin.com/jobs/view/1234567890', jdText: 'Jornada parcial. Atención al cliente.',
    },
    result: evaluate('Jornada parcial. Atención al cliente.'),
  }]);
  assert.equal(bridge.summary.review, 1);
  assert.equal(bridge.summary.ready, 0);
  assert.equal(bridge.items[0].pipelineOffer, null);
  assert.match(bridge.items[0].content, /needs confirmation/);
});

test('another profile can configure USD and missing schedules stay unconfigured', () => {
  const cfg = parseTriageConfig({ triage: { compensation_requirements: {
    monthly_fixed_net_floors: { USD: { full_time: 1200 } },
  } } });
  const facts = extractRequiredCompensationFacts('Full time. Fixed base salary USD 1500 net per month.');
  assert.equal(evaluateRequiredCompensation(facts, cfg.compensationRequirements).status, 'meets_floor');
  facts.workSchedule = 'part_time';
  assert.ok(evaluateRequiredCompensation(facts, cfg.compensationRequirements).pending.includes('configured_floor'));
});

test('requirements reject misspellings, empty blocks and non-positive floors', () => {
  for (const requirements of [
    {}, { monthly_fixed_net_floors: {} },
    { monthly_fixed_net_floors: { ARS: {} } },
    { monthly_fixed_net_floors: { ARS: { fulltime: 1000 } } },
    { monthly_fixed_net_floors: { ARS: { full_time: 0 } } },
    { monthly_fixed_net_floors: { ARS: { full_time: -1 } } },
    { monthly_fixed_net_floors: { ARS: { full_time: '1000' } } },
    { monthly_fixed_net_floors: { ARS: { full_time: null } } },
    { monthly_fixed_net_floors: { EUR: { full_time: 1000 } } },
    { monthly_fixed_net_floors: { ARS: { full_time: 1000 } }, convert_gross_to_net: true },
  ]) {
    assert.throws(() => parseTriageConfig({ triage: { compensation_requirements: requirements } }));
  }
});

test('runner cannot fill missing evidence with an invented model salary', async () => {
  const originalFetch = globalThis.fetch;
  const raw = {
    ...base, compensation_min: 9000000, compensation_max: 9000000,
    compensation_currency: 'ARS', compensation_period: 'month',
    compensation_facts: { min: 9000000, max: 9000000, currency: 'ARS', period: 'month',
      taxBasis: 'net', component: 'fixed', workSchedule: 'part_time' },
    hard_dq_flags: ['compensation_below_floor'],
  };
  globalThis.fetch = async url => String(url).endsWith('/api/tags')
    ? { ok: true }
    : { ok: true, json: async () => ({ message: { content: JSON.stringify(raw) } }) };
  try {
    const runner = await createTriageRunner({ triageConfig: config,
      briefPath: join(dirname(fileURLToPath(import.meta.url)), '..', 'modes', '_brief.template.md'),
    });
    const result = await runner.triageJob('Recepcionista\nExample\nJornada parcial. Atención al cliente.', {
      company: 'Example', role: 'Recepcionista', listingLocation: 'Córdoba', workplaceType: 'onsite',
    });
    assert.equal(result.verdict, 'MARGINAL');
    assert.equal(result.signals.compensation_min, null);
    assert.equal(result.signals.compensation_currency, null);
    assert.equal(result.signals.compensation_status, 'needs_review');
    assert.deepEqual(result.signals.hard_dq_flags, []);
    assert.equal(result.rawSignals.compensation_min, 9000000);

    const insufficient = await runner.triageJob(
      'Recepcionista\nExample\nJornada completa. Sueldo fijo ARS 700000 netos mensuales.',
      { company: 'Example', role: 'Recepcionista', listingLocation: 'Córdoba', workplaceType: 'onsite' }
    );
    assert.equal(insufficient.verdict, 'FAIL');
    assert.equal(insufficient.signals.compensation_monthly_max, 700000);
    assert.equal(insufficient.signals.compensation_status, 'below_floor');

    const sufficient = await runner.triageJob(
      'Recepcionista\nExample\nJornada parcial. Sueldo fijo ARS 700000 netos mensuales.',
      { company: 'Example', role: 'Recepcionista', listingLocation: 'Córdoba', workplaceType: 'onsite' }
    );
    assert.equal(sufficient.verdict, 'PASS');
    assert.equal(sufficient.signals.compensation_status, 'meets_floor');
    assert.equal(sufficient.signals.comp_score, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
