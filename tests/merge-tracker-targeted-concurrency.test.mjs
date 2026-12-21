import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function runMerge(addition, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, 'merge-tracker.mjs'), '--addition', addition], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`merge exited ${code}: ${stderr || stdout}`));
    });
  });
}

test('targeted concurrent tracker merges preserve both read-modify-write updates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-targeted-merge-'));
  try {
    const tracker = join(root, 'data', 'applications.md');
    const additions = join(root, 'additions');
    mkdirSync(dirname(tracker), { recursive: true });
    mkdirSync(additions, { recursive: true });
    writeFileSync(tracker, [
      '# Applications Tracker', '',
      '| # | Date | Company | Role | Score | Status | PDF | Report | Notes | URL |',
      '|---|---|---|---|---|---|---|---|---|---|',
    ].join('\n'));
    const left = join(additions, '900501-left.tsv');
    const right = join(additions, '900502-right.tsv');
    writeFileSync(left, '900501\t2099-01-01\tLeft Fixture\tEngineer\tEvaluated\t4.1/5\t❌\t[900501](reports/900501-left-2099-01-01.md)\tReview\thttps://jobs.invalid/900501\n');
    writeFileSync(right, '900502\t2099-01-01\tRight Fixture\tEngineer\tEvaluated\t4.2/5\t❌\t[900502](reports/900502-right-2099-01-01.md)\tReview\thttps://jobs.invalid/900502\n');
    const env = {
      ...process.env,
      CAREER_OPS_TRACKER: tracker,
      CAREER_OPS_ADDITIONS: additions,
      CAREER_OPS_BATCH_STATE: join(root, 'batch-state.tsv'),
      CAREER_OPS_MERGE_HOLD_MS: '80',
      CAREER_OPS_TRACKER_LOCK_TIMEOUT_MS: '5000',
      CAREER_OPS_TRACKER_LOCK_RETRY_MS: '5',
    };
    await Promise.all([runMerge(left, env), runMerge(right, env)]);
    const final = readFileSync(tracker, 'utf-8');
    assert.equal((final.match(/\| 900501 \|/g) ?? []).length, 1);
    assert.equal((final.match(/\| 900502 \|/g) ?? []).length, 1);
    assert.equal((final.match(/https:\/\/jobs\.invalid\/90050[12]/g) ?? []).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
