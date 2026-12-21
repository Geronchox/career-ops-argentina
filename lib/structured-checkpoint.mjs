import {
  chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

import { acquirePipelineLock } from '../pipeline-lock.mjs';

export const STRUCTURED_CHECKPOINT_VERSION = 1;
export const STRUCTURED_RUNS_DIR = join('data', '.structured-runs');
const HASH_RE = /^[a-f0-9]{64}$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

export function structuredHash(value) {
  const bytes = typeof value === 'string' || Buffer.isBuffer(value) || ArrayBuffer.isView(value)
    ? value
    : JSON.stringify(canonical(value));
  return createHash('sha256').update(bytes).digest('hex');
}

export function structuredRunKey(reference) {
  const normalized = String(reference ?? '').trim();
  if (!normalized) throw new Error('A structured run reference is required.');
  return structuredHash(normalized);
}

export function structuredRunPaths(projectRoot, reference) {
  const root = resolve(projectRoot);
  const key = structuredRunKey(reference);
  const runDir = join(root, STRUCTURED_RUNS_DIR, key);
  return {
    key,
    runDir,
    checkpointPath: join(runDir, 'checkpoint.json'),
    jobCapturePath: join(runDir, 'job.capture.json'),
    evaluationResponsePath: join(runDir, 'evaluation.response.json'),
    cvResponsePath: join(runDir, 'cv.response.json'),
    stagingDir: join(runDir, 'staging'),
    lockTarget: join(runDir, 'run'),
  };
}

export function assertStructuredCheckpointShape(checkpoint, expectedRunKey = null) {
  const invalid = () => {
    throw Object.assign(new Error('Structured checkpoint is incompatible or incomplete.'), {
      code: 'checkpoint_incompatible',
    });
  };
  if (!isRecord(checkpoint)
      || checkpoint.version !== STRUCTURED_CHECKPOINT_VERSION
      || !['running', 'completed'].includes(checkpoint.status)
      || !isRecord(checkpoint.entry)
      || typeof checkpoint.entry.reference !== 'string'
      || !checkpoint.entry.reference.trim()
      || !HASH_RE.test(String(checkpoint.runKey ?? ''))
      || checkpoint.runKey !== structuredRunKey(checkpoint.entry.reference)
      || (expectedRunKey && checkpoint.runKey !== expectedRunKey)
      || !HASH_RE.test(String(checkpoint.inputsHash ?? ''))
      || !isRecord(checkpoint.tasks)
      || !isRecord(checkpoint.publication)) invalid();
  for (const [task, state] of Object.entries(checkpoint.tasks)) {
    if (!['evaluation', 'cv'].includes(task)
        || !isRecord(state)
        || !['not_started', 'running', 'completed'].includes(state.status)
        || !isRecord(state.budget)
        || !Number.isInteger(state.budget.attemptsUsed)
        || state.budget.attemptsUsed < 0
        || !Number.isFinite(state.budget.consumedMs)
        || state.budget.consumedMs < 0
        || !isRecord(state.budget.providerAttempts)
        || !Array.isArray(state.budget.blockedProviders)) invalid();
    if (state.status !== 'not_started') {
      if (!isRecord(state.plan)
          || !HASH_RE.test(String(state.routingHash ?? ''))
          || state.routingHash !== structuredHash(state.plan)) invalid();
    }
    if (state.status === 'completed'
        && (!isRecord(state.response) || !HASH_RE.test(String(state.response.hash ?? '')))) invalid();
  }
  if (checkpoint.publication.reportNumber !== undefined
      && !/^\d+$/.test(String(checkpoint.publication.reportNumber))) invalid();
  return checkpoint;
}

function ensurePrivateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  try { chmodSync(path, 0o700); } catch {}
}

export function writePrivateAtomic(path, content, dependencies = {}) {
  const makeDir = dependencies.mkdirSync ?? ensurePrivateDir;
  const write = dependencies.writeFileSync ?? writeFileSync;
  const rename = dependencies.renameSync ?? renameSync;
  const remove = dependencies.unlinkSync ?? unlinkSync;
  const chmod = dependencies.chmodSync ?? chmodSync;
  makeDir(dirname(path), { recursive: true, mode: 0o700 });
  try { chmod(dirname(path), 0o700); } catch {}
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    write(temp, content, { encoding: 'utf-8', mode: 0o600 });
    try { chmod(temp, 0o600); } catch {}
    if (!dependencies.skipFsync) {
      // On Windows fsync requires a writable handle even for an already written file.
      const fd = openSync(temp, 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    rename(temp, path);
    try { chmod(path, 0o600); } catch {}
  } catch (error) {
    try { remove(temp); } catch {}
    throw error;
  }
}

export function loadStructuredCheckpoint(projectRoot, reference, dependencies = {}) {
  const paths = structuredRunPaths(projectRoot, reference);
  const exists = dependencies.existsSync ?? existsSync;
  const read = dependencies.readFileSync ?? readFileSync;
  if (!exists(paths.checkpointPath)) return { paths, checkpoint: null };
  let checkpoint;
  try {
    checkpoint = JSON.parse(read(paths.checkpointPath, 'utf-8'));
  } catch {
    throw Object.assign(new Error('Structured checkpoint is unreadable.'), { code: 'checkpoint_invalid' });
  }
  assertStructuredCheckpointShape(checkpoint, paths.key);
  return { paths, checkpoint };
}

/** Find resumable runs without guessing which Pending row still exists. */
export function listIncompleteStructuredCheckpoints(projectRoot, dependencies = {}) {
  const root = resolve(projectRoot);
  const runsDir = join(root, STRUCTURED_RUNS_DIR);
  const exists = dependencies.existsSync ?? existsSync;
  const readDir = dependencies.readdirSync ?? readdirSync;
  const read = dependencies.readFileSync ?? readFileSync;
  if (!exists(runsDir)) return [];
  const found = [];
  for (const entry of readDir(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const checkpointPath = join(runsDir, entry.name, 'checkpoint.json');
    if (!exists(checkpointPath)) continue;
    try {
      const checkpoint = JSON.parse(read(checkpointPath, 'utf-8'));
      assertStructuredCheckpointShape(checkpoint, entry.name);
      if (checkpoint.status === 'completed') continue;
      found.push({
        paths: structuredRunPaths(root, checkpoint.entry.reference),
        checkpoint,
      });
    } catch {
      // Explicit --entry still surfaces invalid checkpoints. Auto-resume only
      // considers checkpoints whose identity can be proven locally.
    }
  }
  return found;
}

export function saveStructuredCheckpoint(paths, checkpoint, dependencies = {}) {
  const safe = { ...checkpoint, version: STRUCTURED_CHECKPOINT_VERSION, runKey: paths.key };
  writePrivateAtomic(paths.checkpointPath, `${JSON.stringify(safe, null, 2)}\n`, dependencies);
  return safe;
}

export function saveValidatedResponse(paths, task, payload, dependencies = {}) {
  if (!['evaluation', 'cv'].includes(task)) throw new Error('Response task must be evaluation or cv.');
  const path = task === 'evaluation' ? paths.evaluationResponsePath : paths.cvResponsePath;
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  writePrivateAtomic(path, content, dependencies);
  return { path, hash: structuredHash(content) };
}

export function loadValidatedResponse(paths, task, expectedHash, dependencies = {}) {
  const path = task === 'evaluation' ? paths.evaluationResponsePath : paths.cvResponsePath;
  const read = dependencies.readFileSync ?? readFileSync;
  const content = read(path, 'utf-8');
  if (expectedHash && structuredHash(content) !== expectedHash) {
    throw Object.assign(new Error(`Stored ${task} response does not match its checkpoint.`), {
      code: 'checkpoint_incompatible',
    });
  }
  try {
    return JSON.parse(content);
  } catch {
    throw Object.assign(new Error(`Stored ${task} response is unreadable.`), {
      code: 'checkpoint_incompatible',
    });
  }
}

export function assertCheckpointInputs(checkpoint, inputs) {
  const actual = structuredHash(inputs);
  if (!HASH_RE.test(String(checkpoint?.inputsHash ?? '')) || checkpoint.inputsHash !== actual) {
    throw Object.assign(new Error('Structured checkpoint inputs changed.'), {
      code: 'checkpoint_incompatible',
    });
  }
  return actual;
}

/**
 * Acquire the per-entry lock. Dead owners are recoverable through the shared
 * PID/token/inode guarded protocol. Ownerless locks are never age-reclaimed.
 */
export async function acquireStructuredRunLock(paths, dependencies = {}) {
  ensurePrivateDir(paths.runDir);
  const acquire = dependencies.acquirePipelineLock ?? acquirePipelineLock;
  return acquire(paths.lockTarget, {
    timeoutMs: 50,
    retryMs: 5,
    maxWaitMs: 250,
    staleMs: Number.MAX_SAFE_INTEGER,
    allowOwnerlessRecovery: false,
  });
}
