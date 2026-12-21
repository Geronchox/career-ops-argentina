import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CODEX_AUTH_CONFIG_ARGS,
  CODEX_DISABLED_FEATURES,
  CODEX_TOOL_CONTROL_ARGS,
  assertCodexChatGptLogin,
  assertCodexIsolationFeatures,
  assertNoEnabledCodexMcpServers,
  codexChildEnvironment,
  runCodexCliStructured,
} from '../lib/providers/codex-cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = join(HERE, 'fixtures', 'fake-ai-cli.mjs');
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status'],
  properties: { status: { type: 'string' } },
};

function runScenario(scenario, overrides = {}) {
  const { request: requestOverrides = {}, ...dependencyOverrides } = overrides;
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-codex-provider-'));
  const tracePath = join(dir, 'trace.jsonl');
  const calls = [];
  const childOptions = options => ({
    ...options,
    env: {
      ...options.env,
      FAKE_AI_SCENARIO: scenario,
      FAKE_AI_TRACE: tracePath,
      FAKE_AI_OUTPUT: JSON.stringify({ status: 'completed' }),
    },
  });
  const fakeExec = (_bin, args, options) => {
    calls.push({ bin: _bin, args, options });
    return execFileSync(process.execPath, [FAKE, ...args], childOptions(options));
  };
  const fakeSpawn = (_bin, args, options) => {
    calls.push({ bin: _bin, args, options });
    return spawnSync(process.execPath, [FAKE, ...args], childOptions(options));
  };
  try {
    const result = runCodexCliStructured({
      task: 'evaluation',
      prompt: 'PRIVATE_INPUT',
      transportInstructions: 'TRANSPORT_RULES',
      schema: SCHEMA,
      model: 'codex-test-model',
      cwd: dir,
      timeoutMs: 12_345,
      outputLimitBytes: 4096,
      ...requestOverrides,
    }, {
      execFileSync: fakeExec,
      spawnSync: fakeSpawn,
      bin: 'codex',
      env: {
        PATH: process.env.PATH,
        CODEX_HOME: '/preserved/codex-home',
        OPENAI_API_KEY: 'do-not-forward',
        OPENAI_BASE_URL: 'https://billing.example',
        AZURE_OPENAI_API_KEY: 'do-not-forward',
        CODEX_API_KEY: 'do-not-forward',
        SAFE_VALUE: 'kept',
      },
      ...dependencyOverrides,
    });
    const trace = existsSync(tracePath)
      ? readFileSync(tracePath, 'utf-8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];
    return { result, calls, trace, dir };
  } catch (error) {
    error.testState = {
      calls,
      trace: existsSync(tracePath)
        ? readFileSync(tracePath, 'utf-8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : [],
    };
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

test('Codex adapter contract works with an in-process simulated CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'career-ops-codex-in-process-'));
  const calls = [];
  const featureOutput = CODEX_DISABLED_FEATURES.map(name => `${name} stable false`).join('\n');
  const fakeExec = (_bin, args, options) => {
    calls.push({ args, options });
    if (args.includes('--version')) return 'codex-cli 0.154.0\n';
    if (args.includes('features')) return featureOutput;
    if (args.includes('mcp')) return '[]';
    if (args.includes('login')) return 'Logged in using ChatGPT\n';
    const outputPath = args[args.indexOf('--output-last-message') + 1];
    assert.equal(options.input, 'PRIVATE_INPUT\n\nTRANSPORT_RULES');
    assert.equal('OPENAI_API_KEY' in options.env, false);
    writeFileSync(outputPath, '{"status":"completed"}');
    return '';
  };
  const fakeSpawn = (_bin, args, options) => {
    calls.push({ args, options });
    return {
      status: 0,
      signal: null,
      stdout: '',
      stderr: 'Logged in using ChatGPT\n',
    };
  };
  try {
    const result = runCodexCliStructured({
      task: 'evaluation',
      prompt: 'PRIVATE_INPUT',
      transportInstructions: 'TRANSPORT_RULES',
      schema: SCHEMA,
      cwd: dir,
      timeoutMs: 12_345,
      outputLimitBytes: 4096,
    }, {
      execFileSync: fakeExec,
      spawnSync: fakeSpawn,
      env: { OPENAI_API_KEY: 'secret', CODEX_HOME: '/preserved' },
    });
    assert.equal(result.rawText, '{"status":"completed"}');
    assert.equal(calls.length, 5);
    assert.deepEqual(calls[0].args, ['--version']);
    for (const call of calls.slice(1)) {
      for (const feature of CODEX_DISABLED_FEATURES) {
        const index = call.args.indexOf(feature);
        assert.ok(index > 0, `missing per-invocation disable for ${feature}`);
        assert.equal(call.args[index - 1], '--disable');
      }
    }
    const schemaPath = calls.at(-1).args[calls.at(-1).args.indexOf('--output-schema') + 1];
    assert.equal(existsSync(dirname(schemaPath)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex in-process guard simulations stop before model execution', () => {
  const featureOutput = enabledFeature => CODEX_DISABLED_FEATURES
    .map(name => `${name} stable ${name === enabledFeature ? 'true' : 'false'}`)
    .join('\n');
  const cases = [
    {
      expected: ['version', 'features'],
      code: 'capability_unavailable',
      respond: args => args.includes('--version')
        ? 'codex-cli 0.158.0\n'
        : args.includes('features') ? featureOutput('shell_tool') : '',
    },
    {
      expected: ['version', 'features', 'mcp'],
      code: 'capability_unavailable',
      respond: args => {
        if (args.includes('--version')) return 'codex-cli 0.154.0\n';
        return args.includes('features')
          ? featureOutput()
          : JSON.stringify([{ name: 'configured', enabled: true }]);
      },
    },
    {
      expected: ['version', 'features', 'mcp', 'login'],
      code: 'authentication_unavailable',
      respond: args => {
        if (args.includes('--version')) return 'codex-cli 0.154.0\n';
        if (args.includes('features')) return featureOutput();
        if (args.includes('mcp')) return '[]';
        return 'Logged in using an API key';
      },
    },
  ];

  for (const scenario of cases) {
    const calls = [];
    assert.throws(
      () => runCodexCliStructured({
        task: 'evaluation',
        prompt: 'PRIVATE_INPUT',
        schema: SCHEMA,
        cwd: process.cwd(),
        timeoutMs: 1_000,
        outputLimitBytes: 1_024,
      }, {
        execFileSync: (_bin, args) => {
          const kind = args.includes('--version') ? 'version'
            : args.includes('features') ? 'features'
            : args.includes('mcp') ? 'mcp'
              : args.includes('login') ? 'login'
                : 'exec';
          calls.push(kind);
          return scenario.respond(args);
        },
        spawnSync: (_bin, args) => {
          calls.push(args.includes('login') ? 'login' : 'exec');
          return {
            status: 0,
            signal: null,
            stdout: '',
            stderr: scenario.respond(args),
          };
        },
      }),
      error => error.code === scenario.code && !error.message.includes('PRIVATE_INPUT'),
    );
    assert.deepEqual(calls, scenario.expected);
    assert.equal(calls.includes('exec'), false);
  }
});

test('Codex sanitizes EPERM as executable unavailable and stops before model execution', () => {
  const calls = [];
  assert.throws(
    () => runCodexCliStructured({
      task: 'evaluation',
      prompt: 'PRIVATE_INPUT',
      schema: SCHEMA,
      cwd: process.cwd(),
      timeoutMs: 1_000,
      outputLimitBytes: 1_024,
    }, {
      execFileSync: (_bin, args) => {
        calls.push(args.includes('--version') ? 'version' : 'exec');
        throw Object.assign(new Error('private sandbox diagnostic'), { code: 'EPERM' });
      },
    }),
    error => {
      assert.equal(error.code, 'executable_unavailable');
      assert.equal(error.message, 'Codex executable unavailable.');
      assert.doesNotMatch(error.message, /PRIVATE_INPUT|private sandbox diagnostic/);
      return true;
    },
  );
  assert.deepEqual(calls, ['version']);
  assert.equal(calls.includes('exec'), false);
});

test('Codex preflights capabilities, empty MCP, ChatGPT auth, then uses stdin/schema/temp output', () => {
  const { result, calls, trace, dir } = runScenario('success');
  try {
    assert.equal(result.rawText, JSON.stringify({ status: 'completed' }));
    assert.deepEqual(trace.map(item => item.kind), ['version', 'features', 'mcp', 'login', 'exec']);
    const execution = trace.at(-1);
    assert.equal(execution.input, 'PRIVATE_INPUT\n\nTRANSPORT_RULES');
    assert.deepEqual(execution.schema, SCHEMA);
    assert.equal(execution.cwd, realpathSync(dir));
    assert.deepEqual(execution.sensitiveKeys, []);
    assert.equal(calls.length, 5);

    assert.deepEqual(calls[0].args, ['--version']);
    assert.deepEqual(calls[1].args, [...CODEX_TOOL_CONTROL_ARGS, 'features', 'list']);
    assert.deepEqual(calls[2].args, [...CODEX_TOOL_CONTROL_ARGS, 'mcp', 'list', '--json']);
    assert.deepEqual(calls[3].args, [
      ...CODEX_AUTH_CONFIG_ARGS,
      ...CODEX_TOOL_CONTROL_ARGS,
      'login',
      'status',
    ]);
    for (const call of calls.slice(0, 4)) {
      for (const execOnlyArg of [
        '--strict-config', '-a', 'exec', '--ephemeral', '--sandbox', '--cd',
        '--output-schema', '--output-last-message', '--color', '--model',
      ]) {
        assert.equal(call.args.includes(execOnlyArg), false, `${execOnlyArg} leaked into a preflight`);
      }
    }
    const args = calls.at(-1).args;
    assert.deepEqual(args.slice(0, 5), ['--strict-config', ...CODEX_AUTH_CONFIG_ARGS]);
    for (const feature of CODEX_DISABLED_FEATURES) {
      const index = args.indexOf(feature);
      assert.ok(index > 0, `missing disable for ${feature}`);
      assert.equal(args[index - 1], '--disable');
    }
    const webSearchIndex = args.indexOf('web_search="disabled"');
    assert.ok(webSearchIndex > 0);
    assert.equal(args[webSearchIndex - 1], '-c');
    assert.ok(args.includes('exec'));
    assert.ok(args.includes('--ephemeral'));
    assert.deepEqual(args.slice(args.indexOf('--sandbox'), args.indexOf('--sandbox') + 2), ['--sandbox', 'read-only']);
    assert.deepEqual(args.slice(args.indexOf('-a'), args.indexOf('-a') + 2), ['-a', 'never']);
    assert.equal(args.at(-1), '-');
    const schemaPath = execution.args[execution.args.indexOf('--output-schema') + 1];
    assert.equal(existsSync(dirname(schemaPath)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex adds task reasoning effort only to the model execution', () => {
  for (const [task, reasoningEffort] of [['evaluation', 'medium'], ['cv', 'low']]) {
    const { calls, dir } = runScenario('success', { request: { task, reasoningEffort } });
    try {
      for (const call of calls.slice(0, -1)) {
        assert.equal(call.args.some(arg => String(arg).startsWith('model_reasoning_effort=')), false);
      }
      const args = calls.at(-1).args;
      const index = args.indexOf(`model_reasoning_effort="${reasoningEffort}"`);
      assert.ok(index > 0);
      assert.equal(args[index - 1], '-c');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Codex leaves model reasoning effort unset when it is not configured', () => {
  const { calls, dir } = runScenario('success');
  try {
    assert.equal(
      calls.at(-1).args.some(arg => String(arg).startsWith('model_reasoning_effort=')),
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex permits explicitly disabled MCP servers', () => {
  const { trace, dir } = runScenario('mcp-disabled');
  try {
    assert.equal(trace.at(-1).kind, 'exec');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex permits unified_exec status true behind disabled shell_tool regardless of CLI version', () => {
  for (const scenario of [
    'unified-exec-stays-enabled',
    'unified-exec-unknown-version',
    'unified-exec-future-version',
  ]) {
    const { trace, dir } = runScenario(scenario);
    try {
      assert.deepEqual(trace.map(item => item.kind), ['version', 'features', 'mcp', 'login', 'exec']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

for (const [scenario, code] of [
  ['mcp-enabled', 'capability_unavailable'],
  ['mcp-unknown', 'capability_unavailable'],
  ['mcp-invalid-json', 'capability_unavailable'],
  ['mcp-query-failed', 'capability_unavailable'],
  ['missing-feature', 'capability_unavailable'],
  ['version-query-failed', 'capability_unavailable'],
  ['api-auth', 'authentication_unavailable'],
  ['unknown-auth', 'authentication_unavailable'],
  ['auth-query-failed', 'authentication_unavailable'],
]) {
  test(`Codex blocks ${scenario} before model execution`, () => {
    assert.throws(
      () => runScenario(scenario),
      error => {
        assert.equal(error.code, code);
        assert.equal(error.testState.trace.some(item => item.kind === 'exec'), false);
        assert.doesNotMatch(error.message, /external|API key|PRIVATE_INPUT|do-not-forward/);
        return true;
      },
    );
  });
}

function isolationFeatureOutput({ enabled = [], missing = [], removed = [] } = {}) {
  return CODEX_DISABLED_FEATURES
    .filter(name => !missing.includes(name))
    .map(name => `${name} ${removed.includes(name) ? 'removed' : 'stable'} ${enabled.includes(name) ? 'true' : 'false'}`)
    .join('\n');
}

test('Codex shell isolation gate accepts either unified_exec state only when shell_tool is disabled', () => {
  assert.equal(assertCodexIsolationFeatures(isolationFeatureOutput()), true);
  assert.equal(assertCodexIsolationFeatures(isolationFeatureOutput({ enabled: ['unified_exec'] })), true);
  assert.throws(
    () => assertCodexIsolationFeatures(isolationFeatureOutput({ enabled: ['shell_tool'] })),
    error => error.code === 'capability_unavailable',
  );
  assert.throws(
    () => assertCodexIsolationFeatures(isolationFeatureOutput({ enabled: ['shell_tool', 'unified_exec'] })),
    error => error.code === 'capability_unavailable',
  );
  assert.throws(
    () => assertCodexIsolationFeatures(isolationFeatureOutput({ missing: ['shell_tool'] })),
    error => error.code === 'capability_unavailable',
  );
  assert.throws(
    () => assertCodexIsolationFeatures(isolationFeatureOutput({ removed: ['shell_tool'] })),
    error => error.code === 'capability_unavailable',
  );
});

test('Codex isolation gate rejects every other active isolation feature', () => {
  for (const feature of CODEX_DISABLED_FEATURES.filter(name => !['shell_tool', 'unified_exec'].includes(name))) {
    assert.throws(
      () => assertCodexIsolationFeatures(isolationFeatureOutput({ enabled: [feature] })),
      error => error.code === 'capability_unavailable',
      feature,
    );
  }
});

test('Codex parsers fail closed for removed features, MCP ambiguity, and non-ChatGPT auth', () => {
  assert.throws(
    () => assertCodexIsolationFeatures(isolationFeatureOutput({ removed: ['hooks'] })),
    error => error.code === 'capability_unavailable',
  );
  assert.equal(assertNoEnabledCodexMcpServers('[]'), true);
  assert.throws(() => assertNoEnabledCodexMcpServers('{}'), error => error.code === 'capability_unavailable');
  assert.equal(assertCodexChatGptLogin('Logged in using ChatGPT\n'), true);
  assert.throws(() => assertCodexChatGptLogin('Logged in using an API key'), error => error.code === 'authentication_unavailable');
  assert.ok(CODEX_TOOL_CONTROL_ARGS.includes('web_search="disabled"'));
});

test('Codex child environment preserves CODEX_HOME but strips inherited API routing variables', () => {
  const env = codexChildEnvironment({
    CODEX_HOME: '/kept',
    OPENAI_API_KEY: 'secret',
    OPENAI_BASE_URL: 'https://example.invalid',
    AZURE_OPENAI_ENDPOINT: 'https://example.invalid',
    CODEX_API_KEY: 'secret',
    PATH: '/bin',
  });
  assert.deepEqual(env, { CODEX_HOME: '/kept', PATH: '/bin' });
});
