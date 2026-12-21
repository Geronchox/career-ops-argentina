import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_TRIAGE_CONFIG = Object.freeze({
  blockedTitleTerms: ['senior', 'sr', 'staff', 'lead', 'principal', 'ssr', 'semi senior'],
  experience: {
    softRequiredYears: 2,
    softPreferredYears: 2,
    hardRequiredYears: 3,
  },
  onsiteCities: ['Córdoba'],
  compensationMonthly: {
    ARS: { hardFloor: 500_000, acceptable: 600_000, preferred: 900_000 },
    USD: { hardFloor: 450, acceptable: 500, preferred: 800 },
  },
});

function object(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${name}: expected a mapping.`);
  }
  return value;
}

function keys(value, allowed, name) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`Unknown ${name} key: ${key}.`);
    }
  }
}

function strings(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`Invalid ${name}: expected a list of non-empty strings.`);
  }
  return value.map(item => item.trim());
}

function number(value, name, { positive = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (positive && value === 0)) {
    throw new Error(`Invalid ${name}: expected a ${positive ? 'positive' : 'non-negative'} number.`);
  }
  return value;
}

function optionalYears(value, name) {
  return value === null ? null : number(value, name, { positive: true });
}

export function parseTriageConfig(profile = {}) {
  const block = profile?.triage;
  if (block === undefined) return structuredClone(DEFAULT_TRIAGE_CONFIG);
  object(block, 'triage');
  keys(block, ['blocked_title_terms', 'experience', 'onsite_cities', 'location_review_required', 'review_unverified_location', 'compensation_monthly', 'compensation_requirements'], 'triage');

  const config = structuredClone(DEFAULT_TRIAGE_CONFIG);
  if ('location_review_required' in block) {
    if (typeof block.location_review_required !== 'boolean') {
      throw new Error('Invalid triage.location_review_required: expected a boolean.');
    }
    config.locationReviewRequired = block.location_review_required;
  }
  if ('blocked_title_terms' in block) {
    config.blockedTitleTerms = strings(block.blocked_title_terms, 'triage.blocked_title_terms');
  }
  if ('onsite_cities' in block) {
    config.onsiteCities = strings(block.onsite_cities, 'triage.onsite_cities');
  }
  if ('review_unverified_location' in block) {
    if (typeof block.review_unverified_location !== 'boolean') {
      throw new Error('Invalid triage.review_unverified_location: expected a boolean.');
    }
    config.reviewUnverifiedLocation = block.review_unverified_location;
  }
  if ('experience' in block) {
    const exp = object(block.experience, 'triage.experience');
    keys(exp, ['soft_required_years', 'soft_preferred_years', 'hard_required_years'], 'triage.experience');
    for (const [key, property] of [
      ['soft_required_years', 'softRequiredYears'],
      ['soft_preferred_years', 'softPreferredYears'],
      ['hard_required_years', 'hardRequiredYears'],
    ]) {
      if (key in exp) config.experience[property] = optionalYears(exp[key], `triage.experience.${key}`);
    }
    if (config.experience.softRequiredYears !== null &&
        config.experience.hardRequiredYears !== null &&
        config.experience.softRequiredYears >= config.experience.hardRequiredYears) {
      throw new Error('triage.experience.soft_required_years must be below hard_required_years.');
    }
  }
  if ('compensation_monthly' in block) {
    const compensation = object(block.compensation_monthly, 'triage.compensation_monthly');
    keys(compensation, ['ARS', 'USD'], 'triage.compensation_monthly');
    for (const [currency, values] of Object.entries(compensation)) {
      object(values, `triage.compensation_monthly.${currency}`);
      keys(values, ['hard_floor', 'acceptable', 'preferred'], `triage.compensation_monthly.${currency}`);
      for (const [key, property] of [
        ['hard_floor', 'hardFloor'], ['acceptable', 'acceptable'], ['preferred', 'preferred'],
      ]) {
        if (key in values) {
          config.compensationMonthly[currency][property] =
            number(values[key], `triage.compensation_monthly.${currency}.${key}`);
        }
      }
      const { hardFloor, acceptable, preferred } = config.compensationMonthly[currency];
      if (!(hardFloor <= acceptable && acceptable <= preferred)) {
        throw new Error(`triage.compensation_monthly.${currency} must satisfy hard_floor <= acceptable <= preferred.`);
      }
    }
  }
  if ('compensation_requirements' in block) {
    const requirements = object(block.compensation_requirements, 'triage.compensation_requirements');
    keys(requirements, ['monthly_fixed_net_floors'], 'triage.compensation_requirements');
    const floors = object(requirements.monthly_fixed_net_floors, 'triage.compensation_requirements.monthly_fixed_net_floors');
    keys(floors, ['ARS', 'USD'], 'triage.compensation_requirements.monthly_fixed_net_floors');
    if (!Object.keys(floors).length) throw new Error('monthly_fixed_net_floors must configure at least one currency.');
    const normalized = {};
    for (const [currency, values] of Object.entries(floors)) {
      object(values, `monthly_fixed_net_floors.${currency}`);
      keys(values, ['part_time', 'full_time'], `monthly_fixed_net_floors.${currency}`);
      if (!Object.keys(values).length) throw new Error(`monthly_fixed_net_floors.${currency} must configure at least one schedule.`);
      normalized[currency] = {};
      for (const [schedule, value] of Object.entries(values)) {
        normalized[currency][schedule] = number(value, `monthly_fixed_net_floors.${currency}.${schedule}`, { positive: true });
      }
    }
    config.compensationRequirements = { monthlyFixedNetFloors: normalized };
  }
  return config;
}

export function loadTriageConfig(profilePath = join(ROOT, 'config', 'profile.yml')) {
  if (!existsSync(profilePath)) return parseTriageConfig();
  const profile = yaml.load(readFileSync(profilePath, 'utf8')) ?? {};
  object(profile, 'profile.yml');
  return parseTriageConfig(profile);
}
