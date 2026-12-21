import test from 'node:test';
import assert from 'node:assert/strict';

import { extractLinkedInJobMetadata } from '../lib/linkedin-job-metadata.mjs';

test('detects a closed hybrid LinkedIn posting in Spanish', () => {
  assert.deepEqual(
    extractLinkedInJobMetadata({
      headerText: 'Python Developer\nCórdoba, Córdoba, Argentina\nHíbrido\nYa no se aceptan solicitudes',
    }),
    {
      applicationStatus: 'closed',
      workplaceType: 'hybrid',
      evidence: {
        applicationStatus: 'explicit_closed_text',
        workplaceType: 'explicit_label',
      },
    }
  );
});

test('detects an open remote LinkedIn posting in Spanish', () => {
  assert.deepEqual(
    extractLinkedInJobMetadata({
      labels: ['En remoto', 'Solicitud sencilla', 'Guardar'],
    }),
    {
      applicationStatus: 'open',
      workplaceType: 'remote',
      evidence: {
        applicationStatus: 'apply_control',
        workplaceType: 'explicit_label',
      },
    }
  );
});

test('closed status wins over an apply label', () => {
  assert.equal(
    extractLinkedInJobMetadata({
      labels: ['Easy Apply', 'No longer accepting applications'],
    }).applicationStatus,
    'closed'
  );
});

test('does not infer workplace type from prose', () => {
  assert.equal(
    extractLinkedInJobMetadata({
      pageText: 'You will collaborate with remote international teams.',
    }).workplaceType,
    'unknown'
  );
});

test('reads remote workplace type from schema.org JobPosting', () => {
  const metadata = extractLinkedInJobMetadata({
    jobPosting: {
      jobLocationType: 'TELECOMMUTE',
    },
    hasApplyControl: true,
  });

  assert.equal(metadata.workplaceType, 'remote');
  assert.equal(
    metadata.evidence.workplaceType,
    'structured_job_location_type'
  );
});

test('treats an expired structured posting as closed', () => {
  const metadata = extractLinkedInJobMetadata({
    jobPosting: {
      validThrough: '2026-08-31T23:59:59Z',
    },
    hasApplyControl: true,
    now: new Date('2026-09-05T00:00:00Z'),
  });

  assert.equal(metadata.applicationStatus, 'closed');
  assert.equal(
    metadata.evidence.applicationStatus,
    'expired_valid_through'
  );
});

test('treats a structured posting without an apply control as closed', () => {
  const metadata = extractLinkedInJobMetadata({
    jobPosting: {
      validThrough: '2026-09-30T23:59:59Z',
    },
    hasApplyControl: false,
    now: new Date('2026-09-05T00:00:00Z'),
  });

  assert.equal(metadata.applicationStatus, 'closed');
  assert.equal(
    metadata.evidence.applicationStatus,
    'structured_posting_without_apply'
  );
});

test('keeps status unknown when neither structured data nor UI proves it', () => {
  assert.equal(
    extractLinkedInJobMetadata({
      hasApplyControl: false,
    }).applicationStatus,
    'unknown'
  );
});

test('treats hydrated job content without an apply control as closed', () => {
  const metadata = extractLinkedInJobMetadata({
    hasJobContent: true,
    hasApplyControl: false,
  });

  assert.equal(metadata.applicationStatus, 'closed');
  assert.equal(
    metadata.evidence.applicationStatus,
    'job_content_without_apply'
  );
});

test('an apply control keeps a hydrated job page open', () => {
  assert.equal(
    extractLinkedInJobMetadata({
      hasJobContent: true,
      hasApplyControl: true,
    }).applicationStatus,
    'open'
  );
});
