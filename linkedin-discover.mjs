#!/usr/bin/env node

import { createHash } from 'crypto';
import { dirname } from 'path';
import {
  createExtractorBrowser,
  createExtractorPage,
  extractWithPage,
} from './browser-extract.mjs';

import { fileURLToPath } from 'url';
import {
  isClosedJobText,
} from './lib/job-liveness.mjs';
import { runHook } from './plugins/_engine.mjs';
import { appendToPipeline } from './scan.mjs';
import { cleanJobText } from './lib/jd-cleaner.mjs';
import { createTriageRunner } from './lib/triage-engine.mjs';
import { loadTriageConfig } from './lib/triage-config.mjs';
import { hasHardSeniorityRole } from './lib/triage-policy.mjs';
import {
  extractExperienceFacts,
} from './lib/experience-extractor.mjs';
import {
  parseLinkedInDiscoveryOptions,
} from './lib/linkedin-discovery-options.mjs';
import {
  buildLinkedInPipelineBridge,
  selectNewPipelineOffers,
  writeLinkedInCaptures,
} from './lib/linkedin-pipeline-bridge.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ID = 'linkedin-alerts';

let options;

try {
  options = parseLinkedInDiscoveryOptions(
    process.argv.slice(2)
  );
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const {
  debug,
  triageLimit,
  triageRequested,
  triageUrl,
} = options;
const triageConfig = loadTriageConfig();

function fingerprint(text) {
  return createHash('sha256')
    .update(
      String(text)
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
    )
    .digest('hex');
}

function normalizeKey(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function parseLinkedInHeader(text) {
  const lines = String(text)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);

  return {
    title: lines[0] || 'Unknown',
    company: lines[1] || 'Unknown',
    location: lines[2] || '',
  };
}

let candidates;

if (triageUrl) {
  console.log('Reading targeted LinkedIn posting...');

  candidates = [
    { url: triageUrl },
  ];

  console.log(`Target: ${triageUrl}\n`);
} else {
  console.log('Reading LinkedIn alerts...');

  const results = await runHook(
    'ingest',
    undefined,
    {
      root: ROOT,
      dryRun: true,
      pluginId: PLUGIN_ID,
    }
  );

  const pluginResult = results.find(
    result => result.id === PLUGIN_ID
  );

  if (!pluginResult) {
    console.error(
      'linkedin-alerts did not run.'
    );
    process.exit(1);
  }

  if (!pluginResult.ok) {
    console.error(
      `linkedin-alerts failed: ${pluginResult.error}`
    );
    process.exit(1);
  }

  candidates = Array.isArray(
    pluginResult.result
  )
    ? pluginResult.result
    : [];

  console.log(
    `Found ${candidates.length} candidate URLs.\n`
  );
}


const seenFingerprints = new Map();
const seenRoleKeys = new Map();

const uniqueJobs = [];
let exactDuplicates = 0;
let extractionErrors = 0;
let closedPostings = 0;
let experienceHardDqPostings = 0;

const browser = await createExtractorBrowser();

try {

  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];

    console.log(
      `[${i + 1}/${candidates.length}] ${candidate.url}`
    );
    let pageSession;
    try {
      pageSession = await createExtractorPage(browser);
      const extracted = await extractWithPage(
        pageSession.page,
        candidate.url,
        {
          mode: 'jd',
          max: 200,
          maxChars: 30000,
          timeout: 30000,
        }
      );

      if (!extracted.text) {
        throw new Error('Extractor returned no text');
      }

      const applicationStatus =
        extracted.metadata?.applicationStatus ??
        'unknown';

      if (
        applicationStatus === 'closed' ||
        isClosedJobText(extracted.text)
      ) {
        closedPostings++;

        console.log(
          '  ↳ prefiltered: no longer accepting applications'
        );

        continue;
      }

      const cleaned = cleanJobText(
        extracted.text,
        extracted.url || candidate.url
      );

      const {
        title,
        company,
        location,
      } = parseLinkedInHeader(cleaned);

      const workplaceType =
        extracted.metadata?.workplaceType ??
        'unknown';

      if (hasHardSeniorityRole(title, triageConfig.blockedTitleTerms)) {
        console.log(`  ↳ prefiltered: hard seniority title`);
        continue;
      }

      const experienceFacts =
        extractExperienceFacts(cleaned);

      if (
        triageConfig.experience.hardRequiredYears !== null &&
        experienceFacts?.requiredYears >= triageConfig.experience.hardRequiredYears
      ) {
        experienceHardDqPostings++;

        console.log(
          `  ↳ prefiltered: ${experienceFacts.requiredYears}+ required years (${experienceFacts.evidence})`
        );

        continue;
      }

      const contentFingerprint = fingerprint(cleaned);

      const existing = seenFingerprints.get(contentFingerprint);

      if (existing) {
        exactDuplicates++;

        console.log(
          `  ↳ duplicate of ${existing.company} | ${existing.title}`
        );

        continue;
      }

      const roleKey = [
        normalizeKey(company),
        normalizeKey(title),
        normalizeKey(location),
      ].join('|');

      const sameRole = seenRoleKeys.get(roleKey);

      if (sameRole) {
        console.log(
          `  ⚠ same company/title/location but different JD: keeping both`
        );
      }

      const job = {
        company,
        title,
        location,
        workplaceType,
        applicationStatus,
        metadataEvidence: {
          workplaceType:
            extracted.metadata?.evidence?.workplaceType ??
            'none',
          applicationStatus:
            extracted.metadata?.evidence?.applicationStatus ??
            'none',
        },
        url: extracted.url || candidate.url,

        // Se conserva para enviarla directamente a Qwen.
        // No se vuelve a abrir LinkedIn.
        jdText: cleaned,

        cleanedChars: cleaned.length,
        fingerprint: contentFingerprint,
      };

      seenFingerprints.set(contentFingerprint, job);

      if (!sameRole) {
        seenRoleKeys.set(roleKey, job);
      }

      uniqueJobs.push(job);

      console.log(
        `  ✓ ${company} | ${title} | ${location || 'N/A'} | ${workplaceType}`
      );
    } catch (err) {
      extractionErrors++;

      console.log(`  ✗ extraction failed: ${err.message}`);
    } finally {
      if (pageSession) {
        await pageSession.close().catch(() => {});
      }
    }
  }
}
finally {
  await browser.close().catch(() => {});
}

console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('LinkedIn Discovery Summary');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

console.log(`Candidate URLs:      ${candidates.length}`);
console.log(`Exact duplicates:    ${exactDuplicates}`);
console.log(`Extraction errors:   ${extractionErrors}`);
console.log(`Unique jobs:         ${uniqueJobs.length}`);
console.log(
  `Closed postings:      ${closedPostings}`
);
console.log(
  `Experience Hard DQ:   ${experienceHardDqPostings}`
);

if (uniqueJobs.length > 0) {
  console.log('\nUnique jobs:\n');

  for (const job of uniqueJobs) {
    console.log(
      `• ${job.company} | ${job.title} | ${job.location || 'N/A'}`
    );
    console.log(`  ${job.url}`);
  }
}

if (!triageRequested) {
  console.log(
    '\nDiscovery only. Use --triage to evaluate all unique jobs.'
  );
} else if (uniqueJobs.length === 0) {
  console.log('\nNo unique jobs to triage.');
} else {
  const jobsToTriage =
    triageLimit === null
      ? uniqueJobs
      : uniqueJobs.slice(0, triageLimit);

  console.log(
    '\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
  );
  console.log('Local Ollama Triage');
  console.log(
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
  );
  console.log(
    `Jobs to triage: ${jobsToTriage.length}`
  );

  let runner;

  try {
    // Se crea una sola vez:
    // prompt, brief y probe de Ollama se reutilizan.
    runner = await createTriageRunner({ triageConfig });
  } catch (err) {
    console.error(
      `Unable to start triage: ${err.message}`
    );

    process.exit(1);
  }

  const triageResults = [];
  let triageErrors = 0;

  const triageStartedAt = Date.now();

  // Secuencial a propósito para no saturar los 16 GB.
  for (
    let i = 0;
    i < jobsToTriage.length;
    i++
  ) {
    const job = jobsToTriage[i];

    console.log(
      `\n[${i + 1}/${jobsToTriage.length}] ${job.company} | ${job.title}`
    );

    try {
      const result =
        await runner.triageJob(
          job.jdText,
          {
            // Metadata extraída directamente de LinkedIn.
            // Tiene prioridad sobre lo que copie Qwen.
            company: job.company,
            role: job.title,
            listingLocation: job.location,
            workplaceType:
              job.workplaceType,
          }
        );

      triageResults.push({
        job,
        result,
      });

      console.log(
        `  ${result.verdict} | ${result.finalScore.toFixed(1)}/5 | ${result.reason}`
      );

      if (debug) {
        console.log(
          '  Raw Qwen signals:'
        );

        console.dir(
          result.rawSignals,
          { depth: null }
        );

        console.log(
          '  Normalized signals:'
        );

        console.dir(
          result.signals,
          { depth: null }
        );
      }
    } catch (err) {
      triageErrors++;

      console.log(
        `  ✗ triage failed: ${err.message}`
      );
    }
  }

  const counts = {
    PASS: 0,
    MARGINAL: 0,
    FAIL: 0,
  };

  for (const { result } of triageResults) {
    counts[result.verdict]++;
  }

  const triageSeconds = (
    (Date.now() - triageStartedAt) /
    1000
  ).toFixed(2);

  console.log(
    '\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
  );
  console.log('Triage Summary');
  console.log(
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
  );

  console.log(
    `PASS:               ${counts.PASS}`
  );

  console.log(
    `MARGINAL:           ${counts.MARGINAL}`
  );

  console.log(
    `FAIL:               ${counts.FAIL}`
  );

  console.log(
    `Triage errors:      ${triageErrors}`
  );

  console.log(
    `Triage time:        ${triageSeconds}s`
  );

  const ranked = [...triageResults].sort(
    (a, b) =>
      b.result.finalScore -
      a.result.finalScore
  );

  if (ranked.length > 0) {
    console.log('\nRanked results:\n');

    for (const { job, result } of ranked) {
      console.log(
        `• ${result.verdict} ${result.finalScore.toFixed(1)}/5 | ${job.company} | ${job.title}`
      );

      console.log(
        `  ${result.reason}`
      );

      console.log(`  ${job.url}`);
    }
  }
  const pipelineBridge =
    buildLinkedInPipelineBridge(
      triageResults,
      {
        source: PLUGIN_ID,
      }
    );

  writeLinkedInCaptures(
    ROOT,
    pipelineBridge
  );

  const newPipelineOffers =
    selectNewPipelineOffers(
      ROOT,
      pipelineBridge
    );

  await appendToPipeline(
    newPipelineOffers
  );

  console.log(
    '\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
  );
  console.log('Career-Ops Pipeline Bridge');
  console.log(
    '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
  );
  console.log(
    `Captured PASS/MARGINAL: ${pipelineBridge.summary.total}`
  );
  console.log(
    `Added PASS to pipeline:  ${newPipelineOffers.length}`
  );
  console.log(
    `PASS already present:    ${pipelineBridge.summary.ready - newPipelineOffers.length}`
  );
  console.log(
    `Review MARGINAL:         ${pipelineBridge.summary.review}`
  );
  console.log(
    pipelineBridge.summary.total > 0
      ? 'Saved captures:          jds/*.md'
      : 'Saved captures:          none'
  );
  console.log(
    'Canonical inbox:         data/pipeline.md'
  );

  const reviewItems =
    pipelineBridge.items.filter(
      item => item.status === 'review'
    );

  if (reviewItems.length > 0) {
    console.log(
      '\nMARGINAL captures (not queued):\n'
    );

    for (const item of reviewItems) {
      console.log(`• ${item.reference}`);
    }
  }

}
