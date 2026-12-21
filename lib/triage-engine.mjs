import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { applyTriagePolicy } from './triage-policy.mjs';
import { loadTriageConfig } from './triage-config.mjs';
import { extractRequiredCompensationFacts } from './compensation-requirements.mjs';
import {
  extractCompensationFacts,
} from './compensation-extractor.mjs';
import {
  extractExperienceFacts,
} from './experience-extractor.mjs';
import {
  extractMandatoryCredentialRequirement,
} from './credential-requirement.mjs';
import {
  resolveTrustedRole,
} from './role-resolver.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const MODEL_SOFT_FLAGS = new Set([
  'adjacent_required_tech',
  'support_ops_heavy',
  'jd_vague',
]);

// Policy-derived flags are accepted defensively because a small
// model may return them despite the prompt. applyTriagePolicy()
// removes them and recalculates them from trusted facts.
const MODEL_HARD_DQ_FLAGS = new Set([
  'senior_role',
  'compensation_below_floor',
  'primary_stack_outside_profile',
  'onsite_outside_cordoba',
  'missing_required_credential',
]);

const COMPENSATION_CURRENCIES = new Set([
  'USD',
  'ARS',
  'UNKNOWN',
  'OTHER',
]);

const COMPENSATION_PERIODS = new Set([
  'hour',
  'day',
  'week',
  'month',
  'year',
]);

const WORKPLACE_TYPES = new Set([
  'remote',
  'hybrid',
  'onsite',
  'unknown',
]);

function validateLocalOllamaUrl(baseUrl) {
  let hostname;

  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    throw new Error(`Invalid Ollama URL: ${baseUrl}`);
  }

  const isLoopback =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1';

  if (!isLoopback) {
    throw new Error(
      `Refusing non-local Ollama endpoint: ${baseUrl}`
    );
  }
}

function validateUniqueFlags(flags, allowedFlags, fieldName) {
  if (
    !Array.isArray(flags) ||
    flags.some(
      flag =>
        typeof flag !== 'string' ||
        !allowedFlags.has(flag)
    ) ||
    new Set(flags).size !== flags.length
  ) {
    throw new Error(
      `Ollama returned invalid ${fieldName}: ${JSON.stringify(flags)}`
    );
  }

  return flags;
}

function validateNullableYears(value, fieldName) {
  if (value === null) {
    return null;
  }

  const years = Number(value);

  if (
    !Number.isFinite(years) ||
    years < 0 ||
    years > 50
  ) {
    throw new Error(
      `Ollama returned invalid ${fieldName}: ${JSON.stringify(value)}`
    );
  }

  return years;
}

function validateCompensationAmount(
  value,
  fieldName
) {
  if (value === null) {
    return null;
  }

  const amount = Number(value);

  if (
    !Number.isFinite(amount) ||
    amount < 0 ||
    amount > 1_000_000_000_000
  ) {
    throw new Error(
      `Ollama returned invalid ${fieldName}: ${JSON.stringify(value)}`
    );
  }

  return amount;
}

function validateCompensationCurrency(value) {
  if (value === null) {
    return null;
  }

  const currency =
    String(value).toUpperCase();

  if (
    !COMPENSATION_CURRENCIES.has(currency)
  ) {
    throw new Error(
      `Ollama returned invalid compensation_currency: ${JSON.stringify(value)}`
    );
  }

  return currency;
}

function validateCompensationPeriod(value) {
  if (value === null) {
    return null;
  }

  const period =
    String(value).toLowerCase();

  if (!COMPENSATION_PERIODS.has(period)) {
    throw new Error(
      `Ollama returned invalid compensation_period: ${JSON.stringify(value)}`
    );
  }

  return period;
}


function validateSignals(parsed) {
  const archetype =
    Number(parsed.archetype_score);

  const location =

    Number(parsed.location_score);

  const cvMatch =
    Number(parsed.cv_match_score);

  const scores = [
    archetype,
    location,
    cvMatch,
  ];

  if (
    scores.some(
      score =>
        !Number.isFinite(score) ||
        score < 1 ||
        score > 5
    )
  ) {
    throw new Error(
      `Ollama returned an invalid score: ${JSON.stringify(parsed)}`
    );
  }

  const modelSoftFlags =
    validateUniqueFlags(
      parsed.soft_red_flags,
      MODEL_SOFT_FLAGS,
      'soft_red_flags'
    );

  const modelHardDqFlags =
    validateUniqueFlags(
      parsed.hard_dq_flags,
      MODEL_HARD_DQ_FLAGS,
      'hard_dq_flags'
    );

  const requiredYears =
    validateNullableYears(
      parsed.required_experience_years,
      'required_experience_years'
    );

  const preferredYears =
    validateNullableYears(
      parsed.preferred_experience_years,
      'preferred_experience_years'
    );

  const compensationMin =
    validateCompensationAmount(
      parsed.compensation_min,
      'compensation_min'
    );

  const compensationMax =
    validateCompensationAmount(
      parsed.compensation_max,
      'compensation_max'
    );

  const compensationCurrency =
    validateCompensationCurrency(
      parsed.compensation_currency
    );

  const compensationPeriod =
    validateCompensationPeriod(
      parsed.compensation_period
    );

  return {
    archetype,
    location,
    cvMatch,
    modelSoftFlags,
    modelHardDqFlags,
    requiredYears,
    preferredYears,
    compensationMin,
    compensationMax,
    compensationCurrency,
    compensationPeriod,
  };
}


export async function createTriageRunner({
  modelName =
    process.env.OLLAMA_MODEL || 'qwen3.5:9b',

  baseUrl =
    process.env.OLLAMA_BASE_URL ||
    'http://localhost:11434',
  triageConfig = loadTriageConfig(),
  briefPath = join(ROOT, 'modes', '_brief.md'),
} = {}) {
  baseUrl = baseUrl.replace(/\/$/, '');

  const triagePath = join(
    ROOT,
    'modes',
    'triage.md'
  );

  if (!existsSync(triagePath)) {
    throw new Error(`Missing: ${triagePath}`);
  }

  if (!existsSync(briefPath)) {
    throw new Error(`Missing: ${briefPath}`);
  }

  const triageInstructions = readFileSync(
    triagePath,
    'utf-8'
  ).trim();

  const brief = readFileSync(
    briefPath,
    'utf-8'
  ).trim();

  validateLocalOllamaUrl(baseUrl);

  try {
    const probe = await fetch(
      `${baseUrl}/api/tags`,
      {
        signal: AbortSignal.timeout(5000),
      }
    );

    if (!probe.ok) {
      throw new Error(`HTTP ${probe.status}`);
    }
  } catch (err) {
    throw new Error(
      `Ollama is not reachable at ${baseUrl}: ${err.message}`
    );
  }

  const systemPrompt = `
You are running Career-Ops triage mode.

TRIAGE INSTRUCTIONS:
${triageInstructions}

CANDIDATE BRIEF:
${brief}

Important runtime constraints:
- Return ONLY valid JSON. No markdown, no prose before or after it.
- Use exactly this schema:

{
  "company": "string",
  "role": "string",
  "compensation_min": null,
  "compensation_max": null,
  "compensation_currency": null,
  "compensation_period": null,
  "archetype_score": 1,
  "location_score": 1,
  "cv_match_score": 1,
  "required_experience_years": null,
  "preferred_experience_years": null,
  "soft_red_flags": [],
  "hard_dq_flags": [],
  "reason": "short explanation"
}

- archetype_score, location_score and cv_match_score must be numbers from 1 to 5.
- location_score is only a fallback when trusted listing metadata is unavailable.
- compensation_min and compensation_max must be expanded numbers or null. Convert 180K to 180000.
- For an exact amount, return the same number as both minimum and maximum.
- For a range, return both endpoints.
- For "up to X", return compensation_min: null and compensation_max: X.
- For "from X", return compensation_min: X and compensation_max: null.
- compensation_currency must be USD, ARS, UNKNOWN, OTHER or null.
- Use USD only when USD, US$ or an equivalent explicit identifier is present.
- Use ARS only when ARS or AR$ is explicit.
- A bare "$" without an explicit currency must be UNKNOWN.
- compensation_period must be hour, day, week, month, year or null.
- Do not calculate comp_score or compensation-based Hard DQ. The caller handles compensation deterministically.
- Do not return compensation_below_floor inside hard_dq_flags.
- required_experience_years must be the minimum explicitly required professional experience, as a number, or null when no minimum is stated.
- preferred_experience_years must be the minimum explicitly preferred professional experience, as a number, or null when none is stated.
- For "2+ years required", return required_experience_years: 2 and preferred_experience_years: null.
- For "2+ years preferred", return required_experience_years: null and preferred_experience_years: 2.
- Do not decide experience-based penalties or disqualification. The caller applies those rules deterministically.
- soft_red_flags may contain only: adjacent_required_tech, support_ops_heavy, jd_vague.
- Do not return experience_2plus_required or experience_2plus_preferred; the caller derives them.
- hard_dq_flags may contain only: missing_required_credential.
- Do not return onsite_outside_cordoba. The caller derives location policy from trusted listing metadata.
- Do not return senior_role. The caller derives seniority deterministically from the explicit role title.
- Do not return primary_stack_outside_profile. Represent technology mismatch with archetype_score, cv_match_score and adjacent_required_tech.
- missing_required_credential: a mandatory license, clearance, certification or work authorization is missing.
- Do not add an experience-related hard_dq_flag; the caller derives it from required_experience_years.
- Do not invent flag IDs and do not include duplicates.
- reason must briefly state only the main factual opportunity or concern.
- Do not mention scores, verdicts, hard_dq or flag IDs inside reason; the caller calculates policy decisions.
- If a non-experience Hard DQ flag is present, reason must state only that disqualifying requirement.
- Do not include "Hard DQ:" inside reason.
- If company is not explicitly present, use "Unknown".
- If role is not explicitly present, use "Unknown".
- Return factual signals only; the caller calculates experience flags, hard_dq, final score and verdict.
  `.trim();

  const endpoint = `${baseUrl}/api/chat`;

  async function triageJob(
    jdText,
    {
      company,
      role,
      listingLocation,
      workplaceType,
    } = {}
  ) {
    if (
      typeof jdText !== 'string' ||
      !jdText.trim()
    ) {
      throw new Error(
        'No Job Description provided.'
      );
    }

    const startedAt = Date.now();
    let res;

    try {
      res = await fetch(endpoint, {
        method: 'POST',

        headers: {
          'Content-Type': 'application/json',
        },

        body: JSON.stringify({
          model: modelName,

          messages: [
            {
              role: 'system',
              content: systemPrompt,
            },
            {
              role: 'user',
              content:
                `JOB DESCRIPTION:\n\n${jdText.trim()}`,
            },
          ],

          stream: false,
          think: false,

          options: {
            temperature: 0,
            num_ctx: 8192,
            num_predict: 240,
          },
        }),

        signal: AbortSignal.timeout(120000),
      });
    } catch (err) {
      if (err.name === 'TimeoutError') {
        throw new Error(
          'Triage request timed out after 120 seconds.'
        );
      }

      throw new Error(
        `Ollama request failed: ${err.message}`
      );
    }

    if (!res.ok) {
      const body = await res.text();

      throw new Error(
        `Ollama API error: HTTP ${res.status}\n${body.slice(0, 500)}`
      );
    }

    const data = await res.json();
    const output =
      data.message?.content?.trim();

    if (!output) {
      throw new Error(
        'Ollama returned an empty response.'
      );
    }

    let parsed;

    try {
      parsed = JSON.parse(output);
    } catch {
      throw new Error(
        `Ollama returned invalid JSON:\n${output}`
      );
    }


const validated = validateSignals(parsed);

const experienceFacts =
  extractExperienceFacts(jdText);

const modelPreferredMatchesRequiredRange =
  experienceFacts?.requiredMaximum != null &&
  validated.preferredYears ===
    experienceFacts.requiredMaximum;

const credentialRequirement =
  extractMandatoryCredentialRequirement(
    jdText
  );

const trustedModelHardDqFlags =
  validated.modelHardDqFlags.filter(
    flag =>
      flag !== 'missing_required_credential' ||
      credentialRequirement !== null
  );

const removedUnverifiedCredential =
  validated.modelHardDqFlags.includes(
    'missing_required_credential'
  ) &&
  credentialRequirement === null;

const normalizedReason =
  removedUnverifiedCredential
    ? trustedModelHardDqFlags.includes(
        'primary_stack_outside_profile'
      )
      ? 'The primary required stack is clearly outside the candidate profile with no realistic trainee or junior path.'
      : 'The available JD does not establish a mandatory missing credential.'
    : parsed.reason;

const compensationFacts =
  (triageConfig.compensationRequirements
    ? extractRequiredCompensationFacts(jdText)
    : extractCompensationFacts(jdText)) ?? {
    min: validated.compensationMin,
    max: validated.compensationMax,
    currency: validated.compensationCurrency,
    period: validated.compensationPeriod,
  };

const normalizedWorkplaceType =
  String(workplaceType ?? 'unknown')
    .toLowerCase();

const normalizedSignals = {
  ...parsed,

  reason:
    normalizedReason,

  company:
    typeof company === 'string' && company.trim()
      ? company.trim()
      : parsed.company,

  role:
    resolveTrustedRole({
      listingRole: role,
      modelRole: parsed.role,
      jdText,
    }),

  listing_location:
    typeof listingLocation === 'string' &&
    listingLocation.trim()
      ? listingLocation.trim()
      : null,

  workplace_type:
    WORKPLACE_TYPES.has(
      normalizedWorkplaceType
    )
      ? normalizedWorkplaceType
      : 'unknown',

  archetype_score:
    validated.archetype,

  location_score:
    validated.location,

  cv_match_score:
    validated.cvMatch,

  required_experience_years:
    experienceFacts?.requiredYears ??
    validated.requiredYears,

  required_experience_maximum:
    experienceFacts?.requiredMaximum ?? null,

  experience_evidence:
    experienceFacts?.evidence ?? null,

  preferred_experience_years:
    modelPreferredMatchesRequiredRange
      ? null
      : validated.preferredYears,

  soft_red_flags:
    validated.modelSoftFlags,

  hard_dq_flags:
    trustedModelHardDqFlags,

  credential_evidence:
    credentialRequirement?.evidence ?? null,

  compensation_min:
    compensationFacts.min,

  compensation_max:
    compensationFacts.max,

  compensation_currency:
    compensationFacts.currency,

  compensation_period:
    compensationFacts.period ?? null,

  ...(triageConfig.compensationRequirements ? {
    // Only deterministic JD evidence reaches the fixed-net policy. A model
    // guess must not fill an absent currency, schedule, net qualifier or base.
    compensation_facts: compensationFacts,
    compensation_min: compensationFacts.min ?? null,
    compensation_max: compensationFacts.max ?? null,
    compensation_currency: compensationFacts.currency ?? null,
  } : {}),

};

const result =
  applyTriagePolicy(normalizedSignals, triageConfig, jdText);


    const requestSeconds =
      (Date.now() - startedAt) / 1000;

    return {
      ...result,
      rawSignals: parsed,

      metrics: {
        promptTokens:
          data.prompt_eval_count ?? null,

        generatedTokens:
          data.eval_count ?? null,

        promptEvalSeconds:
          data.prompt_eval_duration
            ? data.prompt_eval_duration / 1e9
            : null,

        generationSeconds:
          data.eval_duration
            ? data.eval_duration / 1e9
            : null,

        requestSeconds,
      },
    };
  }

  return {
    modelName,
    baseUrl,
    triageJob,
  };
}
