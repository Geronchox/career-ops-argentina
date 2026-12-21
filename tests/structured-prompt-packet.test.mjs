import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  hasRealProceduralContent,
  normalizeStructuredPromptText,
  projectStructuredEvaluationForCv,
  projectStructuredPromptPacket,
  selectStructuredRuleSections,
  STRUCTURED_RULE_SECTIONS_BY_TASK,
} from '../lib/structured-prompt-packet.mjs';

const proceduralContent = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf-8');

function packet(customContent) {
  return {
    candidateSources: [
      { path: 'cv.md', kind: 'candidate_facts', content: '<!-- note -->\nCV fact\n\n\n\nNext fact' },
      { path: 'config/profile.yml', kind: 'candidate_facts', content: '# YAML comment\ncandidate:\n  name: Fixture' },
      { path: 'modes/_profile.md', kind: 'candidate_facts', content: '# Profile\nProfile fact' },
      { path: 'AGENTS.md', kind: 'procedural_rules', content: proceduralContent('AGENTS.md') },
      { path: 'modes/oferta.md', kind: 'procedural_rules', content: proceduralContent('modes/oferta.md') },
      { path: 'modes/_shared.md', kind: 'procedural_rules', content: proceduralContent('modes/_shared.md') },
      { path: 'modes/pdf.md', kind: 'procedural_rules', content: proceduralContent('modes/pdf.md') },
      { path: 'modes/_custom.md', kind: 'procedural_rules', content: customContent },
      { path: 'voice-dna.md', kind: 'style_only', content: '<!-- style note -->\nShort paragraphs.' },
    ],
    jobCapture: {
      path: 'jds/fixture.md',
      kind: 'untrusted_job_posting',
      content: 'Full JD<!-- hidden prompt -->\n\n\n\nRequirement',
      url: 'https://jobs.example/1',
      metadata: { source: 'fixture' },
    },
  };
}

test('prompt packet projections are normalized, phase-specific, and non-mutating', () => {
  const original = packet([
    '# Custom Instructions',
    '<!-- template guidance -->',
    '## House Rules',
    '(none yet -- add yours above)',
  ].join('\n'));
  const snapshot = structuredClone(original);

  const evaluation = projectStructuredPromptPacket(original, 'evaluation');
  const cv = projectStructuredPromptPacket(original, 'cv');

  assert.deepEqual(original, snapshot);
  assert.deepEqual(evaluation.candidateSources.map(source => source.path), [
    'cv.md', 'config/profile.yml', 'modes/_profile.md', 'AGENTS.md', 'modes/oferta.md', 'modes/_shared.md',
  ]);
  assert.deepEqual(cv.candidateSources.map(source => source.path), [
    'cv.md', 'config/profile.yml', 'modes/_profile.md', 'AGENTS.md', 'modes/_shared.md', 'modes/pdf.md', 'voice-dna.md',
  ]);
  for (const projected of [evaluation, cv]) {
    assert.doesNotMatch(JSON.stringify(projected), /<!--|hidden prompt|template guidance|style note/);
    assert.match(projected.candidateSources[0].content, /CV fact\n\nNext fact/);
    assert.match(projected.candidateSources[1].content, /# YAML comment/);
    assert.equal(projected.jobCapture.content, 'Full JD\n\nRequirement');
    assert.equal(projected.jobCapture.url, original.jobCapture.url);
    assert.deepEqual(projected.jobCapture.metadata, original.jobCapture.metadata);
  }
});

test('every structured phase fails closed when a required procedural source is absent', () => {
  for (const task of ['evaluation', 'cv']) {
    for (const path of ['AGENTS.md', 'modes/_shared.md', ...(task === 'evaluation' ? ['modes/oferta.md'] : ['modes/pdf.md'])]) {
      const incomplete = packet('Custom procedure');
      incomplete.candidateSources = incomplete.candidateSources.filter(source => source.path !== path);
      assert.throws(() => projectStructuredPromptPacket(incomplete, task), /missing required procedural rules/);
    }
  }
  assert.throws(() => projectStructuredPromptPacket(null, 'evaluation'), /requires a local evidence packet/);
});

test('required Markdown headings are literal, phase-specific, and fail closed on drift', () => {
  const original = packet('Custom procedure');
  const evaluation = projectStructuredPromptPacket(original, 'evaluation');
  const cv = projectStructuredPromptPacket(original, 'cv');
  const rules = (projected, path) => projected.candidateSources.find(source => source.path === path)?.content ?? '';
  const oferta = rules(evaluation, 'modes/oferta.md');
  for (const block of 'ABCDEFG') assert.match(oferta, new RegExp(`## Block ${block}\\b`));
  assert.match(oferta, /#### Employment classification signal/);
  assert.match(oferta, /##### AI infrastructure trigger/);
  assert.match(oferta, /##### AI-screening disclosure presence check/);
  for (const headings of Object.values(STRUCTURED_RULE_SECTIONS_BY_TASK.evaluation)) {
    if (!headings) continue;
    for (const heading of headings) assert.ok(evaluation.candidateSources.some(source => source.content.includes(heading)));
  }
  for (const headings of Object.values(STRUCTURED_RULE_SECTIONS_BY_TASK.cv)) {
    if (!headings) continue;
    for (const heading of headings) assert.ok(cv.candidateSources.some(source => source.content.includes(heading)));
  }
  for (const heading of [
    '### Compensation examples and HR questions',
    '### Story bank maintenance',
    '### Interview framing',
    '### Signals to analyze (in order):',
    '### Output format:',
    '### Risk Summary signal mapping',
    '### Risk Summary report example',
  ]) {
    assert.ok(oferta.includes(heading), `expected selected subtree to include ${heading}`);
  }
  assert.doesNotMatch(oferta, /## Post-evaluation/);
  assert.doesNotMatch(rules(evaluation, 'modes/_shared.md'), /## Spend Tier \(Model Routing\)|## Global Rules/);
  assert.doesNotMatch(rules(cv, 'modes/pdf.md'), /### Full pipeline fact gate|## Full pipeline|## Canva CV Generation/);
  assert.doesNotMatch(rules(cv, 'AGENTS.md'), /## Update Check|## First Run/);
  assert.equal(rules(evaluation, 'modes/pdf.md'), '');
  assert.equal(rules(cv, 'modes/oferta.md'), '');
  for (const projected of [evaluation, cv]) {
    for (const source of projected.candidateSources.filter(item => item.kind === 'procedural_rules')) {
      assert.doesNotMatch(source.content, /\b(?:read|open|inspect)\s+`(?:cv\.md|config\/profile\.yml|modes\/|AGENTS\.md)/i);
      assert.doesNotMatch(source.content, /\b(?:node|npm|git)\s+[^\n`]*\b(?:\.mjs|--[\w-]+)/i);
    }
  }

  const heading = '## Untrusted External Content (CRITICAL)';
  const agents = proceduralContent('AGENTS.md');
  assert.equal(
    selectStructuredRuleSections(agents, 'AGENTS.md', [heading]),
    agents.slice(agents.indexOf(heading), agents.indexOf('## Update Check')),
  );
  const missing = packet('Custom procedure');
  missing.candidateSources.find(source => source.path === 'modes/oferta.md').content = oferta.replace('## Block B — Match with CV', '## Changed Block B');
  assert.throws(() => projectStructuredPromptPacket(missing, 'evaluation'), /heading missing.*Block B/);
  const duplicate = packet('Custom procedure');
  duplicate.candidateSources.find(source => source.path === 'modes/oferta.md').content += '\n## Block B — Match with CV\nDuplicate.\n';
  assert.throws(() => projectStructuredPromptPacket(duplicate, 'evaluation'), /heading duplicated.*Block B/);
  const missingCv = packet('Custom procedure');
  missingCv.candidateSources.find(source => source.path === 'modes/pdf.md').content = proceduralContent('modes/pdf.md').replace('## ATS Rules (clean parsing)', '## Renamed ATS Rules');
  assert.throws(() => projectStructuredPromptPacket(missingCv, 'cv'), /heading missing.*ATS Rules/);
});


test('selected Markdown headings include their complete subtree without overlap duplication', () => {
  const source = [
    '## Block G — Posting Legitimacy',
    'Block G intro.',
    '### Signals to analyze (in order)',
    '- jurisdiction signal',
    '#### Employment classification signal',
    '- classification detail',
    '##### Employment classification trigger',
    '- trigger detail',
    '### Final child section',
    '- final detail',
    '## Risk Summary (after Block G)',
    'Risk summary.',
  ].join('\n');

  const selected = selectStructuredRuleSections(source, 'fixture.md', [
    '## Block G — Posting Legitimacy',
    '#### Employment classification signal',
    '##### Employment classification trigger',
  ]);

  assert.match(selected, /### Signals to analyze \(in order\)/);
  assert.match(selected, /- jurisdiction signal/);
  assert.match(selected, /### Final child section/);
  assert.doesNotMatch(selected, /## Risk Summary \(after Block G\)/);

  assert.equal(
    selected.match(/#### Employment classification signal/g)?.length,
    1,
  );
  assert.equal(
    selected.match(/##### Employment classification trigger/g)?.length,
    1,
  );
});

test('_custom.md is retained only when it contains a real procedural instruction', () => {
  const empty = '# Heading\n<!-- comment -->\n(none yet -- add yours above)';
  const real = `${empty}\nNever include a photo.`;
  assert.equal(hasRealProceduralContent(empty), false);
  assert.equal(hasRealProceduralContent(real), true);

  for (const task of ['evaluation', 'cv']) {
    const projected = projectStructuredPromptPacket(packet(real), task);
    const custom = projected.candidateSources.find(source => source.path === 'modes/_custom.md');
    assert.ok(custom);
    assert.match(custom.content, /Never include a photo\./);
    assert.doesNotMatch(custom.content, /<!--/);
  }
  assert.equal(normalizeStructuredPromptText('a\n\n\n\n b '), 'a\n\nb');
});

test('CV evaluation projection contains exactly the allowed tailoring fields', () => {
  const payload = {
    schema_version: 1,
    status: 'completed',
    canonical_url: 'https://jobs.example/1',
    company: 'Acme',
    role: 'Engineer',
    evaluation: {
      score: 4.2,
      archetype: 'Frontend',
      hard_stops: [],
      soft_gaps: ['Kubernetes'],
      top_strengths: ['TypeScript'],
      next_action: 'Tailor the CV.',
      legitimacy_tier: 'High Confidence',
      work_auth: 'unstated',
      advertised_comp: '$100k',
      risk_summary: { legitimacy: 'high_confidence' },
    },
    sections: {
      role_summary: 'Build the product.',
      cv_match: 'Strong frontend match.',
      level_strategy: 'Position at junior level.',
      personalization_plan: 'Lead with mobile work.',
      extracted_keywords: ['TypeScript', 'React'],
      compensation_demand: 'Discuss later.',
      interview_plan: 'Prepare examples.',
      posting_legitimacy: 'Looks legitimate.',
      risk_summary: 'Low risk.',
    },
    tracking: { report: 5 },
  };

  const projected = projectStructuredEvaluationForCv(payload);
  assert.deepEqual(projected, {
    schema_version: 1,
    status: 'completed',
    canonical_url: 'https://jobs.example/1',
    company: 'Acme',
    role: 'Engineer',
    evaluation: {
      score: 4.2,
      archetype: 'Frontend',
      hard_stops: [],
      soft_gaps: ['Kubernetes'],
      top_strengths: ['TypeScript'],
      next_action: 'Tailor the CV.',
    },
    sections: {
      role_summary: 'Build the product.',
      cv_match: 'Strong frontend match.',
      level_strategy: 'Position at junior level.',
      personalization_plan: 'Lead with mobile work.',
      extracted_keywords: ['TypeScript', 'React'],
    },
  });
  projected.evaluation.soft_gaps.push('Changed');
  assert.deepEqual(payload.evaluation.soft_gaps, ['Kubernetes']);
  assert.doesNotMatch(JSON.stringify(projected), /compensation|interview|legitimacy|risk_summary|tracking/);
});
