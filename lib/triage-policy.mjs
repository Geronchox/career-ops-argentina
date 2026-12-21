import {
  evaluateCompensation,
} from './compensation-policy.mjs';
import {
  evaluateLocation,
} from './location-policy.mjs';
import { DEFAULT_TRIAGE_CONFIG } from './triage-config.mjs';
import { evaluateRequiredCompensation } from './compensation-requirements.mjs';

const DERIVED_SOFT_FLAGS = new Set([
  'experience_2plus_required',
  'experience_2plus_preferred',
  'experience_required_over_target',
  'experience_preferred_over_target',
]);

const DERIVED_HARD_DQ_FLAGS = new Set([
  'senior_role',
  'experience_required_3plus',
  'experience_required_over_limit',
  'compensation_below_floor',
  'onsite_outside_cordoba',
  'onsite_outside_allowed_cities',
]);

const SUBJECTIVE_MODEL_HARD_DQ_FLAGS = new Set([
  'primary_stack_outside_profile',
]);

export function hasHardSeniorityRole(role, blockedTitleTerms = DEFAULT_TRIAGE_CONFIG.blockedTitleTerms) {
  if (typeof role !== 'string') {
    return false;
  }

  // Treat semi-senior as a distinct level so a profile can accept it while
  // continuing to reject senior roles.
  const title = role.normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const normalized = title.replace(/\bsemi senior\b/g, 'ssr');
  return blockedTitleTerms.some(term => {
    const needle = term.normalize('NFD').replace(/\p{Diacritic}/gu, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      .replace(/^semi senior$/, 'ssr');
    return needle && (` ${normalized} `).includes(` ${needle} `);
  });
}

export function applyTriagePolicy(signals, config = DEFAULT_TRIAGE_CONFIG, description = '') {
  const onsiteLabel = config.onsiteCities.length === 1 &&
    config.onsiteCities[0].normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase() === 'cordoba'
    ? 'Córdoba Capital'
    : `the configured cities (${config.onsiteCities.join(', ') || 'none'})`;
  const experienceTarget = config.experience.softRequiredYears === 2
    ? 'the 0–1 year target'
    : 'the configured experience target';
  const defaultCity = onsiteLabel === 'Córdoba Capital';
  const requiredYears =
    signals.required_experience_years;

  const preferredYears =
    signals.preferred_experience_years;

  const compensation =
  config.compensationRequirements
    ? evaluateRequiredCompensation(signals.compensation_facts ?? {}, config.compensationRequirements)
    : evaluateCompensation({
    min: signals.compensation_min,
    max: signals.compensation_max,
    currency:
      signals.compensation_currency,
    period:
      signals.compensation_period,
  }, config.compensationMonthly);

  const locationNeedsReview = config.locationReviewRequired === true;
  const location = locationNeedsReview
    ? { score: 3, hardDq: false }
    : evaluateLocation({
      listingLocation:
        signals.listing_location,
      workplaceType:
        signals.workplace_type,
      modelScore:
        signals.location_score,
      reviewUnverified: config.reviewUnverifiedLocation === true,
      description,
    }, config.onsiteCities);

  const modelClaimedCompensationHardDq = (
    signals.hard_dq_flags ?? []
  ).includes('compensation_below_floor');

  const modelClaimedLocationHardDq = (
    signals.hard_dq_flags ?? []
  ).includes('onsite_outside_cordoba');

  const modelClaimedPrimaryStackHardDq = (
    signals.hard_dq_flags ?? []
  ).includes('primary_stack_outside_profile');

  // Ignoramos cualquier decisión derivada de experiencia,
  // seniority, compensación o ubicación que Qwen intente
  // devolver. JavaScript las recalcula.
  const softRedFlags = (
    signals.soft_red_flags ?? []
  ).filter(flag => !DERIVED_SOFT_FLAGS.has(flag));

  const hardDqFlags = (
    signals.hard_dq_flags ?? []
  ).filter(
    flag =>
      !DERIVED_HARD_DQ_FLAGS.has(flag) &&
      !SUBJECTIVE_MODEL_HARD_DQ_FLAGS.has(flag)
  );

  // Stack fit is graded rather than binary. A model-claimed stack Hard DQ is
  // converted into the existing adjacent-tech penalty; archetype_score and
  // cv_match_score still drive clearly irrelevant roles below the threshold.
  if (
    modelClaimedPrimaryStackHardDq &&
    !softRedFlags.includes(
      'adjacent_required_tech'
    )
  ) {
    softRedFlags.push(
      'adjacent_required_tech'
    );
  }

  const hasRequiredTwoPlus =
    config.experience.softRequiredYears !== null &&
    requiredYears !== null &&
    requiredYears >= config.experience.softRequiredYears &&
    (config.experience.hardRequiredYears === null ||
      requiredYears < config.experience.hardRequiredYears);

  const hasRequiredThreePlus =
    config.experience.hardRequiredYears !== null &&
    requiredYears !== null &&
    requiredYears >= config.experience.hardRequiredYears;

  const hasPreferredTwoPlus =
    config.experience.softPreferredYears !== null &&
    preferredYears !== null &&
    preferredYears >= config.experience.softPreferredYears &&
    (requiredYears === null ||
      config.experience.softRequiredYears === null ||
      requiredYears < config.experience.softRequiredYears);

  if (hasRequiredTwoPlus) {
    softRedFlags.push(
      config.experience.softRequiredYears === 2
        ? 'experience_2plus_required'
        : 'experience_required_over_target'
    );
  } else if (hasPreferredTwoPlus) {
    softRedFlags.push(
      config.experience.softPreferredYears === 2
        ? 'experience_2plus_preferred'
        : 'experience_preferred_over_target'
    );
  }

  if (hasRequiredThreePlus) {
    hardDqFlags.push(
      config.experience.hardRequiredYears === 3
        ? 'experience_required_3plus'
        : 'experience_required_over_limit'
    );
  }

  if (compensation.hardDq) {
    hardDqFlags.push(
      'compensation_below_floor'
    );
  }

  if (location.hardDq) {
    hardDqFlags.push(
      defaultCity
        ? 'onsite_outside_cordoba'
        : 'onsite_outside_allowed_cities'
    );
  }

  const hardSeniority =
  hasHardSeniorityRole(signals.role, config.blockedTitleTerms);

  if (hardSeniority) {
    hardDqFlags.push('senior_role');
  }

  const hardDq = hardDqFlags.length > 0;

  let finalScore =
    signals.archetype_score * 0.30 +
    compensation.score * 0.25 +
    location.score * 0.25 +
    signals.cv_match_score * 0.15 -
    softRedFlags.length * 0.5;

  // 2+ required puede ser MARGINAL o FAIL,
  // pero nunca PASS.
  if (hasRequiredTwoPlus) {
    finalScore = Math.min(finalScore, 3.4);
  }

  if (hardDq) {
    finalScore = Math.min(finalScore, 2.5);
  }

  const compensationNeedsReview = compensation.status === 'needs_review';
  if (compensationNeedsReview || locationNeedsReview || location.needsReview) {
    // MARGINAL captures stay available for review; PASS would auto-queue them.
    finalScore = Math.min(finalScore, 3.4);
  }

  finalScore = Math.max(
    0,
    Math.min(5, finalScore)
  );

  // Avoid IEEE-754 half-step artifacts such as
  // 1.95 becoming 1.9 instead of 2.0.
  finalScore =
    Math.round(
      (finalScore + Number.EPSILON) * 10
    ) / 10;

  let verdict;

  if (hardDq || finalScore < 3.0) {
    verdict = 'FAIL';
  } else if (finalScore < 3.5) {
    verdict = 'MARGINAL';
  } else {
    verdict = 'PASS';
  }

  const company =
    signals.company || 'Unknown';

  const role =
    signals.role || 'Unknown';

  let baseReason =
  signals.reason ||
  'No explanation provided';

  if (hardSeniority) {
    baseReason =
      `Explicit hard-seniority title: ${role}.`;
  } else if (hasRequiredThreePlus) {
    baseReason =
      `Requires ${requiredYears}+ years of professional experience; this meets the experience Hard DQ threshold.`;
  } else if (compensation.hardDq) {
    baseReason =
      'The stated compensation ceiling is below the configured minimum floor.';
  } else if (location.hardDq) {
    baseReason =
      `The listing requires hybrid or onsite attendance outside ${onsiteLabel} without a remote alternative.`;
  } else if (!hardDq && hasRequiredTwoPlus) {
    baseReason =
      `Requires ${requiredYears}+ years of professional experience; this exceeds ${experienceTarget}, so the result is capped below PASS.`;
  } else if (!hardDq && compensationNeedsReview && modelClaimedCompensationHardDq) {
    baseReason = 'The available salary information does not establish the required fixed net monthly income for the stated schedule.';
  } else if (
    !hardDq &&
    modelClaimedCompensationHardDq
  ) {
    baseReason =
      'The normalized compensation is not below the configured minimum floor.';
  } else if (
    !hardDq &&
    modelClaimedLocationHardDq
  ) {
    baseReason =
      locationNeedsReview
        ? 'The profile requires manual location review instead of automatic city disqualification.'
        : `The available location metadata does not establish required attendance outside ${onsiteLabel}.`;
  }

  if (!hardDq && compensationNeedsReview) {
    baseReason += ' Fixed net monthly compensation needs confirmation before automatic progression.';
  }
  if (!hardDq && locationNeedsReview) {
    baseReason += ' Location, work arrangement and travel conditions require manual review before automatic progression.';
  }

  if (!hardDq && location.needsReview) {
    baseReason += ' Confirm the work arrangement and whether working from Córdoba is allowed before automatic progression.';
  }

  const reason = hardDq
    ? `Hard DQ: ${baseReason}`
    : baseReason;

  return {
    verdict,
    company,
    role,
    finalScore,
    reason,

    signals: {
      ...signals,
      reason,
      comp_score:
        compensation.score,

      location_score:
        location.score,

      compensation_monthly_min:
        compensation.monthlyMin,

      compensation_monthly_max:
        compensation.monthlyMax,

      ...(config.compensationRequirements ? {
        compensation_status: compensation.status,
        compensation_pending_checks: compensation.pending,
        review_required: compensationNeedsReview,
      } : {}),
      ...((locationNeedsReview || location.needsReview) ? {
        location_review_required: true,
        review_required: true,
      } : {}),

      soft_red_flags: softRedFlags,
      hard_dq_flags: hardDqFlags,
      hard_dq: hardDq,
    },
  };
}
