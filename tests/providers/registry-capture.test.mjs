import test from 'node:test';
import assert from 'node:assert/strict';

import { resolvePostingCapture } from '../../providers/_registry.mjs';

test('posting capture dispatcher preserves Map order, skips missing capability, and stops at first capture', async () => {
  const calls = [];
  const ctx = { fixture: true };
  const providers = new Map([
    ['plain', {
      id: 'plain',
      fetch: async () => { throw new Error('catalogue fetch must never run'); },
    }],
    ['null', {
      id: 'null',
      fetch: async () => { throw new Error('catalogue fetch must never run'); },
      capturePosting: async (url, receivedCtx) => {
        calls.push(['null', url, receivedCtx]);
        return null;
      },
    }],
    ['winner', {
      id: 'winner',
      fetch: async () => { throw new Error('catalogue fetch must never run'); },
      capturePosting: async (url, receivedCtx) => {
        calls.push(['winner', url, receivedCtx]);
        return { url, title: 'Winner', text: 'Evidence' };
      },
    }],
    ['late', {
      id: 'late',
      fetch: async () => { throw new Error('catalogue fetch must never run'); },
      capturePosting: async () => { throw new Error('must stop before late provider'); },
    }],
  ]);

  const capture = await resolvePostingCapture('https://jobs.example/1', providers, ctx);
  assert.deepEqual(capture, {
    url: 'https://jobs.example/1', title: 'Winner', text: 'Evidence',
  });
  assert.deepEqual(calls, [
    ['null', 'https://jobs.example/1', ctx],
    ['winner', 'https://jobs.example/1', ctx],
  ]);
});

test('posting capture dispatcher returns null when unsupported and propagates provider errors', async () => {
  assert.equal(await resolvePostingCapture('https://jobs.example/1', new Map([
    ['plain', { id: 'plain', fetch: async () => [] }],
    ['null', { id: 'null', fetch: async () => [], capturePosting: async () => null }],
  ]), {}), null);

  await assert.rejects(
    resolvePostingCapture('https://jobs.example/1', new Map([
      ['broken', {
        id: 'broken',
        fetch: async () => [],
        capturePosting: async () => { throw new Error('recognized provider failed'); },
      }],
    ]), {}),
    /recognized provider failed/,
  );

  await assert.rejects(
    resolvePostingCapture('https://jobs.example/1', new Map([
      ['invalid', {
        id: 'invalid', fetch: async () => [], capturePosting: async () => undefined,
      }],
    ]), {}),
    /must return an object or null/,
  );
});
