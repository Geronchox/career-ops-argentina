import { setTimeout as delay } from 'node:timers/promises';

export const STRUCTURED_RETRY_DELAY_MS = 1_000;

export const FAILURE_POLICY = Object.freeze({
  transient: Object.freeze({ retry: true, fallback: true }),
  quota: Object.freeze({ retry: false, fallback: true }),
  authentication: Object.freeze({ retry: false, fallback: true }),
  capability: Object.freeze({ retry: false, fallback: true }),
  invalid_response: Object.freeze({ retry: true, fallback: true }),
  terminal: Object.freeze({ retry: false, fallback: false }),
  local_validation: Object.freeze({ retry: false, fallback: false }),
  local_materialization: Object.freeze({ retry: false, fallback: false }),
});

const CODE_CLASSES = Object.freeze({
  timeout: 'transient',
  network_unavailable: 'transient',
  provider_unavailable: 'transient',
  quota_exceeded: 'quota',
  rate_limited: 'quota',
  authentication_unavailable: 'authentication',
  executable_unavailable: 'capability',
  capability_unavailable: 'capability',
  unsupported_provider: 'capability',
  output_limit_exceeded: 'invalid_response',
  invalid_output: 'invalid_response',
  invalid_response: 'invalid_response',
  local_validation: 'local_validation',
  local_materialization: 'local_materialization',
});

export function classifyStructuredFailure(error) {
  return CODE_CLASSES[error?.code] ?? 'terminal';
}

export class StructuredTaskExhaustedError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'StructuredTaskExhaustedError';
    this.code = code;
    this.failureClass = details.failureClass ?? null;
    this.provider = details.provider ?? null;
    this.task = details.task ?? null;
  }
}

export function recoverInterruptedBudget(budget) {
  const next = {
    attemptsUsed: Number(budget?.attemptsUsed) || 0,
    consumedMs: Number(budget?.consumedMs) || 0,
    providerAttempts: { ...(budget?.providerAttempts ?? {}) },
    blockedProviders: [...new Set(budget?.blockedProviders ?? [])],
    inProgress: budget?.inProgress ?? null,
  };
  if (next.inProgress) {
    next.consumedMs += Math.max(0, Number(next.inProgress.allocatedTimeoutMs) || 0);
    next.inProgress = null;
  }
  return next;
}

function nextProvider(plan, budget, startIndex = 0) {
  for (let index = startIndex; index < plan.providers.length; index++) {
    const provider = plan.providers[index].provider;
    if (budget.blockedProviders.includes(provider)) continue;
    if ((budget.providerAttempts[provider] ?? 0) >= plan.maxAttemptsPerProvider) continue;
    return index;
  }
  return -1;
}

/** Execute one already-resolved task plan. Every provider attempt is bounded. */
export async function executeStructuredPlan(options, dependencies = {}) {
  const {
    task,
    plan,
    request,
    runAttempt,
    hooks = {},
  } = options;
  const now = dependencies.now ?? (() => Date.now());
  const sleep = dependencies.sleep ?? (ms => delay(ms));
  const budget = recoverInterruptedBudget(options.budget ?? {});
  let providerIndex = nextProvider(plan, budget);
  let lastFailure = null;

  while (providerIndex >= 0) {
    if (budget.attemptsUsed >= plan.maxAttempts) break;
    const remainingMs = plan.totalTimeoutMs - budget.consumedMs;
    if (remainingMs <= 0) break;
    const selected = plan.providers[providerIndex];
    const timeoutMs = Math.max(1, Math.min(selected.timeoutMs, remainingMs));
    budget.attemptsUsed += 1;
    budget.providerAttempts[selected.provider] = (budget.providerAttempts[selected.provider] ?? 0) + 1;
    budget.inProgress = {
      attempt: budget.attemptsUsed,
      provider: selected.provider,
      allocatedTimeoutMs: timeoutMs,
    };
    await hooks.beforeAttempt?.(structuredClone(budget), selected);

    const started = now();
    try {
      const result = await runAttempt({
        ...request,
        task,
        provider: selected.provider,
        model: selected.model,
        timeoutMs,
        ...(plan.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: plan.reasoningEffort }),
      });
      budget.consumedMs += Math.max(0, now() - started);
      budget.inProgress = null;
      await hooks.afterAttempt?.(structuredClone(budget), {
        provider: selected.provider,
        outcome: 'completed',
      });
      return { ...result, budget, selected };
    } catch (error) {
      budget.consumedMs += Math.max(0, now() - started);
      budget.inProgress = null;
      const failureClass = classifyStructuredFailure(error);
      const policy = FAILURE_POLICY[failureClass];
      lastFailure = { error, failureClass, provider: selected.provider };
      await hooks.afterAttempt?.(structuredClone(budget), {
        provider: selected.provider,
        outcome: 'failed',
        failureClass,
        code: error?.code ?? 'process_failed',
      });
      if (!policy.fallback && !policy.retry) {
        throw new StructuredTaskExhaustedError(
          error?.code ?? 'process_failed',
          `${task} stopped after a non-recoverable ${failureClass} failure.`,
          { failureClass, provider: selected.provider, task },
        );
      }

      const sameProviderAvailable = policy.retry
        && budget.attemptsUsed < plan.maxAttempts
        && (budget.providerAttempts[selected.provider] ?? 0) < plan.maxAttemptsPerProvider;
      if (sameProviderAvailable) {
        const waitMs = Math.min(STRUCTURED_RETRY_DELAY_MS, plan.totalTimeoutMs - budget.consumedMs);
        if (waitMs > 0) {
          await sleep(waitMs);
          budget.consumedMs += waitMs;
          await hooks.onBudget?.(structuredClone(budget));
        }
        continue;
      }

      budget.blockedProviders.push(selected.provider);
      providerIndex = policy.fallback ? nextProvider(plan, budget, providerIndex + 1) : -1;
    }
  }

  const code = budget.attemptsUsed >= plan.maxAttempts
    ? 'attempt_limit_exhausted'
    : budget.consumedMs >= plan.totalTimeoutMs
      ? 'time_limit_exhausted'
      : lastFailure?.error?.code ?? 'provider_chain_exhausted';
  throw new StructuredTaskExhaustedError(
    code,
    `${task} exhausted its configured provider budget.`,
    { failureClass: lastFailure?.failureClass, provider: lastFailure?.provider, task },
  );
}
