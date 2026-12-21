import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';

import {
  GEMINI_STRUCTURED_TIMEOUT_MS,
  loadStructuredProviderConfig,
  parseStructuredProviderConfig,
  resolveProjectPath,
  resolveStructuredTaskPlans,
  resolveStructuredTaskSettings,
} from '../lib/structured-provider-config.mjs';

const profile = {
  structured: {
    provider: 'gemini',
    model: 'global-model',
    timeout_minutes: 20,
    reasoning_effort: 'high',
    tasks: {
      evaluation: {
        provider: 'codex',
        model: 'evaluation-model',
        timeout_minutes: 12,
        reasoning_effort: 'medium',
      },
      cv: {
        model: 'cv-model',
      },
    },
  },
};

test('task overrides beat global settings and global settings beat legacy compatibility values', () => {
  const config = parseStructuredProviderConfig(profile);
  const resolved = resolveStructuredTaskSettings({
    config,
    legacy: { provider: 'codex', model: 'legacy-model', timeoutMinutes: '45' },
  });
  assert.deepEqual(resolved, {
    evaluation: {
      provider: 'codex', model: 'evaluation-model', timeoutMs: 12 * 60_000, reasoningEffort: 'medium',
    },
    cv: {
      provider: 'gemini', model: 'cv-model', timeoutMs: 20 * 60_000, reasoningEffort: 'high',
    },
  });
});

test('explicit CLI values beat every task override and --cli pins both providers', () => {
  const config = parseStructuredProviderConfig(profile);
  const resolved = resolveStructuredTaskSettings({
    config,
    cli: { provider: 'codex', model: 'cli-model', timeoutMinutes: '7.5' },
  });
  assert.deepEqual(resolved, {
    evaluation: {
      provider: 'codex', model: 'cli-model', timeoutMs: 450_000, reasoningEffort: 'medium',
    },
    cv: {
      provider: 'codex', model: 'cli-model', timeoutMs: 450_000, reasoningEffort: 'high',
    },
  });
});

test('absent new config preserves legacy settings and provider defaults', () => {
  const empty = parseStructuredProviderConfig({});
  assert.deepEqual(resolveStructuredTaskSettings({
    config: empty,
    legacy: { provider: 'gemini', model: 'legacy-model' },
  }), {
    evaluation: { provider: 'gemini', model: 'legacy-model', timeoutMs: GEMINI_STRUCTURED_TIMEOUT_MS },
    cv: { provider: 'gemini', model: 'legacy-model', timeoutMs: GEMINI_STRUCTURED_TIMEOUT_MS },
  });
  assert.deepEqual(resolveStructuredTaskSettings({ config: empty }), {
    evaluation: { provider: null, model: null, timeoutMs: null },
    cv: { provider: null, model: null, timeoutMs: null },
  });
  assert.deepEqual(resolveStructuredTaskSettings({
    config: empty,
    legacy: { provider: '', model: '', timeoutMinutes: '' },
    defaultProvider: 'codex',
  }), {
    evaluation: { provider: 'codex', model: null, timeoutMs: 30 * 60_000 },
    cv: { provider: 'codex', model: null, timeoutMs: 30 * 60_000 },
  });
});

test('invalid structured configuration fails closed', () => {
  assert.throws(
    () => parseStructuredProviderConfig({ structured: { provider: 'claude' } }),
    /must be one of: codex, gemini/,
  );
  assert.throws(
    () => parseStructuredProviderConfig({ structured: { timeout_minutes: 0 } }),
    /greater than 0 and at most 120/,
  );
  assert.throws(
    () => parseStructuredProviderConfig({ structured: { tasks: { cover: {} } } }),
    /unsupported key.*cover/,
  );
  assert.throws(
    () => parseStructuredProviderConfig({ structured: { tasks: { cv: { retries: 2 } } } }),
    /unsupported key.*retries/,
  );
  assert.throws(
    () => parseStructuredProviderConfig({ structured: { reasoning_effort: 'extreme' } }),
    /reasoning_effort must be one of: minimal, low, medium, high, xhigh/,
  );
});

test('accepts all supported reasoning efforts globally and per task', () => {
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh']) {
    const global = parseStructuredProviderConfig({ structured: { reasoning_effort: effort } });
    assert.equal(global.global.reasoningEffort, effort);
    const task = parseStructuredProviderConfig({
      structured: { tasks: { evaluation: { reasoning_effort: effort } } },
    });
    assert.equal(task.tasks.evaluation.reasoningEffort, effort);
  }
});

test('profile loading and repository path checks are hermetic', async () => {
  const root = resolve('/repo-fixture');
  const profilePath = join(root, 'config', 'profile.yml');
  const loaded = await loadStructuredProviderConfig(root, {
    fileExists: path => path === profilePath,
    readFile: () => 'synthetic yaml',
    yamlModule: { load: () => profile },
  });
  assert.equal(loaded.profilePath, profilePath);
  assert.equal(loaded.config.tasks.evaluation.provider, 'codex');
  assert.throws(
    () => resolveProjectPath(root, resolve(root, '..', 'outside.yml'), 'Config path'),
    /escapes/,
  );
});

test('legacy and auto-detected configurations keep one provider call by default', () => {
  const empty = parseStructuredProviderConfig({});
  for (const options of [
    { config: empty, legacy: { provider: 'gemini' } },
    { config: empty, defaultProvider: 'codex' },
    { config: parseStructuredProviderConfig({ structured: { provider: 'codex' } }) },
  ]) {
    const plans = resolveStructuredTaskPlans(options);
    for (const task of ['evaluation', 'cv']) {
      assert.equal(plans[task].providers.length, 1);
      assert.equal(plans[task].maxAttempts, 1);
      assert.equal(plans[task].maxAttemptsPerProvider, 1);
      assert.equal(plans[task].optIn, false);
      assert.equal(Object.hasOwn(plans[task], 'reasoningEffort'), false);
    }
  }
});

test('ordered chains and retries require explicit paired budgets', () => {
  assert.throws(
    () => resolveStructuredTaskPlans({
      config: parseStructuredProviderConfig({ structured: { providers: ['codex', 'gemini'] } }),
    }),
    /requires both max_attempts and total_timeout_minutes/,
  );
  const plans = resolveStructuredTaskPlans({
    config: parseStructuredProviderConfig({
      structured: {
        providers: [
          { name: 'codex', model: 'codex-route', timeout_minutes: 4 },
          { name: 'gemini', model: 'gemini-route', timeout_minutes: 3 },
        ],
        max_attempts: 3,
        total_timeout_minutes: 8,
      },
    }),
  });
  assert.deepEqual(plans.evaluation.providers.map(item => item.provider), ['codex', 'gemini']);
  assert.deepEqual(plans.evaluation.providers.map(item => item.model), ['codex-route', 'gemini-route']);
  assert.equal(plans.evaluation.maxAttempts, 3);
  assert.equal(plans.evaluation.totalTimeoutMs, 8 * 60_000);
  assert.equal(plans.evaluation.optIn, true);
});

test('--cli is an exclusive singleton even when configuration contains a chain', () => {
  const config = parseStructuredProviderConfig({
    structured: {
      providers: ['gemini', 'codex'],
      max_attempts: 4,
      total_timeout_minutes: 20,
    },
  });
  const plans = resolveStructuredTaskPlans({ config, cli: { provider: 'codex' } });
  assert.deepEqual(plans.evaluation.providers.map(item => item.provider), ['codex']);
  assert.deepEqual(plans.cv.providers.map(item => item.provider), ['codex']);
  assert.equal(plans.evaluation.forcedProvider, true);
});

test('forced CLI provider and model keep task reasoning effort in the persisted plan', () => {
  const config = parseStructuredProviderConfig({
    structured: {
      reasoning_effort: 'high',
      tasks: {
        evaluation: { reasoning_effort: 'medium' },
        cv: { reasoning_effort: 'low' },
      },
    },
  });
  const plans = resolveStructuredTaskPlans({
    config,
    cli: { provider: 'codex', model: 'forced-model' },
  });
  assert.equal(plans.evaluation.reasoningEffort, 'medium');
  assert.equal(plans.cv.reasoningEffort, 'low');
  assert.equal(plans.evaluation.providers[0].provider, 'codex');
  assert.equal(plans.evaluation.providers[0].model, 'forced-model');
});

test('invalid CLI budgets fail before execution', () => {
  const config = parseStructuredProviderConfig({ structured: { provider: 'codex' } });
  assert.throws(
    () => resolveStructuredTaskPlans({
      config,
      cli: { maxAttempts: 0, totalTimeoutMinutes: 10 },
    }),
    /--max-attempts must be an integer/,
  );
  assert.throws(
    () => resolveStructuredTaskPlans({
      config,
      cli: { maxAttempts: 2, totalTimeoutMinutes: 181 },
    }),
    /--total-timeout-minutes must be a number/,
  );
});
