import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  gcStaleReportReservations,
  releaseReportNumbers,
  reserveReportNumbers,
} from '../reserve-report-num.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-reservation-'));
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'reports'), { recursive: true });
  writeFileSync(join(root, 'data', 'applications.md'), [
    '# Applications Tracker', '',
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes | URL |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ].join('\n'));
  writeFileSync(join(root, 'reports', '900200-existing-2099-01-01.md'), '# fixture\n');
  return root;
}

test('resume recovers the original owner reservation instead of allocating again', async () => {
  const root = fixture();
  try {
    const first = await reserveReportNumbers(1, { rootDir: root, ownerId: 'run-fixture-a' });
    const resumed = await reserveReportNumbers(1, { rootDir: root, ownerId: 'run-fixture-a' });
    assert.deepEqual([...resumed], [...first]);
    assert.equal(first[0], 900201);
    assert.equal(existsSync(join(root, 'reports', '900201-RESERVED.md')), true);
    assert.equal(await releaseReportNumbers([first[0]], {
      rootDir: root, ownerId: 'run-fixture-a',
    }), 1);
    assert.equal(existsSync(join(root, 'reports', '900201-RESERVED.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('durable owner reservations are not removed by age-only garbage collection', async () => {
  const root = fixture();
  try {
    const reserved = await reserveReportNumbers(1, { rootDir: root, ownerId: 'run-fixture-b' });
    assert.equal(await gcStaleReportReservations({ rootDir: root, maxAgeMs: 0 }), 0);
    assert.equal(existsSync(join(root, 'reports', `${reserved[0]}-RESERVED.md`)), true);
    await releaseReportNumbers([reserved[0]], { rootDir: root, ownerId: 'run-fixture-b' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent owners receive distinct report numbers', async () => {
  const root = fixture();
  try {
    const [left, right] = await Promise.all([
      reserveReportNumbers(1, { rootDir: root, ownerId: 'run-fixture-c' }),
      reserveReportNumbers(1, { rootDir: root, ownerId: 'run-fixture-d' }),
    ]);
    assert.notEqual(left[0], right[0]);
    await releaseReportNumbers([left[0]], { rootDir: root, ownerId: 'run-fixture-c' });
    await releaseReportNumbers([right[0]], { rootDir: root, ownerId: 'run-fixture-d' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
