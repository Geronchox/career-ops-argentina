import {
  mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'fs';
import { execFileSync } from 'child_process';
import { dirname, join, relative } from 'path';
import { randomUUID } from 'crypto';

import { validateStructuredEvaluation } from './structured-evaluation.mjs';

const WORK_AUTH_LABELS = Object.freeze({
  sponsors: '✅ Sponsors',
  not_needed: '➖ Not needed',
  unstated: '⚠️ Unstated',
  no_sponsorship: '⛔ No sponsorship',
});

export function slugifyStructuredCompany(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'unknown';
}

function yamlScalar(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return JSON.stringify(String(value));
}

function yamlArray(key, values) {
  if (values.length === 0) return `${key}: []`;
  return [
    `${key}:`,
    ...values.map(value => `  - ${yamlScalar(value)}`),
  ].join('\n');
}

export function renderMachineSummary(evaluation) {
  const risk = evaluation.risk_summary;
  return [
    `score: ${yamlScalar(evaluation.score)}`,
    `legitimacy_tier: ${yamlScalar(evaluation.legitimacy_tier)}`,
    `archetype: ${yamlScalar(evaluation.archetype)}`,
    `final_decision: ${yamlScalar(evaluation.final_decision)}`,
    yamlArray('hard_stops', evaluation.hard_stops),
    yamlArray('soft_gaps', evaluation.soft_gaps),
    yamlArray('top_strengths', evaluation.top_strengths),
    `risk_level: ${yamlScalar(evaluation.risk_level)}`,
    `confidence: ${yamlScalar(evaluation.confidence)}`,
    `next_action: ${yamlScalar(evaluation.next_action)}`,
    `work_auth: ${yamlScalar(evaluation.work_auth)}`,
    yamlArray('discard_reasons', evaluation.discard_reasons),
    `via: ${yamlScalar(evaluation.via)}`,
    `company_confidential: ${yamlScalar(evaluation.company_confidential)}`,
    `advertised_comp: ${yamlScalar(evaluation.advertised_comp)}`,
    `reports_to: ${yamlScalar(evaluation.reports_to)}`,
    'risk_summary:',
    `  legitimacy: ${yamlScalar(risk.legitimacy)}`,
    `  classification: ${yamlScalar(risk.classification)}`,
    `  culture: ${yamlScalar(risk.culture)}`,
    `  interview_redflags: ${yamlScalar(risk.interview_redflags)}`,
    `  ai_infra: ${yamlScalar(risk.ai_infra)}`,
    `  ai_screening_disclosure: ${yamlScalar(risk.ai_screening_disclosure)}`,
  ].join('\n');
}

export function renderStructuredEvaluationReport(payload, options) {
  const { date, provider, model, pdfThreshold, requiresPdf } = options;
  const evaluation = payload.evaluation;
  const pdfStatus = requiresPdf
    ? 'pending — structured phase 2 required'
    : `not generated — score below threshold ${pdfThreshold}/5`;
  const tool = [provider, model && `(${model})`].filter(Boolean).join(' ');
  const sections = payload.sections;

  return [
    `# Evaluation: ${payload.company} — ${payload.role}`,
    '',
    `**Date:** ${date}`,
    `**Archetype:** ${evaluation.archetype}`,
    `**Score:** ${evaluation.score}/5`,
    `**Legitimacy:** ${evaluation.legitimacy_tier}`,
    `**Work Auth:** ${WORK_AUTH_LABELS[evaluation.work_auth]}`,
    `**URL:** ${payload.canonical_url}`,
    `**PDF:** ${pdfStatus}`,
    `**Tool:** ${tool || 'structured provider'}`,
    '',
    '---',
    '',
    '## Machine Summary',
    '',
    '```yaml',
    `company: ${yamlScalar(payload.company)}`,
    `role: ${yamlScalar(payload.role)}`,
    renderMachineSummary(evaluation),
    '```',
    '',
    '## A) Role Summary',
    '',
    sections.role_summary,
    '',
    '## B) CV Match',
    '',
    sections.cv_match,
    '',
    '## C) Level and Strategy',
    '',
    sections.level_strategy,
    '',
    '## D) Compensation and Demand',
    '',
    sections.compensation_demand,
    '',
    '## E) Personalization Plan',
    '',
    sections.personalization_plan,
    '',
    '## F) Interview Plan',
    '',
    sections.interview_plan,
    '',
    '## G) Posting Legitimacy',
    '',
    sections.posting_legitimacy,
    '',
    '## Risk Summary',
    '',
    sections.risk_summary,
    '',
    '## Extracted Keywords',
    '',
    ...sections.extracted_keywords.map(keyword => `- ${keyword}`),
    '',
  ].join('\n');
}

function tsvCell(value) {
  return String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

export function structuredTrackerAddition(payload, options) {
  const { reportNumber, date, reportPath } = options;
  const fields = [
    String(Number(reportNumber)),
    date,
    tsvCell(payload.company),
    tsvCell(payload.role),
    'Evaluated',
    `${payload.evaluation.score}/5`,
    '❌',
    `[${reportNumber}](${reportPath})`,
    tsvCell(payload.evaluation.next_action),
    tsvCell(payload.canonical_url),
  ];
  if (payload.evaluation.via) fields.push(`via=${tsvCell(payload.evaluation.via)}`);
  return `${fields.join('\t')}\n`;
}

/** Build validated evaluation artifacts without reserving or publishing. */
export function stageStructuredEvaluation(options) {
  const {
    payload, entry, reportNumber, date, provider = null, model = null,
    pdfThreshold = 3, stagingDir, dependencies = {},
  } = options;
  validateStructuredEvaluation(payload, {
    canonicalUrl: payload.canonical_url,
    company: entry.company || payload.company,
    role: entry.title || payload.role,
  });
  if (payload.status !== 'completed') throw new Error('Cannot stage a failed evaluation.');
  if (!/^\d+$/.test(String(reportNumber ?? ''))) throw new Error('A report number is required for staging.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? ''))) throw new Error('A stable report date is required for staging.');
  const slug = slugifyStructuredCompany(payload.company);
  const filename = `${reportNumber}-${slug}-${date}.md`;
  const reportRelative = `reports/${filename}`;
  const reportStagePath = join(stagingDir, filename);
  const additionFilename = `${reportNumber}-${slug}.tsv`;
  const additionStagePath = join(stagingDir, additionFilename);
  const requiresPdf = payload.evaluation.score >= pdfThreshold;
  const write = (path, content) => atomicWrite(path, content, dependencies.fs);
  write(reportStagePath, renderStructuredEvaluationReport(payload, {
    date, provider, model, pdfThreshold, requiresPdf,
  }));
  write(additionStagePath, structuredTrackerAddition(payload, {
    reportNumber, date, reportPath: reportRelative,
  }));
  return {
    reportNumber: String(reportNumber),
    reportRelative,
    reportStagePath,
    additionFilename,
    additionStagePath,
    requiresPdf,
  };
}

export function replaceStructuredPendingRow(pipelineText, entry, processedLine) {
  const lines = String(pipelineText ?? '').split(/\r?\n/);
  let inPending = false;
  const matches = [];
  let processedHeading = -1;
  for (let index = 0; index < lines.length; index++) {
    const heading = lines[index].match(/^##\s+(.+?)\s*$/);
    if (heading) {
      const name = heading[1].trim().toLowerCase();
      inPending = ['pending', 'pendientes'].includes(name);
      if (['processed', 'procesadas'].includes(name)) processedHeading = index;
      continue;
    }
    if (inPending && lines[index] === entry.raw) matches.push(index);
  }
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one selected row in Pending, found ${matches.length}.`);
  }
  if (processedHeading < 0) throw new Error('Processed section was not found.');
  const removedAt = matches[0];
  lines.splice(removedAt, 1);
  if (removedAt < processedHeading) processedHeading--;
  lines.splice(processedHeading + 1, 0, processedLine);
  return lines.join('\n');
}

function atomicWrite(path, content, fs = {}) {
  const makeDir = fs.mkdirSync ?? mkdirSync;
  const write = fs.writeFileSync ?? writeFileSync;
  const rename = fs.renameSync ?? renameSync;
  const remove = fs.unlinkSync ?? unlinkSync;
  makeDir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    write(temp, content, 'utf-8');
    rename(temp, path);
  } catch (error) {
    try { remove(temp); } catch {}
    throw error;
  }
}

export async function materializeStructuredEvaluation(options) {
  const {
    payload,
    entry,
    projectRoot,
    pdfThreshold = 3,
    provider = null,
    model = null,
    now = new Date(),
    dependencies = {},
  } = options;
  validateStructuredEvaluation(payload, {
    canonicalUrl: payload.canonical_url,
    company: entry.company || payload.company,
    role: entry.title || payload.role,
  });
  if (payload.status !== 'completed') {
    throw new Error(`Cannot materialize failed evaluation: ${payload.error.message}`);
  }

  const reportsDir = join(projectRoot, 'reports');
  const pipelinePath = join(projectRoot, 'data', 'pipeline.md');
  const additionsDir = join(projectRoot, 'batch', 'tracker-additions');
  const reserveModule = dependencies.reserveModule ?? await import('../reserve-report-num.mjs');
  const reserved = await reserveModule.reserveReportNumbers(1, { rootDir: projectRoot, reportsDir });
  const reportNumber = reserveModule.formatReportNumber(reserved[0]);
  const date = now.toISOString().slice(0, 10);
  const slug = slugifyStructuredCompany(payload.company);
  const filename = `${reportNumber}-${slug}-${date}.md`;
  const reportRelative = `reports/${filename}`;
  const reportPath = join(projectRoot, reportRelative);
  const additionPath = join(additionsDir, `${reportNumber}-${slug}.tsv`);
  const requiresPdf = payload.evaluation.score >= pdfThreshold;
  const read = dependencies.readFileSync ?? readFileSync;
  const write = (path, content) => atomicWrite(path, content, dependencies.fs);

  try {
    const report = renderStructuredEvaluationReport(payload, {
      date, provider, model, pdfThreshold, requiresPdf,
    });
    write(reportPath, report);
    write(additionPath, structuredTrackerAddition(payload, {
      reportNumber,
      date,
      reportPath: reportRelative,
    }));

    const mergeTracker = dependencies.mergeTracker ?? (() => execFileSync(
      process.execPath,
      [join(projectRoot, 'merge-tracker.mjs')],
      { cwd: projectRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
    ));
    mergeTracker();

    let processedLine = null;
    if (!requiresPdf) {
      processedLine = `- [x] #${reportNumber} | ${payload.canonical_url} | ${payload.company} | ${payload.role} | ${payload.evaluation.score}/5 | PDF ❌`;
      const pipeline = read(pipelinePath, 'utf-8');
      write(pipelinePath, replaceStructuredPendingRow(pipeline, entry, processedLine));
    }

    return {
      reportNumber,
      reportPath: reportRelative,
      additionPath: relative(projectRoot, additionPath),
      requiresPdf,
      processedLine,
    };
  } finally {
    await reserveModule.releaseReportNumbers(reserved, { rootDir: projectRoot, reportsDir });
  }
}
