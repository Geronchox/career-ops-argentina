import { outputLanguageInstruction } from '../profile-language.mjs';

export const STRUCTURED_CV_SCHEMA_VERSION = 1;

const FAILURE_CODES = new Set([
  'insufficient_evidence',
  'invalid_input',
  'tailoring_unavailable',
  'other',
]);
const PAGE_FORMATS = new Set(['letter', 'a4']);

const COMPLETED_KEYS = [
  'schema_version',
  'status',
  'canonical_url',
  'company',
  'role',
  'report_number',
  'document',
];
const FAILED_KEYS = [
  'schema_version',
  'status',
  'canonical_url',
  'report_number',
  'error',
];
const DOCUMENT_KEYS = [
  'page_format',
  'sections',
  'summary',
  'competencies',
  'experience',
  'projects',
  'education',
  'certifications',
  'awards',
  'skills',
];
const SECTION_KEYS = [
  'summary',
  'competencies',
  'experience',
  'projects',
  'education',
  'certifications',
  'awards',
  'skills',
];

// Keep the provider transport within the conservative Structured Outputs
// subset. Length/cardinality constraints remain enforced by the canonical
// local parser below.
const stringSchema = () => ({ type: 'string' });
const nullable = schema => ({ ...schema, type: [schema.type, 'null'] });
const stringArraySchema = () => ({
  type: 'array',
  items: stringSchema(),
});
const exactObject = (required, properties) => ({
  type: 'object',
  additionalProperties: false,
  required,
  properties,
});

const DOCUMENT_TRANSPORT_SCHEMA = exactObject(DOCUMENT_KEYS, {
  page_format: { type: 'string', enum: [...PAGE_FORMATS] },
  sections: exactObject(
    SECTION_KEYS,
    Object.fromEntries(SECTION_KEYS.map(key => [key, stringSchema()])),
  ),
  summary: stringSchema(),
  competencies: stringArraySchema(),
  experience: {
    type: 'array',
    items: exactObject(['company', 'role', 'location', 'dates', 'bullets'], {
      company: stringSchema(),
      role: stringSchema(),
      location: nullable(stringSchema()),
      dates: stringSchema(),
      bullets: stringArraySchema(),
    }),
  },
  projects: {
    type: 'array',
    items: exactObject(['name', 'url', 'badge', 'tech', 'description'], {
      name: stringSchema(),
      url: nullable(stringSchema()),
      badge: nullable(stringSchema()),
      tech: nullable(stringSchema()),
      description: stringSchema(),
    }),
  },
  education: {
    type: 'array',
    items: exactObject(['title', 'org', 'year', 'description'], {
      title: stringSchema(),
      org: stringSchema(),
      year: stringSchema(),
      description: nullable(stringSchema()),
    }),
  },
  certifications: {
    type: 'array',
    items: exactObject(['title', 'org', 'year'], {
      title: stringSchema(),
      org: nullable(stringSchema()),
      year: nullable(stringSchema()),
    }),
  },
  awards: {
    type: 'array',
    items: exactObject(['title', 'org', 'year'], {
      title: stringSchema(),
      org: nullable(stringSchema()),
      year: nullable(stringSchema()),
    }),
  },
  skills: {
    type: 'array',
    items: exactObject(['category', 'items'], {
      category: stringSchema(),
      items: stringArraySchema(),
    }),
  },
});

const ERROR_TRANSPORT_SCHEMA = exactObject(['code', 'message'], {
  code: { type: 'string', enum: [...FAILURE_CODES] },
  message: stringSchema(),
});

export const STRUCTURED_CV_TRANSPORT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [
    'schema_version',
    'status',
    'canonical_url',
    'company',
    'role',
    'report_number',
    'document',
    'error',
  ],
  properties: {
    schema_version: { type: 'integer', enum: [STRUCTURED_CV_SCHEMA_VERSION] },
    status: { type: 'string', enum: ['completed', 'failed'] },
    canonical_url: stringSchema(),
    company: nullable(stringSchema()),
    role: nullable(stringSchema()),
    report_number: stringSchema(),
    document: nullable(DOCUMENT_TRANSPORT_SCHEMA),
    error: nullable(ERROR_TRANSPORT_SCHEMA),
  },
});

export const STRUCTURED_CV_TRANSPORT_INSTRUCTIONS = [
  'Codex transport requirement: return every root property required by the supplied JSON Schema.',
  'For status "completed", error must be null and company, role, and document must be populated.',
  'For status "failed", company, role, and document must be null and error must be populated.',
  'The local dispatcher removes only the inactive null branch, then applies the canonical Career-Ops validator.',
].join('\n');

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertExactKeys(value, expected, label) {
  if (!isObject(value)) throw new Error(`${label} must be an object.`);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  const missing = wanted.filter(key => !actual.includes(key));
  const extra = actual.filter(key => !wanted.includes(key));
  if (missing.length || extra.length) {
    const details = [
      missing.length ? `missing: ${missing.join(', ')}` : '',
      extra.length ? `unexpected: ${extra.join(', ')}` : '',
    ].filter(Boolean).join('; ');
    throw new Error(`${label} has invalid fields (${details}).`);
  }
}

function hasExactKeys(value, expected) {
  if (!isObject(value)) return false;
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

export function normalizeStructuredCvTransport(value) {
  if (!isObject(value)) throw new Error('Structured CV transport must be an object.');
  if (hasExactKeys(value, COMPLETED_KEYS) || hasExactKeys(value, FAILED_KEYS)) return value;

  const transportKeys = STRUCTURED_CV_TRANSPORT_SCHEMA.required;
  assertExactKeys(value, transportKeys, 'structured CV transport');
  if (value.status === 'completed') {
    if (value.error !== null
        || value.company === null
        || value.role === null
        || value.document === null) {
      throw new Error('Completed CV transport has contradictory inactive fields.');
    }
    const { error: _error, ...completed } = value;
    return completed;
  }
  if (value.status === 'failed') {
    if (value.error === null
        || value.company !== null
        || value.role !== null
        || value.document !== null) {
      throw new Error('Failed CV transport has contradictory inactive fields.');
    }
    return {
      schema_version: value.schema_version,
      status: value.status,
      canonical_url: value.canonical_url,
      report_number: value.report_number,
      error: value.error,
    };
  }
  throw new Error('CV transport status must be completed or failed.');
}

function assertString(value, label, { nullable = false, max = 4_000 } = {}) {
  if (nullable && value === null) return;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string${nullable ? ' or null' : ''}.`);
  }
  if (value.length > max) throw new Error(`${label} exceeds ${max} characters.`);
}

function assertArray(value, label, { min = 0, max = 30 } = {}) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new Error(`${label} must contain between ${min} and ${max} items.`);
  }
}

function assertStringArray(value, label, options = {}) {
  assertArray(value, label, options);
  value.forEach((item, index) => assertString(item, `${label}[${index}]`, { max: 1_200 }));
}

function assertNullableString(value, label, max = 1_200) {
  assertString(value, label, { nullable: true, max });
}

function normalizeProviderNullableStrings(value) {
  if (!isObject(value) || value.status !== 'completed' || !isObject(value.document)) {
    return value;
  }

  const nullableFields = [
    ['experience', ['location']],
    ['projects', ['url', 'badge', 'tech']],
    ['education', ['description']],
    ['certifications', ['org', 'year']],
    ['awards', ['org', 'year']],
  ];

  let document = value.document;
  let documentChanged = false;

  for (const [collection, fields] of nullableFields) {
    const items = document[collection];
    if (!Array.isArray(items)) continue;

    let collectionChanged = false;
    const normalizedItems = items.map(item => {
      if (!isObject(item)) return item;

      let normalizedItem = item;
      for (const field of fields) {
        if (typeof item[field] === 'string' && !item[field].trim()) {
          if (normalizedItem === item) normalizedItem = { ...item };
          normalizedItem[field] = null;
        }
      }
      if (normalizedItem !== item) collectionChanged = true;
      return normalizedItem;
    });

    if (collectionChanged) {
      if (!documentChanged) document = { ...document };
      document[collection] = normalizedItems;
      documentChanged = true;
    }
  }

  return documentChanged ? { ...value, document } : value;
}

function normalizeIdentity(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function assertExpectedIdentity(actual, expected, label) {
  if (!expected) return;
  if (normalizeIdentity(actual) !== normalizeIdentity(expected)) {
    throw new Error(`${label} does not match the selected evaluation.`);
  }
}

function validateCanonicalUrl(value, expected) {
  assertString(value, 'canonical_url');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('canonical_url must be a valid HTTP(S) URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('canonical_url must be a valid HTTP(S) URL.');
  }
  if (expected && value !== expected) {
    throw new Error('canonical_url does not match the authoritative posting URL.');
  }
}

function validateRecordArray(value, label, keys, validator, max) {
  assertArray(value, label, { max });
  value.forEach((item, index) => {
    const itemLabel = `${label}[${index}]`;
    assertExactKeys(item, keys, itemLabel);
    validator(item, itemLabel);
  });
}

function validateDocument(value) {
  assertExactKeys(value, DOCUMENT_KEYS, 'document');
  if (!PAGE_FORMATS.has(value.page_format)) {
    throw new Error('document.page_format must be letter or a4.');
  }
  assertExactKeys(value.sections, SECTION_KEYS, 'document.sections');
  for (const key of SECTION_KEYS) {
    assertString(value.sections[key], `document.sections.${key}`, { max: 100 });
  }
  assertString(value.summary, 'document.summary', { max: 2_000 });
  assertStringArray(value.competencies, 'document.competencies', { min: 6, max: 8 });

  validateRecordArray(value.experience, 'document.experience',
    ['company', 'role', 'location', 'dates', 'bullets'], (item, label) => {
      assertString(item.company, `${label}.company`, { max: 200 });
      assertString(item.role, `${label}.role`, { max: 200 });
      assertNullableString(item.location, `${label}.location`, 200);
      assertString(item.dates, `${label}.dates`, { max: 200 });
      assertStringArray(item.bullets, `${label}.bullets`, { min: 1, max: 8 });
    }, 12);

  validateRecordArray(value.projects, 'document.projects',
    ['name', 'url', 'badge', 'tech', 'description'], (item, label) => {
      assertString(item.name, `${label}.name`, { max: 200 });
      assertNullableString(item.url, `${label}.url`, 2_000);
      assertNullableString(item.badge, `${label}.badge`, 100);
      assertNullableString(item.tech, `${label}.tech`, 500);
      assertString(item.description, `${label}.description`, { max: 1_500 });
    }, 6);

  validateRecordArray(value.education, 'document.education',
    ['title', 'org', 'year', 'description'], (item, label) => {
      assertString(item.title, `${label}.title`, { max: 300 });
      assertString(item.org, `${label}.org`, { max: 300 });
      assertString(item.year, `${label}.year`, { max: 100 });
      assertNullableString(item.description, `${label}.description`, 1_000);
    }, 8);

  validateRecordArray(value.certifications, 'document.certifications',
    ['title', 'org', 'year'], (item, label) => {
      assertString(item.title, `${label}.title`, { max: 300 });
      assertNullableString(item.org, `${label}.org`, 300);
      assertNullableString(item.year, `${label}.year`, 100);
    }, 12);

  validateRecordArray(value.awards, 'document.awards',
    ['title', 'org', 'year'], (item, label) => {
      assertString(item.title, `${label}.title`, { max: 300 });
      assertNullableString(item.org, `${label}.org`, 300);
      assertNullableString(item.year, `${label}.year`, 100);
    }, 12);

  validateRecordArray(value.skills, 'document.skills',
    ['category', 'items'], (item, label) => {
      assertString(item.category, `${label}.category`, { max: 100 });
      assertStringArray(item.items, `${label}.items`, { min: 1, max: 30 });
    }, 12);
}

function normalizeReportNumber(value) {
  if (typeof value !== 'string') throw new Error('report_number must be a digit string.');
  const text = value.trim();
  if (!/^\d+$/.test(text)) throw new Error('report_number must contain only digits.');
  return String(Number(text));
}

export function validateStructuredCv(value, expected = {}) {
  if (!isObject(value)) throw new Error('Structured CV must be a JSON object.');
  if (value.schema_version !== STRUCTURED_CV_SCHEMA_VERSION) {
    throw new Error(`schema_version must be ${STRUCTURED_CV_SCHEMA_VERSION}.`);
  }
  if (!['completed', 'failed'].includes(value.status)) {
    throw new Error('status must be completed or failed.');
  }
  validateCanonicalUrl(value.canonical_url, expected.canonicalUrl);
  normalizeReportNumber(value.report_number);
  if (expected.reportNumber !== undefined
      && normalizeReportNumber(value.report_number) !== normalizeReportNumber(expected.reportNumber)) {
    throw new Error('report_number does not match the materialized evaluation.');
  }

  if (value.status === 'failed') {
    assertExactKeys(value, FAILED_KEYS, 'structured CV');
    assertExactKeys(value.error, ['code', 'message'], 'error');
    if (!FAILURE_CODES.has(value.error.code)) {
      throw new Error(`error.code has unsupported value: ${String(value.error.code)}.`);
    }
    assertString(value.error.message, 'error.message');
    return value;
  }

  assertExactKeys(value, COMPLETED_KEYS, 'structured CV');
  assertString(value.company, 'company');
  assertString(value.role, 'role');
  assertExpectedIdentity(value.company, expected.company, 'company');
  assertExpectedIdentity(value.role, expected.role, 'role');
  validateDocument(value.document);
  return value;
}

export function parseStructuredCvOutput(text, expected = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('The provider returned an empty structured CV.');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('The provider must return exactly one JSON object with no prose or Markdown fence.');
  }
  return validateStructuredCv(normalizeProviderNullableStrings(parsed), expected);
}

export function structuredCvOutputInstructions({
  canonicalUrl, company, role, reportNumber, outputLanguage = 'en',
}) {
  return [
    'Return exactly one JSON object and nothing else. Do not wrap it in Markdown.',
    'Do not write files, run shell commands, render HTML/PDF, or describe simulated changes.',
    'Tailor only by selecting, reordering, and honestly rewording facts present in candidateSources. Never invent a metric, employer, title, tool, URL, credential, award, project, date, or contact detail.',
    'Never place a JD-only requirement in competencies or skills unless candidateSources independently support it.',
    outputLanguageInstruction(outputLanguage),
    'Keep the summary to 3-4 concise lines, lead each role with its strongest relevant proof, and select at most 4 relevant projects.',
    'Keep the CV ATS-safe: plain text headings, natural keyword use, no keyword stuffing, and no hidden or decorative content.',
    'If the evidence cannot support a truthful tailored CV, return status "failed" instead of guessing.',
    `Set schema_version to ${STRUCTURED_CV_SCHEMA_VERSION}.`,
    `Set canonical_url exactly to ${JSON.stringify(canonicalUrl)}.`,
    `Set company exactly to ${JSON.stringify(company)}, role exactly to ${JSON.stringify(role)}, and report_number exactly to ${JSON.stringify(String(reportNumber))}.`,
    'For status "completed", use exactly: schema_version, status, canonical_url, company, role, report_number, document.',
    `document must use exactly: ${DOCUMENT_KEYS.join(', ')}. Do not include candidate/contact fields; Node reads those from config/profile.yml.`,
    `document.sections must use exactly: ${SECTION_KEYS.join(', ')}. Every title must be plain text.`,
    'document.page_format is letter for US/Canada roles and a4 otherwise.',
    'document.competencies must contain 6-8 truthful keyword phrases.',
    'For every nullable field, use null when evidence is absent; never use an empty or whitespace-only string.',
    'Every experience item uses exactly company, role, location, dates, bullets; location is string or null and bullets contains 1-8 strings.',
    'Every project uses exactly name, url, badge, tech, description; url, badge, and tech are string or null.',
    'Every education item uses exactly title, org, year, description; description is string or null.',
    'Every certification and award uses exactly title, org, year; org and year are string or null.',
    'Every skills item uses exactly category and items; items is a non-empty array of truthful skill strings.',
    `For status "failed", use exactly: schema_version, status, canonical_url, report_number, error; error.code is one of ${[...FAILURE_CODES].join(', ')} and error.message is non-empty.`,
  ].join('\n');
}
