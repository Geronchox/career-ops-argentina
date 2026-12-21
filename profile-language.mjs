import * as yaml from 'js-yaml';

const DEFAULT_OUTPUT_LANGUAGE = 'en';
const AUTO_OUTPUT_LANGUAGE = 'auto';
const LANGUAGE_TAG_RE = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;
const MAX_TERM_OCCURRENCES = 3;
const MIN_LANGUAGE_SCORE = 8;
const MIN_LANGUAGE_LEAD = 4;
const MIN_LANGUAGE_RATIO = 1.25;

const LANGUAGE_TERMS = Object.freeze({
  es: Object.freeze({
    functionWords: Object.freeze([
      'de', 'la', 'el', 'que', 'en', 'para', 'por', 'con', 'una', 'un', 'los',
      'las', 'del', 'al', 'se', 'su', 'sus', 'como', 'mas', 'pero', 'desde',
      'hasta', 'nuestro', 'nuestra', 'nuestros', 'nuestras', 'este', 'esta',
      'estos', 'estas',
    ]),
    jobTerms: Object.freeze([
      'empleo', 'puesto', 'vacante', 'trabajo', 'rol', 'responsabilidades',
      'requisitos', 'buscamos', 'experiencia', 'conocimientos', 'habilidades',
      'equipo', 'desarrollo', 'desarrollador', 'desarrolladora', 'remoto',
      'remota', 'salario', 'compensacion', 'contrato', 'jornada', 'deseable',
      'produccion', 'diseno', 'pruebas',
    ]),
  }),
  en: Object.freeze({
    functionWords: Object.freeze([
      'the', 'and', 'that', 'for', 'with', 'from', 'are', 'is', 'this', 'your',
      'you', 'our', 'we', 'will', 'can', 'have', 'has', 'as', 'by', 'on', 'at',
      'to', 'of', 'in', 'but', 'into',
    ]),
    jobTerms: Object.freeze([
      'job', 'position', 'vacancy', 'role', 'responsibilities', 'requirements',
      'looking', 'experience', 'knowledge', 'skills', 'team', 'development',
      'developer', 'remote', 'salary', 'compensation', 'contract', 'full', 'time',
      'preferred', 'qualifications', 'production', 'design', 'testing',
    ]),
  }),
});

function normalizeOutputLanguage(value) {
  if (typeof value !== 'string') return DEFAULT_OUTPUT_LANGUAGE;
  const language = value.trim();
  if (!language || language.length > 64 || /[\r\n\0]/.test(language)) {
    return DEFAULT_OUTPUT_LANGUAGE;
  }
  if (language.toLowerCase() === AUTO_OUTPUT_LANGUAGE) return AUTO_OUTPUT_LANGUAGE;
  return LANGUAGE_TAG_RE.test(language) ? language : DEFAULT_OUTPUT_LANGUAGE;
}

function normalizedLanguageTokens(value) {
  const text = String(value ?? '')
    .replace(/\b(?:https?:\/\/|www\.)\S+/giu, ' ')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu, ' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return text.match(/\p{L}{2,}/gu) ?? [];
}

function languageScore(counts, terms) {
  const scoreTerms = (values, weight) => values.reduce(
    (score, term) => score + Math.min(counts.get(term) ?? 0, MAX_TERM_OCCURRENCES) * weight,
    0,
  );
  return scoreTerms(terms.functionWords, 1) + scoreTerms(terms.jobTerms, 2);
}

/** Detect Spanish or English from JD text, defaulting safely to English. */
export function detectOutputLanguage(jdText) {
  const counts = new Map();
  for (const token of normalizedLanguageTokens(jdText)) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }

  const scores = Object.fromEntries(
    Object.entries(LANGUAGE_TERMS).map(([language, terms]) => [
      language,
      languageScore(counts, terms),
    ]),
  );
  const winner = scores.es > scores.en ? 'es' : 'en';
  const loser = winner === 'es' ? 'en' : 'es';
  if (scores[winner] < MIN_LANGUAGE_SCORE
      || scores[winner] - scores[loser] < MIN_LANGUAGE_LEAD
      || scores[winner] < scores[loser] * MIN_LANGUAGE_RATIO) {
    return DEFAULT_OUTPUT_LANGUAGE;
  }
  return winner;
}

/** Resolve a configured language code against the available JD text. */
export function resolveOutputLanguage(configuredLanguage, jdText = '') {
  const language = normalizeOutputLanguage(configuredLanguage);
  return language === AUTO_OUTPUT_LANGUAGE
    ? detectOutputLanguage(jdText)
    : language;
}

/** Parse language.output from profile YAML, falling back to English. */
export function parseOutputLanguage(profileYaml) {
  try {
    const profile = yaml.load(String(profileYaml ?? '')) || {};
    return normalizeOutputLanguage(profile?.language?.output);
  } catch {
    return DEFAULT_OUTPUT_LANGUAGE;
  }
}

/** Parse and resolve language.output from profile YAML against the JD text. */
export function resolveProfileOutputLanguage(profileYaml, jdText = '') {
  return resolveOutputLanguage(parseOutputLanguage(profileYaml), jdText);
}

function languageInstructionLabel(language) {
  if (language.toLowerCase() === 'es') return 'Spanish (es)';
  if (language.toLowerCase() === 'en') return 'English (en)';
  return language;
}

/** Build the canonical output-language rule injected into every model prompt. */
export function outputLanguageInstruction(language) {
  const outputLanguage = resolveOutputLanguage(language);
  const label = languageInstructionLabel(outputLanguage);
  return [
    `Write all human-facing output in ${label}, including the full A–G`,
    `evaluation and the machine-readable summary's free-text fields, regardless`,
    `of the language of these instructions or the job description. Keep`,
    `market-specific terms when relevant, but explain them in ${label}`,
    `when needed. The effective output language named here always wins over the job`,
    `description's language.`,
  ].join(' ');
}
