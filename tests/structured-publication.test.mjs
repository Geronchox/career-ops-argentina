import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { structuredHash } from '../lib/structured-checkpoint.mjs';
import { upsertPdfIndex } from '../lib/pdf-index-writer.mjs';
import {
  finalizeStructuredPipeline,
  publishStagedFile,
  publishStructuredEvaluation,
  reconcilePipelineText,
} from '../lib/structured-publication.mjs';

function fixture() {
  return mkdtempSync(join(tmpdir(), 'career-ops-publication-'));
}

test('staged publication is idempotent and rejects incompatible targets', () => {
  const root = fixture();
  try {
    const stage = join(root, 'private', 'report.md');
    const target = join(root, 'reports', '900010-report.md');
    mkdirSync(join(root, 'private'), { recursive: true });
    writeFileSync(stage, 'validated report\n');
    const expectedHash = structuredHash(readFileSync(stage));
    assert.equal(publishStagedFile(stage, target, {}, expectedHash).reused, false);
    assert.equal(publishStagedFile(stage, target, {}, expectedHash).reused, true);
    writeFileSync(target, 'conflicting report\n');
    assert.throws(
      () => publishStagedFile(stage, target, {}, expectedHash),
      error => error.code === 'publication_conflict',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('staged publication rejects tampering against the checkpoint hash before rename', () => {
  const root = fixture();
  try {
    const stage = join(root, 'private', 'artifact.pdf');
    const target = join(root, 'output', 'artifact.pdf');
    mkdirSync(join(root, 'private'), { recursive: true });
    writeFileSync(stage, 'validated bytes');
    const expectedHash = structuredHash(readFileSync(stage));
    writeFileSync(stage, 'changed after checkpoint');
    assert.throws(
      () => publishStagedFile(stage, target, {}, expectedHash),
      error => error.code === 'publication_conflict',
    );
    assert.equal(existsSync(target), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resume after tracker merge does not require or re-merge the consumed TSV', async () => {
  const root = fixture();
  try {
    const reportRelative = 'reports/900011-example-2099-01-01.md';
    const reportPath = join(root, reportRelative);
    const trackerPath = join(root, 'data', 'applications.md');
    const privateStage = join(root, 'data', '.structured-runs', 'fixture', 'staging');
    mkdirSync(join(root, 'reports'), { recursive: true });
    mkdirSync(join(root, 'data'), { recursive: true });
    writeFileSync(reportPath, 'validated report\n');
    writeFileSync(trackerPath, [
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes | URL |',
      '|---|---|---|---|---|---|---|---|---|---|',
      '| 900011 | 2099-01-01 | Example | Engineer | 4.1/5 | Evaluated | ❌ | [900011](../reports/900011-example-2099-01-01.md) | review | https://jobs.invalid/900011 |',
    ].join('\n'));
    let merges = 0;
    const result = await publishStructuredEvaluation({
      projectRoot: root,
      identity: { canonicalUrl: 'https://jobs.invalid/900011' },
      staged: {
        reportRelative,
        reportNumber: '900011',
        reportStagePath: join(privateStage, 'missing-report-stage'),
        reportHash: structuredHash(readFileSync(reportPath)),
        additionFilename: '900011-example.tsv',
        additionStagePath: join(privateStage, 'missing-addition-stage'),
        additionHash: structuredHash('consumed addition\n'),
      },
      dependencies: {
        trackerPath,
        runScript: () => { merges += 1; },
      },
    });
    assert.equal(result.reusedTracker, true);
    assert.equal(merges, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cut after closing Pending resumes as a no-op without duplicate Processed rows', async () => {
  const root = fixture();
  try {
    const pipelinePath = join(root, 'data', 'pipeline.md');
    mkdirSync(join(root, 'data'), { recursive: true });
    const raw = '- [ ] https://jobs.invalid/900012 | Example | Engineer';
    const processedLine = '- [x] #900012 | https://jobs.invalid/900012 | Example | Engineer | 4.1/5 | PDF ❌';
    writeFileSync(pipelinePath, `## Pending\n${raw}\n\n## Processed\n`);
    const options = {
      pipelinePath,
      entry: { raw },
      processedLine,
      identity: { canonicalUrl: 'https://jobs.invalid/900012' },
      reportNumber: '900012',
    };
    assert.deepEqual(await finalizeStructuredPipeline(options), { changed: true });
    // Simulates a process dying here, before checkpoint.status = completed.
    assert.deepEqual(await finalizeStructuredPipeline(options), { changed: false });
    const final = readFileSync(pipelinePath, 'utf-8');
    assert.equal(final.split(processedLine).length - 1, 1);
    assert.equal(final.includes(raw), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent pipeline read-modify-write operations preserve both entries', async () => {
  const root = fixture();
  try {
    const pipelinePath = join(root, 'data', 'pipeline.md');
    mkdirSync(join(root, 'data'), { recursive: true });
    const first = '- [ ] https://jobs.invalid/900013 | First | Engineer';
    const second = '- [ ] https://jobs.invalid/900014 | Second | Engineer';
    writeFileSync(pipelinePath, `## Pending\n${first}\n${second}\n\n## Processed\n`);
    await Promise.all([
      finalizeStructuredPipeline({
        pipelinePath, entry: { raw: first },
        processedLine: '- [x] #900013 | https://jobs.invalid/900013 | First | Engineer | 4/5 | PDF ❌',
        identity: { canonicalUrl: 'https://jobs.invalid/900013' }, reportNumber: '900013',
      }),
      finalizeStructuredPipeline({
        pipelinePath, entry: { raw: second },
        processedLine: '- [x] #900014 | https://jobs.invalid/900014 | Second | Engineer | 4/5 | PDF ❌',
        identity: { canonicalUrl: 'https://jobs.invalid/900014' }, reportNumber: '900014',
      }),
    ]);
    const final = readFileSync(pipelinePath, 'utf-8');
    assert.equal((final.match(/^- \[x\] #90001[34]/gm) ?? []).length, 2);
    assert.equal((final.match(/^- \[ \]/gm) ?? []).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent manifest upserts preserve every row and never duplicate reports', async () => {
  const root = fixture();
  try {
    const manifestPath = join(root, 'data', 'pdf-index.tsv');
    const writes = Array.from({ length: 8 }, (_, index) => {
      const reportNumber = String(900020 + index);
      return upsertPdfIndex({
        manifestPath,
        workspaceRoot: root,
        reportNumber,
        pdfPath: join(root, 'output', `${reportNumber}.pdf`),
        htmlPath: join(root, 'output', `${reportNumber}.html`),
        format: 'a4',
        date: '2099-01-01',
      });
    });
    await Promise.all(writes);
    const rows = readFileSync(manifestPath, 'utf-8').split(/\r?\n/)
      .filter(line => line && !line.startsWith('#'));
    assert.equal(rows.length, 8);
    assert.equal(new Set(rows.map(line => line.split('\t')[0])).size, 8);
    assert.equal(existsSync(`${manifestPath}.lock`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('conflicting pipeline publication states fail closed', () => {
  const raw = '- [ ] https://jobs.invalid/900030 | Example | Engineer';
  assert.throws(
    () => reconcilePipelineText(
      `## Pending\n${raw}\n\n## Processed\n- [x] #900030 | https://jobs.invalid/900030 | duplicate`,
      { raw },
      '- [x] #900030 | done',
      { canonicalUrl: 'https://jobs.invalid/900030' },
      '900030',
    ),
    error => error.code === 'publication_conflict',
  );
});
