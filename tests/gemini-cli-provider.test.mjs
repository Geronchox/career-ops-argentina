import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runGeminiCliStructured } from '../lib/providers/gemini-cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = join(HERE, 'fixtures', 'fake-ai-cli.mjs');

test('Gemini preserves argv, cwd, timeout, model, and stdout format', () => {
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-gemini-provider-'));
  const tracePath = join(dir, 'trace.jsonl');
  const payload = { status: 'completed', value: 'verbatim' };
  const calls = [];
  const fakeExec = (_bin, args, options) => {
    calls.push({ bin: _bin, args, options });
    return execFileSync(process.execPath, [FAKE, ...args], {
      ...options,
      env: {
        ...process.env,
        FAKE_AI_TRACE: tracePath,
        FAKE_AI_OUTPUT: JSON.stringify(payload),
      },
    });
  };

  try {
    const result = runGeminiCliStructured({
      prompt: 'structured prompt',
      model: 'gemini-test-model',
      reasoningEffort: 'xhigh',
      cwd: dir,
      timeoutMs: 12_345,
      outputLimitBytes: 4096,
    }, { execFileSync: fakeExec, bin: 'gemini' });

    assert.equal(result.rawText, JSON.stringify(payload));
    assert.deepEqual(calls[0].args, ['-p', 'structured prompt', '--model', 'gemini-test-model']);
    assert.equal(calls[0].options.cwd, dir);
    assert.equal(calls[0].options.timeout, 12_345);
    assert.equal(calls[0].options.maxBuffer, 4096);
    const trace = JSON.parse(readFileSync(tracePath, 'utf-8').trim());
    assert.equal(trace.kind, 'gemini');
    assert.equal(trace.cwd, realpathSync(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Gemini normalizes timeout and process errors without exposing child output', () => {
  assert.throws(
    () => runGeminiCliStructured({
      prompt: 'PRIVATE_PROMPT', cwd: process.cwd(), timeoutMs: 1, outputLimitBytes: 1024,
    }, { execFileSync: () => { throw Object.assign(new Error('PRIVATE_PROMPT secret'), { code: 'ETIMEDOUT' }); } }),
    error => error.code === 'timeout' && !error.message.includes('PRIVATE_PROMPT'),
  );
  assert.throws(
    () => runGeminiCliStructured({
      prompt: 'PRIVATE_PROMPT', cwd: process.cwd(), timeoutMs: 1, outputLimitBytes: 1024,
    }, { execFileSync: () => { throw new Error('PRIVATE_PROMPT secret'); } }),
    error => error.code === 'process_failed' && !error.message.includes('PRIVATE_PROMPT'),
  );
});
