import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STRUCTURED_CV_TRANSPORT_SCHEMA,
  normalizeStructuredCvTransport,
  parseStructuredCvOutput,
  structuredCvOutputInstructions,
  validateStructuredCv,
} from '../lib/structured-cv.mjs';

const EXPECTED = {
  canonicalUrl: 'https://jobs.example.com/123',
  company: 'Acme',
  role: 'Frontend Developer',
  reportNumber: '007',
};

function payload() {
  return {
    schema_version: 1,
    status: 'completed',
    canonical_url: EXPECTED.canonicalUrl,
    company: EXPECTED.company,
    role: EXPECTED.role,
    report_number: '007',
    document: {
      page_format: 'letter',
      sections: {
        summary: 'Professional Summary',
        competencies: 'Core Competencies',
        experience: 'Work Experience',
        projects: 'Projects',
        education: 'Education',
        certifications: 'Certifications',
        awards: 'Awards & Honors',
        skills: 'Skills',
      },
      summary: 'Frontend engineer focused on accessible product experiences.',
      competencies: ['React', 'TypeScript', 'Accessibility', 'Testing', 'APIs', 'Performance'],
      experience: [{
        company: 'Example Corp', role: 'Engineer', location: 'Remote', dates: '2024 - Present',
        bullets: ['Built accessible interfaces backed by documented APIs.'],
      }],
      projects: [{
        name: 'Portfolio', url: 'https://candidate.example.com', badge: null,
        tech: 'React', description: 'A documented candidate project.',
      }],
      education: [{ title: 'Computer Science', org: 'Example University', year: '2024', description: null }],
      certifications: [],
      awards: [],
      skills: [{ category: 'Languages', items: ['TypeScript', 'JavaScript'] }],
    },
  };
}

function assertTransportSubset(schema) {
  assert.equal('$ref' in schema, false);
  for (const keyword of [
    'oneOf', 'anyOf', 'allOf', 'not', 'if', 'then', 'else', 'patternProperties', 'default',
    'minLength', 'maxLength', 'pattern', 'format', 'minimum', 'maximum', 'multipleOf',
    'minItems', 'maxItems', 'uniqueItems',
  ]) {
    assert.equal(keyword in schema, false, `unsupported schema keyword: ${keyword}`);
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('object')) {
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
    Object.values(schema.properties).forEach(assertTransportSubset);
  }
  if (schema.items) assertTransportSubset(schema.items);
}

test('accepts one complete identity-bound structured CV', () => {
  assert.equal(validateStructuredCv(payload(), EXPECTED).status, 'completed');
  assert.deepEqual(parseStructuredCvOutput(JSON.stringify(payload()), EXPECTED), payload());
});

test('normalizes blank provider strings only at known nullable fields', () => {
  const value = payload();
  value.document.experience[0].location = '   ';
  value.document.projects[0].url = '';
  value.document.projects[0].badge = ' ';
  value.document.projects[0].tech = '\t';
  value.document.education[0].description = '';
  value.document.certifications = [{ title: 'Cloud', org: ' ', year: '' }];
  value.document.awards = [{ title: 'Hackathon', org: '', year: '\n' }];

  assert.throws(
    () => validateStructuredCv(value, EXPECTED),
    /document\.experience\[0\]\.location must be a non-empty string or null/,
  );

  const parsed = parseStructuredCvOutput(JSON.stringify(value), EXPECTED);
  assert.equal(parsed.document.experience[0].location, null);
  assert.equal(parsed.document.projects[0].url, null);
  assert.equal(parsed.document.projects[0].badge, null);
  assert.equal(parsed.document.projects[0].tech, null);
  assert.equal(parsed.document.education[0].description, null);
  assert.deepEqual(parsed.document.certifications[0], { title: 'Cloud', org: null, year: null });
  assert.deepEqual(parsed.document.awards[0], { title: 'Hackathon', org: null, year: null });

  const invalid = payload();
  invalid.document.projects[0].url = 42;
  assert.throws(
    () => parseStructuredCvOutput(JSON.stringify(invalid), EXPECTED),
    /document\.projects\[0\]\.url must be a non-empty string or null/,
  );
});

test('rejects prose, schema drift, wrong identity, and an invalid document', () => {
  assert.throws(() => parseStructuredCvOutput(`\`\`\`json\n${JSON.stringify(payload())}\n\`\`\``, EXPECTED), /exactly one JSON object/);
  assert.throws(() => validateStructuredCv({ ...payload(), candidate: {} }, EXPECTED), /unexpected: candidate/);
  assert.throws(() => validateStructuredCv({ ...payload(), company: 'Other' }, EXPECTED), /company does not match/);
  assert.throws(() => validateStructuredCv({ ...payload(), report_number: 7 }, EXPECTED), /digit string/);
  assert.throws(() => validateStructuredCv({ ...payload(), report_number: 7 }), /digit string/);
  assert.throws(() => validateStructuredCv({
    ...payload(), document: { ...payload().document, page_format: 'legal' },
  }, EXPECTED), /letter or a4/);
  assert.throws(() => validateStructuredCv({
    ...payload(), document: { ...payload().document, competencies: ['React'] },
  }, EXPECTED), /between 6 and 8/);
});

test('accepts an explicit failure without document content', () => {
  const failed = {
    schema_version: 1,
    status: 'failed',
    canonical_url: EXPECTED.canonicalUrl,
    report_number: '007',
    error: { code: 'insufficient_evidence', message: 'Candidate facts are insufficient.' },
  };
  assert.equal(validateStructuredCv(failed, EXPECTED).status, 'failed');
});

test('transport schema avoids root composition and rejects contradictory branches', () => {
  assert.equal(STRUCTURED_CV_TRANSPORT_SCHEMA.type, 'object');
  assert.equal(STRUCTURED_CV_TRANSPORT_SCHEMA.additionalProperties, false);
  assert.equal('oneOf' in STRUCTURED_CV_TRANSPORT_SCHEMA, false);
  assert.equal('anyOf' in STRUCTURED_CV_TRANSPORT_SCHEMA, false);
  assertTransportSubset(STRUCTURED_CV_TRANSPORT_SCHEMA);
  assert.deepEqual(
    Object.keys(STRUCTURED_CV_TRANSPORT_SCHEMA.properties).sort(),
    [...STRUCTURED_CV_TRANSPORT_SCHEMA.required].sort(),
  );

  const completedTransport = { ...payload(), error: null };
  assert.deepEqual(normalizeStructuredCvTransport(completedTransport), payload());
  assert.equal(validateStructuredCv(normalizeStructuredCvTransport(completedTransport), EXPECTED).status, 'completed');

  const failedTransport = {
    schema_version: 1,
    status: 'failed',
    canonical_url: EXPECTED.canonicalUrl,
    company: null,
    role: null,
    report_number: '007',
    document: null,
    error: { code: 'tailoring_unavailable', message: 'No grounded draft.' },
  };
  assert.equal(validateStructuredCv(normalizeStructuredCvTransport(failedTransport), EXPECTED).status, 'failed');
  assert.throws(
    () => normalizeStructuredCvTransport({ ...completedTransport, error: failedTransport.error }),
    /contradictory inactive fields/,
  );
  assert.throws(
    () => normalizeStructuredCvTransport({ ...failedTransport, document: payload().document }),
    /contradictory inactive fields/,
  );
});

test('output instructions keep all writes local and forbid unsupported claims', () => {
  const instructions = structuredCvOutputInstructions({ ...EXPECTED, outputLanguage: 'es' });
  assert.match(instructions, /exactly one JSON object/);
  assert.match(instructions, /Do not write files/);
  assert.match(instructions, /Never invent a metric/);
  assert.match(instructions, /candidateSources independently support/);
  assert.match(instructions, /Write all human-facing output in Spanish \(es\)/);
  assert.doesNotMatch(instructions, /output in auto/i);
  assert.match(instructions, /ATS-safe/);
  assert.match(instructions, /never use an empty or whitespace-only string/);
  assert.match(instructions, /"007"/);
});
