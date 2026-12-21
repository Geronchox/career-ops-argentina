import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { main } from '../evaluate-pipeline.mjs';
import {
  loadStructuredCheckpoint,
  loadValidatedResponse,
  structuredRunPaths,
} from '../lib/structured-checkpoint.mjs';
import { parseStructuredProviderConfig } from '../lib/structured-provider-config.mjs';
import { finalizeStructuredPipeline } from '../lib/structured-publication.mjs';

const URL = 'https://jobs.invalid/900301';
const RAW = `- [ ] ${URL} | Resume Fixture | Platform Engineer`;

function evaluationPayload() {
  return {
    schema_version: 1,
    status: 'completed',
    canonical_url: URL,
    company: 'Resume Fixture',
    role: 'Platform Engineer',
    evaluation: {
      score: 4.2,
      legitimacy_tier: 'High Confidence',
      archetype: 'Platform',
      final_decision: 'Apply',
      hard_stops: [],
      soft_gaps: ['One fixture gap'],
      top_strengths: ['One fixture strength'],
      risk_level: 'Low',
      confidence: 'High',
      next_action: 'Review the fixture.',
      work_auth: 'unstated',
      discard_reasons: [],
      via: null,
      company_confidential: false,
      advertised_comp: null,
      reports_to: null,
      risk_summary: {
        legitimacy: 'high_confidence', classification: 'clear', culture: 'not_evaluated',
        interview_redflags: 'not_evaluated', ai_infra: 'not_evaluated',
        ai_screening_disclosure: 'no_match',
      },
    },
    sections: {
      role_summary: 'Fixture role summary.', cv_match: 'Fixture CV match.',
      level_strategy: 'Fixture level strategy.', compensation_demand: 'Fixture compensation.',
      personalization_plan: 'Fixture personalization.', interview_plan: 'Fixture interview plan.',
      posting_legitimacy: 'Fixture legitimacy.', risk_summary: 'Fixture risk.',
      extracted_keywords: ['Platform', 'Reliability', 'Automation', 'Testing', 'APIs'],
    },
  };
}

function cvPayload(reportNumber = '900301') {
  return {
    schema_version: 1,
    status: 'completed',
    canonical_url: URL,
    company: 'Resume Fixture',
    role: 'Platform Engineer',
    report_number: reportNumber,
    document: {
      page_format: 'a4',
      sections: {
        summary: 'Summary', competencies: 'Competencies', experience: 'Experience',
        projects: 'Projects', education: 'Education', certifications: 'Certifications',
        awards: 'Awards', skills: 'Skills',
      },
      summary: 'Fixture engineer.',
      competencies: ['Platform', 'Reliability', 'Automation', 'Testing', 'APIs', 'Operations'],
      experience: [{
        company: 'Fixture Corp', role: 'Engineer', location: null,
        dates: '2090 - Present', bullets: ['Built fixture systems.'],
      }],
      projects: [],
      education: [{ title: 'Fixture Degree', org: 'Fixture University', year: '2090', description: null }],
      certifications: [], awards: [],
      skills: [{ category: 'Tools', items: ['Fixture Tool'] }],
    },
  };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-resume-integration-'));
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'config'), { recursive: true });
  mkdirSync(join(root, 'modes'), { recursive: true });
  mkdirSync(join(root, 'templates'), { recursive: true });
  writeFileSync(join(root, 'data', 'pipeline.md'), `## Pending\n${RAW}\n\n## Processed\n`);
  writeFileSync(join(root, 'data', 'applications.md'), [
    '# Applications Tracker', '',
    '| # | Date | Company | Role | Score | Status | PDF | Report | Notes | URL |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ].join('\n'));
  writeFileSync(join(root, 'config', 'profile.yml'), [
    'candidate:',
    '  full_name: Fixture Person',
    '  email: fixture@example.invalid',
    'language:',
    '  output: auto',
    'auto_pdf_score_threshold: 3',
  ].join('\n'));
  writeFileSync(join(root, 'modes', '_custom.md'), '# House Rules\n<!-- empty -->\n(none yet -- add yours above)\n');
  for (const path of ['AGENTS.md', 'modes/oferta.md', 'modes/_shared.md', 'modes/pdf.md']) {
    copyFileSync(new globalThis.URL(`../${path}`, import.meta.url), join(root, path));
  }
  writeFileSync(join(root, 'voice-dna.md'), 'VOICE-ONLY-FIXTURE');
  writeFileSync(join(root, 'templates', 'cv-template.html'), '<html></html>');
  return root;
}

test('resume reuses evaluation/report number and survives the close-before-completed cut', async () => {
  const root = setup();
  const trackerPath = join(root, 'data', 'applications.md');
  const calls = [];
  let reservations = 0;
  let evaluationPublications = 0;
  let cvPublications = 0;
  let extractorSessions = 0;
  let extractorCloses = 0;
  let cutAfterEvaluation = true;
  let cutDuringMaterialization = true;
  let cutAfterClose = true;
  let finalizationError = null;
  const reserveModule = {
    reserveReportNumbers: async () => { reservations += 1; return [900301]; },
    formatReportNumber: () => '900301',
    releaseReportNumbers: async () => 1,
  };
  const dependencies = {
    projectRoot: root,
    pipelinePath: join(root, 'data', 'pipeline.md'),
    resolveTrackerPath: () => trackerPath,
    structuredConfig: parseStructuredProviderConfig({
      structured: {
        provider: 'codex',
        tasks: {
          evaluation: { reasoning_effort: 'medium' },
          cv: { reasoning_effort: 'low' },
        },
      },
    }),
    rankModule: {
      CLI_CANDIDATES: [{ bin: 'codex', args: prompt => ['exec', prompt] }],
      detectCli: () => { throw new Error('configured provider must not be probed'); },
    },
    reserveModule,
    jobCaptureDependencies: {
      createExtractorSession: async () => {
        extractorSessions += 1;
        return { page: { fixture: true }, close: async () => { extractorCloses += 1; } };
      },
      extractWithPage: async (page, url, options) => {
        assert.deepEqual(page, { fixture: true });
        assert.equal(url, URL);
        assert.deepEqual(options, { mode: 'jd', max: 0, maxChars: 30_000, timeout: 30_000 });
        return {
          url: 'https://jobs.invalid/final-after-redirect',
          title: 'Platform Engineer',
          text: 'Buscamos un desarrollador para nuestro equipo. Requisitos: experiencia en desarrollo, pruebas y diseño.',
          metadata: { source: 'fixture' },
        };
      },
    },
    runStructuredTask: request => {
      calls.push(request.task);
      assert.match(request.prompt, /Write all human-facing output in Spanish \(es\)/);
      assert.doesNotMatch(request.prompt, /output in auto/i);
      if (request.task === 'evaluation') {
        assert.equal(request.reasoningEffort, 'medium');
        assert.match(request.prompt, /"jobCapture":\s*\{/);
        assert.match(request.prompt, /Buscamos un desarrollador para nuestro equipo/);
        assert.match(request.prompt, /"url":"https:\/\/jobs\.invalid\/final-after-redirect"/);
        assert.match(request.prompt, /Canonical URL: https:\/\/jobs\.invalid\/900301/);
        assert.doesNotMatch(request.prompt, /VOICE-ONLY-FIXTURE|none yet -- add yours above/);
      } else {
        assert.equal(request.reasoningEffort, 'low');
        assert.match(request.prompt, /VOICE-ONLY-FIXTURE/);
        assert.match(request.prompt, /Fixture personalization|One fixture gap|One fixture strength/);
        assert.doesNotMatch(request.prompt, /Fixture compensation|Fixture interview plan|Fixture legitimacy|Fixture risk/);
      }
      return { payload: request.task === 'evaluation' ? evaluationPayload() : cvPayload() };
    },
    publishEvaluation: ({ staged }) => {
      evaluationPublications += 1;
      const reportPath = join(root, staged.reportRelative);
      mkdirSync(join(root, 'reports'), { recursive: true });
      copyFileSync(staged.reportStagePath, reportPath);
      const tracker = readFileSync(trackerPath, 'utf-8');
      writeFileSync(trackerPath, `${tracker}\n| 900301 | 2099-01-01 | Resume Fixture | Platform Engineer | 4.2/5 | Evaluated | ❌ | [900301](../${staged.reportRelative}) | Review | ${URL} |\n`);
    },
    afterEvaluationPublished: () => {
      if (cutAfterEvaluation) {
        cutAfterEvaluation = false;
        throw new Error('simulated cut between phases');
      }
    },
    cvStagingDependencies: {
      profile: {
        candidate: { full_name: 'Fixture Person', email: 'fixture@example.invalid' },
        language: { output: 'auto' },
      },
      templatePath: join(root, 'templates', 'cv-template.html'),
      runScript: (script, args) => {
        if (script === 'build-cv-html.mjs') writeFileSync(args[1], '<html>fixture</html>');
        if (script === 'verify-cv-facts.mjs' && cutDuringMaterialization) {
          cutDuringMaterialization = false;
          throw new Error('simulated local fact-gate failure');
        }
        if (script === 'generate-pdf.mjs') writeFileSync(args[1], Buffer.from('%PDF-1.7\n'));
      },
    },
    publishCv: ({ artifacts }) => {
      cvPublications += 1;
      mkdirSync(join(root, 'output'), { recursive: true });
      for (const key of ['inputPath', 'htmlPath', 'pdfPath']) {
        copyFileSync(artifacts[key], join(root, 'output', basename(artifacts[key])));
      }
    },
    finalizePipeline: async options => {
      try {
        return await finalizeStructuredPipeline(options);
      } catch (error) {
        finalizationError = error;
        throw error;
      }
    },
    afterPipelineFinalized: () => {
      if (cutAfterClose) {
        cutAfterClose = false;
        throw new Error('simulated cut after closing Pending');
      }
    },
  };
  const originalLog = console.log;
  const originalError = console.error;
  const messages = [];
  console.log = (...parts) => messages.push(parts.join(' '));
  console.error = (...parts) => messages.push(parts.join(' '));
  try {
    assert.equal(await main(['--structured', '--entry', URL], dependencies), 1);
    const paths = structuredRunPaths(root, URL);
    assert.equal(existsSync(paths.jobCapturePath), true);
    assert.equal(JSON.parse(readFileSync(paths.jobCapturePath, 'utf-8')).requestedUrl, URL);
    let loaded = loadStructuredCheckpoint(root, URL).checkpoint;
    assert.equal(loaded.tasks.evaluation.status, 'completed');
    assert.equal(loaded.tasks.evaluation.plan.reasoningEffort, 'medium');
    assert.equal(loaded.tasks.cv, undefined);
    assert.equal(loaded.publication.reportNumber, '900301');
    const persistedEvaluation = loadValidatedResponse(
      paths,
      'evaluation',
      loaded.tasks.evaluation.response.hash,
    );
    assert.equal(persistedEvaluation.sections.compensation_demand, 'Fixture compensation.');

    assert.equal(await main(['--structured', '--resume', '--entry', URL], dependencies), 1);
    loaded = loadStructuredCheckpoint(root, URL).checkpoint;
    assert.equal(loaded.tasks.cv.status, 'completed');
    assert.equal(loaded.publication.cvStaged, undefined);
    assert.deepEqual(calls, ['evaluation', 'cv']);
    assert.equal(messages.filter(message => /^Phase 1 prompt: \d+ chars$/.test(message)).length, 1);
    assert.equal(messages.filter(message => /^Phase 2 prompt: \d+ chars$/.test(message)).length, 1);

    assert.equal(await main(['--structured', '--resume', '--entry', URL], dependencies), 1);
    loaded = loadStructuredCheckpoint(root, URL).checkpoint;
    assert.equal(loaded.publication.pipelineFinalized, true, `${messages.join('\n')}\n${finalizationError?.stack ?? ''}\n${JSON.stringify(loaded)}`);
    assert.equal(loaded.status, 'running');

    assert.equal(await main(['--structured', '--resume'], dependencies), 0);
    loaded = loadStructuredCheckpoint(root, URL).checkpoint;
    assert.equal(loaded.status, 'completed');
    assert.deepEqual(calls, ['evaluation', 'cv']);
    assert.equal(reservations, 1);
    assert.equal(evaluationPublications, 1);
    assert.equal(cvPublications, 1);
    assert.equal(extractorSessions, 1);
    assert.equal(extractorCloses, 1);
    const pipeline = readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8');
    assert.equal((pipeline.match(/^- \[x\] #900301/gm) ?? []).length, 1);
    const tracker = readFileSync(trackerPath, 'utf-8');
    assert.equal((tracker.match(/\| 900301 \|/g) ?? []).length, 1);
    assert.equal(readdirSync(join(root, 'reports')).filter(name => name.endsWith('.md')).length, 1);
    assert.equal(readdirSync(join(root, 'output')).filter(name => name.endsWith('.pdf')).length, 1);
    const rendererName = readdirSync(join(root, 'output')).find(name => name.endsWith('.json'));
    assert.equal(JSON.parse(readFileSync(join(root, 'output', rendererName), 'utf-8')).lang, 'es');
  } finally {
    console.log = originalLog;
    console.error = originalError;
    rmSync(root, { recursive: true, force: true });
  }
});
