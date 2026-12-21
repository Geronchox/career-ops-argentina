import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

import {
  materializeStructuredEvaluation,
  renderStructuredEvaluationReport,
  replaceStructuredPendingRow,
  stageStructuredEvaluation,
  structuredTrackerAddition,
} from '../lib/structured-evaluation-materializer.mjs';

const URL = 'https://jobs.example.com/123';

function payload(score = 2.9) {
  return {
    schema_version: 1,
    status: 'completed',
    canonical_url: URL,
    company: 'Acme',
    role: 'Frontend Developer',
    evaluation: {
      score,
      legitimacy_tier: 'High Confidence',
      archetype: 'Frontend',
      final_decision: 'Apply',
      hard_stops: [],
      soft_gaps: ['One gap'],
      top_strengths: ['One strength'],
      risk_level: 'Low',
      confidence: 'High',
      next_action: 'Review before applying.',
      work_auth: 'unstated',
      discard_reasons: [],
      via: null,
      company_confidential: false,
      advertised_comp: null,
      reports_to: null,
      risk_summary: {
        legitimacy: 'high_confidence',
        classification: 'clear',
        culture: 'not_evaluated',
        interview_redflags: 'not_evaluated',
        ai_infra: 'not_evaluated',
        ai_screening_disclosure: 'no_match',
      },
    },
    sections: {
      role_summary: 'Role summary.',
      cv_match: 'CV match.',
      level_strategy: 'Level strategy.',
      compensation_demand: 'Compensation.',
      personalization_plan: 'Personalization.',
      interview_plan: 'Interview plan.',
      posting_legitimacy: 'Legitimacy.',
      risk_summary: 'Risk summary.',
      extracted_keywords: ['React', 'TypeScript', 'JavaScript', 'CSS', 'Git'],
    },
  };
}

test('renders the canonical report, Machine Summary, sections, and tracker URL', () => {
  const report = renderStructuredEvaluationReport(payload(), {
    date: '2026-09-08', provider: 'gemini', model: null, pdfThreshold: 3, requiresPdf: false,
  });
  assert.match(report, /\*\*URL:\*\* https:\/\/jobs\.example\.com\/123/);
  assert.match(report, /## Machine Summary\n\n```yaml/);
  assert.match(report, /work_auth: "unstated"/);
  assert.match(report, /## A\) Role Summary[\s\S]*## G\) Posting Legitimacy/);
  assert.match(report, /## Extracted Keywords\n\n- React/);

  const addition = structuredTrackerAddition(payload(), {
    reportNumber: '002', date: '2026-09-08', reportPath: 'reports/002-acme-2026-09-08.md',
  });
  assert.equal(addition.split('\t').length, 10);
  assert.match(addition, /\thttps:\/\/jobs\.example\.com\/123\n$/);
});

test('replaces exactly one selected row only inside Pending', () => {
  const raw = '- [ ] local:jds/acme.md | Acme | Frontend Developer';
  const pipeline = `## Pending\n${raw}\n\n## Processed\n${raw}`;
  const changed = replaceStructuredPendingRow(pipeline, { raw }, '- [x] #002 | done');
  assert.equal(changed, `## Pending\n\n## Processed\n- [x] #002 | done\n${raw}`);
  assert.throws(() => replaceStructuredPendingRow('## Pending\n', { raw }, 'x'), /found 0/);
});

test('materializes and closes a below-threshold evaluation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-structured-'));
  mkdirSync(join(root, 'data'), { recursive: true });
  const raw = '- [ ] local:jds/acme.md | Acme | Frontend Developer';
  writeFileSync(join(root, 'data', 'pipeline.md'), `## Pending\n${raw}\n\n## Processed\n`, 'utf-8');
  let merged = 0;
  let released = 0;
  const result = await materializeStructuredEvaluation({
    payload: payload(2.9), entry: { raw, company: 'Acme', title: 'Frontend Developer' },
    projectRoot: root, pdfThreshold: 3, provider: 'gemini', now: new Date('2026-09-08T00:00:00Z'),
    dependencies: {
      reserveModule: {
        reserveReportNumbers: async () => [2],
        formatReportNumber: () => '002',
        releaseReportNumbers: async () => { released++; },
      },
      mergeTracker: () => { merged++; },
    },
  });
  assert.equal(result.requiresPdf, false);
  assert.equal(merged, 1);
  assert.equal(released, 1);
  assert.match(readFileSync(join(root, result.reportPath), 'utf-8'), /# Evaluation: Acme/);
  assert.match(readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8'), /- \[x\] #002/);
});

test('materializes phase 1 but keeps a PDF-eligible row pending', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-structured-'));
  mkdirSync(join(root, 'data'), { recursive: true });
  const raw = '- [ ] local:jds/acme.md | Acme | Frontend Developer';
  const original = `## Pending\n${raw}\n\n## Processed\n`;
  writeFileSync(join(root, 'data', 'pipeline.md'), original, 'utf-8');
  const result = await materializeStructuredEvaluation({
    payload: payload(4.1), entry: { raw, company: 'Acme', title: 'Frontend Developer' },
    projectRoot: root, pdfThreshold: 3, provider: 'gemini',
    dependencies: {
      reserveModule: {
        reserveReportNumbers: async () => [3],
        formatReportNumber: () => '003',
        releaseReportNumbers: async () => {},
      },
      mergeTracker: () => {},
    },
  });
  assert.equal(result.requiresPdf, true);
  assert.equal(result.processedLine, null);
  assert.equal(readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8'), original);
  assert.match(readFileSync(join(root, result.reportPath), 'utf-8'), /structured phase 2 required/);
});

test('staging evaluation writes only private artifacts and does not reserve or merge', () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-structured-stage-'));
  const stagingDir = join(root, 'data', '.structured-runs', 'fixture', 'staging');
  const result = stageStructuredEvaluation({
    payload: payload(4.1),
    entry: { company: 'Acme', title: 'Frontend Developer' },
    reportNumber: '900101',
    date: '2099-01-01',
    provider: 'codex',
    model: 'fixture-model',
    stagingDir,
  });
  assert.equal(result.requiresPdf, true);
  assert.match(readFileSync(result.reportStagePath, 'utf-8'), /# Evaluation: Acme/);
  assert.equal(readFileSync(result.additionStagePath, 'utf-8').includes(URL), true);
  assert.equal(existsSync(join(root, 'reports')), false);
  assert.equal(existsSync(join(root, 'batch', 'tracker-additions')), false);
});
