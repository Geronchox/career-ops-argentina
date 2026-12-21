const YEAR_TOKEN_SOURCE = String.raw`(?:\d+(?:[.,]\d+)?|three|four|five|six|seven|eight|nine|ten|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)`;

const YEARS_BEFORE_EXPERIENCE_RE = new RegExp(
  String.raw`(?<min>${YEAR_TOKEN_SOURCE})(?:\s*(?:-|–|—|to|a)\s*(?<max>${YEAR_TOKEN_SOURCE}))?\s*(?<quantifier>\+|or\s+more|o\s+mas)?\s*(?:years?|yrs?\.?|anos?)(?:['’])?(?:\s+(?:of|de))?\s+[^.\n;:]{0,90}?\b(?:experience|experiencia)\b`,
  'giu'
);

const EXPERIENCE_BEFORE_YEARS_RE = new RegExp(
  String.raw`\b(?:experience|experiencia)\b[^.\n;]{0,60}?(?<min>${YEAR_TOKEN_SOURCE})(?:\s*(?:-|–|—|to|a)\s*(?<max>${YEAR_TOKEN_SOURCE}))?\s*(?<quantifier>\+|or\s+more|o\s+mas)?\s*(?:years?|yrs?\.?|anos?)\b`,
  'giu'
);

const QUANTIFIED_YEARS_RE = new RegExp(
  String.raw`(?<requiredQuantifier>at\s+least|minimum(?:\s+of)?|como\s+minimo|minim[oa](?:\s+de)?)\s+(?<min>${YEAR_TOKEN_SOURCE})\s*(?:years?|yrs?\.?|anos?)\b`,
  'giu'
);

const YEAR_WORDS = new Map([
  ['three', 3],
  ['four', 4],
  ['five', 5],
  ['six', 6],
  ['seven', 7],
  ['eight', 8],
  ['nine', 9],
  ['ten', 10],
  ['tres', 3],
  ['cuatro', 4],
  ['cinco', 5],
  ['seis', 6],
  ['siete', 7],
  ['ocho', 8],
  ['nueve', 9],
  ['diez', 10],
]);

const PREFERRED_CONTEXT_RE =
  /\b(?:preferred|preferably|nice\s+to\s+have|desirable|ideally|bonus|a\s+plus|not\s+required|preferid[oa]s?|preferentemente|deseable|idealmente|valorad[oa]s?|no\s+requerid[oa])\b/i;

const REQUIRED_CONTEXT_RE =
  /(?:\b(?:minimum|at\s+least|como\s+minimo|more\s+than|mas\s+de|requires?|required|must\s+have|mandatory|minimum\s+qualifications?|basic\s+qualifications?|requirements?|requisitos?|se\s+requiere|requerid[oa]s?|necesari[oa]s?|excluyente)\b|minim[oa])/i;

const NON_PROFESSIONAL_YEARS_RE =
  /\b(?:degree|university|college|education|course|program|study|founded|company\s+history)\b/i;

const PROFESSIONAL_YEARS_SUFFIX_RE =
  /\b(?:experience|professional|relevant|hands-on|work(?:ing)?|develop(?:er|ing|ment)?|engineer(?:ing)?|software|technical|technology|programming|industry|production|administrat(?:ion|or)|management)\b/i;

function normalizeText(value) {
  return String(value ?? '')
    .replaceAll('\u00a0', ' ')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

function parseYearToken(value) {
  const normalized = normalizeText(value)
    .replace(',', '.')
    .trim();

  if (YEAR_WORDS.has(normalized)) {
    return YEAR_WORDS.get(normalized);
  }

  const years = Number(normalized);

  return Number.isFinite(years)
    ? years
    : null;
}

function compactEvidence(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function collectUnits(text) {
  const lines = normalizeText(text)
    .split(/\n+/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const units = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const previous = lines[index - 1] ?? '';
    const heading = previous.length <= 80
      ? previous
      : '';

    const clauses = line
      .split(/[!?;]+|\.(?!\d)/)
      .map(clause => clause.trim())
      .filter(Boolean);

    for (const clause of clauses) {
      units.push({
        clause,
        heading,
      });
    }
  }

  return units;
}

function matchRequiredFloor(unit, match) {
  const minimum = parseYearToken(
    match.groups?.min
  );
  const maximum =
    match.groups?.max === undefined
      ? null
      : parseYearToken(match.groups.max);

  if (
    minimum === null ||
    minimum < 0 ||
    minimum > 20 ||
    (
      maximum !== null &&
      (
        maximum < minimum ||
        maximum > 20
      )
    )
  ) {
    return null;
  }

  const localStart = Math.max(
    0,
    match.index - 80
  );
  const localEnd = Math.min(
    unit.clause.length,
    match.index + match[0].length + 80
  );
  const localContext = [
    unit.heading,
    unit.clause.slice(localStart, localEnd),
  ]
    .filter(Boolean)
    .join('\n');

  if (PREFERRED_CONTEXT_RE.test(localContext)) {
    return null;
  }

  const hasRange =
    match.groups?.max !== undefined;

  const hasStrongQuantifier = Boolean(
    match.groups?.quantifier ||
    match.groups?.requiredQuantifier
  );

  const hasRequiredContext =
    REQUIRED_CONTEXT_RE.test(localContext);

  if (match.groups?.requiredQuantifier) {
    const afterMatch = unit.clause.slice(
      match.index + match[0].length,
      match.index + match[0].length + 80
    );

    if (
      NON_PROFESSIONAL_YEARS_RE.test(
        localContext
      ) ||
      !PROFESSIONAL_YEARS_SUFFIX_RE.test(
        afterMatch
      )
    ) {
      return null;
    }
  }

  if (
    !hasRange &&
    !hasStrongQuantifier &&
    !hasRequiredContext
  ) {
    return null;
  }

  return {
    requiredYears: minimum,
    requiredMaximum: maximum,
    evidence: compactEvidence(match[0]),
  };
}

/**
 * Extract an unequivocal minimum required-experience floor.
 *
 * Conservative by design: ambiguous statements and preferred/nice-to-have
 * experience return null so the model can still interpret them. The caller may
 * safely prefilter only when requiredYears is at least the configured Hard DQ
 * threshold.
 */
export function extractExperienceFacts(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return null;
  }

  const matches = [];

  for (const unit of collectUnits(text)) {
    for (const pattern of [
      YEARS_BEFORE_EXPERIENCE_RE,
      EXPERIENCE_BEFORE_YEARS_RE,
      QUANTIFIED_YEARS_RE,
    ]) {
      pattern.lastIndex = 0;

      for (const match of unit.clause.matchAll(pattern)) {
        const fact = matchRequiredFloor(
          unit,
          match
        );

        if (fact) {
          matches.push(fact);
        }
      }
    }
  }

  if (matches.length === 0) {
    return null;
  }

  return matches.reduce((highest, fact) =>
    fact.requiredYears > highest.requiredYears
      ? fact
      : highest
  );
}
