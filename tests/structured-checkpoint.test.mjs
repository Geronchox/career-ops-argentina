import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  statSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  acquireStructuredRunLock,
  assertCheckpointInputs,
  listIncompleteStructuredCheckpoints,
  loadStructuredCheckpoint,
  loadValidatedResponse,
  saveStructuredCheckpoint,
  saveValidatedResponse,
  structuredHash,
  structuredRunPaths,
} from '../lib/structured-checkpoint.mjs';

function fixture() {
  return mkdtempSync(join(tmpdir(), 'career-ops-checkpoint-'));
}

test('checkpoint and validated responses are private, atomic, and hash-checked', () => {
  const root = fixture();
  try {
    const paths = structuredRunPaths(root, 'https://jobs.invalid/900001');
    assert.equal(paths.jobCapturePath, join(paths.runDir, 'job.capture.json'));
    saveStructuredCheckpoint(paths, {
      status: 'running',
      entry: { reference: 'https://jobs.invalid/900001' },
      inputsHash: structuredHash({ immutable: true }),
      tasks: {},
      publication: {},
    });
    const saved = saveValidatedResponse(paths, 'evaluation', { status: 'completed', score: 4.1 });
    // Windows reports POSIX mode bits from ACLs; chmod cannot set 0700/0600 there.
    if (process.platform !== 'win32') {
      assert.equal(statSync(paths.runDir).mode & 0o777, 0o700);
      assert.equal(statSync(paths.checkpointPath).mode & 0o777, 0o600);
      assert.equal(statSync(paths.evaluationResponsePath).mode & 0o777, 0o600);
    }
    assert.deepEqual(loadValidatedResponse(paths, 'evaluation', saved.hash), {
      status: 'completed', score: 4.1,
    });
    assert.throws(
      () => loadValidatedResponse(paths, 'evaluation', '0'.repeat(64)),
      /does not match its checkpoint/,
    );
    assert.equal(existsSync(`${paths.checkpointPath}.tmp`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('immutable inputs reject capture changes while mutable publication state is irrelevant', () => {
  const immutable = {
    identity: { url: 'https://jobs.invalid/900002' },
    source: 'same',
    localSourcePacket: {
      jobCapture: { path: 'data/.structured-runs/key/job.capture.json', content: 'Original JD' },
    },
  };
  const checkpoint = {
    inputsHash: structuredHash(immutable),
    publication: { pipelineFinalized: false, trackerPublished: false },
  };
  checkpoint.publication = { pipelineFinalized: true, trackerPublished: true };
  assert.equal(assertCheckpointInputs(checkpoint, immutable), checkpoint.inputsHash);
  assert.throws(
    () => assertCheckpointInputs(checkpoint, { ...immutable, source: 'changed' }),
    /inputs changed/,
  );
  assert.throws(
    () => assertCheckpointInputs(checkpoint, {
      ...immutable,
      localSourcePacket: {
        jobCapture: { ...immutable.localSourcePacket.jobCapture, content: 'Changed JD' },
      },
    }),
    /inputs changed/,
  );
});

test('auto-resume returns only valid incomplete checkpoints', () => {
  const root = fixture();
  try {
    for (const [reference, status] of [
      ['https://jobs.invalid/900003', 'running'],
      ['https://jobs.invalid/900004', 'completed'],
    ]) {
      const paths = structuredRunPaths(root, reference);
      saveStructuredCheckpoint(paths, {
        status,
        entry: { reference },
        inputsHash: structuredHash({ reference }),
        tasks: {},
        publication: {},
      });
    }
    const found = listIncompleteStructuredCheckpoints(root);
    assert.equal(found.length, 1);
    assert.equal(found[0].checkpoint.entry.reference, 'https://jobs.invalid/900003');
    assert.equal(loadStructuredCheckpoint(root, 'https://jobs.invalid/900003').checkpoint.status, 'running');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resume reclaims a dead PID lock but never removes an active lock', async () => {
  const root = fixture();
  try {
    const deadPaths = structuredRunPaths(root, 'https://jobs.invalid/900005');
    mkdirSync(`${deadPaths.lockTarget}.lock`, { recursive: true });
    writeFileSync(join(`${deadPaths.lockTarget}.lock`, 'owner.json'), JSON.stringify({
      pid: 99_999_999, token: 'dead', started_at: '2000-01-01T00:00:00.000Z',
    }));
    const recovered = await acquireStructuredRunLock(deadPaths);
    recovered.release();

    const livePaths = structuredRunPaths(root, 'https://jobs.invalid/900006');
    mkdirSync(`${livePaths.lockTarget}.lock`, { recursive: true });
    writeFileSync(join(`${livePaths.lockTarget}.lock`, 'owner.json'), JSON.stringify({
      pid: process.pid, token: 'live', started_at: '2000-01-01T00:00:00.000Z',
    }));
    await assert.rejects(() => acquireStructuredRunLock(livePaths), /lock timeout/);
    assert.equal(readFileSync(join(`${livePaths.lockTarget}.lock`, 'owner.json'), 'utf-8').includes('live'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ownerless structured locks are not reclaimed from age alone', async () => {
  const root = fixture();
  try {
    const paths = structuredRunPaths(root, 'https://jobs.invalid/900007');
    const lockDir = `${paths.lockTarget}.lock`;
    mkdirSync(lockDir, { recursive: true });
    chmodSync(lockDir, 0o700);
    utimesSync(lockDir, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
    await assert.rejects(() => acquireStructuredRunLock(paths), /lock timeout/);
    assert.equal(existsSync(lockDir), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
