import test from 'node:test';
import assert from 'node:assert/strict';

import {
  StructuredTaskExhaustedError,
  executeStructuredPlan,
  recoverInterruptedBudget,
} from '../lib/structured-execution.mjs';

function plan(overrides = {}) {
  return {
    providers: [
      { provider: 'codex', model: 'primary', timeoutMs: 1_000 },
      { provider: 'gemini', model: 'secondary', timeoutMs: 1_000 },
    ],
    maxAttempts: 3,
    totalTimeoutMs: 10_000,
    maxAttemptsPerProvider: 2,
    ...overrides,
  };
}

function providerError(code) {
  return Object.assign(new Error('PRIVATE provider diagnostic'), { code });
}

test('quota on the primary falls through once to the secondary', async () => {
  const calls = [];
  let clock = 0;
  const result = await executeStructuredPlan({
    task: 'evaluation', plan: plan({ maxAttempts: 2 }), request: {},
    runAttempt: async request => {
      calls.push(request.provider);
      clock += 20;
      if (request.provider === 'codex') throw providerError('quota_exceeded');
      return { payload: { status: 'completed' } };
    },
  }, { now: () => clock, sleep: async ms => { clock += ms; } });
  assert.deepEqual(calls, ['codex', 'gemini']);
  assert.equal(result.selected.provider, 'gemini');
  assert.equal(result.budget.attemptsUsed, 2);
});

test('resolved reasoning effort is propagated to every provider request', async () => {
  const requests = [];
  await executeStructuredPlan({
    task: 'evaluation',
    plan: {
      providers: [{ provider: 'codex', model: 'fixture', timeoutMs: 1_000 }],
      maxAttempts: 1,
      totalTimeoutMs: 1_000,
      maxAttemptsPerProvider: 1,
      reasoningEffort: 'medium',
    },
    request: { prompt: 'fixture' },
    runAttempt: async request => {
      requests.push(request);
      return { payload: { status: 'completed' } };
    },
  });
  assert.equal(requests[0].reasoningEffort, 'medium');
});

test('authentication and capability failures fall through without retrying the same provider', async () => {
  for (const code of ['authentication_unavailable', 'capability_unavailable', 'executable_unavailable']) {
    const calls = [];
    const result = await executeStructuredPlan({
      task: 'evaluation', plan: plan({ maxAttempts: 2 }), request: {},
      runAttempt: async request => {
        calls.push(request.provider);
        if (request.provider === 'codex') throw providerError(code);
        return { payload: { status: 'completed' } };
      },
    }, { now: () => 0, sleep: async () => {} });
    assert.deepEqual(calls, ['codex', 'gemini']);
    assert.equal(result.selected.provider, 'gemini');
  }
});

test('transient and invalid-response failures retry once, then use fallback', async () => {
  for (const code of ['timeout', 'invalid_output']) {
    const calls = [];
    let clock = 0;
    const result = await executeStructuredPlan({
      task: 'evaluation', plan: plan(), request: {},
      runAttempt: async request => {
        calls.push(request.provider);
        clock += 10;
        if (request.provider === 'codex') throw providerError(code);
        return { payload: { status: 'completed' } };
      },
    }, { now: () => clock, sleep: async ms => { clock += ms; } });
    assert.deepEqual(calls, ['codex', 'codex', 'gemini']);
    assert.equal(result.budget.consumedMs, 1_030);
  }
});

test('attempt exhaustion is bounded and never loops', async () => {
  let calls = 0;
  await assert.rejects(
    () => executeStructuredPlan({
      task: 'evaluation', plan: plan({ maxAttempts: 2 }), request: {},
      runAttempt: async () => { calls += 1; throw providerError('timeout'); },
    }, { now: () => 0, sleep: async () => {} }),
    error => error instanceof StructuredTaskExhaustedError
      && error.code === 'attempt_limit_exhausted',
  );
  assert.equal(calls, 2);
});

test('non-recoverable and local failures never retry or fall back', async () => {
  for (const code of ['process_failed', 'local_validation', 'local_materialization']) {
    let calls = 0;
    await assert.rejects(
      () => executeStructuredPlan({
        task: 'cv', plan: plan(), request: {},
        runAttempt: async () => { calls += 1; throw providerError(code); },
      }, { now: () => 0, sleep: async () => {} }),
      error => error instanceof StructuredTaskExhaustedError
        && error.code === code,
    );
    assert.equal(calls, 1);
  }
});

test('resume charges an interrupted attempt its full allocation without adding attempts', () => {
  const recovered = recoverInterruptedBudget({
    attemptsUsed: 1,
    consumedMs: 125,
    providerAttempts: { codex: 1 },
    blockedProviders: [],
    inProgress: { attempt: 1, provider: 'codex', allocatedTimeoutMs: 2_000 },
  });
  assert.deepEqual(recovered, {
    attemptsUsed: 1,
    consumedMs: 2_125,
    providerAttempts: { codex: 1 },
    blockedProviders: [],
    inProgress: null,
  });
});

test('persisted time exhaustion prevents another provider call on resume', async () => {
  let calls = 0;
  await assert.rejects(
    () => executeStructuredPlan({
      task: 'evaluation', plan: plan({ totalTimeoutMs: 2_000 }), request: {},
      budget: {
        attemptsUsed: 1,
        consumedMs: 0,
        providerAttempts: { codex: 1 },
        blockedProviders: [],
        inProgress: { attempt: 1, provider: 'codex', allocatedTimeoutMs: 2_000 },
      },
      runAttempt: async () => { calls += 1; },
    }, { now: () => 0, sleep: async () => {} }),
    error => error instanceof StructuredTaskExhaustedError
      && error.code === 'time_limit_exhausted',
  );
  assert.equal(calls, 0);
});
