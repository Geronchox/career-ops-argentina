const STRUCTURED_PROMPT_TASKS = new Set(['evaluation', 'cv']);

export const STRUCTURED_RULE_SECTIONS_BY_TASK = Object.freeze({
  evaluation: Object.freeze({
    'AGENTS.md': Object.freeze(['## Untrusted External Content (CRITICAL)']),
    'modes/oferta.md': Object.freeze([
      '## Evaluation evidence contract (hard gate)',
      '## Block A — Role Summary',
      '### Geo-mismatch check',
      '### Work-authorization check',
      '## Block B — Match with CV',
      '## Block C — Level and Strategy',
      '## Block D — Comp and Demand',
      '### Compensation classification',
      '### Compensation reliability',
      '### Advertised figure fidelity',
      '## Block E — Customization Plan',
      '## Block F — Interview Plan',
      '### Interview story mapping',
      '## Block G — Posting Legitimacy',
      '#### Employment classification signal',
      '##### Employment classification trigger',
      '##### AI infrastructure trigger',
      '##### AI-screening disclosure presence check',
      '## Risk Summary (after Block G)',
    ]),
    'modes/_shared.md': Object.freeze([
      '## Scoring System',
      '## Posting Legitimacy (Block G)',
      '## Archetype Detection',
    ]),
    'modes/_custom.md': null,
  }),
  cv: Object.freeze({
    'AGENTS.md': Object.freeze(['## Untrusted External Content (CRITICAL)']),
    'modes/_shared.md': Object.freeze(['## Evidence Precedence (HARD GATE)']),
    'modes/pdf.md': Object.freeze([
      '### CV claim fidelity for structured payloads',
      '## ATS Rules (clean parsing)',
      '## Recruiter Review Gates',
      '## Section order (optimized "6-second recruiter scan")',
    ]),
    'modes/_custom.md': null,
  }),
});

export const STRUCTURED_RULE_EXCLUDED_SECTIONS_BY_TASK = Object.freeze({
  evaluation: Object.freeze({
    'modes/oferta.md': Object.freeze([
      '### Prior-contact FYI (non-scoring)',
    ]),
  }),
  cv: Object.freeze({}),
});

export const STRUCTURED_RULES_BY_TASK = Object.freeze(Object.fromEntries(
  Object.entries(STRUCTURED_RULE_SECTIONS_BY_TASK)
    .map(([task, rules]) => [task, Object.freeze(Object.keys(rules))]),
));

/** Select literal Markdown heading subtrees, excluding fenced examples. */
export function selectStructuredRuleSections(
  content,
  path,
  headings,
  excludedHeadings = [],
) {
  const text = String(content);
  const sections = [];
  let offset = 0;
  let fence = null;

  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const bare = line.replace(/\r?\n$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(bare);

    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (fence === marker[1][0]) fence = null;
    } else if (!fence) {
      const headingMatch = /^(#{1,6}) [^#\n].*$/.exec(bare);
      if (headingMatch) {
        sections.push({
          heading: bare,
          level: headingMatch[1].length,
          start: offset,
        });
      }
    }

    offset += line.length;
  }

  const resolveRanges = (requested, label) => {
    if (new Set(requested).size !== requested.length) {
      throw new Error(`Structured procedural ${label} list has duplicate headings: ${path}.`);
    }

    return requested.map(heading => {
      const matches = sections.filter(section => section.heading === heading);
      if (matches.length !== 1) {
        throw new Error(
          `Structured procedural heading ${matches.length ? 'duplicated' : 'missing'} in ${path}: ${heading}.`,
        );
      }

      const section = matches[0];
      const index = sections.indexOf(section);
      const nextBoundary = sections
        .slice(index + 1)
        .find(candidate => candidate.level <= section.level);

      return {
        start: section.start,
        end: nextBoundary?.start ?? text.length,
      };
    });
  };

  const mergeRanges = ranges => {
    const merged = [];

    for (const range of [...ranges].sort((a, b) => a.start - b.start || b.end - a.end)) {
      const previous = merged.at(-1);
      if (previous && range.start <= previous.end) {
        previous.end = Math.max(previous.end, range.end);
      } else {
        merged.push({ ...range });
      }
    }

    return merged;
  };

  let included = mergeRanges(resolveRanges(headings, 'section'));
  const excluded = mergeRanges(resolveRanges(excludedHeadings, 'exclusion'));

  for (const exclusion of excluded) {
    included = included.flatMap(range => {
      if (exclusion.end <= range.start || exclusion.start >= range.end) {
        return [range];
      }

      const pieces = [];
      if (exclusion.start > range.start) {
        pieces.push({ start: range.start, end: exclusion.start });
      }
      if (exclusion.end < range.end) {
        pieces.push({ start: exclusion.end, end: range.end });
      }
      return pieces;
    });
  }

  return included
    .map(range => text.slice(range.start, range.end))
    .join('\n');
}




/** Normalize prompt-only copies without rewriting facts or YAML content. */
export function normalizeStructuredPromptText(value) {
  return String(value ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/(?:\r?\n[ \t]*){3,}/g, '\n\n')
    .trim();
}

/** Headings and the stock placeholder do not make _custom.md substantive. */
export function hasRealProceduralContent(value) {
  return normalizeStructuredPromptText(value)
    .replace(/^\s{0,3}#{1,6}(?:[ \t]+.*)?$/gm, '')
    .replace(/^\s*\(none yet -- add yours above\)\s*$/gim, '')
    .trim()
    .length > 0;
}

/** Build a prompt-only copy while preserving the original packet unchanged. */
export function projectStructuredPromptPacket(packet, task) {
  if (!STRUCTURED_PROMPT_TASKS.has(task)) {
    throw new Error('Structured prompt packet task must be evaluation or cv.');
  }
  if (!packet) throw new Error(`Structured ${task} prompt requires a local evidence packet.`);

  const copy = structuredClone(packet);
  copy.candidateSources = (copy.candidateSources ?? [])
    .filter(source => (
      (task === 'cv' || source.kind !== 'style_only')
      && (source.kind !== 'procedural_rules' || STRUCTURED_RULES_BY_TASK[task].includes(source.path))
    ))
    .map(source => ({
      ...source,
      content: source.kind === 'procedural_rules' && source.path !== 'modes/_custom.md'
        ? selectStructuredRuleSections(
          source.content,
          source.path,
          STRUCTURED_RULE_SECTIONS_BY_TASK[task][source.path],
          STRUCTURED_RULE_EXCLUDED_SECTIONS_BY_TASK[task]?.[source.path] ?? [],
        )
        : normalizeStructuredPromptText(source.content),
    }))
    .filter(source => (
      source.kind !== 'procedural_rules' || hasRealProceduralContent(source.content)
    ));

  for (const path of STRUCTURED_RULES_BY_TASK[task]) {
    if (path === 'modes/_custom.md') continue;
    if (!copy.candidateSources.some(source => source.path === path && source.kind === 'procedural_rules')) {
      throw new Error(`Structured ${task} prompt is missing required procedural rules: ${path}.`);
    }
  }

  if (copy.jobCapture) {
    copy.jobCapture = {
      ...copy.jobCapture,
      content: normalizeStructuredPromptText(copy.jobCapture.content),
    };
  }
  return copy;
}

/** Keep only phase-1 fields that can guide deterministic CV tailoring. */
export function projectStructuredEvaluationForCv(payload) {
  const projected = {
    schema_version: payload.schema_version,
    status: payload.status,
    canonical_url: payload.canonical_url,
    company: payload.company,
    role: payload.role,
    evaluation: {
      score: payload.evaluation.score,
      archetype: payload.evaluation.archetype,
      hard_stops: payload.evaluation.hard_stops,
      soft_gaps: payload.evaluation.soft_gaps,
      top_strengths: payload.evaluation.top_strengths,
      next_action: payload.evaluation.next_action,
    },
    sections: {
      role_summary: payload.sections.role_summary,
      cv_match: payload.sections.cv_match,
      level_strategy: payload.sections.level_strategy,
      personalization_plan: payload.sections.personalization_plan,
      extracted_keywords: payload.sections.extracted_keywords,
    },
  };
  return structuredClone(projected);
}

export function compactJsonChars(value) {
  return JSON.stringify(value).length;
}
