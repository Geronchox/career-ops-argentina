// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Universia Argentina's public jobs catalogue. The Angular frontend reads this
// fixed, zero-auth REST endpoint. Catalogue scans use its paginated listing;
// structured capture uses its exact-posting endpoint for deterministic evidence.

import { fetchJsonWithRetry, sleep } from './_http.mjs';
import { htmlToText } from './_html-to-text.mjs';

const API_URL = 'https://api-manager.universia.net/orientacion-job-posting/v1/api/job-posting';
const BOARD_ID = '00000000-0000-0000-0000-000000000005';
const JOB_ORIGIN = 'https://www.universia.net';

export const PAGE_SIZE = 100;
export const DEFAULT_MAX_PAGES = 50;
export const MAX_PAGES_CAP = 100;

const PAGE_DELAY_MS = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

class CatalogDriftError extends Error {
  constructor(message) {
    super(`universia: catalogue changed during pagination — ${message}`);
    this.name = 'CatalogDriftError';
  }
}

/** @param {unknown} value */
function nonEmptyString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} value @param {string} label */
function nonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new Error(`universia: ${label} must be a non-negative integer`);
  }
  return Number(value);
}

/** @param {import('./_types.js').PortalEntry} entry */
function completionLimitFor(entry) {
  if (entry.max_pages === undefined) return DEFAULT_MAX_PAGES;
  if (!Number.isInteger(entry.max_pages) || entry.max_pages <= 0 || entry.max_pages > MAX_PAGES_CAP) {
    throw new Error(`universia: max_pages must be an integer between 1 and ${MAX_PAGES_CAP}`);
  }
  return entry.max_pages;
}

/** @param {number} offset */
export function buildPageUrl(offset) {
  const url = new URL(API_URL);
  url.searchParams.append('postingType', 'job');
  url.searchParams.append('postingType', 'internship');
  url.searchParams.set('filterAddressCountry', 'false');
  url.searchParams.set('boards', BOARD_ID);
  url.searchParams.set('limit', String(PAGE_SIZE));
  url.searchParams.set('offset', String(offset));
  return url.href;
}

/** @param {unknown} raw @param {string} identifier */
function canonicalPostingUrl(raw, identifier) {
  if (typeof raw !== 'string'
      || !raw.startsWith(`${JOB_ORIGIN}/`)) {
    throw new Error(`universia: posting ${identifier} has an untrusted URL`);
  }

  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`universia: posting ${identifier} has an invalid URL`);
  }

  // The raw-prefix check above also rejects credentials and explicit ports,
  // including :443 (which URL.port normalizes away).
  if (url.protocol !== 'https:' || url.hostname !== 'www.universia.net'
      || url.username || url.password || url.port) {
    throw new Error(`universia: posting ${identifier} has an untrusted URL`);
  }

  const match = url.pathname.match(/^\/ar\/empleo\/([0-9a-f-]{36})\/([^/]+)\.html$/i);
  if (!match || !UUID_RE.test(match[1]) || match[1] !== identifier) {
    throw new Error(`universia: posting ${identifier} has an invalid canonical path`);
  }
  return `${url.origin}${url.pathname}`;
}

/** @param {unknown} row */
function companyFor(row) {
  if (row?.anonymousPublished === true) return '';
  return nonEmptyString(row?.metaCompany?.name)
    || nonEmptyString(row?.hiringOrganization?.name)
    || nonEmptyString(row?.hiringOrganization?.legalName)
    || '';
}

/** @param {unknown} row */
function locationFor(row) {
  const address = row?.jobLocation?.address;
  const rawParts = [address?.addressLocality, address?.addressRegion, address?.addressCountry]
    .map(nonEmptyString)
    .filter(Boolean)
    .map((part) => part === 'AR' ? 'Argentina' : part);

  const seen = new Set();
  const parts = rawParts.filter((part) => {
    const key = part.toLocaleLowerCase('es');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Modality is only a qualifier for a real geographic location. Universia
  // also emits "presential", which needs no qualifier.
  const modality = nonEmptyString(row?.jobLocationType).toLowerCase();
  if (parts.length > 0) {
    const qualifier = modality === 'remote' || modality === 'teleworking'
      ? 'Remote'
      : modality === 'hybrid' ? 'Hybrid' : '';
    if (qualifier && !seen.has(qualifier.toLowerCase())) parts.push(qualifier);
  }
  return parts.join(', ');
}

/** @param {unknown} row @param {string[]} names */
function narrativeSectionsFor(row, names) {
  return Object.fromEntries(names.map((name) => [name, htmlToText(row?.[name])]));
}

/** @param {unknown} value */
function parseIsoDate(value) {
  if (typeof value !== 'string') return undefined;
  const match = value.match(ISO_DATE_RE);
  if (!match) return undefined;
  const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw] = match;
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  const second = Number(secondRaw);
  const daysInMonth = month >= 1 && month <= 12
    ? new Date(Date.UTC(year, month, 0)).getUTCDate()
    : 0;
  if (day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) return undefined;
  const postedAt = Date.parse(value);
  return Number.isFinite(postedAt) ? postedAt : undefined;
}

/** @param {unknown} row */
export function normalizePosting(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error('universia: posting must be an object');
  }

  const identifier = nonEmptyString(row.identifier);
  if (!UUID_RE.test(identifier)) throw new Error('universia: posting has an invalid identifier UUID');

  const title = nonEmptyString(row.title);
  if (!title) throw new Error(`universia: posting ${identifier} has no title`);

  if (row.postingType !== 'job' && row.postingType !== 'internship') {
    throw new Error(`universia: posting ${identifier} has unsupported postingType ${JSON.stringify(row.postingType)}`);
  }

  const job = {
    title,
    url: canonicalPostingUrl(row.url, identifier),
    company: companyFor(row),
    location: locationFor(row),
  };

  // Scanner semantics intentionally remain description-only. The individual
  // structured capture below uses the other normalized narrative sections too.
  const { description } = narrativeSectionsFor(row, ['description']);
  if (description) job.description = description;

  const postedAt = parseIsoDate(row.datePosted);
  if (postedAt !== undefined) job.postedAt = postedAt;
  return { identifier, job };
}

/** @param {string} identifier */
export function buildDetailUrl(identifier) {
  if (!UUID_RE.test(identifier)) throw new Error('universia: detail identifier must be a UUID');
  const url = new URL(`${API_URL}/${identifier}`);
  url.searchParams.set('boards', BOARD_ID);
  return url.href;
}

/**
 * Parse a URL before any I/O. A foreign host is not ours; the exact Universia
 * host is ours and therefore fails closed when its posting path is malformed.
 * @param {string} raw
 * @returns {{ identifier: string }|null}
 */
function parsePostingReference(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hostname !== 'www.universia.net') return null;

  if (url.protocol !== 'https:' || url.username || url.password || url.port
      || typeof raw !== 'string' || !raw.startsWith(`${JOB_ORIGIN}/`)) {
    throw new Error('universia: untrusted posting URL');
  }

  const match = url.pathname.match(/^\/ar\/empleo\/([0-9a-f-]{36})\/([^/]+)\.html$/i);
  if (!match || !UUID_RE.test(match[1])) {
    throw new Error('universia: invalid posting URL');
  }
  return { identifier: match[1] };
}

/** @param {unknown} payload @param {string} expectedIdentifier */
function validateDetail(payload, expectedIdentifier) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('universia: detail response payload must be an object');
  }
  if (!Array.isArray(payload.results) || payload.results.length !== 1) {
    throw new Error('universia: detail response must contain exactly one result');
  }
  if (payload.offset !== 0 || payload.size !== 1 || payload.totalPages !== 1
      || payload.limit !== 10 || payload.total !== 1) {
    throw new Error('universia: detail response has invalid pagination metadata');
  }

  const row = payload.results[0];
  const actualIdentifier = nonEmptyString(row?.identifier);
  if (actualIdentifier.toLowerCase() !== expectedIdentifier.toLowerCase()) {
    throw new Error(`universia: detail response UUID does not match requested ${expectedIdentifier}`);
  }
  const normalized = normalizePosting(row);
  const sections = narrativeSectionsFor(row, [
    'description',
    'requirements',
    'incentiveCompensation',
  ]);
  const text = Object.entries(sections)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}:\n${value}`)
    .join('\n\n');
  if (!text) throw new Error(`universia: posting ${expectedIdentifier} has no narrative text`);
  return { row, normalized, text };
}

/**
 * @param {unknown} payload
 * @param {number} requestedOffset
 */
export function validatePage(payload, requestedOffset) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('universia: response payload must be an object');
  }
  if (!Array.isArray(payload.results)) throw new Error('universia: response results must be an array');

  const offset = nonNegativeInteger(payload.offset, 'offset');
  const size = nonNegativeInteger(payload.size, 'size');
  const totalPages = nonNegativeInteger(payload.totalPages, 'totalPages');
  const limit = nonNegativeInteger(payload.limit, 'limit');
  const total = nonNegativeInteger(payload.total, 'total');

  if (offset !== requestedOffset) {
    throw new Error(`universia: response offset ${offset} does not match requested offset ${requestedOffset}`);
  }
  if (limit !== PAGE_SIZE) throw new Error(`universia: response limit ${limit} does not match ${PAGE_SIZE}`);
  if (size !== payload.results.length) {
    throw new Error(`universia: response size ${size} does not match ${payload.results.length} results`);
  }
  const expectedPages = total === 0 ? 0 : Math.ceil(total / limit);
  if (totalPages !== expectedPages) {
    throw new Error(`universia: response totalPages ${totalPages} does not match total ${total} at limit ${limit}`);
  }
  if (total === 0 && (size !== 0 || payload.results.length !== 0)) {
    throw new Error('universia: zero-total response contains postings');
  }
  const ids = new Set();
  const rows = payload.results.map((row) => {
    const normalized = normalizePosting(row);
    if (ids.has(normalized.identifier)) {
      throw new Error(`universia: duplicate identifier ${normalized.identifier} within offset ${offset}`);
    }
    ids.add(normalized.identifier);
    return normalized;
  });
  if (payload.results.length > 0 && rows.length === 0) {
    throw new Error(`universia: offset ${offset} contained results but normalized to zero jobs`);
  }

  return { offset, size, totalPages, limit, total, rows };
}

/** @param {import('./_types.js').Context} ctx @param {number} offset */
async function fetchPage(ctx, offset) {
  const payload = await fetchJsonWithRetry(ctx, buildPageUrl(offset), {
    headers: { accept: 'application/json' },
    redirect: 'error',
  });
  return validatePage(payload, offset);
}

/**
 * Fetch one complete snapshot attempt. Only CatalogDriftError is eligible for
 * the provider-level restart; malformed responses and HTTP failures propagate.
 * @param {import('./_types.js').Context} ctx
 * @param {number} completionLimit
 */
async function fetchCompleteAttempt(ctx, completionLimit) {
  const first = await fetchPage(ctx, 0);
  if (first.totalPages > completionLimit) {
    throw new Error(`universia: catalogue declares ${first.totalPages} pages, above max_pages=${completionLimit}`);
  }
  if (first.total === 0) return [];
  if (first.rows.length === 0) {
    throw new Error('universia: non-empty catalogue returned an empty first page');
  }

  const snapshotTotal = first.total;
  const snapshotPages = first.totalPages;
  const seen = new Set();
  const jobs = [];

  const addPage = (page) => {
    for (const { identifier, job } of page.rows) {
      if (seen.has(identifier)) {
        throw new CatalogDriftError(`identifier ${identifier} appeared on more than one page`);
      }
      seen.add(identifier);
      jobs.push(job);
    }
  };
  addPage(first);

  for (let pageIndex = 1; pageIndex < snapshotPages; pageIndex++) {
    await sleep(PAGE_DELAY_MS, ctx);
    const page = await fetchPage(ctx, pageIndex * PAGE_SIZE);
    if (page.total !== snapshotTotal) {
      throw new CatalogDriftError(`total changed from ${snapshotTotal} to ${page.total}`);
    }
    if (page.totalPages !== snapshotPages) {
      throw new CatalogDriftError(`totalPages changed from ${snapshotPages} to ${page.totalPages}`);
    }
    addPage(page);
  }

  if (seen.size !== snapshotTotal) {
    throw new CatalogDriftError(`collected ${seen.size} unique identifiers but total is ${snapshotTotal}`);
  }
  return jobs;
}

/**
 * Observation mode validates every fetched page but deliberately makes no
 * completeness claim about pages the caller did not request.
 * @param {import('./_types.js').Context} ctx
 * @param {number} observationLimit
 */
async function fetchObserved(ctx, observationLimit) {
  const first = await fetchPage(ctx, 0);
  if (first.total === 0) return [];
  if (first.rows.length === 0) {
    throw new Error('universia: non-empty catalogue returned an empty first page');
  }

  const pagesToObserve = Math.min(first.totalPages, observationLimit);
  const seen = new Set();
  const jobs = [];
  const addPage = (page) => {
    for (const { identifier, job } of page.rows) {
      if (seen.has(identifier)) {
        throw new CatalogDriftError(`identifier ${identifier} appeared on more than one observed page`);
      }
      seen.add(identifier);
      jobs.push(job);
    }
  };
  addPage(first);

  for (let pageIndex = 1; pageIndex < pagesToObserve; pageIndex++) {
    await sleep(PAGE_DELAY_MS, ctx);
    const page = await fetchPage(ctx, pageIndex * PAGE_SIZE);
    if (page.total !== first.total || page.totalPages !== first.totalPages) {
      throw new CatalogDriftError('metadata changed between observed pages');
    }
    if (page.rows.length === 0) {
      throw new CatalogDriftError(`observed offset ${page.offset} unexpectedly became empty`);
    }
    addPage(page);
  }
  return jobs;
}

/** @type {Provider} */
export default {
  id: 'universia',

  async capturePosting(url, ctx) {
    const reference = parsePostingReference(url);
    if (!reference) return null;

    const payload = await fetchJsonWithRetry(ctx, buildDetailUrl(reference.identifier), {
      headers: { accept: 'application/json' },
      redirect: 'error',
    });
    const { row, normalized, text } = validateDetail(payload, reference.identifier);
    const metadata = {
      provider: 'universia',
      company: normalized.job.company,
      location: normalized.job.location,
      jobLocationType: nonEmptyString(row.jobLocationType),
    };
    if (normalized.job.postedAt !== undefined) metadata.postedAt = normalized.job.postedAt;

    return {
      url: normalized.job.url,
      title: normalized.job.title,
      text,
      metadata,
    };
  },

  async fetch(entry, ctx) {
    const completionLimit = completionLimitFor(entry);
    if (ctx.maxPages !== undefined) {
      if (!Number.isInteger(ctx.maxPages) || ctx.maxPages <= 0) {
        throw new Error('universia: ctx.maxPages must be a positive integer when set');
      }
      return fetchObserved(ctx, ctx.maxPages);
    }

    try {
      return await fetchCompleteAttempt(ctx, completionLimit);
    } catch (err) {
      if (!(err instanceof CatalogDriftError)) throw err;
    }

    await sleep(PAGE_DELAY_MS, ctx);
    try {
      return await fetchCompleteAttempt(ctx, completionLimit);
    } catch (err) {
      if (err instanceof CatalogDriftError) {
        throw new Error(`universia: catalogue remained inconsistent after one complete restart — ${err.message}`);
      }
      throw err;
    }
  },
};
