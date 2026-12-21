import {
  existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'fs';
import { execFileSync } from 'child_process';
import { basename, dirname, join, relative } from 'path';
import { randomUUID } from 'crypto';

import { resolveOutputLanguage } from '../profile-language.mjs';
import { validateStructuredCv } from './structured-cv.mjs';
import {
  replaceStructuredPendingRow,
  slugifyStructuredCompany,
} from './structured-evaluation-materializer.mjs';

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

function displayLink(value) {
  return String(value ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
}

function profileLink(value) {
  const display = displayLink(value);
  if (!display) return null;
  const url = /^https?:\/\//i.test(String(value).trim())
    ? String(value).trim()
    : `https://${display}`;
  return { url, display };
}

export function structuredCandidateFromProfile(profile) {
  const source = profile?.candidate;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('config/profile.yml must contain a candidate object.');
  }
  const name = String(source.full_name ?? '').trim();
  const email = String(source.email ?? '').trim();
  if (!name || !email) {
    throw new Error('config/profile.yml candidate.full_name and candidate.email are required.');
  }
  return {
    name,
    phone: String(source.phone ?? '').trim(),
    email,
    linkedin: profileLink(source.linkedin),
    github: profileLink(source.github),
    portfolio: profileLink(source.portfolio_url),
    location: String(source.location ?? profile?.location?.city ?? '').trim(),
    photo: String(source.photo ?? '').trim(),
    photo_style: String(source.photo_style ?? 'rounded').trim() || 'rounded',
  };
}

export function buildRendererPayload(structuredCv, profile, effectiveOutputLanguage) {
  validateStructuredCv(structuredCv, {
    canonicalUrl: structuredCv.canonical_url,
    company: structuredCv.company,
    role: structuredCv.role,
    reportNumber: structuredCv.report_number,
  });
  if (structuredCv.status !== 'completed') {
    throw new Error(`Cannot materialize failed structured CV: ${structuredCv.error.message}`);
  }
  return {
    lang: resolveOutputLanguage(
      effectiveOutputLanguage ?? profile?.language?.output,
    ),
    page_format: structuredCv.document.page_format,
    candidate: structuredCandidateFromProfile(profile),
    ...structuredCv.document,
  };
}

export function replaceStructuredPdfStatus(reportText, pdfPath) {
  const lines = String(reportText ?? '').split(/\r?\n/);
  const matches = [];
  lines.forEach((line, index) => {
    if (/^\*\*PDF:\*\*/.test(line)) matches.push(index);
  });
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one PDF status in the report, found ${matches.length}.`);
  }
  lines[matches[0]] = `**PDF:** ${pdfPath}`;
  return lines.join('\n');
}

function assertRealPdf(path, fileSystem = {}) {
  const exists = fileSystem.existsSync ?? existsSync;
  const read = fileSystem.readFileSync ?? readFileSync;
  if (!exists(path)) throw new Error('generate-pdf.mjs did not create the expected PDF.');
  const value = read(path);
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (bytes.length < 5 || bytes.subarray(0, 5).toString() !== '%PDF-') {
    throw new Error('generate-pdf.mjs did not create a real PDF file.');
  }
}

async function loadProfile(projectRoot, dependencies) {
  if (dependencies.profile) return dependencies.profile;
  const read = dependencies.readFileSync ?? readFileSync;
  const profilePath = join(projectRoot, 'config', 'profile.yml');
  if (!(dependencies.existsSync ?? existsSync)(profilePath)) {
    throw new Error('config/profile.yml is required for structured PDF generation.');
  }
  const yamlModule = dependencies.yamlModule ?? await import('js-yaml');
  return yamlModule.load(read(profilePath, 'utf-8')) || {};
}

export async function materializeStructuredCv(options) {
  const {
    payload,
    evaluationPayload,
    entry,
    reportNumber,
    reportPath,
    projectRoot,
    effectiveOutputLanguage,
    now = new Date(),
    dependencies = {},
  } = options;
  validateStructuredCv(payload, {
    canonicalUrl: evaluationPayload.canonical_url,
    company: evaluationPayload.company,
    role: evaluationPayload.role,
    reportNumber,
  });
  if (payload.status !== 'completed') {
    throw new Error(`Cannot materialize failed structured CV: ${payload.error.message}`);
  }

  const profile = await loadProfile(projectRoot, dependencies);
  const rendererPayload = buildRendererPayload(payload, profile, effectiveOutputLanguage);
  const candidateSlug = slugifyStructuredCompany(rendererPayload.candidate.name);
  const companySlug = slugifyStructuredCompany(payload.company);
  const date = now.toISOString().slice(0, 10);
  const base = `cv-${candidateSlug}-${companySlug}-${reportNumber}-${date}`;
  const outputDir = join(projectRoot, 'output');
  const inputPath = join(outputDir, `${base}.json`);
  const htmlPath = join(outputDir, `${base}.html`);
  const pdfPath = join(outputDir, `${base}.pdf`);
  const inputRelative = relative(projectRoot, inputPath).split('\\').join('/');
  const htmlRelative = relative(projectRoot, htmlPath).split('\\').join('/');
  const pdfRelative = relative(projectRoot, pdfPath).split('\\').join('/');
  const absoluteReportPath = join(projectRoot, reportPath);
  const pipelinePath = join(projectRoot, 'data', 'pipeline.md');
  const read = dependencies.readFileSync ?? readFileSync;
  const write = (path, content) => atomicWrite(path, content, dependencies.fs);

  write(inputPath, `${JSON.stringify(rendererPayload, null, 2)}\n`);

  let templatePath = dependencies.templatePath;
  if (templatePath == null) {
    const resolveTemplate = dependencies.resolveTemplate ?? (
      await import('../cv-templates.mjs')
    ).resolveTemplate;
    templatePath = resolveTemplate('cv');
  }
  const runScript = dependencies.runScript ?? ((script, args) => execFileSync(
    process.execPath,
    [join(projectRoot, script), ...args],
    { cwd: projectRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
  ));

  runScript('build-cv-html.mjs', [inputPath, htmlPath, templatePath]);
  runScript('verify-cv-facts.mjs', [
    htmlPath,
    '--source', 'cv.md',
    '--source', 'article-digest.md',
    '--source', 'config/profile.yml',
  ]);
  runScript('generate-pdf.mjs', [
    htmlPath,
    pdfPath,
    `--format=${rendererPayload.page_format}`,
    `--report=${reportNumber}`,
  ]);
  assertRealPdf(pdfPath, dependencies);
  runScript('mark-pdf-ready.mjs', [String(reportNumber)]);

  const report = read(absoluteReportPath, 'utf-8');
  write(absoluteReportPath, replaceStructuredPdfStatus(report, pdfRelative));
  const processedLine = `- [x] #${reportNumber} | ${payload.canonical_url} | ${payload.company} | ${payload.role} | ${evaluationPayload.evaluation.score}/5 | PDF ✅`;
  const pipeline = read(pipelinePath, 'utf-8');
  write(pipelinePath, replaceStructuredPendingRow(pipeline, entry, processedLine));

  return {
    inputPath: inputRelative,
    htmlPath: htmlRelative,
    pdfPath: pdfRelative,
    reportPath,
    processedLine,
    template: basename(templatePath),
  };
}

/**
 * Build and validate CV artifacts in a private staging directory. This path
 * deliberately has no report/tracker/manifest/pipeline side effects.
 */
export async function stageStructuredCv(options) {
  const {
    payload, evaluationPayload, reportNumber, projectRoot, stagingDir,
    effectiveOutputLanguage, now = new Date(), dependencies = {},
  } = options;
  validateStructuredCv(payload, {
    canonicalUrl: evaluationPayload.canonical_url,
    company: evaluationPayload.company,
    role: evaluationPayload.role,
    reportNumber,
  });
  if (payload.status !== 'completed') throw new Error('Cannot stage a failed structured CV.');

  const profile = await loadProfile(projectRoot, dependencies);
  const rendererPayload = buildRendererPayload(payload, profile, effectiveOutputLanguage);
  const candidateSlug = slugifyStructuredCompany(rendererPayload.candidate.name);
  const companySlug = slugifyStructuredCompany(payload.company);
  const date = now.toISOString().slice(0, 10);
  const base = `cv-${candidateSlug}-${companySlug}-${reportNumber}-${date}`;
  const inputPath = join(stagingDir, `${base}.json`);
  const htmlPath = join(stagingDir, `${base}.html`);
  const pdfPath = join(stagingDir, `${base}.pdf`);
  const write = (path, content) => atomicWrite(path, content, dependencies.fs);
  const onStep = dependencies.onStep ?? (() => {});

  write(inputPath, `${JSON.stringify(rendererPayload, null, 2)}\n`);
  await onStep('renderer_json', { inputPath, htmlPath, pdfPath });

  let templatePath = dependencies.templatePath;
  if (templatePath == null) {
    const resolveTemplate = dependencies.resolveTemplate ?? (
      await import('../cv-templates.mjs')
    ).resolveTemplate;
    templatePath = resolveTemplate('cv');
  }
  const runScript = dependencies.runScript ?? ((script, args) => execFileSync(
    process.execPath,
    [join(projectRoot, script), ...args],
    {
      cwd: projectRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: dependencies.localScriptTimeoutMs ?? 5 * 60_000,
    },
  ));
  runScript('build-cv-html.mjs', [inputPath, htmlPath, templatePath]);
  await onStep('html_built', { inputPath, htmlPath, pdfPath });
  runScript('verify-cv-facts.mjs', [
    htmlPath,
    '--source', 'cv.md',
    '--source', 'article-digest.md',
    '--source', 'config/profile.yml',
  ]);
  await onStep('fact_gate_passed', { inputPath, htmlPath, pdfPath });
  runScript('generate-pdf.mjs', [
    htmlPath,
    pdfPath,
    `--format=${rendererPayload.page_format}`,
    '--no-manifest',
  ]);
  assertRealPdf(pdfPath, dependencies);
  await onStep('pdf_built', { inputPath, htmlPath, pdfPath });

  return {
    inputPath,
    htmlPath,
    pdfPath,
    base,
    pageFormat: rendererPayload.page_format,
    template: basename(templatePath),
  };
}
