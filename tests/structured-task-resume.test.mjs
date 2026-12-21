import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCheckpointedStructuredTask } from '../evaluate-pipeline.mjs';
import { structuredHash, structuredRunPaths } from '../lib/structured-checkpoint.mjs';

function plan(provider = 'codex', maxAttempts = 1, totalTimeoutMs = 1_000) {
  return {
    providers: [{ provider, model: `${provider}-fixture`, timeoutMs: 1_000 }],
    maxAttempts,
    totalTimeoutMs,
    maxAttemptsPerProvider: maxAttempts > 1 ? 2 : 1,
    optIn: maxAttempts > 1,
    forcedProvider: false,
  };
}

function planWithEffort(effort) {
  return { ...plan(), reasoningEffort: effort };
}

function request() {
  return { prompt: 'fixture', schema: {}, normalizeResponse: value => value, cwd: '/fixture' };
}

test('a completed phase ignores later routing changes and reuses its validated response', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-task-resume-'));
  try {
    const paths = structuredRunPaths(root, 'https://jobs.invalid/900401');
    const checkpoint = { status: 'running', tasks: {}, publication: {} };
    let calls = 0;
    const first = await runCheckpointedStructuredTask({
      task: 'evaluation', plan: plan('codex'), checkpoint, paths, request: request(),
      parseCanonical: JSON.parse,
      dependencies: {
        runStructuredTask: () => {
          calls += 1;
          return { payload: { status: 'completed', value: 41 } };
        },
      },
    });
    assert.equal(first.value, 41);
    const resumed = await runCheckpointedStructuredTask({
      task: 'evaluation', plan: plan('gemini', 2, 5_000), checkpoint, paths, request: request(),
      parseCanonical: JSON.parse,
      dependencies: { runStructuredTask: () => { calls += 1; throw new Error('must not run'); } },
    });
    assert.equal(resumed.value, 41);
    assert.equal(calls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a started phase freezes routing and budget instead of accepting larger resume limits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-task-resume-'));
  try {
    const paths = structuredRunPaths(root, 'https://jobs.invalid/900402');
    const frozen = plan('codex', 1, 1_000);
    const checkpoint = {
      status: 'running',
      tasks: {
        evaluation: {
          status: 'running', routingHash: structuredHash(frozen), plan: frozen,
          budget: {
            attemptsUsed: 1, consumedMs: 1_000, providerAttempts: { codex: 1 },
            blockedProviders: [], inProgress: null,
          },
          response: null,
        },
      },
      publication: {},
    };
    let calls = 0;
    await assert.rejects(
      () => runCheckpointedStructuredTask({
        task: 'evaluation', plan: plan('codex', 2, 5_000), checkpoint, paths,
        request: request(), parseCanonical: JSON.parse,
        dependencies: { runStructuredTask: () => { calls += 1; } },
      }),
      error => error.code === 'checkpoint_incompatible',
    );
    assert.equal(calls, 0);
    assert.equal(checkpoint.tasks.evaluation.budget.attemptsUsed, 1);
    assert.equal(checkpoint.tasks.evaluation.budget.consumedMs, 1_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a started phase rejects a changed reasoning effort through routingHash', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-task-resume-'));
  try {
    const paths = structuredRunPaths(root, 'https://jobs.invalid/900404');
    const frozen = planWithEffort('medium');
    const checkpoint = {
      status: 'running',
      tasks: {
        evaluation: {
          status: 'running', routingHash: structuredHash(frozen), plan: frozen,
          budget: {
            attemptsUsed: 0, consumedMs: 0, providerAttempts: {},
            blockedProviders: [], inProgress: null,
          },
          response: null,
        },
      },
      publication: {},
    };
    let calls = 0;
    await assert.rejects(
      () => runCheckpointedStructuredTask({
        task: 'evaluation', plan: planWithEffort('high'), checkpoint, paths,
        request: request(), parseCanonical: JSON.parse,
        dependencies: { runStructuredTask: () => { calls += 1; } },
      }),
      error => error.code === 'checkpoint_incompatible',
    );
    assert.equal(calls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a not-started later phase may adopt current routing without changing completed work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-task-resume-'));
  try {
    const paths = structuredRunPaths(root, 'https://jobs.invalid/900403');
    const checkpoint = { status: 'running', tasks: {}, publication: {} };
    const result = await runCheckpointedStructuredTask({
      task: 'cv', plan: plan('gemini', 2, 5_000), checkpoint, paths,
      request: request(), parseCanonical: JSON.parse,
      dependencies: {
        runStructuredTask: phase => ({
          payload: { status: 'completed', provider: phase.provider },
        }),
      },
    });
    assert.equal(result.provider, 'gemini');
    assert.equal(checkpoint.tasks.cv.plan.providers[0].provider, 'gemini');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
