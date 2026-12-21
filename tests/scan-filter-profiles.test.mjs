import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { spawnSync } from 'child_process';
import * as yaml from 'js-yaml';

import { NODE, ROOT } from './helpers.mjs';
import {
  FILTER_PROFILE_ALLOWED_KEYS,
  resolveFilterPolicy,
  validateFilterProfiles,
} from '../scan-filter-policy.mjs';
import { buildContentFilter, matchedTitleKeywords } from '../scan.mjs';

const TRACKER = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
`;

function baseConfig() {
  return {
    title_filter: { positive: ['Engineer'], negative: ['Intern'] },
    content_filter: { positive: ['platform'] },
    location_filter: { block: ['London'] },
    filter_profiles: {
      internships: {
        title_filter: { positive: ['Software'] },
        content_filter: {
          positive: ['never-fallback'],
          by_title_keyword: {
            Software: { positive: ['react'] },
          },
        },
      },
    },
    tracked_companies: [
      {
        name: 'Profile Source A',
        provider: 'lever',
        api: 'https://api.lever.co/v0/postings/profile-a',
        filter_profile: 'internships',
      },
      {
        name: 'Profile Source B',
        provider: 'lever',
        api: 'https://api.lever.co/v0/postings/profile-b',
      },
    ],
  };
}

function makeSandbox(config = baseConfig()) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-filter-profiles-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'data', 'applications.md'), TRACKER, 'utf-8');
  const portals = join(dir, 'portals.yml');
  writeFileSync(portals, yaml.dump(config, { lineWidth: 120, noRefs: true }), 'utf-8');
  return { dir, portals };
}

function runScan(sandbox, args = [], extraEnv = {}) {
  const preload = pathToFileURL(join(ROOT, 'tests', 'fixtures', 'filter-profile-fetch.mjs')).href;
  const childEnv = { ...process.env };
  for (const key of [
    'CAREER_OPS_PORTALS',
    'CAREER_OPS_PROFILE',
    'CAREER_OPS_PIPELINE',
    'CAREER_OPS_SCAN_HISTORY',
    'FILTER_PROFILE_FETCH_MARKER',
  ]) delete childEnv[key];
  const priorNodeOptions = childEnv.NODE_OPTIONS ? `${childEnv.NODE_OPTIONS} ` : '';
  return spawnSync(NODE, [join(ROOT, 'scan.mjs'), '--quiet', ...args], {
    cwd: sandbox.dir,
    env: {
      ...childEnv,
      NODE_OPTIONS: `${priorNodeOptions}--import=${preload}`,
      CAREER_OPS_PORTALS: sandbox.portals,
      CAREER_OPS_PROFILE: join(sandbox.dir, 'missing-profile.yml'),
      ...extraEnv,
    },
    encoding: 'utf-8',
  });
}

function output(result) {
  return `${result.stdout || ''}${result.stderr || ''}`;
}

function pipelineRows(dir) {
  const file = join(dir, 'data', 'pipeline.md');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8').split('\n').filter(line => /^- \[ \] https?:/.test(line));
}

function historyRows(dir) {
  const file = join(dir, 'data', 'scan-history.tsv');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8').trim().split('\n').slice(1);
}

test('source without a profile resolves the original global filter objects', () => {
  const config = baseConfig();
  const policy = resolveFilterPolicy(config, config.tracked_companies[1]);
  assert.equal(policy.profileName, null);
  assert.strictEqual(policy.titleFilter, config.title_filter);
  assert.strictEqual(policy.contentFilter, config.content_filter);
});

test('profile replaces its title/content blocks and exposes only the approved keys', () => {
  const config = baseConfig();
  const policy = resolveFilterPolicy(config, config.tracked_companies[0]);
  assert.deepEqual(FILTER_PROFILE_ALLOWED_KEYS, ['title_filter', 'content_filter']);
  assert.strictEqual(policy.titleFilter, config.filter_profiles.internships.title_filter);
  assert.strictEqual(policy.contentFilter, config.filter_profiles.internships.content_filter);
});

test('partial profiles inherit omitted blocks but never deep-merge inner fields', () => {
  const config = baseConfig();
  config.filter_profiles.internships = { title_filter: { positive: ['Software'] } };
  const policy = resolveFilterPolicy(config, config.tracked_companies[0]);
  assert.strictEqual(policy.contentFilter, config.content_filter);
  assert.deepEqual(policy.titleFilter, { positive: ['Software'] });
  assert.equal(policy.titleFilter.negative, undefined);
});

test('content_filter.by_title_keyword uses the effective profile title keywords', () => {
  const config = baseConfig();
  const policy = resolveFilterPolicy(config, config.tracked_companies[0]);
  const matched = matchedTitleKeywords('Software Intern', policy.titleFilter);
  const filter = buildContentFilter(policy.contentFilter);
  assert.deepEqual(matched, ['Software']);
  assert.equal(filter('React application work', matched), true);
  assert.equal(filter('Legacy COBOL testing', matched), false);
  assert.equal(filter('React application work', matchedTitleKeywords('Software Intern', config.title_filter)), false);
});

test('invalid profile shapes, unknown strong keys, and case-mismatched references are rejected', () => {
  const config = baseConfig();
  config.filter_profiles.internships.location_filter = { allow: ['Cordoba'] };
  config.filter_profiles['   '] = [];
  config.job_boards = [{ name: 'Case-sensitive board', filter_profile: 'Internships' }];
  const { errors } = validateFilterProfiles(config);
  assert.ok(errors.some(e => e.path === 'filter_profiles.internships.location_filter'));
  assert.ok(errors.some(e => e.message.includes('profile names must be non-empty')));
  assert.ok(errors.some(e => e.path === 'job_boards[0].filter_profile' && e.message.includes('Internships')));
});

test('disabled tracked_companies entries may reference an unknown profile', () => {
  const config = baseConfig();
  config.tracked_companies.push({
    name: 'Disabled tracked source',
    enabled: false,
    filter_profile: 'does-not-exist',
  });
  const { errors } = validateFilterProfiles(config);
  assert.ok(!errors.some(e => e.path === 'tracked_companies[2].filter_profile'));
});

test('disabled job_boards entries may reference an unknown profile', () => {
  const config = baseConfig();
  config.job_boards = [{
    name: 'Disabled board',
    enabled: false,
    filter_profile: 'does-not-exist',
  }];
  const { errors } = validateFilterProfiles(config);
  assert.ok(!errors.some(e => e.path === 'job_boards[0].filter_profile'));
});

test('two sources use different policies while strong filters, counters, and dedup stay global', () => {
  const sb = makeSandbox();
  try {
    const result = runScan(sb);
    const all = output(result);
    assert.equal(result.status, 0, all);
    assert.match(all, /Companies scanned:\s+2/);
    assert.match(all, /Total jobs found:\s+9/);
    assert.match(all, /Filtered by title:\s+2 removed/);
    assert.match(all, /Filtered by location:\s+1 removed/);
    assert.match(all, /Filtered by content:\s+2 removed/);
    assert.match(all, /Duplicates:\s+2 skipped/);
    assert.match(all, /New offers added:\s+2/);

    const pipeline = pipelineRows(sb.dir);
    assert.equal(pipeline.length, 2);
    assert.ok(pipeline.some(line => line.includes('Profile Source A | Software Intern')));
    assert.ok(pipeline.some(line => line.includes('Profile Source B | Senior Engineer')));
    assert.equal(historyRows(sb.dir).length, 2);
    assert.ok(!readFileSync(join(sb.dir, 'data', 'scan-history.tsv'), 'utf-8').includes('/london'));
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('--company preserves source selection and its effective policy', () => {
  const sb = makeSandbox();
  try {
    const result = runScan(sb, ['--company', 'Profile Source A']);
    const all = output(result);
    assert.equal(result.status, 0, all);
    assert.match(all, /Companies scanned:\s+1/);
    assert.match(all, /Total jobs found:\s+6/);
    assert.match(all, /Filtered by title:\s+1 removed/);
    assert.match(all, /Filtered by content:\s+1 removed/);
    assert.equal(pipelineRows(sb.dir).length, 1);
    assert.ok(pipelineRows(sb.dir)[0].includes('Software Intern'));
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('an unknown profile fails before provider fetch and names profile plus entry', () => {
  const config = baseConfig();
  config.tracked_companies[0].filter_profile = 'missing-profile';
  const sb = makeSandbox(config);
  const marker = join(sb.dir, 'provider-fetch.marker');
  try {
    const result = runScan(sb, [], { FILTER_PROFILE_FETCH_MARKER: marker });
    const all = output(result);
    assert.notEqual(result.status, 0);
    assert.match(all, /missing-profile/);
    assert.match(all, /Profile Source A/);
    assert.equal(existsSync(marker), false, 'provider fetch must not run for invalid profiles');
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('a forbidden strong filter fails before provider fetch', () => {
  const config = baseConfig();
  config.filter_profiles.internships.location_filter = { allow: ['Cordoba'] };
  const sb = makeSandbox(config);
  const marker = join(sb.dir, 'provider-fetch.marker');
  try {
    const result = runScan(sb, [], { FILTER_PROFILE_FETCH_MARKER: marker });
    const all = output(result);
    assert.notEqual(result.status, 0);
    assert.match(all, /filter_profiles\.internships\.location_filter/);
    assert.equal(existsSync(marker), false, 'provider fetch must not run for forbidden profile keys');
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('a scalar title keyword list inside a profile fails before provider fetch', () => {
  const config = baseConfig();
  config.filter_profiles.internships.title_filter.positive = 'Software';
  const sb = makeSandbox(config);
  const marker = join(sb.dir, 'provider-fetch.marker');
  try {
    const result = runScan(sb, [], { FILTER_PROFILE_FETCH_MARKER: marker });
    const all = output(result);
    assert.notEqual(result.status, 0);
    assert.match(all, /filter_profiles\.internships\.title_filter\.positive/);
    assert.match(all, /must be an array/);
    assert.equal(existsSync(marker), false, 'provider fetch must not run for scalar profile keyword lists');
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});

test('historical configurations without filter_profiles keep identical scan output', () => {
  const oldConfig = baseConfig();
  delete oldConfig.filter_profiles;
  oldConfig.tracked_companies = [oldConfig.tracked_companies[1]];
  const inertConfig = structuredClone(oldConfig);
  inertConfig.filter_profiles = { unused: { title_filter: { positive: ['Unused'] } } };
  const oldSb = makeSandbox(oldConfig);
  const inertSb = makeSandbox(inertConfig);
  try {
    const before = runScan(oldSb, ['--dry-run']);
    const after = runScan(inertSb, ['--dry-run']);
    assert.equal(before.status, 0, output(before));
    assert.equal(after.status, 0, output(after));
    assert.equal(before.stdout, after.stdout);
  } finally {
    rmSync(oldSb.dir, { recursive: true, force: true });
    rmSync(inertSb.dir, { recursive: true, force: true });
  }
});

test('the complete portals template passes validate-portals', () => {
  const result = spawnSync(NODE, ['validate-portals.mjs', '--file', 'templates/portals.example.yml'], {
    cwd: ROOT,
    encoding: 'utf-8',
  });
  assert.equal(result.status, 0, output(result));
  assert.match(output(result), /0 errors/);
});

test('validate-portals checks profile keys and references in job_boards', () => {
  const config = baseConfig();
  config.filter_profiles.internships.salary_filter = { min: 1 };
  config.job_boards = [{ name: 'Unknown profile board', filter_profile: 'Internships' }];
  const sb = makeSandbox(config);
  try {
    const result = spawnSync(NODE, ['validate-portals.mjs', '--file', sb.portals], {
      cwd: ROOT,
      encoding: 'utf-8',
    });
    const all = output(result);
    assert.notEqual(result.status, 0);
    assert.match(all, /filter_profiles\.internships\.salary_filter/);
    assert.match(all, /job_boards\[0\]\.filter_profile/);
    assert.match(all, /Internships/);
  } finally {
    rmSync(sb.dir, { recursive: true, force: true });
  }
});
