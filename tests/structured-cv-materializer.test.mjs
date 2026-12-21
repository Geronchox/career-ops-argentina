import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync,
} from 'fs';
import { basename, join } from 'path';
import { tmpdir } from 'os';

import {
  buildRendererPayload,
  materializeStructuredCv,
  replaceStructuredPdfStatus,
  stageStructuredCv,
  structuredCandidateFromProfile,
} from '../lib/structured-cv-materializer.mjs';

const URL = 'https://jobs.example.com/123';

function evaluationPayload() {
  return {
    canonical_url: URL,
    company: 'Acme',
    role: 'Frontend Developer',
    evaluation: { score: 4.2 },
  };
}

function cvPayload() {
  return {
    schema_version: 1,
    status: 'completed',
    canonical_url: URL,
    company: 'Acme',
    role: 'Frontend Developer',
    report_number: '007',
    document: {
      page_format: 'letter',
      sections: {
        summary: 'Professional Summary', competencies: 'Core Competencies',
        experience: 'Work Experience', projects: 'Projects', education: 'Education',
        certifications: 'Certifications', awards: 'Awards & Honors', skills: 'Skills',
      },
      summary: 'Frontend engineer.',
      competencies: ['React', 'TypeScript', 'Accessibility', 'Testing', 'APIs', 'Performance'],
      experience: [{
        company: 'Example Corp', role: 'Engineer', location: null, dates: '2024 - Present',
        bullets: ['Built accessible interfaces.'],
      }],
      projects: [],
      education: [{ title: 'Computer Science', org: 'Example University', year: '2024', description: null }],
      certifications: [], awards: [],
      skills: [{ category: 'Languages', items: ['TypeScript', 'JavaScript'] }],
    },
  };
}

const PROFILE = {
  candidate: {
    full_name: 'Jane Smith', email: 'jane@example.com', phone: '+54 11 5555 5555',
    location: 'Buenos Aires, Argentina', linkedin: 'linkedin.com/in/jane',
    github: 'https://github.com/jane', portfolio_url: 'jane.example.com',
  },
  language: { output: 'en' },
};

test('profile owns candidate identity and renderer payload', () => {
  const candidate = structuredCandidateFromProfile(PROFILE);
  assert.equal(candidate.name, 'Jane Smith');
  assert.deepEqual(candidate.linkedin, {
    url: 'https://linkedin.com/in/jane', display: 'linkedin.com/in/jane',
  });
  assert.equal(candidate.github.url, 'https://github.com/jane');
  const renderer = buildRendererPayload(cvPayload(), PROFILE);
  assert.equal(renderer.lang, 'en');
  assert.equal(renderer.candidate.email, 'jane@example.com');
  assert.equal(renderer.page_format, 'letter');
  assert.equal('company' in renderer, false);
});

test('renderer consumes one effective language and safely defaults unresolved auto', () => {
  const autoProfile = { ...PROFILE, language: { output: 'auto' } };
  assert.equal(buildRendererPayload(cvPayload(), autoProfile, 'es').lang, 'es');
  assert.equal(buildRendererPayload(cvPayload(), autoProfile).lang, 'en');
  assert.equal(buildRendererPayload(cvPayload(), PROFILE, 'zh-CN').lang, 'zh-CN');
});

test('updates exactly one report PDF status', () => {
  assert.equal(
    replaceStructuredPdfStatus('**PDF:** pending — structured phase 2 required\nbody', 'output/cv.pdf'),
    '**PDF:** output/cv.pdf\nbody',
  );
  assert.throws(() => replaceStructuredPdfStatus('body', 'output/cv.pdf'), /found 0/);
});

test('runs build, fact gate, PDF, and tracker update before closing Pending', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-cv-'));
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'reports'), { recursive: true });
  mkdirSync(join(root, 'templates'), { recursive: true });
  const raw = '- [ ] local:jds/acme.md | Acme | Frontend Developer';
  writeFileSync(join(root, 'data', 'pipeline.md'), `## Pending\n${raw}\n\n## Processed\n`, 'utf-8');
  writeFileSync(join(root, 'reports', '007-acme.md'), '**PDF:** pending — structured phase 2 required\n', 'utf-8');
  writeFileSync(join(root, 'templates', 'cv-template.html'), '<html></html>', 'utf-8');
  const commands = [];
  const resolvedKinds = [];
  const runScript = (script, args) => {
    commands.push([script, ...args]);
    if (script === 'build-cv-html.mjs') writeFileSync(args[1], '<html>truthful</html>', 'utf-8');
    if (script === 'generate-pdf.mjs') writeFileSync(args[1], Buffer.from('%PDF-1.7\n'));
  };

  const result = await materializeStructuredCv({
    payload: cvPayload(), evaluationPayload: evaluationPayload(),
    entry: { raw }, reportNumber: '007', reportPath: 'reports/007-acme.md',
    projectRoot: root, now: new Date('2026-09-08T00:00:00Z'),
    dependencies: {
      profile: PROFILE,
      resolveTemplate: kind => {
        resolvedKinds.push(kind);
        return join(root, 'templates', 'cv-template.html');
      },
      runScript,
    },
  });

  assert.deepEqual(resolvedKinds, ['cv']);
  assert.deepEqual(commands.map(command => command[0]), [
    'build-cv-html.mjs', 'verify-cv-facts.mjs', 'generate-pdf.mjs', 'mark-pdf-ready.mjs',
  ]);
  assert.equal(commands[0][3], join(root, 'templates', 'cv-template.html'));
  assert.deepEqual(commands[1].slice(2), [
    '--source', 'cv.md', '--source', 'article-digest.md', '--source', 'config/profile.yml',
  ]);
  assert.match(readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8'), /- \[x\] #007[\s\S]*PDF ✅/);
  assert.match(readFileSync(join(root, 'reports', '007-acme.md'), 'utf-8'), /\*\*PDF:\*\* output\/.*\.pdf/);
  const renderer = JSON.parse(readFileSync(join(root, result.inputPath), 'utf-8'));
  assert.equal(renderer.candidate.name, 'Jane Smith');
  assert.equal(basename(result.pdfPath).endsWith('.pdf'), true);
});

test('explicit templatePath takes priority without calling the resolver', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-cv-'));
  const templatePath = join(root, 'explicit-template.html');
  let resolverCalls = 0;

  await assert.rejects(() => materializeStructuredCv({
    payload: cvPayload(), evaluationPayload: evaluationPayload(),
    entry: { raw: '- [ ] local:jds/acme.md | Acme | Frontend Developer' },
    reportNumber: '007', reportPath: 'reports/007-acme.md', projectRoot: root,
    dependencies: {
      profile: PROFILE,
      templatePath,
      resolveTemplate: () => {
        resolverCalls++;
        return join(root, 'unexpected-template.html');
      },
      runScript: (script, args) => {
        assert.equal(script, 'build-cv-html.mjs');
        assert.equal(args[2], templatePath);
        throw new Error('stop after template precedence check');
      },
    },
  }), /stop after template precedence check/);

  assert.equal(resolverCalls, 0);
});

test('fact-gate failure leaves the report and pipeline unfinished', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-cv-'));
  mkdirSync(join(root, 'data'), { recursive: true });
  mkdirSync(join(root, 'reports'), { recursive: true });
  const raw = '- [ ] https://jobs.example.com/123 | Acme | Frontend Developer';
  const pipeline = `## Pending\n${raw}\n\n## Processed\n`;
  const report = '**PDF:** pending — structured phase 2 required\n';
  writeFileSync(join(root, 'data', 'pipeline.md'), pipeline, 'utf-8');
  writeFileSync(join(root, 'reports', '007-acme.md'), report, 'utf-8');
  const commands = [];

  await assert.rejects(() => materializeStructuredCv({
    payload: cvPayload(), evaluationPayload: evaluationPayload(),
    entry: { raw }, reportNumber: '007', reportPath: 'reports/007-acme.md', projectRoot: root,
    dependencies: {
      profile: PROFILE,
      templatePath: join(root, 'template.html'),
      runScript: (script, args) => {
        commands.push(script);
        if (script === 'build-cv-html.mjs') writeFileSync(args[1], '<html>invented</html>', 'utf-8');
        if (script === 'verify-cv-facts.mjs') throw new Error('fact gate blocked');
      },
    },
  }), /fact gate blocked/);

  assert.deepEqual(commands, ['build-cv-html.mjs', 'verify-cv-facts.mjs']);
  assert.equal(readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8'), pipeline);
  assert.equal(readFileSync(join(root, 'reports', '007-acme.md'), 'utf-8'), report);
});

test('staged CV runs local gates and never publishes on fact-gate failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-cv-stage-'));
  const stagingDir = join(root, 'data', '.structured-runs', 'fixture', 'staging');
  const commands = [];
  await assert.rejects(() => stageStructuredCv({
    payload: cvPayload(), evaluationPayload: evaluationPayload(),
    reportNumber: '007', projectRoot: root, stagingDir,
    now: new Date('2099-01-01T00:00:00Z'),
    dependencies: {
      profile: PROFILE,
      templatePath: join(root, 'template.html'),
      runScript: (script, args) => {
        commands.push([script, ...args]);
        if (script === 'build-cv-html.mjs') writeFileSync(args[1], '<html>private</html>');
        if (script === 'verify-cv-facts.mjs') throw new Error('local fact gate stopped');
      },
    },
  }), /local fact gate stopped/);
  assert.deepEqual(commands.map(command => command[0]), [
    'build-cv-html.mjs', 'verify-cv-facts.mjs',
  ]);
  assert.equal(existsSync(join(root, 'output')), false);
  assert.equal(existsSync(join(root, 'data', 'pdf-index.tsv')), false);
});

test('interruption during CV materialization leaves only resumable private staging', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-cv-stage-cut-'));
  const stagingDir = join(root, 'data', '.structured-runs', 'fixture', 'staging');
  const commands = [];
  await assert.rejects(() => stageStructuredCv({
    payload: cvPayload(), evaluationPayload: evaluationPayload(),
    reportNumber: '007', projectRoot: root, stagingDir,
    now: new Date('2099-01-01T00:00:00Z'),
    dependencies: {
      profile: PROFILE,
      templatePath: join(root, 'template.html'),
      runScript: (script, args) => {
        commands.push([script, ...args]);
        if (script === 'build-cv-html.mjs') writeFileSync(args[1], '<html>private</html>');
        if (script === 'generate-pdf.mjs') {
          assert.equal(args.includes('--no-manifest'), true);
          writeFileSync(args[1], Buffer.from('%PDF-1.7\n'));
        }
      },
      onStep: step => {
        if (step === 'pdf_built') throw new Error('simulated process cut');
      },
    },
  }), /simulated process cut/);
  assert.deepEqual(commands.map(command => command[0]), [
    'build-cv-html.mjs', 'verify-cv-facts.mjs', 'generate-pdf.mjs',
  ]);
  assert.equal(existsSync(join(root, 'output')), false);
  assert.equal(existsSync(join(root, 'data', 'pdf-index.tsv')), false);
  const stagedPdf = join(stagingDir, 'cv-jane-smith-acme-007-2099-01-01.pdf');
  assert.equal(readFileSync(stagedPdf).subarray(0, 5).toString(), '%PDF-');
});
