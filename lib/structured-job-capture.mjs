import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createExtractorSession, extractWithPage } from '../browser-extract.mjs';
import { makeHttpCtx } from '../providers/_http.mjs';
import { loadProviders, resolvePostingCapture } from '../providers/_registry.mjs';
import { writePrivateAtomic } from './structured-checkpoint.mjs';

export const STRUCTURED_JOB_CAPTURE_VERSION = 1;
const PROVIDERS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'providers');

function captureError(message, cause = null) {
  return Object.assign(new Error(`Structured job extraction failed: ${message}`, cause ? { cause } : undefined), {
    code: 'job_capture_failed',
  });
}

function normalizedHttpUrl(value, label) {
  const raw = String(value ?? '').trim();
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw captureError(`${label} is not a valid HTTP(S) URL.`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw captureError(`${label} is not a valid HTTP(S) URL.`);
  }
  return raw;
}

function normalizeCapture(value, reference) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw captureError('persisted capture is not a JSON object.');
  }
  if (value.version !== STRUCTURED_JOB_CAPTURE_VERSION) {
    throw captureError('persisted capture has an unsupported version.');
  }
  const requestedUrl = normalizedHttpUrl(value.requestedUrl, 'Persisted requested URL');
  if (requestedUrl !== reference) {
    throw captureError('persisted capture belongs to a different input URL.');
  }
  const url = normalizedHttpUrl(value.url, 'Extracted final URL');
  const text = typeof value.text === 'string' ? value.text.trim() : '';
  if (!text) throw captureError('extractor returned empty job text.');

  const capture = { version: STRUCTURED_JOB_CAPTURE_VERSION, requestedUrl, url, text };
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  if (title) capture.title = title;
  if (value.metadata && typeof value.metadata === 'object' && !Array.isArray(value.metadata)) {
    capture.metadata = value.metadata;
  }
  return capture;
}

/** Load a valid persisted capture, returning null only when the file is absent. */
export function loadStructuredJobCapture(jobCapturePath, reference, dependencies = {}) {
  const fileExists = dependencies.existsSync ?? existsSync;
  const readFile = dependencies.readFileSync ?? readFileSync;
  const requestedUrl = normalizedHttpUrl(reference, 'Structured input reference');
  if (!fileExists(jobCapturePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFile(jobCapturePath, 'utf-8'));
  } catch (error) {
    throw captureError('persisted capture is unreadable.', error);
  }
  return normalizeCapture(parsed, requestedUrl);
}

/**
 * Reuse a persisted URL capture, ask providers for deterministic evidence,
 * then fall back to one shared browser session. The structured model never
 * receives network or browser access; it sees only the persisted evidence.
 */
export async function ensureStructuredJobCapture(options) {
  const {
    reference,
    jobCapturePath,
    createIfMissing = true,
    dependencies = {},
  } = options;
  const requestedUrl = normalizedHttpUrl(reference, 'Structured input reference');
  const persisted = loadStructuredJobCapture(jobCapturePath, requestedUrl, dependencies);
  if (persisted) return { capture: persisted, reused: true };
  if (!createIfMissing) {
    throw captureError('resumable HTTP(S) checkpoint has no persisted job capture.');
  }

  const createSession = dependencies.createExtractorSession ?? createExtractorSession;
  const extract = dependencies.extractWithPage ?? extractWithPage;
  const writeAtomic = dependencies.writePrivateAtomic ?? writePrivateAtomic;
  const loadProviderMap = dependencies.loadProviders ?? loadProviders;
  const resolveProviderCapture = dependencies.resolvePostingCapture ?? resolvePostingCapture;
  const createHttpCtx = dependencies.makeHttpCtx ?? makeHttpCtx;
  let session;
  try {
    const providers = dependencies.providers ?? await loadProviderMap(
      dependencies.providersDir ?? PROVIDERS_DIR,
    );
    const httpCtx = dependencies.httpCtx ?? createHttpCtx();
    const specialized = await resolveProviderCapture(requestedUrl, providers, httpCtx);
    if (specialized !== null) {
      const capture = normalizeCapture({
        version: STRUCTURED_JOB_CAPTURE_VERSION,
        requestedUrl,
        url: specialized?.url,
        title: specialized?.title,
        text: specialized?.text,
        metadata: specialized?.metadata,
      }, requestedUrl);
      writeAtomic(jobCapturePath, `${JSON.stringify(capture, null, 2)}\n`, dependencies.atomicDependencies);
      return { capture, reused: false };
    }

    session = await createSession();
    const extracted = await extract(session.page, requestedUrl, {
      mode: 'jd',
      max: 0,
      maxChars: 30_000,
      timeout: 30_000,
    });
    const capture = normalizeCapture({
      version: STRUCTURED_JOB_CAPTURE_VERSION,
      requestedUrl,
      url: extracted?.url,
      title: extracted?.title,
      text: extracted?.text,
      metadata: extracted?.metadata,
    }, requestedUrl);
    writeAtomic(jobCapturePath, `${JSON.stringify(capture, null, 2)}\n`, dependencies.atomicDependencies);
    return { capture, reused: false };
  } catch (error) {
    if (error?.code === 'job_capture_failed') throw error;
    throw captureError(error?.message ?? String(error), error);
  } finally {
    if (session) await session.close().catch(() => {});
  }
}
