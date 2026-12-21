import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractMandatoryCredentialRequirement,
} from '../lib/credential-requirement.mjs';

test('detects mandatory certifications and clearances', () => {
  assert.ok(
    extractMandatoryCredentialRequirement(
      'A valid AWS certification is required for this position.'
    )
  );

  assert.ok(
    extractMandatoryCredentialRequirement(
      'Candidates must possess an active security clearance.'
    )
  );
});

test('detects explicit work authorization requirements', () => {
  assert.ok(
    extractMandatoryCredentialRequirement(
      'Applicants must be legally authorized to work in the United States.'
    )
  );

  assert.ok(
    extractMandatoryCredentialRequirement(
      'We are unable to sponsor employment visas for this position.'
    )
  );
});

test('does not treat English level or travel as a credential', () => {
  assert.equal(
    extractMandatoryCredentialRequirement(
      'English B2 and willingness to travel internationally are required.'
    ),
    null
  );
});

test('does not treat optional or employer-paid certifications as missing', () => {
  assert.equal(
    extractMandatoryCredentialRequirement(
      'We provide paid training and employer-sponsored certifications.'
    ),
    null
  );
});

test('detects a mandatory Spanish professional credential', () => {
  assert.ok(
    extractMandatoryCredentialRequirement(
      'Matrícula profesional vigente obligatoria.'
    )
  );
});

test('does not confuse IAM authorization with work authorization', () => {
  assert.equal(
    extractMandatoryCredentialRequirement(
      'Must Have Skills: Strong understanding of IAM, authentication, authorization and access control.'
    ),
    null
  );
});
