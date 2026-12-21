#!/usr/bin/env node

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const scenario = process.env.FAKE_AI_SCENARIO ?? 'success';
const tracePath = process.env.FAKE_AI_TRACE;

function trace(event) {
  if (!tracePath) return;
  appendFileSync(tracePath, `${JSON.stringify(event)}\n`);
}

function valueAfter(flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

if (args.includes('--version')) {
  trace({ kind: 'version', args });
  if (scenario === 'version-query-failed') process.exit(6);
  if (scenario === 'unified-exec-unknown-version') process.stdout.write('codex-cli unknown\n');
  else if (scenario === 'unified-exec-future-version') process.stdout.write('codex-cli 0.155.0\n');
  else process.stdout.write('codex-cli 0.154.0\n');
  process.exit(0);
}

if (args.includes('features') && args.includes('list')) {
  const required = [
    'hooks', 'plugins', 'apps', 'skill_mcp_dependency_install', 'shell_tool',
    'unified_exec', 'browser_use', 'computer_use', 'in_app_browser', 'multi_agent',
  ];
  const omitted = scenario === 'missing-feature' ? 'hooks' : null;
  process.stdout.write(required
    .filter(name => name !== omitted)
    .map(name => {
      const unifiedExecStaysEnabled = [
        'unified-exec-stays-enabled',
        'unified-exec-unknown-version',
        'unified-exec-future-version',
      ].includes(scenario) && name === 'unified_exec';
      const disabled = args.includes(name) && !unifiedExecStaysEnabled;
      return `${name.padEnd(40)} stable             ${disabled ? 'false' : 'true'}`;
    })
    .join('\n'));
  process.stdout.write('\nremoved_example                         removed            false\n');
  trace({ kind: 'features', args });
  process.exit(0);
}

if (args.includes('mcp') && args.includes('list')) {
  trace({ kind: 'mcp', args });
  if (scenario === 'mcp-query-failed') process.exit(7);
  if (scenario === 'mcp-invalid-json') process.stdout.write('{not json');
  else if (scenario === 'mcp-enabled') process.stdout.write(JSON.stringify([{ name: 'external', enabled: true }]));
  else if (scenario === 'mcp-unknown') process.stdout.write(JSON.stringify([{ name: 'external' }]));
  else if (scenario === 'mcp-disabled') process.stdout.write(JSON.stringify([{ name: 'external', enabled: false }]));
  else process.stdout.write('[]');
  process.exit(0);
}

if (args.includes('login') && args.includes('status')) {
  trace({ kind: 'login', args });
  if (args.includes('--strict-config')) process.exit(2);
  if (scenario === 'auth-query-failed') process.exit(8);
  if (scenario === 'api-auth') process.stderr.write('Logged in using an API key\n');
  else if (scenario === 'unknown-auth') process.stderr.write('Logged in using something else\n');
  else process.stderr.write('Logged in using ChatGPT\n');
  process.exit(0);
}

if (args.includes('exec')) {
  const input = readFileSync(0, 'utf-8');
  const schemaPath = valueAfter('--output-schema');
  const outputPath = valueAfter('--output-last-message');
  const schema = JSON.parse(readFileSync(schemaPath, 'utf-8'));
  const sensitiveKeys = Object.keys(process.env).filter(key => (
    /^(?:OPENAI|AZURE_OPENAI)_/i.test(key) || key === 'CODEX_API_KEY'
  ));
  trace({ kind: 'exec', args, cwd: process.cwd(), input, schema, sensitiveKeys });
  if (scenario === 'exec-failed') process.exit(9);
  writeFileSync(outputPath, process.env.FAKE_AI_OUTPUT ?? '{}');
  process.exit(0);
}

if (args[0] === '-p') {
  trace({ kind: 'gemini', args, cwd: process.cwd() });
  if (scenario === 'exec-failed') process.exit(9);
  process.stdout.write(process.env.FAKE_AI_OUTPUT ?? '{}');
  process.exit(0);
}

trace({ kind: 'unknown', args });
process.exit(64);
