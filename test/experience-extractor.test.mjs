import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractExperienceFacts,
} from '../lib/experience-extractor.mjs';

test('extracts a numeric 3+ required floor', () => {
  assert.deepEqual(
    extractExperienceFacts(
      'Requirements:\n3+ years of professional software development experience.'
    ),
    {
      requiredYears: 3,
      requiredMaximum: null,
      evidence:
        '3+ years of professional software development experience',
    }
  );
});

test('extracts minimum required experience', () => {
  assert.deepEqual(
    extractExperienceFacts(
      'A minimum of 4 years of hands-on ABAP experience is required.'
    )?.requiredYears,
    4
  );
});

test('extracts a required Spanish floor', () => {
  assert.equal(
    extractExperienceFacts(
      'Requisitos:\nComo mínimo 3 años de experiencia desarrollando aplicaciones.'
    )?.requiredYears,
    3
  );
});

test('supports written year numbers', () => {
  assert.equal(
    extractExperienceFacts(
      'You must have at least three years of relevant engineering experience.'
    )?.requiredYears,
    3
  );
});

test('normalizes required ranges and their lower bounds', () => {
  assert.deepEqual(
    extractExperienceFacts(
      'Required qualifications: 3-5 years of backend development experience.'
    ),
    {
      requiredYears: 3,
      requiredMaximum: 5,
      evidence:
        '3-5 years of backend development experience',
    }
  );

  assert.deepEqual(
    extractExperienceFacts(
      'Required qualifications: 2-3 years of backend development experience.'
    ),
    {
      requiredYears: 2,
      requiredMaximum: 3,
      evidence:
        '2-3 years of backend development experience',
    }
  );

  assert.deepEqual(
    extractExperienceFacts(
      'What We Are Looking For: 1–3 years of hands-on experience developing on Shopify.'
    ),
    {
      requiredYears: 1,
      requiredMaximum: 3,
      evidence:
        '1–3 years of hands-on experience',
    }
  );
});

test('does not treat preferred experience as required', () => {
  assert.equal(
    extractExperienceFacts(
      'Preferred qualifications:\n5+ years of React experience.'
    ),
    null
  );

  assert.equal(
    extractExperienceFacts(
      'Three years of Python experience would be a plus.'
    ),
    null
  );
});

test('does not confuse counts or education with experience', () => {
  assert.equal(
    extractExperienceFacts(
      'Experience with 3 technologies: React, TypeScript and Node.js.'
    ),
    null
  );

  assert.equal(
    extractExperienceFacts(
      'A 3-year university degree in computer science is required.'
    ),
    null
  );
});

test('keeps ambiguous plain experience statements for the model', () => {
  assert.equal(
    extractExperienceFacts(
      'The team has 4 years of combined industry experience.'
    ),
    null
  );

  assert.equal(
    extractExperienceFacts(
      'No prior professional experience is required.'
    ),
    null
  );
});

test('returns the highest unequivocal required floor', () => {
  assert.equal(
    extractExperienceFacts(
      'Requirements:\n3+ years of software development experience.\nAt least 5 years of platform engineering experience.'
    )?.requiredYears,
    5
  );
});

test('supports experience-first and apostrophe phrasing', () => {
  assert.equal(
    extractExperienceFacts(
      "Experience required: 3+ years."
    )?.requiredYears,
    3
  );

  assert.equal(
    extractExperienceFacts(
      "Requirements:\n4+ years' professional development experience."
    )?.requiredYears,
    4
  );
});

test('supports Spanish feminine minimum phrasing', () => {
  assert.equal(
    extractExperienceFacts(
      'Experiencia mínima: 3 años.'
    )?.requiredYears,
    3
  );
});

test('detects quantified years without the word experience', () => {
  assert.equal(
    extractExperienceFacts(
      'Required Qualifications. At least 4 years in developing SAP ABAP applications.'
    )?.requiredYears,
    4
  );
});

test('handles required and preferred text glued into one line', () => {
  assert.equal(
    extractExperienceFacts(
      'Buscamos candidatos que posean más de 3 años de experiencia.Conocimientos y experiencia preferidos: Inglés.'
    )?.requiredYears,
    3
  );
});

test('handles LinkedIn headings glued to minimum', () => {
  assert.equal(
    extractExperienceFacts(
      'Skills deseablesCloud.RequisitosMínimo 5 años de experiencia en habilidades relacionadas.'
    )?.requiredYears,
    5
  );
});

test('does not interpret company age as required experience', () => {
  assert.equal(
    extractExperienceFacts(
      'The company has operated for at least 12 years in Argentina.'
    ),
    null
  );
});

test('does not interpret degree duration as work experience', () => {
  assert.equal(
    extractExperienceFacts(
      'A university degree of at least 4 years is required.'
    ),
    null
  );
});
