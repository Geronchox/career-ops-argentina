import {
  existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { withPipelineLock } from '../pipeline-lock.mjs';
import { structuredHash } from './structured-checkpoint.mjs';
import { replaceStructuredPdfStatus } from './structured-cv-materializer.mjs';
import { upsertPdfIndex } from './pdf-index-writer.mjs';
import { resolvePdfIndexPath, resolveTrackerPath, resolveWorkspaceRoot } from '../tracker-utils.mjs';

function atomicWrite(path, content, dependencies = {}) {
  const write = dependencies.writeFileSync ?? writeFileSync;
  const rename = dependencies.renameSync ?? renameSync;
  const remove = dependencies.unlinkSync ?? unlinkSync;
  const makeDir = dependencies.mkdirSync ?? mkdirSync;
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

function assertContained(root, target, label) {
  const base = resolve(root);
  const absolute = resolve(target);
  const fromBase = relative(base, absolute);
  if (fromBase === '..' || fromBase.startsWith(`..${sep}`) || isAbsolute(fromBase)) {
    throw Object.assign(new Error(`${label} escapes its publication boundary.`), {
      code: 'checkpoint_incompatible',
    });
  }
  return absolute;
}

export function publishStagedFile(stagedPath, targetPath, dependencies = {}, expectedHash = null) {
  const exists = dependencies.existsSync ?? existsSync;
  const read = dependencies.readFileSync ?? readFileSync;
  const rename = dependencies.renameSync ?? renameSync;
  const makeDir = dependencies.mkdirSync ?? mkdirSync;
  if (exists(targetPath)) {
    const actual = structuredHash(read(targetPath));
    if (expectedHash && actual !== expectedHash) {
      throw Object.assign(new Error(`Published artifact conflicts with ${basename(targetPath)}.`), {
        code: 'publication_conflict',
      });
    }
    if (!exists(stagedPath)) {
      return { path: targetPath, reused: true, hash: actual };
    }
    const expected = structuredHash(read(stagedPath));
    if ((expectedHash && expected !== expectedHash) || expected !== actual) {
      throw Object.assign(new Error(`Published artifact conflicts with ${basename(targetPath)}.`), {
        code: 'publication_conflict',
      });
    }
    return { path: targetPath, reused: true, hash: actual };
  }
  if (!exists(stagedPath)) {
    throw Object.assign(new Error(`Staged artifact is missing: ${basename(stagedPath)}.`), {
      code: 'local_materialization',
    });
  }
  makeDir(dirname(targetPath), { recursive: true });
  const hash = structuredHash(read(stagedPath));
  if (expectedHash && hash !== expectedHash) {
    throw Object.assign(new Error(`Staged artifact conflicts with ${basename(targetPath)}.`), {
      code: 'publication_conflict',
    });
  }
  rename(stagedPath, targetPath);
  return { path: targetPath, reused: false, hash };
}

export function trackerHasStructuredPublication(text, identity, reportNumber, requirePdf = false) {
  const number = String(Number(reportNumber));
  return String(text ?? '').split(/\r?\n/).some(line => {
    if (!line.startsWith('|') || !line.includes(identity.canonicalUrl)) return false;
    if (identity.company && !line.includes(identity.company)) return false;
    if (identity.role && !line.includes(identity.role)) return false;
    const reportMatch = line.match(/\[[^\]]+\]\([^)]*reports\/(\d+)-/i);
    if (!reportMatch || String(Number(reportMatch[1])) !== number) return false;
    return !requirePdf || line.includes('✅');
  });
}

export async function publishStructuredEvaluation(options) {
  const { projectRoot, staged, identity, dependencies = {} } = options;
  const privateRoot = join(projectRoot, 'data', '.structured-runs');
  const reportPath = assertContained(join(projectRoot, 'reports'), join(projectRoot, staged.reportRelative), 'Report path');
  assertContained(privateRoot, staged.reportStagedPath ?? staged.reportStagePath, 'Staged report');
  assertContained(privateRoot, staged.additionStagedPath ?? staged.additionStagePath, 'Staged tracker addition');
  if (basename(staged.additionFilename) !== staged.additionFilename) {
    throw Object.assign(new Error('Tracker addition filename is incompatible.'), {
      code: 'checkpoint_incompatible',
    });
  }
  const additionPath = join(projectRoot, 'batch', 'tracker-additions', staged.additionFilename);
  publishStagedFile(staged.reportStagedPath ?? staged.reportStagePath, reportPath, dependencies.fs, staged.reportHash);
  const trackerPath = dependencies.trackerPath ?? resolveTrackerPath(projectRoot);
  const read = dependencies.readFileSync ?? readFileSync;
  if ((dependencies.existsSync ?? existsSync)(trackerPath)) {
    const trackerBefore = read(trackerPath, 'utf-8');
    if (trackerHasStructuredPublication(trackerBefore, identity, staged.reportNumber, false)) {
      return { reportPath, additionPath, trackerPath, reusedTracker: true };
    }
  }
  publishStagedFile(staged.additionStagedPath ?? staged.additionStagePath, additionPath, dependencies.fs, staged.additionHash);
  const runScript = dependencies.runScript ?? ((script, args) => execFileSync(
    process.execPath,
    [join(projectRoot, script), ...args],
    { cwd: projectRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60_000 },
  ));
  runScript('merge-tracker.mjs', ['--addition', additionPath]);
  const tracker = read(trackerPath, 'utf-8');
  if (!trackerHasStructuredPublication(tracker, identity, staged.reportNumber, false)) {
    throw Object.assign(new Error('Structured tracker publication could not be verified.'), {
      code: 'local_materialization',
    });
  }
  return { reportPath, additionPath, trackerPath };
}

export async function publishStructuredCv(options) {
  const {
    projectRoot, artifacts, reportNumber, reportPath, identity, dependencies = {},
  } = options;
  const privateRoot = join(projectRoot, 'data', '.structured-runs');
  const published = {};
  for (const key of ['inputPath', 'htmlPath', 'pdfPath']) {
    assertContained(privateRoot, artifacts[key], `Staged CV ${key}`);
    const target = join(projectRoot, 'output', basename(artifacts[key]));
    published[key] = publishStagedFile(
      artifacts[key], target, dependencies.fs, artifacts.hashes?.[key],
    ).path;
  }
  const trackerPath = dependencies.trackerPath ?? resolveTrackerPath(projectRoot);
  const workspaceRoot = resolveWorkspaceRoot(trackerPath);
  const manifestPath = dependencies.manifestPath ?? resolvePdfIndexPath(trackerPath);
  await (dependencies.upsertPdfIndex ?? upsertPdfIndex)({
    manifestPath,
    workspaceRoot,
    reportNumber,
    pdfPath: published.pdfPath,
    htmlPath: published.htmlPath,
    format: artifacts.pageFormat,
  }, dependencies.pdfIndexDependencies);
  const runScript = dependencies.runScript ?? ((script, args) => execFileSync(
    process.execPath,
    [join(projectRoot, script), ...args],
    { cwd: projectRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60_000 },
  ));
  runScript('mark-pdf-ready.mjs', [String(reportNumber)]);
  const absoluteReport = assertContained(
    join(projectRoot, 'reports'),
    join(projectRoot, reportPath),
    'Structured report path',
  );
  const read = dependencies.readFileSync ?? readFileSync;
  const pdfRelative = relative(projectRoot, published.pdfPath).split('\\').join('/');
  const report = read(absoluteReport, 'utf-8');
  const updatedReport = report.includes(`**PDF:** ${pdfRelative}`)
    ? report
    : replaceStructuredPdfStatus(report, pdfRelative);
  if (updatedReport !== report) atomicWrite(absoluteReport, updatedReport, dependencies.fs);
  const tracker = read(trackerPath, 'utf-8');
  if (!trackerHasStructuredPublication(tracker, identity, reportNumber, true)) {
    throw Object.assign(new Error('PDF-ready tracker publication could not be verified.'), {
      code: 'local_materialization',
    });
  }
  return {
    ...published,
    manifestPath,
    trackerPath,
    pdfRelative,
  };
}

export function reconcilePipelineText(text, entry, processedLine, identity, reportNumber) {
  const lines = String(text ?? '').split(/\r?\n/);
  let section = null;
  const pending = [];
  const processed = [];
  for (let index = 0; index < lines.length; index++) {
    const heading = lines[index].match(/^##\s+(.+?)\s*$/);
    if (heading) {
      const name = heading[1].trim().toLowerCase();
      section = ['pending', 'pendientes'].includes(name) ? 'pending'
        : ['processed', 'procesadas'].includes(name) ? 'processed' : null;
      continue;
    }
    if (section === 'pending' && lines[index] === entry.raw) pending.push(index);
    if (section === 'processed'
        && lines[index].includes(identity.canonicalUrl)
        && (!identity.company || lines[index].includes(identity.company))
        && (!identity.role || lines[index].includes(identity.role))
        && new RegExp(`#0*${Number(reportNumber)}\\b`).test(lines[index])) processed.push(index);
  }
  if (pending.length === 0 && processed.length === 1) return { text: lines.join('\n'), changed: false };
  if (pending.length !== 1 || processed.length !== 0) {
    throw Object.assign(new Error('Pipeline publication state conflicts with the checkpoint.'), {
      code: 'publication_conflict',
    });
  }
  const pendingIndex = pending[0];
  lines.splice(pendingIndex, 1);
  let processedHeading = lines.findIndex(line => /^##\s+(?:Processed|Procesadas)\s*$/i.test(line));
  if (processedHeading < 0) throw new Error('Processed section was not found.');
  lines.splice(processedHeading + 1, 0, processedLine);
  return { text: lines.join('\n'), changed: true };
}

export async function finalizeStructuredPipeline(options) {
  const { pipelinePath, entry, processedLine, identity, reportNumber, dependencies = {} } = options;
  const read = dependencies.readFileSync ?? readFileSync;
  const withLock = dependencies.withPipelineLock ?? withPipelineLock;
  let changed = false;
  await withLock(pipelinePath, async () => {
    const reconciled = reconcilePipelineText(read(pipelinePath, 'utf-8'), entry, processedLine, identity, reportNumber);
    changed = reconciled.changed;
    if (changed) atomicWrite(pipelinePath, reconciled.text, dependencies.fs);
  }, dependencies.lockOptions);
  return { changed };
}
