import { spawnSync } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { basename, isAbsolute, relative, resolve, sep } from 'path';

const DEFAULT_FS = { existsSync, readFileSync, readdirSync };

export const BLOCKED_COMPLETION_PATTERNS = Object.freeze([
  /\bsimulat(?:ed|ion only)\b/i,
  /\bread[- ]only(?:\s+(?:environment|mode|filesystem))?\b/i,
  /\b(?:run_shell_command|write_file)\b[\s\S]{0,100}\b(?:not available|unavailable|blocked|denied|disabled)\b/i,
  /\b(?:could not|cannot|unable to)\b[\s\S]{0,100}\b(?:write|create|modify)\b/i,
]);

function readTextIfPresent(path, fileSystem = DEFAULT_FS) {
  return fileSystem.existsSync(path)
    ? String(fileSystem.readFileSync(path, 'utf-8'))
    : null;
}

/** Capture only the files whose real mutation proves one A-G run completed. */
export function snapshotEvaluationState(projectRoot = process.cwd(), fileSystem = DEFAULT_FS) {
  const root = resolve(projectRoot);
  const reportsRoot = resolve(root, 'reports');
  const reports = {};
  if (fileSystem.existsSync(reportsRoot)) {
    for (const entry of fileSystem.readdirSync(reportsRoot, { withFileTypes: true })) {
      const name = typeof entry === 'string' ? entry : entry.name;
      if ((typeof entry !== 'string' && !entry.isFile()) || !name.endsWith('.md')) continue;
      const path = resolve(reportsRoot, name);
      reports[`reports/${name}`] = readTextIfPresent(path, fileSystem);
    }
  }

  return {
    pipeline: readTextIfPresent(resolve(root, 'data', 'pipeline.md'), fileSystem),
    profile: readTextIfPresent(resolve(root, 'config', 'profile.yml'), fileSystem),
    pdfIndex: readTextIfPresent(resolve(root, 'data', 'pdf-index.tsv'), fileSystem),
    trackers: {
      'data/applications.md': readTextIfPresent(
        resolve(root, 'data', 'applications.md'),
        fileSystem,
      ),
      'applications.md': readTextIfPresent(resolve(root, 'applications.md'), fileSystem),
    },
    reports,
  };
}

export function changedEvaluationArtifacts(before, after) {
  const changed = [];
  if (before?.pipeline !== after?.pipeline) changed.push('data/pipeline.md');
  if (before?.pdfIndex !== after?.pdfIndex) changed.push('data/pdf-index.tsv');
  for (const path of new Set([
    ...Object.keys(before?.trackers ?? {}),
    ...Object.keys(after?.trackers ?? {}),
  ])) {
    if (before?.trackers?.[path] !== after?.trackers?.[path]) changed.push(path);
  }
  for (const path of new Set([
    ...Object.keys(before?.reports ?? {}),
    ...Object.keys(after?.reports ?? {}),
  ])) {
    if (before?.reports?.[path] !== after?.reports?.[path]) changed.push(path);
  }
  return changed.sort();
}

export function pdfScoreThreshold(profileText) {
  const match = String(profileText ?? '').match(
    /^\s*auto_pdf_score_threshold\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*(?:#.*)?$/mi,
  );
  if (!match) return 3;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 && value <= 5 ? value : 3;
}

function sectionLines(text, names) {
  const accepted = new Set(names.map(name => name.toLowerCase()));
  const lines = String(text ?? '').split(/\r?\n/);
  let active = false;
  const selected = [];
  for (const line of lines) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      active = accepted.has(heading[1].trim().toLowerCase());
      continue;
    }
    if (active) selected.push(line);
  }
  return selected;
}

function canonicalHttpUrl(entry, captureEvidence) {
  const value = entry.reference.startsWith('local:')
    ? captureEvidence?.sourceUrl
    : entry.reference;
  return /^https?:\/\/\S+$/i.test(String(value ?? '').trim())
    ? String(value).trim()
    : null;
}

function reportNumberFromPath(path) {
  const match = basename(String(path ?? '')).match(/^(\d+)-/);
  return match ? match[1] : null;
}

function markdownCells(line) {
  const cells = String(line ?? '').split('|');
  if (cells.length < 3) return [];
  return cells.slice(1, -1).map(cell => cell.trim());
}

export function trackerHasUrlColumn(content) {
  return String(content ?? '').split(/\r?\n/).some(line =>
    markdownCells(line).some(cell => cell.toLowerCase() === 'url'),
  );
}

export function trackerHasCanonicalUrlRow(content, canonicalUrl) {
  const lines = String(content ?? '').split(/\r?\n/);
  const headerIndex = lines.findIndex(line => {
    const cells = markdownCells(line);
    return cells.some(cell => cell.toLowerCase() === 'url');
  });
  if (headerIndex < 0) return false;
  const headers = markdownCells(lines[headerIndex]);
  const urlIndex = headers.findIndex(cell => cell.toLowerCase() === 'url');
  return lines.slice(headerIndex + 1).some(line => {
    const cells = markdownCells(line);
    if (cells.length <= urlIndex) return false;
    if (cells.every(cell => /^:?-{3,}:?$/.test(cell))) return false;
    return cells[urlIndex].includes(canonicalUrl);
  });
}

function sameReportNumber(left, right) {
  return /^\d+$/.test(String(left ?? ''))
    && /^\d+$/.test(String(right ?? ''))
    && Number(left) === Number(right);
}

export function inspectEvaluationPostconditions({
  entry,
  captureEvidence,
  before,
  after,
  response,
}) {
  const errors = [];
  const responseText = String(response ?? '');
  if (BLOCKED_COMPLETION_PATTERNS.some(pattern => pattern.test(responseText))) {
    errors.push('CLI output indicates simulated, read-only, or blocked-tool execution.');
  }

  const canonicalUrl = canonicalHttpUrl(entry, captureEvidence);
  if (!canonicalUrl) {
    errors.push('No canonical HTTP(S) posting URL is available for verification.');
  }

  const pending = sectionLines(after?.pipeline, ['Pending', 'Pendientes']);
  if (pending.some(line => line === entry.raw || line.includes(entry.reference))) {
    errors.push('The exact selected row is still in Pending.');
  }

  const processed = sectionLines(after?.pipeline, ['Processed', 'Procesadas']);
  const processedLine = canonicalUrl
    ? processed.find(line => /^- \[x\]\s+/i.test(line) && line.includes(canonicalUrl))
    : null;
  if (!processedLine) {
    errors.push('Processed has no completed row with the canonical HTTP(S) URL.');
  }

  const changedReports = Object.entries(after?.reports ?? {})
    .filter(([path, content]) => before?.reports?.[path] !== content);
  const reportEntry = canonicalUrl
    ? changedReports.find(([, content]) => String(content ?? '').includes(canonicalUrl))
    : null;
  if (!reportEntry) {
    errors.push('No new or changed report contains the canonical HTTP(S) URL.');
  }

  const trackerEntry = canonicalUrl
    ? Object.entries(after?.trackers ?? {}).find(([path, content]) => {
        if (before?.trackers?.[path] === content) return false;
        return trackerHasCanonicalUrlRow(content, canonicalUrl);
      })
    : null;
  if (!trackerEntry) {
    errors.push('No changed canonical tracker row contains the posting URL.');
  }

  const processedNumber = processedLine?.match(/^- \[x\]\s+#(\d+)\b/i)?.[1] ?? null;
  const reportNumber = reportEntry ? reportNumberFromPath(reportEntry[0]) : null;
  if (processedLine && reportEntry && !sameReportNumber(processedNumber, reportNumber)) {
    errors.push('Processed row number does not match the changed report number.');
  }

  const scoreMatch = processedLine?.match(/\b([0-9]+(?:\.\d+)?)\/5\b/);
  const parsedScore = scoreMatch ? Number(scoreMatch[1]) : null;
  const score = parsedScore !== null && parsedScore >= 0 && parsedScore <= 5
    ? parsedScore
    : null;
  if (processedLine && score === null) {
    errors.push('Processed row has no valid numeric score.');
  }
  const threshold = pdfScoreThreshold(before?.profile);
  const requiresPdf = score !== null && score >= threshold;
  const pdfReady = /\bPDF\s*✅/i.test(processedLine ?? '');
  const pdfSkipped = /\bPDF\s*❌/i.test(processedLine ?? '');
  if (requiresPdf && !pdfReady) {
    errors.push(`Score ${score}/5 requires a PDF at the configured ${threshold}/5 threshold.`);
  } else if (!requiresPdf && processedLine && !pdfReady && !pdfSkipped) {
    errors.push('Processed row has no canonical PDF status.');
  }

  return {
    ok: errors.length === 0,
    errors,
    canonicalUrl,
    processedLine,
    reportPath: reportEntry?.[0] ?? null,
    trackerPath: trackerEntry?.[0] ?? null,
    reportNumber,
    score,
    threshold,
    requiresPdf,
    pdfReady,
    changedPaths: changedEvaluationArtifacts(before, after),
  };
}

export function parsePdfIndexEntry(text, reportNumber) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [report, pdf, html] = line.split('\t');
    if (sameReportNumber(report, reportNumber) && pdf && html) {
      return { report, pdf, html };
    }
  }
  return null;
}

function resolveOwnedArtifact(projectRoot, relativePath) {
  if (!relativePath || isAbsolute(relativePath)) return null;
  const root = resolve(projectRoot);
  const target = resolve(root, relativePath);
  const fromRoot = relative(root, target);
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return null;
  return target;
}

export function verifyRequiredPdf({
  projectRoot = process.cwd(),
  reportNumber,
  before,
  after,
  fileSystem = DEFAULT_FS,
  factGateRunner = null,
  factGateSources = [],
}) {
  const errors = [];
  if (before?.pdfIndex === after?.pdfIndex) {
    errors.push('PDF index did not change during this evaluation.');
  }
  const manifestEntry = parsePdfIndexEntry(after?.pdfIndex, reportNumber);
  if (!manifestEntry) {
    errors.push('PDF index has no HTML/PDF entry for the processed report.');
    return { ok: false, errors, pdfPath: null, htmlPath: null };
  }

  const pdfPath = resolveOwnedArtifact(projectRoot, manifestEntry.pdf);
  const htmlPath = resolveOwnedArtifact(projectRoot, manifestEntry.html);
  if (!pdfPath || !htmlPath) {
    errors.push('PDF index contains an unsafe or invalid artifact path.');
    return { ok: false, errors, pdfPath, htmlPath };
  }
  if (!fileSystem.existsSync(pdfPath) || !fileSystem.existsSync(htmlPath)) {
    errors.push('Indexed HTML or PDF artifact is missing.');
    return { ok: false, errors, pdfPath, htmlPath };
  }
  const pdf = fileSystem.readFileSync(pdfPath);
  if (!Buffer.isBuffer(pdf) || pdf.length < 5 || pdf.subarray(0, 5).toString() !== '%PDF-') {
    errors.push('Indexed PDF is not a real PDF file.');
  }

  const runner = factGateRunner ?? ((documentPath) => spawnSync(
    process.execPath,
    [
      resolve(projectRoot, 'verify-cv-facts.mjs'),
      documentPath,
      ...factGateSources.flatMap(path => ['--source', path]),
    ],
    { cwd: resolve(projectRoot), encoding: 'utf-8', timeout: 120_000 },
  ));
  let factGate;
  try {
    factGate = runner(htmlPath);
  } catch {
    factGate = null;
  }
  if (factGate?.status !== 0) {
    errors.push('verify-cv-facts.mjs did not pass for the indexed HTML.');
  }
  return { ok: errors.length === 0, errors, pdfPath, htmlPath };
}
