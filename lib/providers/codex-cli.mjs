import {
  execFileSync as nodeExecFileSync,
  spawnSync as nodeSpawnSync,
} from 'node:child_process';
import {
  mkdtempSync as nodeMkdtempSync,
  readFileSync as nodeReadFileSync,
  rmSync as nodeRmSync,
  statSync as nodeStatSync,
  writeFileSync as nodeWriteFileSync,
} from 'node:fs';
import { tmpdir as nodeTmpdir } from 'node:os';
import { join } from 'node:path';

export const CODEX_DISABLED_FEATURES = Object.freeze([
  'hooks',
  'plugins',
  'apps',
  'skill_mcp_dependency_install',
  'shell_tool',
  'unified_exec',
  'browser_use',
  'computer_use',
  'in_app_browser',
  'multi_agent',
]);

export const CODEX_AUTH_CONFIG_ARGS = Object.freeze([
  '-c', 'model_provider="openai"',
  '-c', 'forced_login_method="chatgpt"',
]);

export const CODEX_TOOL_CONTROL_ARGS = Object.freeze([
  '-c', 'web_search="disabled"',
  ...CODEX_DISABLED_FEATURES.flatMap(feature => ['--disable', feature]),
]);

const PREFLIGHT_TIMEOUT_MS = 10_000;
const PREFLIGHT_OUTPUT_LIMIT_BYTES = 1024 * 1024;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function codexExecutionFailure(error) {
  if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'EPERM') return failure('executable_unavailable', 'Codex executable unavailable.');
  if (error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM') return failure('timeout', 'Codex execution timed out.');
  if (error?.code === 'ENOBUFS') return failure('output_limit_exceeded', 'Codex output limit exceeded.');
  if (['ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH'].includes(error?.code)) {
    return failure('network_unavailable', 'Codex network is temporarily unavailable.');
  }
  const privateDiagnostic = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`;
  if (/\b(?:429|quota|resource exhausted|rate.?limit)\b/i.test(privateDiagnostic)) {
    return failure('quota_exceeded', 'Codex quota is unavailable.');
  }
  if (/\b(?:401|403|unauthenticated|unauthorized|login|credential)\b/i.test(privateDiagnostic)) {
    return failure('authentication_unavailable', 'Codex authentication is unavailable.');
  }
  if (/\b(?:5\d\d|high demand|temporar(?:y|ily)|connection|network|econnreset|enotfound)\b/i.test(privateDiagnostic)) {
    return failure('provider_unavailable', 'Codex is temporarily unavailable.');
  }
  if (/\b(?:unsupported|unknown model|not supported|capabilit|output schema)\b/i.test(privateDiagnostic)) {
    return failure('capability_unavailable', 'Codex capability is unavailable.');
  }
  return failure('process_failed', 'Codex execution failed.');
}

function sanitizedCodexEnvironment(source = process.env) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENAI|AZURE_OPENAI)_/i.test(key) || key === 'CODEX_API_KEY') delete env[key];
  }
  return env;
}

export function codexChildEnvironment(source = process.env) {
  return sanitizedCodexEnvironment(source);
}

function runLocalCheck(execFileSync, bin, args, options, failureCode) {
  try {
    return String(execFileSync(bin, args, options) ?? '');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'EPERM') {
      throw failure('executable_unavailable', 'Codex executable unavailable.');
    }
    if (error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM') {
      throw failure('timeout', 'Codex local preflight timed out.');
    }
    if (error?.code === 'ENOBUFS') throw failure('output_limit_exceeded', 'Codex local preflight output exceeded its limit.');
    throw failure(failureCode, 'Codex local preflight failed.');
  }
}

function runLocalCheckWithStderr(spawnSync, bin, args, options, failureCode) {
  const result = spawnSync(bin, args, options);
  if (result?.error) {
    const error = result.error;
    if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'EPERM') {
      throw failure('executable_unavailable', 'Codex executable unavailable.');
    }
    if (error?.code === 'ETIMEDOUT' || result?.signal === 'SIGTERM') {
      throw failure('timeout', 'Codex local preflight timed out.');
    }
    if (error?.code === 'ENOBUFS') {
      throw failure('output_limit_exceeded', 'Codex local preflight output exceeded its limit.');
    }
    throw failure(failureCode, 'Codex local preflight failed.');
  }
  if (result?.signal === 'SIGTERM') {
    throw failure('timeout', 'Codex local preflight timed out.');
  }
  if (result?.status !== 0) {
    throw failure(failureCode, 'Codex local preflight failed.');
  }
  const stdout = String(result?.stdout ?? '');
  return stdout.trim() ? stdout : String(result?.stderr ?? '');
}

export function parseCodexFeaturesList(text) {
  const features = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const match = line.trim().match(/^(\S+)\s+(.+?)\s+(true|false)$/);
    if (!match) continue;
    features.set(match[1], { status: match[2].trim(), enabled: match[3] === 'true' });
  }
  return features;
}

export function assertCodexIsolationFeatures(text) {
  const features = parseCodexFeaturesList(text);
  const unavailable = CODEX_DISABLED_FEATURES.filter(name => {
    const feature = features.get(name);
    return !feature || feature.status === 'removed';
  });
  if (unavailable.length) {
    throw failure('capability_unavailable', 'Codex required isolation controls are unavailable.');
  }

  // shell_tool is the exposure gate. unified_exec may remain enabled as an
  // implementation detail even when the shell capability itself is disabled.
  const enabled = CODEX_DISABLED_FEATURES.filter(name => (
    name !== 'unified_exec' && features.get(name).enabled !== false
  ));
  if (enabled.length) {
    throw failure('capability_unavailable', 'Codex required isolation controls are unavailable.');
  }

  return true;
}

export function assertNoEnabledCodexMcpServers(text) {
  let servers;
  try {
    servers = JSON.parse(String(text ?? ''));
  } catch {
    throw failure('capability_unavailable', 'Codex MCP configuration status is unknown.');
  }
  if (!Array.isArray(servers)) {
    throw failure('capability_unavailable', 'Codex MCP configuration status is unknown.');
  }
  for (const server of servers) {
    if (!server || typeof server !== 'object' || typeof server.enabled !== 'boolean') {
      throw failure('capability_unavailable', 'Codex MCP server state is unknown.');
    }
    if (server.enabled) {
      throw failure('capability_unavailable', 'Codex has an enabled MCP server; structured execution is blocked.');
    }
  }
  return true;
}

export function assertCodexChatGptLogin(text) {
  if (!/^Logged in using ChatGPT\s*$/i.test(String(text ?? '').trim())) {
    throw failure('authentication_unavailable', 'Codex is not authenticated through ChatGPT.');
  }
  return true;
}

function codexExecArgs(request, schemaPath, outputPath) {
  const args = [
    '--strict-config',
    ...CODEX_AUTH_CONFIG_ARGS,
    ...CODEX_TOOL_CONTROL_ARGS,
  ];
  if (request.reasoningEffort) {
    args.push('-c', `model_reasoning_effort="${request.reasoningEffort}"`);
  }
  args.push(
    '-a', 'never',
    'exec',
    '--ephemeral',
    '--sandbox', 'read-only',
    '--cd', request.cwd,
    '--output-schema', schemaPath,
    '--output-last-message', outputPath,
    '--color', 'never',
  );
  if (request.model) args.push('--model', request.model);
  args.push('-');
  return args;
}

function codexLoginStatusArgs() {
  return [
    ...CODEX_AUTH_CONFIG_ARGS,
    ...CODEX_TOOL_CONTROL_ARGS,
    'login',
    'status',
  ];
}

/**
 * Run one Codex structured phase. All preflights are repeated per phase and
 * fail closed before model execution. Raw preflight output is never logged.
 */
export function runCodexCliStructured(request, dependencies = {}) {
  const execFileSync = dependencies.execFileSync ?? nodeExecFileSync;
  const spawnSync = dependencies.spawnSync ?? nodeSpawnSync;
  const mkdtempSync = dependencies.mkdtempSync ?? nodeMkdtempSync;
  const readFileSync = dependencies.readFileSync ?? nodeReadFileSync;
  const writeFileSync = dependencies.writeFileSync ?? nodeWriteFileSync;
  const statSync = dependencies.statSync ?? nodeStatSync;
  const rmSync = dependencies.rmSync ?? nodeRmSync;
  const tempRoot = dependencies.tmpdir?.() ?? nodeTmpdir();
  const bin = dependencies.bin ?? 'codex';
  const env = sanitizedCodexEnvironment(dependencies.env ?? process.env);
  const preflightOptions = {
    cwd: request.cwd,
    env,
    timeout: Math.min(request.timeoutMs, PREFLIGHT_TIMEOUT_MS),
    encoding: 'utf-8',
    maxBuffer: PREFLIGHT_OUTPUT_LIMIT_BYTES,
  };

  runLocalCheck(
    execFileSync,
    bin,
    ['--version'],
    preflightOptions,
    'capability_unavailable',
  );

  const featureOutput = runLocalCheck(
    execFileSync,
    bin,
    [...CODEX_TOOL_CONTROL_ARGS, 'features', 'list'],
    preflightOptions,
    'capability_unavailable',
  );
  assertCodexIsolationFeatures(featureOutput);

  const mcpOutput = runLocalCheck(
    execFileSync,
    bin,
    [...CODEX_TOOL_CONTROL_ARGS, 'mcp', 'list', '--json'],
    preflightOptions,
    'capability_unavailable',
  );
  assertNoEnabledCodexMcpServers(mcpOutput);

  const loginOutput = runLocalCheckWithStderr(
    spawnSync,
    bin,
    codexLoginStatusArgs(),
    preflightOptions,
    'authentication_unavailable',
  );
  assertCodexChatGptLogin(loginOutput);

  let tempDir;
  try {
    tempDir = mkdtempSync(join(tempRoot, 'career-ops-codex-'));
    const schemaPath = join(tempDir, `${request.task}-transport.schema.json`);
    const outputPath = join(tempDir, `${request.task}-result.json`);
    writeFileSync(schemaPath, `${JSON.stringify(request.schema, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });

    const prompt = request.transportInstructions
      ? `${request.prompt}\n\n${request.transportInstructions}`
      : request.prompt;
    try {
      execFileSync(bin, codexExecArgs(request, schemaPath, outputPath), {
        cwd: request.cwd,
        env,
        input: prompt,
        timeout: request.timeoutMs,
        encoding: 'utf-8',
        maxBuffer: request.outputLimitBytes,
      });
    } catch (error) {
      throw codexExecutionFailure(error);
    }

    let size;
    try {
      size = statSync(outputPath).size;
    } catch {
      throw failure('invalid_output', 'Codex did not produce its structured result file.');
    }
    if (size > request.outputLimitBytes) {
      throw failure('output_limit_exceeded', 'Codex result file exceeded the output limit.');
    }
    const rawText = String(readFileSync(outputPath, 'utf-8'));
    return { rawText, diagnostics: { exitCode: 0 } };
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
