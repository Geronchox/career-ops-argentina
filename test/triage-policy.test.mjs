import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyTriagePolicy,
  hasHardSeniorityRole,
} from '../lib/triage-policy.mjs';
import { DEFAULT_TRIAGE_CONFIG } from '../lib/triage-config.mjs';


const baseSignals = {
  company: 'Test Company',
  role: 'Software Engineer',
  archetype_score: 3,
  comp_score: 3,
  location_score: 5,
  cv_match_score: 4,
  required_experience_years: null,
  preferred_experience_years: null,
  soft_red_flags: [],
  hard_dq_flags: [],
  reason: 'Test reason.',
};

test('Middle is not hard seniority', () => {
  assert.equal(
    hasHardSeniorityRole(
      'Middle Full Stack Engineer'
    ),
    false
  );
});

test('Senior is hard seniority', () => {
  assert.equal(
    hasHardSeniorityRole(
      'Senior Full Stack Engineer'
    ),
    true
  );
});

test('2+ required is marginal and not Hard DQ', () => {
  const result = applyTriagePolicy({
    ...baseSignals,
    role: 'Middle Full Stack Engineer',
    required_experience_years: 2,

    // Simula el error real de Qwen.
    hard_dq_flags: ['senior_role'],
  });

  assert.equal(
    result.reason,
    'Requires 2+ years of professional experience; this exceeds the 0–1 year target, so the result is capped below PASS.'
  );
  assert.equal(result.verdict, 'MARGINAL');
  assert.equal(result.finalScore, 3.0);
  assert.equal(result.signals.hard_dq, false);

  assert.deepEqual(
    result.signals.hard_dq_flags,
    []
  );

  assert.deepEqual(
    result.signals.soft_red_flags,
    ['experience_2plus_required']
  );
});

test('3+ required is Hard DQ', () => {
  const result = applyTriagePolicy({
    ...baseSignals,
    required_experience_years: 3,
  });

  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.finalScore, 2.5);
  assert.equal(result.signals.hard_dq, true);

  assert.deepEqual(
    result.signals.hard_dq_flags,
    ['experience_required_3plus']
  );
});

test('2+ preferred gets only the preferred flag', () => {
  const result = applyTriagePolicy({
    ...baseSignals,
    role: 'Junior Mobile Developer',
    archetype_score: 5,

    compensation_min: 800,
    compensation_max: 1_000,
    compensation_currency: 'USD',
    compensation_period: 'month',

    preferred_experience_years: 2,

  });

  assert.equal(result.verdict, 'PASS');
  assert.equal(result.finalScore, 4.1);
  assert.equal(result.signals.hard_dq, false);

  assert.deepEqual(
    result.signals.soft_red_flags,
    ['experience_2plus_preferred']
  );
});

test('ignores Qwen false compensation Hard DQ', () => {
  const result = applyTriagePolicy({
    ...baseSignals,

    archetype_score: 3,
    comp_score: 1,
    location_score: 5,
    cv_match_score: 2,

    compensation_min: 180_000,
    compensation_max: 250_000,
    compensation_currency: 'USD',
    compensation_period: 'year',

    soft_red_flags: [
      'adjacent_required_tech',
    ],

    // Simula exactamente el error de Hire Feed.
    hard_dq_flags: [
      'compensation_below_floor',
    ],
  });

  assert.equal(
    result.verdict,
    'MARGINAL'
  );

  assert.equal(
    result.finalScore,
    3.2
  );

  assert.equal(
    result.signals.comp_score,
    5
  );

  assert.equal(
    result.signals.hard_dq,
    false
  );

  assert.deepEqual(
    result.signals.hard_dq_flags,
    []
  );

  assert.equal(
    result.reason,
    'The normalized compensation is not below the configured minimum floor.'
  );

  assert.equal(
    result.signals.reason,
    result.reason
  );
});

test('derives compensation Hard DQ in JavaScript', () => {
  const result = applyTriagePolicy({
    ...baseSignals,

    // Simula que Qwen lo evaluó incorrectamente.
    comp_score: 5,

    compensation_min: 400_000,
    compensation_max: 450_000,
    compensation_currency: 'ARS',
    compensation_period: 'month',
  });

  assert.equal(
    result.verdict,
    'FAIL'
  );

  assert.equal(
    result.finalScore,
    2.5
  );

  assert.equal(
    result.signals.comp_score,
    1
  );

  assert.equal(
    result.signals.hard_dq,
    true
  );

  assert.deepEqual(
    result.signals.hard_dq_flags,
    ['compensation_below_floor']
  );

  assert.equal(
    result.reason,
    'Hard DQ: The stated compensation ceiling is below the configured minimum floor.'
  );
});

test('ignores Qwen false location Hard DQ for remote work', () => {
  const result = applyTriagePolicy({
    ...baseSignals,
    listing_location:
      'Buenos Aires, Argentina',
    workplace_type: 'remote',
    hard_dq_flags: [
      'onsite_outside_cordoba',
    ],
    reason:
      'Requires attendance outside Córdoba.',
  });

  assert.equal(result.verdict, 'PASS');
  assert.equal(result.finalScore, 3.5);
  assert.equal(result.signals.location_score, 5);
  assert.equal(result.signals.hard_dq, false);

  assert.deepEqual(
    result.signals.hard_dq_flags,
    []
  );

  assert.equal(
    result.reason,
    'The available location metadata does not establish required attendance outside Córdoba Capital.'
  );
});

test('derives location Hard DQ for hybrid work outside Córdoba', () => {
  const result = applyTriagePolicy({
    ...baseSignals,
    listing_location:
      'Buenos Aires, Argentina',
    workplace_type: 'hybrid',
    hard_dq_flags: [],
  });

  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.finalScore, 2.5);
  assert.equal(result.signals.location_score, 1);
  assert.equal(result.signals.hard_dq, true);

  assert.deepEqual(
    result.signals.hard_dq_flags,
    ['onsite_outside_cordoba']
  );

  assert.equal(
    result.reason,
    'Hard DQ: The listing requires hybrid or onsite attendance outside Córdoba Capital without a remote alternative.'
  );
});

test('converts model stack Hard DQ into adjacent-tech penalty', () => {
  const result = applyTriagePolicy({
    ...baseSignals,
    role: 'Shopify Full Stack Developer',
    archetype_score: 4,
    location_score: 5,
    cv_match_score: 3,
    required_experience_years: 1,
    preferred_experience_years: null,
    compensation_min: 1_000,
    compensation_max: 1_500,
    compensation_currency: 'USD',
    compensation_period: 'month',
    hard_dq_flags: [
      'primary_stack_outside_profile',
    ],
    reason:
      'Shopify and Liquid are outside the current profile.',
  });

  assert.equal(result.verdict, 'PASS');
  assert.equal(result.finalScore, 3.7);
  assert.equal(result.signals.hard_dq, false);
  assert.deepEqual(
    result.signals.hard_dq_flags,
    []
  );
  assert.deepEqual(
    result.signals.soft_red_flags,
    ['adjacent_required_tech']
  );
});

test('a clearly irrelevant stack can still fail by score', () => {
  const result = applyTriagePolicy({
    ...baseSignals,
    role: 'Salesforce Developer',
    archetype_score: 1,
    cv_match_score: 1,
    hard_dq_flags: [
      'primary_stack_outside_profile',
    ],
    reason:
      'The required ecosystem does not match the profile.',
  });

  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.finalScore, 2.0);
  assert.equal(result.signals.hard_dq, false);
  assert.deepEqual(
    result.signals.hard_dq_flags,
    []
  );
  assert.deepEqual(
    result.signals.soft_red_flags,
    ['adjacent_required_tech']
  );
});

test('personal location review distinguishes EY hybrid from unconfirmed and eligible listings', () => {
  const profilePolicy = { ...DEFAULT_TRIAGE_CONFIG, reviewUnverifiedLocation: true };
  const strong = { ...baseSignals, archetype_score: 5, cv_match_score: 5 };
  const result = (listing_location, workplace_type, description = '', config = profilePolicy) =>
    applyTriagePolicy({ ...strong, listing_location, workplace_type }, config, description);

  assert.equal(result('Buenos Aires, Argentina', 'unknown', '• Modalidad de trabajo #híbrido.').verdict, 'FAIL');
  assert.equal(result('Buenos Aires, Argentina', 'onsite').verdict, 'FAIL');
  const unconfirmed = result('Argentina', 'unknown');
  assert.equal(unconfirmed.verdict, 'MARGINAL');
  assert.equal(unconfirmed.signals.location_review_required, true);
  const weak = applyTriagePolicy({
    ...baseSignals, location_score: 1, listing_location: 'Argentina', workplace_type: 'unknown',
  }, profilePolicy);
  assert.equal(weak.verdict, 'FAIL');
  assert.equal(weak.signals.location_score, 1);
  assert.equal(result('Buenos Aires, Argentina', 'unknown', 'Our remote support tool is in use.').verdict, 'MARGINAL');
  assert.equal(result('Córdoba, Córdoba, Argentina', 'hybrid').verdict, 'PASS');
  assert.equal(result('Córdoba, Córdoba, Argentina', 'onsite').verdict, 'PASS');
  assert.equal(result('Argentina', 'remote').verdict, 'PASS');
  assert.equal(result('Argentina', 'unknown', 'Work arrangement: Remote').verdict, 'PASS');
  assert.equal(result('Argentina', 'unknown', 'Work arrangement: Remote\nModalidad de trabajo #híbrido').verdict, 'MARGINAL');
  assert.equal(result('Argentina', 'unknown', '', DEFAULT_TRIAGE_CONFIG).verdict, 'PASS');
});
