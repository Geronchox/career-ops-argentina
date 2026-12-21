#!/usr/bin/env node

/** Read saved triage captures; never fetch, score, enqueue, or modify user data. */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { normalizeUrl } from './url-key.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const REVIEW_VERDICTS = new Set(['PASS', 'MARGINAL']);
const USAGE = `Usage:
  node triage-results.mjs
  node triage-results.mjs --verdict MARGINAL --limit 10
  node triage-results.mjs --markdown
  node triage-results.mjs --json

Reads jds/*.md from this installation, including PASS and MARGINAL by default.
Keeps the latest saved capture per posting URL, then sorts by score (descending).
--verdict PASS|MARGINAL   filter after selecting the latest capture
--limit N                show at most N results (positive integer)
--markdown / --json      output format; default is readable terminal text
--help                   show this help

Saved results describe the capture date; posting availability is not rechecked.
No Ollama, Gmail, network requests, pipeline writes, or CV generation.
ollama-triage.mjs only prints results; linkedin-discover.mjs --triage saves them.
`;

function plain(value) {
  return stripVTControlCharacters(String(value ?? ''))
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

/** Parse only the capture header. External JD text cannot supply metadata. */
export function parseTriageCapture(text, filename = '') {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const boundary = lines.findIndex(line => /^## Job description\s*$/.test(line));
  if (boundary < 0) return null;
  const header = lines.slice(0, boundary);
  if (!header.some(line => /^- Local triage:/.test(line))) return null;

  const fields = new Map();
  for (const line of header) {
    const match = /^- ([^:]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    if (fields.has(match[1])) throw new Error(`Duplicate header field: ${match[1]}`);
    fields.set(match[1], match[2].trim());
  }
  const role = /^# (.+)$/.exec(header[0] ?? '')?.[1];
  const triage = /^(PASS|MARGINAL|FAIL)\s+([0-5](?:\.\d+)?)\/5$/.exec(fields.get('Local triage') ?? '');
  const capturedAt = fields.get('Captured at');
  if (!role || !fields.get('Company') || !fields.get('Triage reason') ||
      !triage || Number(triage[2]) > 5 || !capturedAt ||
      !/^\d{4}-\d{2}-\d{2}T/.test(capturedAt) || !Number.isFinite(Date.parse(capturedAt))) {
    throw new Error('Missing or invalid triage header');
  }
  const rawUrl = fields.get('Source URL') ?? '';
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error('Invalid Source URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      /[\s\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new Error('Source URL must be an HTTP(S) posting URL without credentials');
  }
  return {
    company: plain(fields.get('Company')),
    role: plain(role),
    location: plain(fields.get('Location')) || 'Unknown',
    workplaceType: plain(fields.get('Workplace type')) || 'unknown',
    url: url.href,
    verdict: triage[1],
    score: Number(triage[2]),
    reason: plain(fields.get('Triage reason')),
    capturedAt: new Date(capturedAt).toISOString(),
    capture: `local:jds/${filename}`,
  };
}

/** Latest capture wins before filtering, including a saved FAIL superseding PASS. */
export function selectTriageResults(captures, { verdict = null, limit = null } = {}) {
  const latest = new Map();
  let duplicates = 0;
  for (const item of captures) {
    const key = normalizeUrl(item.url);
    const previous = latest.get(key);
    if (previous) duplicates++;
    if (!previous || item.capturedAt > previous.capturedAt ||
        (item.capturedAt === previous.capturedAt && item.capture < previous.capture)) {
      latest.set(key, item);
    }
  }
  const items = [...latest.values()]
    .filter(item => REVIEW_VERDICTS.has(item.verdict) && (!verdict || item.verdict === verdict))
    .sort((a, b) => b.score - a.score ||
      b.capturedAt.localeCompare(a.capturedAt) || a.url.localeCompare(b.url));
  return { total: items.length, duplicates, items: limit === null ? items : items.slice(0, limit) };
}

export function readTriageResults(root = ROOT, options = {}) {
  const directory = join(root, 'jds');
  let entries;
  try {
    if (!lstatSync(directory).isDirectory()) throw new Error('jds must be a real directory');
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return { total: 0, duplicates: 0, items: [], warnings: [] };
    throw err;
  }
  const captures = [];
  const warnings = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.endsWith('.md')) continue;
    if (!entry.isFile()) {
      if (entry.isSymbolicLink()) warnings.push(`${plain(entry.name)}: symbolic links are not read`);
      continue;
    }
    try {
      const capture = parseTriageCapture(readFileSync(join(directory, entry.name), 'utf8'), entry.name);
      if (capture) captures.push(capture);
    } catch (err) {
      warnings.push(`${plain(entry.name)}: ${plain(err.message)}`);
    }
  }
  return { ...selectTriageResults(captures, options), warnings };
}

function markdown(value) {
  return plain(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]]/g, '\\$&');
}

export function formatTriageResults(result, format = 'text') {
  if (format === 'json') return JSON.stringify(result, null, 2) + '\n';
  const md = format === 'markdown';
  const lines = [md ? '# Saved triage results' : 'Saved triage results', '',
    `${result.items.length} shown / ${result.total} matching saved postings`,
    'PASS and MARGINAL are review candidates; dates refer to saved captures.', ''];
  if (!result.items.length) lines.push('No saved results match this selection.', '');
  for (const [index, item] of result.items.entries()) {
    const title = `${index + 1}. ${item.verdict} ${item.score.toFixed(1)}/5 | ${item.company} | ${item.role}`;
    lines.push(md ? `## ${markdown(title)}` : plain(title));
    lines.push(`${md ? '- ' : '  '}Location: ${md ? markdown(item.location) : item.location}`);
    lines.push(`${md ? '- ' : '  '}Captured: ${item.capturedAt}`);
    lines.push(`${md ? '- ' : '  '}Reason: ${md ? markdown(item.reason) : item.reason}`);
    const link = item.url.replace(/</g, '%3C').replace(/>/g, '%3E');
    lines.push(md ? `- Posting: <${link}>` : `  ${link}`, '');
  }
  if (result.warnings.length) {
    lines.push(`${result.warnings.length} capture(s) could not be read; see diagnostics.`, '');
  }
  return lines.join('\n');
}

export function parseResultsOptions(args) {
  const options = { format: 'text', verdict: null, limit: null, help: false };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--json' || arg === '--markdown') {
      if (seen.has('format')) throw new Error('Choose one output format');
      seen.add('format');
      options.format = arg.slice(2);
      continue;
    }
    if (arg !== '--verdict' && arg !== '--limit') throw new Error(`Unknown option: ${plain(arg)}`);
    if (seen.has(arg)) throw new Error(`${arg} may only be supplied once`);
    seen.add(arg);
    const value = args[++i];
    if (arg === '--verdict') {
      if (!REVIEW_VERDICTS.has(value)) throw new Error('--verdict requires PASS or MARGINAL');
      options.verdict = value;
    } else {
      if (!/^\d+$/.test(value ?? '') || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
        throw new Error('--limit requires a positive integer');
      }
      options.limit = Number(value);
    }
  }
  return options;
}

function main() {
  try {
    const options = parseResultsOptions(process.argv.slice(2));
    if (options.help) { console.log(USAGE); return; }
    const result = readTriageResults(ROOT, options);
    for (const warning of result.warnings) console.error(`Skipped capture: ${warning}`);
    process.stdout.write(formatTriageResults(result, options.format));
  } catch (err) {
    console.error(`triage-results: ${plain(err.message)}`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) main();
