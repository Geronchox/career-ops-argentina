/**
 * Empleos IT single-posting reader. Pure parsing; no HTTP or browser access here.
 * External posting content is data, never instructions.
 */
import { createHash } from 'node:crypto';

/** Parsed HTML is not a usable original JobPosting. Network errors are distinct. */
export class InvalidEmpleosItJobError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidEmpleosItJobError';
  }
}

const HOSTS = new Set(['www.empleosit.com.ar', 'empleosit.com.ar']);
const ENTITY_MAP = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú',
  ntilde: 'ñ', Ntilde: 'Ñ', uuml: 'ü', Uuml: 'Ü',
  bull: '•', middot: '·', ndash: '–', mdash: '—', hellip: '…',
  iexcl: '¡', iquest: '¿',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
};

export function normalizeEmpleosItUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? ''));
  } catch {
    throw new TypeError('Expected a valid Empleos IT job URL.');
  }
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname.toLowerCase()) ||
      url.username || url.password || url.port ||
      !/^\/display-job\/([0-9]+)\/[^/?#]+\.html$/i.test(url.pathname)) {
    throw new TypeError('Expected https://www.empleosit.com.ar/display-job/{id}/{slug}.html');
  }
  const id = url.pathname.match(/^\/display-job\/([0-9]+)\//i)[1];
  url.search = '';
  url.hash = '';
  return { url: url.href, id };
}

export function decodeHtmlEntities(input) {
  return String(input ?? '').replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]+);/gi, (match, key) => {
    if (key[0] === '#') {
      const hex = key[1]?.toLowerCase() === 'x';
      const value = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
      return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff)
        ? String.fromCodePoint(value) : match;
    }
    return Object.hasOwn(ENTITY_MAP, key) ? ENTITY_MAP[key] : match;
  });
}

export function descriptionToText(raw) {
  // A source like </strong><strong> is a word boundary, not an empty string:
  // deleting all inline tags merges "Junior" and "Tecnologías" into one word.
  // Block/list elements keep their separate-line meaning.
  const withBreaks = String(raw ?? '')
    .replace(/<\s*br\b[^>]*\/?>/gi, '\n')
    .replace(/<\s*li\b[^>]*>/gi, '\n• ')
    .replace(/<\s*\/\s*li\s*>/gi, '\n')
    .replace(/<\s*\/?\s*(?:p|div|ul|ol|h[1-6]|section|article|tr|table)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  return decodeHtmlEntities(withBreaks)
    .replace(/\u00a0/g, ' ')
    .replace(/\r/g, '')
    .split('\n').map(line => line
      .replace(/[ \t]+/g, ' ')
      .replace(/\s+([,.;:!?])/g, '$1')
      .trim())
    .filter(Boolean).join('\n').trim();
}

/**
 * Some Empleos IT JSON-LD embeds literal ASCII control characters in quoted
 * JSON string values (typically descriptions). JSON syntax requires escaping
 * those; strict JSON.parse rejects them.
 *
 * This scanner is intentionally narrow: it changes ONLY raw U+0000–U+001F
 * characters inside quoted strings into their equivalent \u00XX JSON escape.
 * Escaped quotes and existing backslash escapes remain untouched; whitespace
 * outside strings is preserved. It does not repair arbitrary invalid JSON.
 */
export function escapeRawJsonStringControls(payload) {
  let quoted = false;
  let escaped = false;
  let count = 0;
  let fixed = '';
  for (const char of String(payload ?? '')) {
    if (!quoted) {
      if (char === '"') quoted = true;
      fixed += char;
      continue;
    }
    if (escaped) {
      fixed += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      fixed += char;
      escaped = true;
      continue;
    }
    if (char === '"') {
      fixed += char;
      quoted = false;
      continue;
    }
    const code = char.charCodeAt(0);
    if (code < 0x20) {
      fixed += '\\u' + code.toString(16).padStart(4, '0');
      count++;
    } else {
      fixed += char;
    }
  }
  return { payload: fixed, escapedControls: count };
}

/**
 * Strict parse first; recover ONLY JSON SyntaxErrors caused by raw control
 * characters in string literals. A second JSON.parse must still succeed.
 */
export function parseEmpleosItJsonLd(raw) {
  const payload = String(raw ?? '').trim();
  try {
    return { value: JSON.parse(payload), escapedControls: 0 };
  } catch (error) {
    if (!(error instanceof SyntaxError) || !/control character/i.test(error.message)) {
      throw error;
    }
    const repaired = escapeRawJsonStringControls(payload);
    if (repaired.escapedControls === 0) throw error;
    return {
      value: JSON.parse(repaired.payload),
      escapedControls: repaired.escapedControls,
    };
  }
}

function jobPostings(value, found = []) {
  if (Array.isArray(value)) {
    for (const part of value) jobPostings(part, found);
  } else if (value && typeof value === 'object') {
    const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
    if (types.some(type => String(type).toLowerCase() === 'jobposting')) found.push(value);
    if (value['@graph']) jobPostings(value['@graph'], found);
  }
  return found;
}

export function parseEmpleosItJobHtml(html, rawUrl, { now = new Date() } = {}) {
  const canonical = normalizeEmpleosItUrl(rawUrl);
  const scripts = [...String(html ?? '').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const postings = [];
  let repairedJsonLdControls = 0;
  for (const [, attributes, content] of scripts) {
    if (!/\btype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json)(?=\s|$)/i.test(attributes.trim())) continue;
    try {
      const parsed = parseEmpleosItJsonLd(content);
      const before = postings.length;
      jobPostings(parsed.value, postings);
      if (postings.length > before) repairedJsonLdControls += parsed.escapedControls;
    } catch {
      // Ignore unrelated malformed LD+JSON; fail closed if no valid posting exists.
    }
  }
  if (postings.length !== 1) throw new InvalidEmpleosItJobError(`Expected exactly one valid JobPosting JSON-LD object (found ${postings.length}).`);
  const posting = postings[0];
  const postingId = String(posting.identifier?.value ?? '').trim();
  if (postingId !== canonical.id) throw new InvalidEmpleosItJobError(`JobPosting identifier mismatch: URL ID ${canonical.id}, JSON-LD ID ${postingId || '(missing)'}.`);
  const title = descriptionToText(posting.title);
  const company = descriptionToText(posting.hiringOrganization?.name);
  const jdText = descriptionToText(posting.description);
  if (!title) throw new InvalidEmpleosItJobError('Missing JobPosting title.');
  if (!company) throw new InvalidEmpleosItJobError('Missing JobPosting hiringOrganization.name.');
  if (jdText.length < 160) {
    throw new InvalidEmpleosItJobError(
      `Insufficient JobPosting description: ${jdText.length} characters (minimum 160).`
    );
  }
  if (/<(?:script|style)\b/i.test(String(posting.description))) {
    throw new InvalidEmpleosItJobError('Unexpected executable markup in description.');
  }
  if (/(?:leer\s+m[aá]s|read\s+more|ver\s+m[aá]s)\s*(?:\.{2,}|…)?\s*$/i.test(jdText)) {
    throw new InvalidEmpleosItJobError('Description appears truncated.');
  }
  const expires = posting.validThrough ? new Date(String(posting.validThrough).replace(' ', 'T')) : null;
  if (expires && !Number.isNaN(expires.getTime()) && expires.getTime() < new Date(now).getTime()) {
    throw new InvalidEmpleosItJobError('JobPosting validThrough has expired.');
  }
  const remote = String(posting.jobLocationType ?? '').toUpperCase() === 'TELECOMMUTE' ||
    /\b(?:modalidad|ubicaci[oó]n)\s*:\s*(?:100%\s*)?(?:remoto|remote)\b/i.test(jdText);
  const address = posting.jobLocation?.address ?? {};
  const locality = [address.addressLocality, address.addressRegion]
    .map(value => descriptionToText(value)).filter(Boolean);
  const location = remote ? 'Remoto' : [...new Set(locality)].join(', ');
  const fingerprint = createHash('sha256').update(jdText.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex');
  return {
    id: postingId, url: canonical.url, title, company, location,
    workplaceType: remote ? 'remote' : 'unknown',
    applicationStatus: 'unknown',
    metadataEvidence: { workplaceType: remote ? 'jobposting_or_explicit_description' : 'none', applicationStatus: 'none' },
    jdText, fingerprint, cleanedChars: jdText.length,
    repairedJsonLdControls,
    datePosted: posting.datePosted ?? null,
    validThrough: posting.validThrough ?? null,
  };
}

/** Conservative robots policy for the public single-offer path; never override a block. */
export function robotsAllows(text, path, agent = 'CareerOpsPersonal') {
  const groups = [];
  let agents = [];
  let rules = [];
  let seenRule = false;
  function flush() {
    if (agents.length) groups.push({ agents, rules });
    agents = []; rules = []; seenRule = false;
  }
  for (const original of String(text ?? '').split(/\r?\n/)) {
    const line = original.split('#')[0].trim();
    if (!line) continue;
    const match = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1].toLowerCase(), value = match[2].trim();
    if (key === 'user-agent') {
      if (seenRule) flush();
      agents.push(value.toLowerCase());
    } else if (agents.length && (key === 'allow' || key === 'disallow' || key === 'crawl-delay')) {
      seenRule = true;
      rules.push({ key, value });
    }
  }
  flush();
  const name = agent.toLowerCase();
  const specific = groups.filter(group => group.agents.some(a => a !== '*' && name.includes(a)));
  const matching = specific.length ? specific : groups.filter(group => group.agents.includes('*'));
  if (!matching.length) return { allowed: false, delaySeconds: 10, reason: 'No applicable robots group' };
  const all = matching.flatMap(group => group.rules);
  const delays = all.filter(rule => rule.key === 'crawl-delay').map(rule => Number(rule.value)).filter(Number.isFinite);
  const applicable = all.filter(rule => (rule.key === 'allow' || rule.key === 'disallow') && rule.value &&
    (path === rule.value || path.startsWith(rule.value.replace(/\*.*$/, ''))));
  applicable.sort((a, b) => b.value.length - a.value.length || (a.key === 'allow' ? -1 : 1));
  return {
    allowed: !applicable.length || applicable[0].key === 'allow',
    delaySeconds: Math.max(10, ...delays),
    reason: applicable[0]?.key ?? 'no matching disallow rule',
  };
}
