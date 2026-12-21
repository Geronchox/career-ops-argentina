#!/usr/bin/env node

import { cleanJobText } from './lib/jd-cleaner.mjs';
import {
  isClosedJobText,
} from './lib/job-liveness.mjs';
import { createTriageRunner } from './lib/triage-engine.mjs';
import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';

const ROOT = dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const processStartedAt = Date.now();

if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log(`
Usage:
  node ollama-triage.mjs "JD text"
  node ollama-triage.mjs --file ./jd.txt
  node ollama-triage.mjs --model qwen3.5:9b --file ./jd.txt

Options:
  --file <path>    Read JD from file
  --model <name>   Ollama model (default: qwen3.5:9b)
  --debug          Show raw triage signals
  --jd-url <url>   Fetch JD from a job posting URL
  --url <url>      Ollama URL (default: http://localhost:11434)
`);
  process.exit(0);
}

let jdText = '';
let modelName = process.env.OLLAMA_MODEL || 'qwen3.5:9b';
let baseUrl = (
  process.env.OLLAMA_BASE_URL || 'http://localhost:11434'
).replace(/\/$/, '');

let debug = false;
let jdUrl = '';
let triageMetadata = {};

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--file' && args[i + 1]) {
    const filePath = args[++i];

    if (!existsSync(filePath)) {
      console.error(`File not found: ${filePath}`);
      process.exit(1);
    }

    jdText = readFileSync(filePath, 'utf-8').trim();
  } else if (args[i] === '--model' && args[i + 1]) {
    modelName = args[++i];
  } else if (args[i] === '--jd-url' && args[i + 1]) {
    jdUrl = args[++i];
  } else if (args[i] === '--url' && args[i + 1]) {
    baseUrl = args[++i].replace(/\/$/, '');
  } else if (!args[i].startsWith('--')) {
    jdText += (jdText ? '\n' : '') + args[i];
  } else if (args[i] === '--debug') {
    debug = true;
  }
}

let extractionSeconds = null;

if (jdUrl) {
  try {
    const extractorPath = join(ROOT, 'browser-extract.mjs');
    const extractionStartedAt = Date.now();

    const raw = execFileSync(
      process.execPath,
      [
        extractorPath,
        jdUrl,
        '--mode',
        'jd',
        '--max-chars',
        '30000',
      ],
      {
        encoding: 'utf-8',
        timeout: 30000,
      }
    ).trim();

    const extracted = JSON.parse(raw);

    if (!extracted.text) {
      console.error('JD extractor returned no text.');
      process.exit(1);
    }

    if (
      extracted.metadata?.applicationStatus ===
        'closed' ||
      isClosedJobText(extracted.text)
    ) {
      console.error(
        'Job posting is no longer accepting applications.'
      );
      process.exit(1);
    }

    jdText = cleanJobText(extracted.text, extracted.url);

    let hostname = '';

    try {
      hostname = new URL(
        extracted.url || jdUrl
      ).hostname.toLowerCase();
    } catch {
      // The extractor already validated the URL.
    }

    if (hostname.includes('linkedin.com')) {
      const [role, company, listingLocation] =
        jdText
          .split('\n')
          .map(line => line.trim())
          .filter(Boolean);

      triageMetadata = {
        company,
        role,
        listingLocation,
        workplaceType:
          extracted.metadata?.workplaceType,
      };
    }

    if (debug) {
      console.log(`Cleaned JD chars: ${jdText.length}`);
    }

    extractionSeconds = (
      (Date.now() - extractionStartedAt) /
      1000
    ).toFixed(2);
  } catch (err) {
    console.error(
      `Failed to extract JD from URL: ${err.message}`
    );
    process.exit(1);
  }
}

if (!jdText) {
  console.error('No Job Description provided.');
  process.exit(1);
}

console.log(`Calling Ollama triage with ${modelName}...`);

try {
  const runner = await createTriageRunner({
    modelName,
    baseUrl,
  });

  const result = await runner.triageJob(
    jdText,
    triageMetadata
  );

  if (debug) {
    console.log('\n--- RAW QWEN SIGNALS ---');
    console.log(result.rawSignals);

    console.log('\n--- NORMALIZED TRIAGE SIGNALS ---');
    console.log(result.signals);
  }

  const totalElapsedSeconds = (
    (Date.now() - processStartedAt) /
    1000
  ).toFixed(2);

  console.log(
    `\nTRIAGE: ${result.verdict} | ${result.company} | ${result.role} | ${result.finalScore.toFixed(1)}/5 | ${result.reason}`
  );

  console.log('\n--- METRICS ---');

  console.log(
    `Prompt tokens: ${result.metrics.promptTokens ?? 'unknown'}`
  );

  console.log(
    `Generated tokens: ${
      result.metrics.generatedTokens ?? 'unknown'
    }`
  );

  console.log(
    `Prompt eval: ${
      result.metrics.promptEvalSeconds !== null
        ? `${result.metrics.promptEvalSeconds.toFixed(2)}s`
        : 'unknown'
    }`
  );

  console.log(
    `Generation: ${
      result.metrics.generationSeconds !== null
        ? `${result.metrics.generationSeconds.toFixed(2)}s`
        : 'unknown'
    }`
  );

  console.log(
    `Total request: ${result.metrics.requestSeconds.toFixed(2)}s`
  );

  console.log(`Total process: ${totalElapsedSeconds}s`);

  if (extractionSeconds !== null) {
    console.log(`Extraction: ${extractionSeconds}s`);
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}