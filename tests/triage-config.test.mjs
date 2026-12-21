import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadTriageConfig, parseTriageConfig } from '../lib/triage-config.mjs';
import { applyTriagePolicy, hasHardSeniorityRole } from '../lib/triage-policy.mjs';

const signals = {
  company: 'Example',
  role: 'Analista financiero SSr',
  archetype_score: 5,
  location_score: 5,
  cv_match_score: 5,
  required_experience_years: 4,
  preferred_experience_years: null,
  listing_location: 'Buenos Aires, Argentina',
  workplace_type: 'hybrid',
  compensation_min: 1_200_000,
  compensation_max: 1_500_000,
  compensation_currency: 'ARS',
  compensation_period: 'month',
  soft_red_flags: [],
  hard_dq_flags: [],
  reason: 'Relevant work.',
};

test('defaults preserve the junior Córdoba policy', () => {
  const result = applyTriagePolicy(signals);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.signals.hard_dq_flags, [
    'experience_required_3plus', 'onsite_outside_cordoba', 'senior_role',
  ]);
  assert.equal(hasHardSeniorityRole('Semi-Senior Analyst'), true);
});

test('a finance profile can accept SSr, four years, and Buenos Aires', () => {
  const config = parseTriageConfig({ triage: {
    blocked_title_terms: ['senior', 'sr', 'staff', 'lead', 'principal'],
    experience: { soft_required_years: 5, soft_preferred_years: 5, hard_required_years: 8 },
    onsite_cities: ['Buenos Aires', 'CABA'],
    compensation_monthly: {
      ARS: { hard_floor: 1_000_000, acceptable: 1_200_000, preferred: 1_500_000 },
    },
  } });
  assert.equal(hasHardSeniorityRole(signals.role, config.blockedTitleTerms), false);
  assert.equal(hasHardSeniorityRole('Senior Financial Analyst', config.blockedTitleTerms), true);
  const result = applyTriagePolicy(signals, config);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.signals.hard_dq_flags, []);
  assert.deepEqual(result.signals.soft_red_flags, []);
  assert.equal(result.signals.comp_score, 4);
  assert.equal(result.signals.location_score, 4);
});

test('experience rules can be disabled for a long career', () => {
  const config = parseTriageConfig({ triage: {
    blocked_title_terms: [],
    experience: {
      soft_required_years: null,
      soft_preferred_years: null,
      hard_required_years: null,
    },
  } });
  const result = applyTriagePolicy({
    ...signals,
    role: 'Jefe de obra Senior',
    required_experience_years: 20,
    workplace_type: 'remote',
  }, config);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.signals.hard_dq_flags, []);
  assert.deepEqual(result.signals.soft_red_flags, []);
});

test('custom hard limits use generic flags and the configured city', () => {
  const config = parseTriageConfig({ triage: {
    blocked_title_terms: [],
    experience: { soft_required_years: 5, hard_required_years: 8 },
    onsite_cities: ['Buenos Aires'],
  } });
  const result = applyTriagePolicy({
    ...signals, required_experience_years: 8,
    listing_location: 'Córdoba, Argentina',
  }, config);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.signals.hard_dq_flags, [
    'experience_required_over_limit', 'onsite_outside_allowed_cities',
  ]);
  assert.match(result.reason, /8\+ years/);
});

test('invalid configuration fails before scanning', () => {
  assert.throws(() => parseTriageConfig({ triage: {
    experience: { soft_required_years: 5, hard_required_years: 3 },
  } }), /must be below/);
  assert.throws(() => parseTriageConfig({ triage: {
    compensation_monthly: { ARS: { hard_floor: 900, acceptable: 800 } },
  } }), /hard_floor <= acceptable/);
  assert.throws(() => parseTriageConfig({ triage: {
    blocked_title_terms: 'senior',
  } }), /list of non-empty strings/);
});

test('loads clone-specific YAML profile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'triage-profile-'));
  try {
    const path = join(dir, 'profile.yml');
    // JSON is valid YAML too. The repository's js-yaml dependency loads this
    // file in a normal checkout.
    writeFileSync(path, JSON.stringify({
      candidate: { full_name: 'Example' },
      triage: {
        blocked_title_terms: ['senior', 'sr'],
        experience: { hard_required_years: 8 },
        onsite_cities: ['Buenos Aires'],
      },
    }));
    const config = loadTriageConfig(path);
    assert.equal(config.experience.hardRequiredYears, 8);
    assert.deepEqual(config.blockedTitleTerms, ['senior', 'sr']);
    assert.deepEqual(config.onsiteCities, ['Buenos Aires']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
