import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ensureStructuredJobCapture,
  loadStructuredJobCapture,
} from '../lib/structured-job-capture.mjs';
import { structuredRunPaths } from '../lib/structured-checkpoint.mjs';

const URL = 'https://jobs.invalid/structured-capture';

function fixture() {
  return mkdtempSync(join(tmpdir(), 'career-ops-job-capture-'));
}

const noProviders = () => new Map();

test('HTTP structured capture uses the JD extractor once and persists a private stable result', async () => {
  const root = fixture();
  const paths = structuredRunPaths(root, URL);
  let sessions = 0;
  let extractions = 0;
  let closes = 0;
  const dependencies = {
    providers: noProviders(),
    createExtractorSession: async () => {
      sessions += 1;
      return { page: { fixture: true }, close: async () => { closes += 1; } };
    },
    extractWithPage: async (page, url, options) => {
      extractions += 1;
      assert.deepEqual(page, { fixture: true });
      assert.equal(url, URL);
      assert.deepEqual(options, { mode: 'jd', max: 0, maxChars: 30_000, timeout: 30_000 });
      return {
        url: 'https://jobs.invalid/canonical-redirect',
        title: '  Platform Engineer  ',
        text: '  Build deterministic systems.  ',
        metadata: { workplaceType: 'remote' },
      };
    },
  };

  try {
    assert.equal(paths.jobCapturePath, join(paths.runDir, 'job.capture.json'));
    const first = await ensureStructuredJobCapture({
      reference: URL,
      jobCapturePath: paths.jobCapturePath,
      dependencies,
    });
    assert.equal(first.reused, false);
    assert.equal(first.capture.text, 'Build deterministic systems.');
    assert.equal(first.capture.title, 'Platform Engineer');
    assert.equal(existsSync(paths.jobCapturePath), true);
    // POSIX permission bits do not represent Windows ACLs.
    if (process.platform !== 'win32') {
      assert.equal(statSync(paths.runDir).mode & 0o777, 0o700);
    }
    if (process.platform !== 'win32') {
      assert.equal(statSync(paths.jobCapturePath).mode & 0o777, 0o600);
    }
    assert.deepEqual(JSON.parse(readFileSync(paths.jobCapturePath, 'utf-8')), first.capture);

    const second = await ensureStructuredJobCapture({
      reference: URL,
      jobCapturePath: paths.jobCapturePath,
      dependencies: {
        ...dependencies,
        providers: new Map([['must-not-run', {
          id: 'must-not-run',
          fetch: async () => [],
          capturePosting: async () => { throw new Error('must reuse persisted capture'); },
        }]]),
        createExtractorSession: async () => { throw new Error('must reuse persisted capture'); },
      },
    });
    assert.equal(second.reused, true);
    assert.deepEqual(second.capture, first.capture);
    assert.equal(sessions, 1);
    assert.equal(extractions, 1);
    assert.equal(closes, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('specialized provider capture persists evidence without creating Playwright', async () => {
  const root = fixture();
  const reference = `${URL}/specialized`;
  const paths = structuredRunPaths(root, reference);
  let browserSessions = 0;
  let providerCalls = 0;
  const httpCtx = { fixture: 'http' };
  const providers = new Map([['fixture', {
    id: 'fixture',
    fetch: async () => { throw new Error('catalogue fetch must not run'); },
    capturePosting: async (url, ctx) => {
      providerCalls += 1;
      assert.equal(url, reference);
      assert.equal(ctx, httpCtx);
      return {
        url: `${URL}/canonical-specialized`,
        title: 'Specialized Engineer',
        text: 'Deterministic provider evidence.',
        metadata: { provider: 'fixture' },
      };
    },
  }]]);

  try {
    const result = await ensureStructuredJobCapture({
      reference,
      jobCapturePath: paths.jobCapturePath,
      dependencies: {
        providers,
        httpCtx,
        createExtractorSession: async () => {
          browserSessions += 1;
          throw new Error('Playwright must not run');
        },
      },
    });
    assert.equal(result.reused, false);
    assert.equal(result.capture.url, `${URL}/canonical-specialized`);
    assert.equal(result.capture.text, 'Deterministic provider evidence.');
    assert.deepEqual(result.capture.metadata, { provider: 'fixture' });
    assert.equal(providerCalls, 1);
    assert.equal(browserSessions, 0);
    // POSIX permission bits do not represent Windows ACLs.
    if (process.platform !== 'win32') {
      assert.equal(statSync(paths.jobCapturePath).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('provider null results fall back to one Playwright extraction in Map order', async () => {
  const root = fixture();
  const reference = `${URL}/fallback`;
  const paths = structuredRunPaths(root, reference);
  const calls = [];
  let sessions = 0;
  let extractions = 0;
  const providers = new Map([
    ['first', { id: 'first', fetch: async () => [], capturePosting: async () => { calls.push('first'); return null; } }],
    ['without-capability', { id: 'without-capability', fetch: async () => { throw new Error('must not run'); } }],
    ['second', { id: 'second', fetch: async () => [], capturePosting: async () => { calls.push('second'); return null; } }],
  ]);

  try {
    const result = await ensureStructuredJobCapture({
      reference,
      jobCapturePath: paths.jobCapturePath,
      dependencies: {
        providers,
        httpCtx: {},
        createExtractorSession: async () => {
          sessions += 1;
          return { page: {}, close: async () => {} };
        },
        extractWithPage: async () => {
          extractions += 1;
          return { url: reference, title: 'Browser title', text: 'Browser evidence' };
        },
      },
    });
    assert.deepEqual(calls, ['first', 'second']);
    assert.equal(sessions, 1);
    assert.equal(extractions, 1);
    assert.equal(result.capture.text, 'Browser evidence');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('specialized provider errors and empty captures fail closed without Playwright or persistence', async () => {
  const root = fixture();
  let browserSessions = 0;
  try {
    for (const [suffix, capturePosting, message] of [
      ['provider-error', async () => { throw new Error('provider API failed'); }, /provider API failed/],
      ['provider-empty', async () => ({ url: `${URL}/canonical`, text: '   ' }), /empty job text/],
    ]) {
      const reference = `${URL}/${suffix}`;
      const paths = structuredRunPaths(root, reference);
      await assert.rejects(
        ensureStructuredJobCapture({
          reference,
          jobCapturePath: paths.jobCapturePath,
          dependencies: {
            providers: new Map([['fixture', {
              id: 'fixture', fetch: async () => [], capturePosting,
            }]]),
            httpCtx: {},
            createExtractorSession: async () => {
              browserSessions += 1;
              throw new Error('Playwright must not run');
            },
          },
        }),
        message,
      );
      assert.equal(existsSync(paths.jobCapturePath), false);
    }
    assert.equal(browserSessions, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('empty text and extractor errors close the session and persist nothing', async () => {
  const root = fixture();
  let closes = 0;
  try {
    for (const [suffix, extractWithPage, message] of [
      ['empty', async () => ({ url: `${URL}/empty`, text: '   ' }), /empty job text/],
      ['error', async () => { throw new Error('navigation fixture failed'); }, /navigation fixture failed/],
    ]) {
      const reference = `${URL}/${suffix}`;
      const paths = structuredRunPaths(root, reference);
      await assert.rejects(
        ensureStructuredJobCapture({
          reference,
          jobCapturePath: paths.jobCapturePath,
          dependencies: {
            providers: noProviders(),
            createExtractorSession: async () => ({ page: {}, close: async () => { closes += 1; } }),
            extractWithPage,
          },
        }),
        message,
      );
      assert.equal(existsSync(paths.jobCapturePath), false);
    }
    assert.equal(closes, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resume without a persisted HTTP capture fails closed without navigating', async () => {
  const root = fixture();
  const paths = structuredRunPaths(root, URL);
  let sessions = 0;
  try {
    await assert.rejects(
      ensureStructuredJobCapture({
        reference: URL,
        jobCapturePath: paths.jobCapturePath,
        createIfMissing: false,
        dependencies: {
          createExtractorSession: async () => { sessions += 1; },
        },
      }),
      /no persisted job capture/,
    );
    assert.equal(sessions, 0);
    assert.equal(loadStructuredJobCapture(paths.jobCapturePath, URL), null);
    await assert.rejects(
      ensureStructuredJobCapture({
        reference: 'file:///tmp/job.html',
        jobCapturePath: paths.jobCapturePath,
        dependencies: {
          createExtractorSession: async () => { sessions += 1; },
        },
      }),
      /not a valid HTTP\(S\) URL/,
    );
    assert.equal(sessions, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
