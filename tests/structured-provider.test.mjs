import test from 'node:test';
import assert from 'node:assert/strict';

import {
  StructuredProviderError,
  createStructuredPhaseRunner,
  runStructuredTask,
} from '../lib/structured-provider.mjs';

const REQUEST = {
  provider: 'gemini',
  task: 'evaluation',
  prompt: 'prompt',
  schema: { type: 'object' },
  normalizeResponse: value => ({ ...value, normalized: true }),
  cwd: process.cwd(),
  timeoutMs: 1_000,
};

test('common contract parses and normalizes one provider response', () => {
  const result = runStructuredTask(REQUEST, {
    adapters: {
      gemini: () => ({ rawText: '{"status":"completed"}', diagnostics: { exitCode: 0 } }),
    },
  });
  assert.equal(result.provider, 'gemini');
  assert.equal(result.task, 'evaluation');
  assert.deepEqual(result.payload, { status: 'completed', normalized: true });
  assert.equal(result.rawText, '{"status":"completed"}');
  assert.equal(result.diagnostics.exitCode, 0);
});

test('common contract normalizes invalid JSON and adapter failures without leaking output', () => {
  assert.throws(
    () => runStructuredTask(REQUEST, {
      adapters: { gemini: () => ({ rawText: 'PRIVATE malformed' }) },
    }),
    error => error instanceof StructuredProviderError
      && error.code === 'invalid_output'
      && !error.message.includes('PRIVATE'),
  );
  assert.throws(
    () => runStructuredTask(REQUEST, {
      adapters: {
        gemini: () => { throw Object.assign(new Error('secret diagnostic'), { code: 'timeout' }); },
      },
    }),
    error => error instanceof StructuredProviderError
      && error.code === 'timeout'
      && !error.message.includes('secret'),
  );
});

test('one bound runner keeps both phases on one provider with no retry or fallback', () => {
  const calls = [];
  const runner = createStructuredPhaseRunner({
    provider: 'codex',
    model: 'chosen-model',
    cwd: '/repo',
    timeoutMs: 5_000,
  }, request => {
    calls.push(request);
    return { provider: request.provider, task: request.task, payload: {} };
  });
  runner({ task: 'evaluation', prompt: 'eval', schema: {}, normalizeResponse: value => value });
  runner({ task: 'cv', prompt: 'cv', schema: {}, normalizeResponse: value => value });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.provider), ['codex', 'codex']);
  assert.deepEqual(calls.map(call => call.task), ['evaluation', 'cv']);
  assert.deepEqual(calls.map(call => call.model), ['chosen-model', 'chosen-model']);
});

test('one bound runner applies resolved task-specific settings without fallback', () => {
  const calls = [];
  const runner = createStructuredPhaseRunner({
    cwd: '/repo',
    tasks: {
      evaluation: { provider: 'gemini', model: 'eval-model', timeoutMs: 2_000 },
      cv: { provider: 'codex', model: 'cv-model', timeoutMs: 4_000 },
    },
  }, request => {
    calls.push(request);
    return { provider: request.provider, task: request.task, payload: {} };
  });
  runner({ task: 'evaluation', prompt: 'eval', schema: {}, normalizeResponse: value => value });
  runner({ task: 'cv', prompt: 'cv', schema: {}, normalizeResponse: value => value });
  assert.deepEqual(calls.map(({ provider, model, timeoutMs, cwd }) => ({
    provider, model, timeoutMs, cwd,
  })), [
    { provider: 'gemini', model: 'eval-model', timeoutMs: 2_000, cwd: '/repo' },
    { provider: 'codex', model: 'cv-model', timeoutMs: 4_000, cwd: '/repo' },
  ]);
});

test('dry-run contract does not invoke an adapter', () => {
  let calls = 0;
  const result = runStructuredTask({ ...REQUEST, dryRun: true }, {
    adapters: { gemini: () => { calls += 1; } },
  });
  assert.equal(calls, 0);
  assert.equal(result.skipped, true);
});
