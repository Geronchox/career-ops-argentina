import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  changedEvaluationArtifacts,
  inspectEvaluationPostconditions,
  parsePdfIndexEntry,
  snapshotEvaluationState,
  trackerHasCanonicalUrlRow,
  trackerHasUrlColumn,
  verifyRequiredPdf,
} from '../lib/evaluation-postconditions.mjs';

const pendingRow = '- [ ] local:jds/sezzle.md | Sezzle | Mobile Engineer | Argentina';

function evaluationStates({ score = '2.8', pdf = '❌', response = 'Completed' } = {}) {
  const url = 'https://www.linkedin.com/jobs/view/4082663064';
  const entry = {
    reference: 'local:jds/sezzle.md',
    raw: pendingRow,
    company: 'Sezzle',
    title: 'Mobile Engineer',
  };
  const before = {
    pipeline: ['## Pending', pendingRow, '## Processed'].join('\n'),
    profile: 'auto_pdf_score_threshold: 3.0',
    pdfIndex: null,
    trackers: { 'data/applications.md': null, 'applications.md': null },
    reports: {},
  };
  const after = {
    ...before,
    pipeline: [
      '## Pending',
      '',
      '## Processed',
      `- [x] #001 | ${url} | Sezzle | Mobile Engineer | ${score}/5 | PDF ${pdf}`,
    ].join('\n'),
    trackers: {
      'data/applications.md': `| # | URL | Company |\n| 1 | ${url} | Sezzle |`,
      'applications.md': null,
    },
    reports: {
      'reports/001-sezzle-2026-09-08.md': `# Report\n\n**URL:** ${url}`,
    },
  };
  return { entry, before, after, response, captureEvidence: { sourceUrl: url } };
}

test('postconditions require real pipeline, report, and tracker mutations', () => {
  const state = evaluationStates();
  const result = inspectEvaluationPostconditions(state);
  assert.equal(result.ok, true);
  assert.equal(result.canonicalUrl, state.captureEvidence.sourceUrl);
  assert.equal(result.reportNumber, '001');
  assert.equal(result.trackerPath, 'data/applications.md');
  assert.deepEqual(result.changedPaths, [
    'data/applications.md',
    'data/pipeline.md',
    'reports/001-sezzle-2026-09-08.md',
  ]);
});

test('detects the URL header independently of row contents', () => {
  assert.equal(trackerHasUrlColumn(
    '| # | Notes | URL |\n|---|---|---|\n| 1 | pending | |',
  ), true);
  assert.equal(trackerHasUrlColumn(
    '| # | Notes |\n|---|---|\n| 1 | source https://jobs.test/1 |',
  ), false);
});

test('tracker verification requires the canonical URL column', () => {
  const url = 'https://jobs.test/1';
  assert.equal(trackerHasCanonicalUrlRow(
    `| # | Notes | URL |\n|---|---|---|\n| 1 | ok | ${url} |`,
    url,
  ), true);
  assert.equal(trackerHasCanonicalUrlRow(
    `| # | Notes | URL |\n|---|---|---|\n| 1 | source ${url} | missing |`,
    url,
  ), false);
  assert.equal(trackerHasCanonicalUrlRow(
    `| # | Notes |\n|---|---|\n| 1 | source ${url} |`,
    url,
  ), false);
});

test('postconditions reject simulated output and a selected row left pending', () => {
  const state = evaluationStates({ response: 'Artifacts simulated in a read-only environment.' });
  state.after.pipeline = state.after.pipeline.replace(
    '## Pending\n',
    `## Pending\n${state.entry.raw}\n`,
  );
  const result = inspectEvaluationPostconditions(state);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => /simulated/.test(error)));
  assert.ok(result.errors.some(error => /still in Pending/.test(error)));
});

test('postconditions enforce the configured PDF score threshold', () => {
  const result = inspectEvaluationPostconditions(evaluationStates({ score: '4.2', pdf: '❌' }));
  assert.equal(result.ok, false);
  assert.equal(result.requiresPdf, true);
  assert.ok(result.errors.some(error => /requires a PDF/.test(error)));
});

test('parses PDF index rows by normalized report number', () => {
  const index = '# report\tpdf\thtml\n1\toutput/cv.pdf\toutput/cv.html\ta4\t2026-09-08';
  assert.deepEqual(parsePdfIndexEntry(index, '001'), {
    report: '1',
    pdf: 'output/cv.pdf',
    html: 'output/cv.html',
  });
});

test('required PDF verification checks signature, index mutation, and fact gate', () => {
  const root = mkdtempSync(join(tmpdir(), 'evaluate-pdf-'));
  try {
    mkdirSync(join(root, 'output'));
    writeFileSync(join(root, 'output', 'cv.html'), '<html>Grounded CV</html>');
    writeFileSync(join(root, 'output', 'cv.pdf'), Buffer.from('%PDF-1.7\nreal pdf'));
    const before = { pdfIndex: null };
    const after = {
      pdfIndex: '001\toutput/cv.pdf\toutput/cv.html\ta4\t2026-09-08',
    };
    let verifiedPath = null;
    const result = verifyRequiredPdf({
      projectRoot: root,
      reportNumber: '001',
      before,
      after,
      factGateRunner: path => {
        verifiedPath = path;
        return { status: 0 };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(verifiedPath, join(root, 'output', 'cv.html'));

    writeFileSync(join(root, 'output', 'cv.pdf'), 'not a pdf');
    const invalid = verifyRequiredPdf({
      projectRoot: root,
      reportNumber: '001',
      before,
      after,
      factGateRunner: () => ({ status: 1 }),
    });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.errors.some(error => /not a real PDF/.test(error)));
    assert.ok(invalid.errors.some(error => /did not pass/.test(error)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot records only canonical evaluation artifacts', () => {
  const root = mkdtempSync(join(tmpdir(), 'evaluate-snapshot-'));
  try {
    mkdirSync(join(root, 'data'), { recursive: true });
    mkdirSync(join(root, 'reports'));
    writeFileSync(join(root, 'data', 'pipeline.md'), '## Pending');
    writeFileSync(join(root, 'data', 'applications.md'), '| tracker |');
    writeFileSync(join(root, 'reports', '001-test.md'), '# report');
    writeFileSync(join(root, 'reports', 'ignore.txt'), 'ignore');
    const state = snapshotEvaluationState(root);
    assert.equal(state.pipeline, '## Pending');
    assert.equal(state.trackers['data/applications.md'], '| tracker |');
    assert.deepEqual(state.reports, { 'reports/001-test.md': '# report' });
    assert.deepEqual(changedEvaluationArtifacts(state, state), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
