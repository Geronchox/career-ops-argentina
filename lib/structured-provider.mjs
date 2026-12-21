import { runCodexCliStructured } from './providers/codex-cli.mjs';
import { runGeminiCliStructured } from './providers/gemini-cli.mjs';

export const STRUCTURED_PROVIDER_NAMES = Object.freeze(['codex', 'gemini']);
export const DEFAULT_STRUCTURED_OUTPUT_LIMIT_BYTES = 10 * 1024 * 1024;

const DEFAULT_ADAPTERS = Object.freeze({
  codex: runCodexCliStructured,
  gemini: runGeminiCliStructured,
});

export class StructuredProviderError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StructuredProviderError';
    this.code = code;
    this.provider = details.provider;
    this.task = details.task;
  }
}

function providerError(error, provider, task) {
  if (error instanceof StructuredProviderError) return error;
  const safeMessages = {
    executable_unavailable: `${provider} executable is unavailable.`,
    authentication_unavailable: `${provider} authentication is unavailable or incompatible.`,
    capability_unavailable: `${provider} cannot satisfy the required execution isolation.`,
    timeout: `${provider} did not complete before the configured timeout.`,
    network_unavailable: `${provider} network is temporarily unavailable.`,
    provider_unavailable: `${provider} is temporarily unavailable.`,
    quota_exceeded: `${provider} quota is unavailable.`,
    rate_limited: `${provider} is rate limited.`,
    output_limit_exceeded: `${provider} exceeded the structured output limit.`,
    invalid_output: `${provider} returned invalid structured output.`,
    process_failed: `${provider} exited without a usable structured result.`,
  };
  const code = Object.hasOwn(safeMessages, error?.code) ? error.code : 'process_failed';
  return new StructuredProviderError(
    code,
    safeMessages[code] ?? safeMessages.process_failed,
    { provider, task },
  );
}

function assertRequest(request) {
  if (!request || typeof request !== 'object') {
    throw new StructuredProviderError('invalid_request', 'Structured provider request is required.');
  }
  if (!STRUCTURED_PROVIDER_NAMES.includes(request.provider)) {
    throw new StructuredProviderError(
      'unsupported_provider',
      `Structured provider must be one of: ${STRUCTURED_PROVIDER_NAMES.join(', ')}.`,
      { provider: request.provider, task: request.task },
    );
  }
  if (!['evaluation', 'cv'].includes(request.task)) {
    throw new StructuredProviderError('invalid_request', 'Structured task must be evaluation or cv.', {
      provider: request.provider,
      task: request.task,
    });
  }
  if (typeof request.prompt !== 'string' || !request.prompt.trim()) {
    throw new StructuredProviderError('invalid_request', 'Structured task prompt is required.', {
      provider: request.provider,
      task: request.task,
    });
  }
  if (!request.schema || typeof request.schema !== 'object' || Array.isArray(request.schema)) {
    throw new StructuredProviderError('invalid_request', 'Structured task JSON Schema is required.', {
      provider: request.provider,
      task: request.task,
    });
  }
  if (typeof request.normalizeResponse !== 'function') {
    throw new StructuredProviderError('invalid_request', 'Structured response normalizer is required.', {
      provider: request.provider,
      task: request.task,
    });
  }
  if (typeof request.cwd !== 'string' || !request.cwd.trim()) {
    throw new StructuredProviderError('invalid_request', 'Structured task cwd is required.', {
      provider: request.provider,
      task: request.task,
    });
  }
  if (!Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
    throw new StructuredProviderError('invalid_request', 'Structured task timeoutMs must be positive.', {
      provider: request.provider,
      task: request.task,
    });
  }
}

/**
 * Execute one structured cloud task with exactly one selected provider.
 * Provider adapters return text only; this layer parses and normalizes it, and
 * the caller still runs the canonical Career-Ops parser/validator afterward.
 */
export function runStructuredTask(request, dependencies = {}) {
  assertRequest(request);
  if (request.dryRun) {
    return {
      provider: request.provider,
      task: request.task,
      skipped: true,
      payload: null,
      rawText: '',
      diagnostics: { durationMs: 0 },
    };
  }

  const adapters = dependencies.adapters ?? DEFAULT_ADAPTERS;
  const adapter = adapters[request.provider];
  if (typeof adapter !== 'function') {
    throw new StructuredProviderError(
      'unsupported_provider',
      `No structured adapter is registered for ${request.provider}.`,
      { provider: request.provider, task: request.task },
    );
  }

  const startedAt = Date.now();
  let result;
  try {
    result = adapter({
      ...request,
      outputLimitBytes: request.outputLimitBytes ?? DEFAULT_STRUCTURED_OUTPUT_LIMIT_BYTES,
    }, dependencies[request.provider] ?? {});
  } catch (error) {
    throw providerError(error, request.provider, request.task);
  }

  const rawText = String(result?.rawText ?? '').trim();
  if (!rawText) {
    throw new StructuredProviderError('invalid_output', `${request.provider} returned empty structured output.`, {
      provider: request.provider,
      task: request.task,
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new StructuredProviderError('invalid_output', `${request.provider} returned invalid structured JSON.`, {
      provider: request.provider,
      task: request.task,
    });
  }

  let payload;
  try {
    payload = request.normalizeResponse(parsed);
  } catch {
    throw new StructuredProviderError(
      'invalid_output',
      `${request.provider} returned a contradictory or invalid structured transport payload.`,
      { provider: request.provider, task: request.task },
    );
  }

  return {
    provider: request.provider,
    task: request.task,
    payload,
    rawText,
    diagnostics: {
      durationMs: Date.now() - startedAt,
      ...(result?.diagnostics ?? {}),
    },
  };
}

/** Bind each structured phase to its already-resolved provider/model/timeout. */
export function createStructuredPhaseRunner(defaults, runner = runStructuredTask) {
  return phase => {
    const taskDefaults = defaults.tasks?.[phase.task] ?? defaults;
    const fixed = {
      provider: taskDefaults.provider,
      model: taskDefaults.model,
      cwd: defaults.cwd ?? taskDefaults.cwd,
      timeoutMs: taskDefaults.timeoutMs,
    };
    return runner({ ...phase, ...fixed }, defaults.dependencies ?? {});
  };
}
