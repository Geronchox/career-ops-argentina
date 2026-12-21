import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  UPDATE_REPOSITORY, UPDATE_BRANCH, USER_PATHS, updateRepositoryUrl,
  checkForUpdates, resolveApplyTarget, installUpdateDependencies, staleSystemFiles, updatePackageManager,
} from '../update-system.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCE = readFileSync(join(ROOT, 'update-system.mjs'), 'utf8');
const CANONICAL = 'https://github.com/' + UPDATE_REPOSITORY + '.git';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

function assertPersonalFiles(dir, expected) {
  for (const [file, content] of Object.entries(expected)) {
    assert.equal(readFileSync(join(dir, file), 'utf8'), content, file + ' must survive unchanged');
  }
}

test('only this fork can supply updates; SSH/HTTPS origin transports are reused', () => {
  assert.equal(UPDATE_REPOSITORY, 'Geronchox/career-ops-argentina');
  assert.equal(UPDATE_BRANCH, 'main');
  for (const url of [CANONICAL, 'git@github.com:Geronchox/career-ops-argentina.git',
    'ssh://git@github.com/Geronchox/career-ops-argentina.git']) {
    assert.equal(updateRepositoryUrl({ git: () => url }), url);
  }
  for (const url of ['https://github.com/santifer/career-ops.git', 'file:///tmp/other.git',
    'https://github.com/Geronchox/career-ops-argentina-other.git',
    'https://token@github.com/Geronchox/career-ops-argentina.git']) {
    assert.equal(updateRepositoryUrl({ git: () => url }), CANONICAL);
  }
  assert.equal(updateRepositoryUrl({ git: () => { throw new Error('no origin'); } }), CANONICAL);
});

test('configuration, credentials and candidate records are explicit user paths', () => {
  for (const path of ['cv.md', 'config/profile.yml', 'config/cv-facts.json',
    'config/benchmarks.yml', 'config/local-paths.txt', '.env', 'portals.yml', 'data/', 'reports/']) {
    assert.ok(USER_PATHS.includes(path), path);
  }
});

test('stale-file cleanup preserves local work while still removing obsolete system files', () => {
  const local = ['providers/mine.mjs', 'tests/my-stage.txt', 'test-fixtures/my-stage.txt',
    'providers/obsolete.mjs', 'data/private.md'];
  const remote = new Set(['providers/base.mjs']);
  const paths = ['providers/', 'tests/', 'test-fixtures/'];
  const protectedPaths = new Set(['providers\\mine.mjs', 'tests/my-stage.txt', 'test-fixtures/my-stage.txt']);
  assert.deepEqual(staleSystemFiles(local, remote, paths, ['data/'], protectedPaths), ['providers/obsolete.mjs']);
  assert.ok(staleSystemFiles(local, remote, paths, ['data/']).includes('providers/mine.mjs'),
    'the unprotected fixture must actually be a deletion candidate');
});

test('a private-repo authentication failure is distinct and never exposes stderr', () => {
  const fetches = [];
  const result = checkForUpdates({ localVersion: '1.29.0', git: (...args) => {
    if (args[0] === 'rev-parse') return args[1] === '--show-prefix' ? '' : SHA;
    if (args[0] === 'remote') return CANONICAL;
    if (args[0] === 'fetch') {
      fetches.push(args);
      throw Object.assign(new Error('fetch failed'), { stderr: 'Authentication failed https://secret-token@github.com/' });
    }
    throw new Error('unexpected call');
  } });
  assert.equal(result.status, 'auth-required');
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0][2], CANONICAL);
  assert.ok(!JSON.stringify(result).includes('secret-token'));
});

test('unavailable network and a directory without Git do not claim up-to-date', () => {
  const offline = checkForUpdates({ localVersion: '1.29.0', git: (...args) => {
    if (args[0] === 'rev-parse') return args[1] === '--show-prefix' ? '' : SHA;
    if (args[0] === 'remote') return CANONICAL;
    throw new Error('Could not resolve host: github.com');
  } });
  assert.equal(offline.status, 'offline');
  let calls = 0;
  const notGit = checkForUpdates({ localVersion: '1.29.0', git: () => {
    calls++;
    throw new Error('not a git repository');
  } });
  assert.equal(notGit.status, 'not-a-git-checkout');
  assert.equal(calls, 1);
});

test('a copied folder nested in a checkout never checks the network', () => {
  const calls = [];
  const result = checkForUpdates({ localVersion: '1.29.0', git: (...args) => {
    calls.push(args);
    assert.deepEqual(args, ['rev-parse', '--show-prefix']);
    return '.tmp-script-test-fixture/';
  } });
  assert.equal(result.status, 'not-a-git-checkout');
  assert.equal(calls.length, 1);
});

test('an invalid remote VERSION does not hide an access error or report ready', () => {
  const result = checkForUpdates({ localVersion: '1.29.0', git: (...args) => {
    if (args[0] === 'rev-parse') return args[1] === '--show-prefix' ? '' : SHA;
    if (args[0] === 'remote') return CANONICAL;
    if (args[0] === 'fetch') return '';
    if (args[0] === 'show') return 'not-a-version';
    throw new Error('unexpected call');
  } });
  assert.equal(result.status, 'no-remote-version');
});

test('self-reexec uses its original commit even if main/FETCH_HEAD changes', () => {
  const calls = [];
  const pinned = resolveApplyTarget(true, {
    env: { CAREER_OPS_UPDATE_TARGET_COMMIT: SHA }, argv: [],
    git: (...args) => {
      calls.push(args);
      if (args[0] !== 'cat-file') throw new Error('self-reexec must not fetch or read FETCH_HEAD');
      assert.equal(args[2], SHA + '^{commit}');
      return '';
    },
  });
  assert.equal(pinned, SHA);
  assert.equal(calls.length, 1);
});

test('--target validates the reviewed commit and rejects malformed/unrelated revisions', () => {
  const calls = [];
  const git = (...args) => {
    calls.push(args);
    if (args[0] === 'remote') return CANONICAL;
    if (args[0] === 'fetch' || args[0] === 'merge-base') return '';
    if (args[0] === 'rev-parse') return OTHER_SHA;
    if (args[0] === 'show') return '1.29.0';
    throw new Error('unexpected call');
  };
  assert.equal(resolveApplyTarget(false, { env: {}, argv: ['--target', SHA], git }), SHA);
  assert.deepEqual(calls.find((a) => a[0] === 'merge-base'), ['merge-base', '--is-ancestor', SHA, OTHER_SHA]);
  assert.throws(() => resolveApplyTarget(false, { env: {}, argv: ['--target', '--force'], git }), /full Git commit SHA/);
  assert.throws(() => resolveApplyTarget(false, { env: {}, argv: ['--target'], git }), /full Git commit SHA/);
  assert.throws(() => resolveApplyTarget(false, { env: {}, argv: ['--target', SHA], git: (...args) => {
    if (args[0] === 'merge-base') throw new Error('not an ancestor');
    return git(...args);
  } }), /not available on the configured main branch/);
});

test('dependency failures stop the update instead of reporting a ready installation', () => {
  const commands = [];
  assert.throws(() => installUpdateDependencies({ root: '/fixture', execSync: (cmd) => {
    commands.push(cmd);
    throw new Error('npm failed');
  } }), /Update incomplete: npm install failed/);
  assert.deepEqual(commands, ['npm install --silent']);
  assert.throws(() => installUpdateDependencies({ root: '/fixture', execSync: (cmd) => {
    if (cmd.startsWith('npx ')) throw new Error('browser failed');
  } }), /Update incomplete: Playwright installation failed/);
});

// Real Git + real CLI apply/reexec/rollback, with a local origin and fake
// package executables. No GitHub requests, model calls or package downloads.
// A small manifest isolates the mechanism while executing the production code.
function fixture({ pnpm = false } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'career-fork-update-'));
  const origin = join(work, 'origin');
  const install = join(work, 'install');
  const bin = join(work, 'bin');
  mkdirSync(origin);
  mkdirSync(bin);
  const cfg = join(work, 'gitconfig');
  writeFileSync(cfg,
    '[user]\n\tname = updater-test\n\temail = updater-test@example.test\n' +
    '[commit]\n\tgpgsign = false\n' +
    '[core]\n\tautocrlf = false\n' +
    '[url "' + pathToFileURL(origin).href + '"]\n\tinsteadOf = ' + CANONICAL + '\n');
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
    GIT_TERMINAL_PROMPT: '0', PATH: bin + delimiter + process.env.PATH,
    UPDATER_TEST_COMMAND_LOG: join(work, 'commands.log'),
  };
  delete env.GIT_CONFIG_PARAMETERS;
  delete env.GIT_CONFIG;
  delete env.CAREER_OPS_UPDATE_REEXEC;
  delete env.CAREER_OPS_UPDATE_TARGET_COMMIT;
  delete env.CAREER_OPS_UPDATE_BACKUP_BRANCH;
  delete env.CAREER_OPS_UPDATE_FORCE;
  delete env.CAREER_OPS_UPDATE_PACKAGE_MANAGER;
  delete env.UPDATER_TEST_FAIL_NPM;
  delete env.UPDATER_TEST_FAIL_PNPM;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const git = (cwd, ...args) => execFileSync('git', args, {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
  }).trim();
  const write = (dir, file, content) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  };
  for (const exe of ['npm', 'npx', 'pnpm']) {
    const failureVar = exe === 'pnpm' ? 'UPDATER_TEST_FAIL_PNPM' : exe === 'npm' ? 'UPDATER_TEST_FAIL_NPM' : null;
    const shell = '#!/bin/sh\n' + `printf '%s %s\\n' '${exe}' "$*" >> "$UPDATER_TEST_COMMAND_LOG"\n` +
      (failureVar ? `if [ "$${failureVar}" = "1" ]; then exit 9; fi\n` : '') + 'exit 0\n';
    const cmd = '@echo off\r\n' + `echo ${exe} %*>> "%UPDATER_TEST_COMMAND_LOG%"\r\n` +
      (failureVar ? `if "%${failureVar}%"=="1" exit /b 9\r\n` : '') + 'exit /b 0\r\n';
    writeFileSync(join(bin, exe), shell);
    chmodSync(join(bin, exe), 0o755);
    writeFileSync(join(bin, exe + '.cmd'), cmd);
  }
  const basePaths = ['update-system.mjs', 'VERSION', 'scan.mjs', 'providers/', 'scaffolder/', 'tests/', 'test-fixtures/',
    ...(pnpm ? ['package.json', 'pnpm-lock.yaml'] : [])];
  const code = (extra = []) => SOURCE
    .replace(/const SYSTEM_PATHS = \[[\s\S]*?\n\];/, 'const SYSTEM_PATHS = ' + JSON.stringify([...basePaths, ...extra]) + ';')
    .replace(/const BOOTSTRAP_PATHS = \[[\s\S]*?\n\];/, 'const BOOTSTRAP_PATHS = [];');
  git(origin, 'init', '-q', '-b', 'main', '.');
  write(origin, 'update-system.mjs', code());
  write(origin, 'VERSION', '1.29.0\n');
  if (pnpm) {
    write(origin, 'package.json', '{"name":"updater-fixture","version":"1.0.0"}\n');
    write(origin, 'pnpm-lock.yaml', 'lockfileVersion: 9.0\nimporters: {}\n');
  }
  write(origin, 'scan.mjs', '// scanner baseline\n');
  write(origin, 'providers/base.mjs', 'export default {};\n');
  write(origin, 'tests/base.txt', 'shared test scaffold\n');
  write(origin, 'test-fixtures/base.txt', 'shared fixture scaffold\n');
  write(origin, 'scaffolder/bin/skill-entrypoints.mjs', 'export function ensureSkillEntrypoints() { return []; }\n');
  write(origin, '.gitignore', 'cv.md\n.env\nportals.yml\nconfig/profile.yml\nconfig/cv-facts.json\ndata/\nreports/\noutput/\n*.bak*\n.update-lock\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'fixture baseline');
  git(work, 'clone', '-q', origin, install);
  git(install, 'remote', 'set-url', 'origin', CANONICAL);
  const personal = {
    'cv.md': 'Candidate fixture only\n',
    '.env': 'FAKE_ONLY_KEY=not-a-real-secret\n',
    'config/profile.yml': 'name: Candidate fixture\n',
    'config/cv-facts.json': '{"fixture":true}\n',
    'portals.yml': 'tracked_companies: []\n',
    'data/applications.md': '| personal tracker |\n',
    'reports/local.md': 'personal report\n',
    'output/local.txt': 'personal output\n',
  };
  for (const [file, content] of Object.entries(personal)) write(install, file, content);
  const cli = (args, extraEnv = {}) => execFileSync(process.execPath, ['update-system.mjs', ...args], {
    cwd: install, env: { ...env, ...extraEnv }, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000,
  }).trim();
  const publish = () => {
    write(origin, 'providers/new.mjs', "import { helper } from '../lib/new-helper.mjs';\nexport default { helper };\n");
    write(origin, 'lib/new-helper.mjs', 'export const helper = 42;\n');
    write(origin, 'update-system.mjs', code(['lib/new-helper.mjs']));
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', 'new provider and helper, same VERSION');
    return git(origin, 'rev-parse', 'HEAD');
  };
  const commands = () => readFileSync(env.UPDATER_TEST_COMMAND_LOG, 'utf8').trim().split(/\r?\n/).map(line => line.trim());
  return { work, origin, install, git, write, personal, cli, publish, commands };
}

test('same-version update arrives in one apply, preserves user files and rolls back new modules', () => {
  const f = fixture();
  try {
    const remote = f.publish();
    const before = JSON.parse(f.cli(['check']));
    assert.equal(before.status, 'update-available');
    assert.equal(before.reason, 'system-files-changed');
    assert.equal(before.local, before.remote);
    assert.equal(before.remote_commit, remote);
    assert.match(before.change_summary, /new-helper/);
    assertPersonalFiles(f.install, f.personal);

    // A local scanner tweak must remain excluded from the system update.
    f.write(f.install, 'scan.mjs', '// my local scanner tweak\n');
    const output = f.cli(['apply', '--target', remote]);
    assert.match(output, /Update complete/);
    assert.ok(existsSync(join(f.install, 'providers/new.mjs')));
    assert.ok(existsSync(join(f.install, 'lib/new-helper.mjs')));
    assert.equal(readFileSync(join(f.install, 'scan.mjs'), 'utf8'), '// my local scanner tweak\n');
    assertPersonalFiles(f.install, f.personal);
    assert.equal(JSON.parse(f.cli(['check'])).status, 'up-to-date');

    f.write(f.install, 'providers/local-experiment.mjs', '// untracked personal experiment\n');
    const rollback = f.cli(['rollback']);
    assert.match(rollback, /Rollback complete/);
    assert.ok(!existsSync(join(f.install, 'providers/new.mjs')));
    assert.ok(!existsSync(join(f.install, 'lib/new-helper.mjs')));
    assert.ok(existsSync(join(f.install, 'providers/local-experiment.mjs')));
    assertPersonalFiles(f.install, f.personal);
    // Rollback owns shared code; the pre-update unstaged tweak is recoverable
    // via the WIP ref/.bak, rather than being part of the committed baseline.
    assert.equal(f.git(f.install, 'diff', '--cached', '--name-only'), '');
    assert.ok(!existsSync(join(f.install, '.update-lock')));
  } finally {
    rmSync(f.work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('real apply returns failure on dependency errors, preserves data and releases the lock', () => {
  const f = fixture();
  try {
    f.publish();
    const staged = {
      'providers/my-prestaged-fixture.mjs': '// staged before update\n',
      'tests/my-prestaged-fixture.txt': 'test staged before update\n',
      'test-fixtures/my-prestaged-fixture.txt': 'fixture staged before update\n',
    };
    for (const [file, content] of Object.entries(staged)) {
      f.write(f.install, file, content);
      f.git(f.install, 'add', file);
    }
    let failure;
    try { f.cli(['apply'], { UPDATER_TEST_FAIL_NPM: '1' }); } catch (error) { failure = error; }
    assert.ok(failure, 'dependency error must produce a nonzero process exit');
    const output = String(failure.stdout || '') + String(failure.stderr || '');
    assert.match(output, /Update incomplete: npm install failed/);
    assert.doesNotMatch(output, /Update complete:/);
    assertPersonalFiles(f.install, f.personal);
    assertPersonalFiles(f.install, staged); // Must survive apply, before any rollback.
    assert.ok(!existsSync(join(f.install, '.update-lock')));
    assert.match(f.cli(['rollback']), /Rollback complete/);
    assert.ok(!existsSync(join(f.install, 'providers/new.mjs')));
    assert.ok(!existsSync(join(f.install, 'lib/new-helper.mjs')));
    assertPersonalFiles(f.install, staged);
    assert.deepEqual(f.git(f.install, 'diff', '--cached', '--name-only').split('\n').sort(), Object.keys(staged).sort());
    assertPersonalFiles(f.install, f.personal);
  } finally {
    rmSync(f.work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('pnpm selection follows explicit override, packageManager, lockfile, then npm fallback', () => {
  const root = mkdtempSync(join(tmpdir(), 'updater-package-manager-'));
  try {
    assert.equal(updatePackageManager({ root, env: {} }), 'npm');
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    assert.equal(updatePackageManager({ root, env: {} }), 'pnpm');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ packageManager: 'npm@11.0.0' }));
    assert.equal(updatePackageManager({ root, env: {} }), 'npm');
    assert.equal(updatePackageManager({ root, env: { CAREER_OPS_UPDATE_PACKAGE_MANAGER: 'pnpm' } }), 'pnpm');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@12.6.0' }));
    assert.equal(updatePackageManager({ root, env: {} }), 'pnpm');
    assert.equal(updatePackageManager({ root, env: { CAREER_OPS_UPDATE_PACKAGE_MANAGER: 'npm' } }), 'npm');
    for (const invalid of ['', 'yarn', 'pnpm;echo unsafe']) {
      assert.throws(() => updatePackageManager({ root, env: { CAREER_OPS_UPDATE_PACKAGE_MANAGER: invalid } }), /Unsupported update package manager/);
    }
    writeFileSync(join(root, 'package.json'), JSON.stringify({ packageManager: 'yarn@4' }));
    assert.throws(() => updatePackageManager({ root, env: {} }), /Unsupported/);
    writeFileSync(join(root, 'package.json'), 'not JSON');
    assert.throws(() => updatePackageManager({ root, env: {} }), /Cannot read package.json/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('pnpm installs with the lockfile and its local Playwright executable; failures never use npm', () => {
  const root = mkdtempSync(join(tmpdir(), 'updater-pnpm-deps-'));
  try {
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const calls = [];
    const ctx = { root, env: {}, log: () => {}, execSync: (command, options) => {
      calls.push(command);
      assert.equal(options.cwd, root);
      assert.equal(options.stdio, 'inherit');
      assert.ok(options.timeout > 0);
    } };
    installUpdateDependencies(ctx);
    assert.deepEqual(calls, ['pnpm install --frozen-lockfile', 'pnpm exec playwright install chromium']);
    calls.length = 0;
    assert.throws(() => installUpdateDependencies({ ...ctx, execSync: command => {
      calls.push(command); throw new Error('fixture secret must not enter the summary');
    } }), error => {
      assert.match(error.message, /Update incomplete: pnpm install failed/);
      assert.doesNotMatch(error.message, /fixture secret/);
      return true;
    });
    assert.deepEqual(calls, ['pnpm install --frozen-lockfile']);
    assert.throws(() => installUpdateDependencies({ ...ctx, execSync: command => {
      if (command.startsWith('pnpm exec')) throw new Error('browser failed');
    } }), /Run pnpm exec playwright install chromium/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('real apply carries pnpm through self-reexec for both installation steps', () => {
  const f = fixture({ pnpm: true });
  try {
    const target = f.publish();
    const output = f.cli(['apply', '--target', target]);
    assert.match(output, /Installing update dependencies with pnpm/);
    assert.match(output, /Update complete/);
    assert.deepEqual(f.commands(), ['pnpm install --frozen-lockfile', 'pnpm exec playwright install chromium']);
    assert.equal(JSON.parse(f.cli(['check'])).status, 'up-to-date');
    assertPersonalFiles(f.install, f.personal);
    assert.ok(!existsSync(join(f.install, '.update-lock')));
  } finally { rmSync(f.work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('a failed pnpm apply can resume staged system files while preserving data and unrelated staging', () => {
  const f = fixture({ pnpm: true });
  try {
    const target = f.publish();
    const before = f.git(f.install, 'rev-parse', 'HEAD');
    const staged = { 'providers/prestaged-local.mjs': '// user work before the update\n' };
    for (const [path, content] of Object.entries(staged)) {
      f.write(f.install, path, content); f.git(f.install, 'add', path);
    }
    assert.throws(() => f.cli(['apply', '--target', target], { UPDATER_TEST_FAIL_PNPM: '1' }), error => {
      const output = String(error.stdout || '') + String(error.stderr || '');
      assert.match(output, /Update incomplete: pnpm install failed/);
      assert.doesNotMatch(output, /Update complete:/);
      return true;
    });
    assert.equal(f.git(f.install, 'rev-parse', 'HEAD'), before);
    assert.ok(!existsSync(join(f.install, '.update-lock')));
    assertPersonalFiles(f.install, f.personal);
    assertPersonalFiles(f.install, staged);
    const firstWip = f.git(f.install, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/backup-pre-update-wip/');
    const output = f.cli(['apply', '--target', target]);
    assert.match(output, /Update complete/);
    // Only the unrelated pre-staged file is deliberately preserved. System
    // files already staged by the failed attempt must still finish normally.
    assert.ok(f.git(f.install, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/backup-pre-update-wip/').includes(firstWip));
    assert.equal(JSON.parse(f.cli(['check'])).status, 'up-to-date');
    assert.deepEqual(f.commands(), ['pnpm install --frozen-lockfile', 'pnpm install --frozen-lockfile', 'pnpm exec playwright install chromium']);
    assert.equal(f.git(f.install, 'diff', '--cached', '--name-only'), 'providers/prestaged-local.mjs');
    assertPersonalFiles(f.install, staged);
    assertPersonalFiles(f.install, f.personal);
    assert.ok(!existsSync(join(f.install, '.update-lock')));
  } finally { rmSync(f.work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('an explicit pnpm override reaches the self-reexec even without a lockfile', () => {
  const f = fixture();
  try {
    const target = f.publish();
    assert.match(f.cli(['apply', '--target', target], { CAREER_OPS_UPDATE_PACKAGE_MANAGER: 'pnpm' }), /Update complete/);
    assert.deepEqual(f.commands(), ['pnpm install --frozen-lockfile', 'pnpm exec playwright install chromium']);
  } finally { rmSync(f.work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('rollback selects the newest timestamp across legacy and millisecond backup names', () => {
  for (const year of ['2000', '2099']) {
    const f = fixture({ pnpm: true });
    try {
      const legacy = `backup-pre-update-1.29.0-${year}0101T000000Z`;
      f.git(f.install, 'branch', legacy);
      const target = f.publish();
      const output = f.cli(['apply', '--target', target]);
      const current = output.match(/Backup branch created: (\S+)/)?.[1];
      assert.match(current, /\d{8}T\d{9}Z$/);
      const expected = year === '2000' ? current : legacy;
      assert.ok(f.cli(['rollback']).includes(`Rolling back to: ${expected}`));
      assertPersonalFiles(f.install, f.personal);
    } finally { rmSync(f.work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  }
});
