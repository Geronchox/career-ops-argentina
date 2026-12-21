import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { STRUCTURED_PROVIDER_NAMES } from './structured-provider.mjs';

export const STRUCTURED_TASK_NAMES = Object.freeze(['evaluation', 'cv']);
export const STRUCTURED_REASONING_EFFORTS = Object.freeze([
  'minimal', 'low', 'medium', 'high', 'xhigh',
]);
export const DEFAULT_STRUCTURED_TIMEOUT_MS = 30 * 60 * 1000;
export const GEMINI_STRUCTURED_TIMEOUT_MS = 15 * 60 * 1000;
export const MAX_STRUCTURED_ATTEMPTS = 4;
export const MAX_STRUCTURED_TOTAL_TIMEOUT_MINUTES = 180;

const ROOT_KEYS = Object.freeze([
  'provider', 'providers', 'model', 'timeout_minutes', 'max_attempts',
  'total_timeout_minutes', 'reasoning_effort', 'tasks',
]);
const TASK_KEYS = Object.freeze([
  'provider', 'providers', 'model', 'timeout_minutes', 'max_attempts',
  'total_timeout_minutes', 'reasoning_effort',
]);
const PROVIDER_KEYS = Object.freeze(['name', 'model', 'timeout_minutes']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertKnownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new Error(`${label} contains unsupported key(s): ${unknown.join(', ')}.`);
  }
}

function optionalString(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalProvider(value, label) {
  const provider = optionalString(value, label);
  if (provider === undefined) return undefined;
  if (!STRUCTURED_PROVIDER_NAMES.includes(provider)) {
    throw new Error(`${label} must be one of: ${STRUCTURED_PROVIDER_NAMES.join(', ')}.`);
  }
  return provider;
}

function optionalReasoningEffort(value, label) {
  const effort = optionalString(value, label);
  if (effort === undefined) return undefined;
  if (!STRUCTURED_REASONING_EFFORTS.includes(effort)) {
    throw new Error(`${label} must be one of: ${STRUCTURED_REASONING_EFFORTS.join(', ')}.`);
  }
  return effort;
}

function optionalTimeoutMinutes(value, label) {
  if (value === undefined) return undefined;
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') {
    throw new Error(`${label} must be a number greater than 0 and at most 120.`);
  }
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 120) {
    throw new Error(`${label} must be a number greater than 0 and at most 120.`);
  }
  return minutes;
}

function optionalInteger(value, label, max) {
  if (value === undefined) return undefined;
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') {
    throw new Error(`${label} must be an integer from 1 to ${max}.`);
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${label} must be an integer from 1 to ${max}.`);
  }
  return parsed;
}

function optionalTotalTimeoutMinutes(value, label) {
  if (value === undefined) return undefined;
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') {
    throw new Error(`${label} must be a number greater than 0 and at most ${MAX_STRUCTURED_TOTAL_TIMEOUT_MINUTES}.`);
  }
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_STRUCTURED_TOTAL_TIMEOUT_MINUTES) {
    throw new Error(`${label} must be a number greater than 0 and at most ${MAX_STRUCTURED_TOTAL_TIMEOUT_MINUTES}.`);
  }
  return minutes;
}

function optionalProviders(value, label) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > STRUCTURED_PROVIDER_NAMES.length) {
    throw new Error(`${label} must contain 1-${STRUCTURED_PROVIDER_NAMES.length} providers.`);
  }
  const seen = new Set();
  const providers = value.map((item, index) => {
    const itemLabel = `${label}[${index}]`;
    const source = typeof item === 'string' ? { name: item } : item;
    if (!isRecord(source)) throw new Error(`${itemLabel} must be a provider name or mapping.`);
    assertKnownKeys(source, PROVIDER_KEYS, itemLabel);
    const name = optionalProvider(source.name, `${itemLabel}.name`);
    if (!name) throw new Error(`${itemLabel}.name is required.`);
    if (seen.has(name)) throw new Error(`${label} contains duplicate provider "${name}".`);
    seen.add(name);
    return {
      name,
      model: optionalString(source.model, `${itemLabel}.model`),
      timeoutMinutes: optionalTimeoutMinutes(source.timeout_minutes, `${itemLabel}.timeout_minutes`),
    };
  });
  return providers;
}

function normalizeSettings(value, label, allowedKeys) {
  if (!isRecord(value)) throw new Error(`${label} must be a mapping.`);
  assertKnownKeys(value, allowedKeys, label);
  if (value.provider !== undefined && value.providers !== undefined) {
    throw new Error(`${label}.provider and ${label}.providers are mutually exclusive.`);
  }
  return {
    provider: optionalProvider(value.provider, `${label}.provider`),
    providers: optionalProviders(value.providers, `${label}.providers`),
    model: optionalString(value.model, `${label}.model`),
    timeoutMinutes: optionalTimeoutMinutes(value.timeout_minutes, `${label}.timeout_minutes`),
    maxAttempts: optionalInteger(value.max_attempts, `${label}.max_attempts`, MAX_STRUCTURED_ATTEMPTS),
    totalTimeoutMinutes: optionalTotalTimeoutMinutes(
      value.total_timeout_minutes,
      `${label}.total_timeout_minutes`,
    ),
    reasoningEffort: optionalReasoningEffort(
      value.reasoning_effort,
      `${label}.reasoning_effort`,
    ),
  };
}

/** Validate and normalize only the provider settings inside profile.yml. */
export function parseStructuredProviderConfig(profile) {
  if (profile === undefined || profile === null) return { global: {}, tasks: {} };
  if (!isRecord(profile)) throw new Error('config/profile.yml must contain a YAML mapping.');
  if (profile.structured === undefined) return { global: {}, tasks: {} };

  const source = profile.structured;
  const global = normalizeSettings(source, 'structured', ROOT_KEYS);
  const tasksSource = source.tasks;
  if (tasksSource === undefined) return { global, tasks: {} };
  if (!isRecord(tasksSource)) throw new Error('structured.tasks must be a mapping.');
  assertKnownKeys(tasksSource, STRUCTURED_TASK_NAMES, 'structured.tasks');

  const tasks = {};
  for (const task of STRUCTURED_TASK_NAMES) {
    if (tasksSource[task] !== undefined) {
      tasks[task] = normalizeSettings(
        tasksSource[task],
        `structured.tasks.${task}`,
        TASK_KEYS,
      );
    }
  }
  return { global, tasks };
}

/** Resolve one repository-owned path and reject dependency/config escapes. */
export function resolveProjectPath(projectRoot, path, label = 'Path') {
  const root = resolve(projectRoot);
  const target = isAbsolute(path) ? resolve(path) : resolve(root, path);
  const fromRoot = relative(root, target);
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`${label} escapes the Career-Ops repository.`);
  }
  return target;
}

/** Read the existing profile configuration; an absent profile keeps defaults. */
export async function loadStructuredProviderConfig(projectRoot, options = {}) {
  const fileExists = options.fileExists ?? existsSync;
  const readFile = options.readFile ?? readFileSync;
  const profilePath = resolveProjectPath(
    projectRoot,
    options.profilePath ?? resolve(projectRoot, 'config', 'profile.yml'),
    'Structured provider config path',
  );
  if (!fileExists(profilePath)) return { profilePath, config: parseStructuredProviderConfig({}) };

  let profile;
  try {
    const yamlModule = options.yamlModule ?? await import('js-yaml');
    profile = yamlModule.load(readFile(profilePath, 'utf-8')) ?? {};
  } catch (error) {
    throw new Error(`Could not parse config/profile.yml: ${error?.reason ?? error?.message ?? 'invalid YAML'}`);
  }
  return { profilePath, config: parseStructuredProviderConfig(profile) };
}

export function structuredTimeoutMs(provider, rawMinutes) {
  if (rawMinutes !== undefined && rawMinutes !== null && rawMinutes !== '') {
    const minutes = Number(rawMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 120) {
      throw new Error('Structured timeout must be a number greater than 0 and at most 120 minutes.');
    }
    return Math.round(minutes * 60 * 1000);
  }
  return provider === 'gemini' ? GEMINI_STRUCTURED_TIMEOUT_MS : DEFAULT_STRUCTURED_TIMEOUT_MS;
}

/**
 * Precedence: explicit CLI > task config > global config > legacy env > defaults.
 * defaultProvider is supplied only after live auto-detection; dry-run leaves it
 * null so no executable is probed.
 */
export function resolveStructuredTaskSettings(options = {}) {
  const config = options.config ?? { global: {}, tasks: {} };
  const cli = options.cli ?? {};
  const legacy = options.legacy ?? {};
  const legacyProvider = typeof legacy.provider === 'string' && legacy.provider.trim()
    ? legacy.provider.trim()
    : undefined;
  const legacyModel = typeof legacy.model === 'string' && legacy.model.trim()
    ? legacy.model.trim()
    : undefined;
  const settings = {};

  for (const task of STRUCTURED_TASK_NAMES) {
    const taskConfig = config.tasks?.[task] ?? {};
    const provider = cli.provider
      ?? taskConfig.provider
      ?? config.global?.provider
      ?? legacyProvider
      ?? options.defaultProvider
      ?? null;
    if (provider !== null && !STRUCTURED_PROVIDER_NAMES.includes(provider)) {
      throw new Error(`Structured provider must be one of: ${STRUCTURED_PROVIDER_NAMES.join(', ')}.`);
    }
    const model = cli.model
      ?? taskConfig.model
      ?? config.global?.model
      ?? legacyModel
      ?? null;
    const timeoutMinutes = cli.timeoutMinutes
      ?? taskConfig.timeoutMinutes
      ?? config.global?.timeoutMinutes
      ?? legacy.timeoutMinutes;
    const reasoningEffort = taskConfig.reasoningEffort
      ?? config.global?.reasoningEffort;
    settings[task] = {
      provider,
      model,
      timeoutMs: provider === null && timeoutMinutes === undefined
        ? null
        : structuredTimeoutMs(provider, timeoutMinutes),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
  }
  return settings;
}

function planProvider(entry, scopes, cli) {
  const provider = entry.name;
  const taskModel = scopes.taskChain
    ? (entry.model ?? scopes.task?.model)
    : (scopes.task?.model ?? entry.model);
  const taskTimeout = scopes.taskChain
    ? (entry.timeoutMinutes ?? scopes.task?.timeoutMinutes)
    : (scopes.task?.timeoutMinutes ?? entry.timeoutMinutes);
  const model = cli.model
    ?? taskModel
    ?? scopes.global?.model
    ?? scopes.legacy?.model
    ?? null;
  const timeoutMinutes = cli.timeoutMinutes
    ?? taskTimeout
    ?? scopes.global?.timeoutMinutes
    ?? scopes.legacy?.timeoutMinutes;
  return { provider, model, timeoutMs: structuredTimeoutMs(provider, timeoutMinutes) };
}

/**
 * Resolve bounded routing without changing the legacy single-call contract.
 * Chains/retries are opt-in. A started checkpoint persists the returned plan.
 */
export function resolveStructuredTaskPlans(options = {}) {
  const config = options.config ?? { global: {}, tasks: {} };
  const cli = options.cli ?? {};
  const legacy = options.legacy ?? {};
  const detectedProvider = options.defaultProvider ?? null;
  const cliMaxAttempts = optionalInteger(options.cli?.maxAttempts, '--max-attempts', MAX_STRUCTURED_ATTEMPTS);
  const cliTotalTimeoutMinutes = optionalTotalTimeoutMinutes(
    options.cli?.totalTimeoutMinutes,
    '--total-timeout-minutes',
  );
  const plans = {};

  for (const taskName of STRUCTURED_TASK_NAMES) {
    const task = config.tasks?.[taskName] ?? {};
    let entries;
    let chainOptIn = false;
    let taskChain = false;
    if (cli.provider) {
      entries = [{ name: cli.provider }];
    } else if (task.providers) {
      entries = task.providers;
      chainOptIn = true;
      taskChain = true;
    } else if (task.provider) {
      entries = [{ name: task.provider }];
    } else if (config.global?.providers) {
      entries = config.global.providers;
      chainOptIn = true;
    } else if (config.global?.provider) {
      entries = [{ name: config.global.provider }];
    } else if (legacy.provider) {
      entries = [{ name: legacy.provider }];
    } else if (detectedProvider) {
      entries = [{ name: detectedProvider }];
    } else {
      entries = [];
    }

    for (const entry of entries) optionalProvider(entry.name, `${taskName} provider`);
    const maxAttempts = cliMaxAttempts ?? task.maxAttempts ?? config.global?.maxAttempts;
    const totalTimeoutMinutes = cliTotalTimeoutMinutes
      ?? task.totalTimeoutMinutes
      ?? config.global?.totalTimeoutMinutes;
    const retriesOptIn = maxAttempts !== undefined || totalTimeoutMinutes !== undefined;
    const boundedOptIn = chainOptIn || retriesOptIn;
    const reasoningEffort = task.reasoningEffort ?? config.global?.reasoningEffort;
    if (boundedOptIn && (maxAttempts === undefined || totalTimeoutMinutes === undefined)) {
      throw new Error(
        `Structured ${taskName} routing requires both max_attempts and total_timeout_minutes when chains or retries are enabled.`,
      );
    }
    plans[taskName] = {
      providers: entries.map(entry => planProvider(entry, {
        task,
        taskChain,
        global: config.global,
        legacy: {
          model: typeof legacy.model === 'string' && legacy.model.trim() ? legacy.model.trim() : undefined,
          timeoutMinutes: legacy.timeoutMinutes,
        },
      }, cli)),
      maxAttempts: boundedOptIn ? maxAttempts : 1,
      totalTimeoutMs: boundedOptIn
        ? Math.round(totalTimeoutMinutes * 60_000)
        : (entries[0]?.name
          ? structuredTimeoutMs(entries[0].name, cli.timeoutMinutes
            ?? task.timeoutMinutes ?? entries[0].timeoutMinutes
            ?? config.global?.timeoutMinutes ?? legacy.timeoutMinutes)
          : null),
      maxAttemptsPerProvider: boundedOptIn ? 2 : 1,
      optIn: boundedOptIn,
      forcedProvider: Boolean(cli.provider),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    };
  }
  return plans;
}
