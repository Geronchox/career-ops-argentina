import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as yaml from 'js-yaml';
import provider from '../providers/hiringroom.mjs';
import { probeProvider } from '../verify-portals.mjs';
import { buildTrustValidator } from '../providers/_trust-validator.mjs';
import { ORIGIN, A, C, postingUrl, card } from './fixtures/hiringroom-pages.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'scan-hiringroom-'));
  mkdirSync(join(dir, 'data'));
  writeFileSync(join(dir, 'data/applications.md'), '# Applications\n\n| # | Date | Company | Role | Score | Status | PDF | Report | Notes |\n|---|------|---------|------|-------|--------|-----|--------|-------|\n');
  writeFileSync(join(dir, 'portals.yml'), yaml.dump({
    title_filter: { positive: ['Global filter deliberately replaced'] },
    filter_profiles: { juniors: { title_filter: { positive: ['Desarrollador'], negative: ['Senior'] }, content_filter: { positive: ['React'] } } },
    tracked_companies: [{ name: 'Example Company', careers_url: ORIGIN + '/jobs', provider: 'hiringroom', filter_profile: 'juniors' }],
  }));
  return dir;
}
function run(dir, args = [], overrides = {}) {
  return spawnSync(process.execPath, [join(ROOT, 'scan.mjs'), '--quiet', ...args], {
    cwd: dir, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(join(ROOT, 'tests/fixtures/hiringroom-fetch.mjs')).href,
      CAREER_OPS_PORTALS: join(dir, 'portals.yml'), CAREER_OPS_PROFILE: join(dir, 'missing-profile.yml'),
      CAREER_OPS_SCAN_HISTORY: join(dir, 'data/scan-history.tsv'), CAREER_OPS_PIPELINE: join(dir, 'data/pipeline.md'),
      HIRINGROOM_TEST_REQUESTS: join(dir, 'requests.txt'), HIRINGROOM_TEST_DENIED: '0', ...overrides },
  });
}

test('HiringRoom dry run uses source profile, full-JD content filtering and title prefetch pruning', () => {
  const dir = sandbox();
  try {
    const r = run(dir, ['--dry-run', '--company', 'Example Company']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\+ Example Company \| Desarrollador Junior/);
    assert.doesNotMatch(r.stdout, /\+ Example Company \| Desarrollador QA Junior/);
    assert.match(r.stdout, /1 title skip\(s\)/);
    const requests = readFileSync(join(dir, 'requests.txt'), 'utf8');
    assert.ok(!requests.includes(postingUrl(C)), 'rejected listing never incurs detail I/O');
    assert.equal(requests.split('\n').filter(x => x === postingUrl(A)).length, 1, 'duplicate card across pages fetched once');
    assert.equal(existsSync(join(dir, 'data/pipeline.md')), false);
    assert.equal(existsSync(join(dir, 'data/scan-history.tsv')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('HiringRoom scan persists canonical URL and existing history prevents repeated pipeline additions', () => {
  const dir = sandbox();
  try {
    for (let pass = 0; pass < 2; pass++) {
      const r = run(dir);
      assert.equal(r.status, 0, r.stdout + r.stderr);
    }
    const pipeline = readFileSync(join(dir, 'data/pipeline.md'), 'utf8');
    const rows = pipeline.split('\n').filter(x => x.startsWith('- [ ]'));
    assert.equal(rows.length, 1); assert.ok(rows[0].includes(postingUrl(A)));
    const history = readFileSync(join(dir, 'data/scan-history.tsv'), 'utf8');
    assert.match(history, /hiringroom-api/); assert.ok(history.includes(postingUrl(A)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('HiringRoom 403 is surfaced as a source error with no pipeline additions or retry', () => {
  const dir = sandbox();
  try {
    const r = run(dir, ['--dry-run'], { HIRINGROOM_TEST_DENIED: '1' });
    assert.match(r.stdout + r.stderr, /403|Forbidden/);
    assert.doesNotMatch(r.stdout, /\+ Example Company/);
    const requests = readFileSync(join(dir, 'requests.txt'), 'utf8').trim().split('\n');
    assert.equal(requests.filter(x => x === postingUrl(A)).length, 1);
    assert.equal(existsSync(join(dir, 'data/pipeline.md')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('real portal probe reports listing reachability without full-JD requests', async () => {
  const calls = [];
  const result = await probeProvider({ name: 'Example', careers_url: ORIGIN + '/jobs' }, provider, {
    sleep: async () => {}, fetchJson: async () => { throw new Error('unexpected JSON'); },
    fetchText: async url => { calls.push(url); return url.endsWith('robots.txt') ? 'User-agent: *\nAllow: /' : card(); },
  });
  assert.equal(result.status, 'live'); assert.equal(result.jobCount, 1); assert.equal(calls.length, 2);
});

test('HiringRoom is recognized as an ATS without suppressing lookalike-domain mismatches', () => {
  const validate = buildTrustValidator({ enabled: true });
  assert.deepEqual(validate({ company: 'Unrelated employer label', url: postingUrl(A) }).flags, []);
  assert.ok(validate({ company: 'Unrelated employer label', url: 'https://hiringroom.com.evil.test/jobs' }).flags.includes('company_domain_mismatch'));
});
