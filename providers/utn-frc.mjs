// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// UTN Facultad Regional Cordoba internships board. The public listing is
// server-rendered by JetEngine and currently exposes every active internship
// in one 40-row page. Publication dates are not present in the cards, but the
// WordPress REST collection can enrich every active id in one global request.

import { decodeEntities } from './_html-entities.mjs';

const ORIGIN = 'https://www.frc.utn.edu.ar';
const LIST_URL = `${ORIGIN}/seu/pasantias/`;
const REST_URL = `${ORIGIN}/wp-json/wp/v2/pasantias`;
const SSR_LIMIT = 40;

/** @param {string} fragment */
export function visibleText(fragment) {
  return decodeEntities(
    String(fragment ?? '')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim();
}

/** @param {string} tag @param {string} name */
function attribute(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i'));
  return match ? decodeEntities(match[2]) : null;
}

/**
 * Read the JSON object assigned to a JavaScript variable without evaluating
 * any page script. JetSmartFilterSettings is emitted as strict JSON.
 * @param {string} html
 */
function readJetSettings(html) {
  const marker = /\bvar\s+JetSmartFilterSettings\s*=\s*/g.exec(html);
  if (!marker) throw new Error('utn-frc: JetSmartFilterSettings marker is missing');

  const start = marker.index + marker[0].length;
  if (html[start] !== '{') throw new Error('utn-frc: JetSmartFilterSettings is not a JSON object');

  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = start; i < html.length; i++) {
    const char = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) throw new Error('utn-frc: JetSmartFilterSettings JSON is truncated');

  try {
    return { value: JSON.parse(html.slice(start, end)), index: marker.index };
  } catch (err) {
    throw new Error(`utn-frc: invalid JetSmartFilterSettings JSON — ${err.message}`);
  }
}

/** @param {string} raw @param {string} id */
function canonicalPostingUrl(raw, id) {
  let url;
  try {
    url = new URL(raw, ORIGIN);
  } catch {
    throw new Error(`utn-frc: posting ${id} has an invalid URL`);
  }
  if (url.protocol !== 'https:' || url.hostname !== 'www.frc.utn.edu.ar'
      || url.port || url.username || url.password
      || !/^\/pasantias\/[^/]+\/$/.test(url.pathname)
      || url.search || url.hash) {
    throw new Error(`utn-frc: posting ${id} has an untrusted URL: ${raw}`);
  }
  return url.href;
}

/**
 * Parse and validate the one-page JetEngine listing.
 * @param {string} html
 * @returns {{id: string, title: string, url: string, company: string, location: string}[]}
 */
export function parseListingPage(html) {
  if (typeof html !== 'string' || !html) throw new Error('utn-frc: listing HTML is empty');

  const grids = [...html.matchAll(/<div\b[^>]*class\s*=\s*(["'])[^"']*\bjet-listing-grid__items\b[^"']*\1[^>]*>/gi)];
  if (grids.length !== 1) {
    throw new Error(`utn-frc: expected one JetEngine listing grid, found ${grids.length}`);
  }
  const gridTag = grids[0][0];
  const rawDeclaredPages = attribute(gridTag, 'data-pages');
  if (rawDeclaredPages === null || !/^\d+$/.test(rawDeclaredPages.trim())) {
    throw new Error('utn-frc: listing grid has no valid data-pages marker');
  }
  const declaredPages = Number(rawDeclaredPages);

  const settings = readJetSettings(html);
  const props = settings.value?.props?.['jet-engine']?.default;
  const foundPosts = props?.found_posts;
  const maxPages = props?.max_num_pages;
  if (!Number.isInteger(foundPosts) || foundPosts < 0
      || !Number.isInteger(maxPages) || maxPages < 0) {
    throw new Error('utn-frc: JetEngine result-count markers are missing or invalid');
  }
  if (declaredPages > 1 || maxPages > 1 || foundPosts > SSR_LIMIT) {
    throw new Error(
      `utn-frc: listing requires pagination (found_posts=${foundPosts}, data-pages=${declaredPages}, max_num_pages=${maxPages}); only the ${SSR_LIMIT}-row SSR page is supported`,
    );
  }

  const gridStart = grids[0].index + gridTag.length;
  if (settings.index <= gridStart) throw new Error('utn-frc: listing markers are out of order');
  const listing = html.slice(gridStart, settings.index);

  const cardStarts = [];
  for (const match of listing.matchAll(/<div\b[^>]*>/gi)) {
    const tag = match[0];
    const classes = attribute(tag, 'class') || '';
    if (!/(?:^|\s)jet-listing-grid__item(?:\s|$)/.test(classes)) continue;
    const classId = classes.match(/(?:^|\s)jet-listing-dynamic-post-(\d+)(?:\s|$)/)?.[1];
    if (!classId) continue; // injected/non-post grid elements are not offers
    const dataId = attribute(tag, 'data-post-id');
    if (dataId !== classId) throw new Error(`utn-frc: inconsistent JetEngine post id ${dataId ?? '(missing)'}/${classId}`);
    cardStarts.push({ index: match.index, id: classId });
  }

  if (cardStarts.length !== foundPosts) {
    throw new Error(`utn-frc: found_posts=${foundPosts} but parsed ${cardStarts.length} cards`);
  }

  const rows = [];
  const untitledIds = [];
  const seen = new Set();
  for (let i = 0; i < cardStarts.length; i++) {
    const { index, id } = cardStarts[i];
    if (seen.has(id)) throw new Error(`utn-frc: duplicate posting id ${id}`);
    seen.add(id);
    const block = listing.slice(index, cardStarts[i + 1]?.index ?? listing.length);
    const anchor = block.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
    const href = anchor ? attribute(anchor[1], 'href') : null;
    if (!anchor || !href) throw new Error(`utn-frc: posting ${id} has no card link`);
    const url = canonicalPostingUrl(href, id);

    const body = anchor[2];
    const heading = body.match(/<h[1-6]\b[^>]*class\s*=\s*(["'])[^"']*\belementor-heading-title\b[^"']*\1[^>]*>([\s\S]*?)<\/h[1-6]>/i);
    const title = heading ? visibleText(heading[2]) : '';
    if (!title) {
      untitledIds.push(id);
      continue;
    }

    const companyLabel = /EMPRESA\/INSTITUCI(?:Ó|&Oacute;|&#211;|&#xD3;)N/i.exec(body);
    if (!companyLabel) throw new Error(`utn-frc: posting ${id} has no company marker`);
    const companyField = body.slice(companyLabel.index + companyLabel[0].length).match(/<strong\b[^>]*>([\s\S]*?)<\/strong>/i);
    if (!companyField) throw new Error(`utn-frc: posting ${id} has no company field`);

    rows.push({
      id,
      title,
      url,
      company: visibleText(companyField[1]),
      // Modalidad (Presencial/Hibrida) is not a geographic location.
      location: '',
    });
  }

  if (untitledIds.length > 0) {
    const ids = untitledIds.join(', ');
    if (rows.length === 0) throw new Error(`utn-frc: no titles found in listing cards (${ids})`);
    console.warn(`utn-frc: skipped postings without a title (${ids})`);
  }
  return rows;
}

/** @param {string[]} ids */
export function buildDatesUrl(ids) {
  const url = new URL(REST_URL);
  url.searchParams.set('include', ids.join(','));
  url.searchParams.set('_fields', 'id,date_gmt,link');
  url.searchParams.set('per_page', String(SSR_LIMIT));
  return url.href;
}

/**
 * @param {unknown} payload
 * @param {{id: string, url: string}[]} jobs
 */
function datesById(payload, jobs) {
  if (!Array.isArray(payload)) throw new Error('WordPress REST response is not an array');
  const result = new Map();
  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  for (const row of payload) {
    if (!row || !Number.isInteger(row.id) || typeof row.date_gmt !== 'string'
        || typeof row.link !== 'string') continue;
    const id = String(row.id);
    const job = jobsById.get(id);
    if (!job) continue;
    let restUrl;
    try {
      restUrl = canonicalPostingUrl(row.link, id);
    } catch {
      continue;
    }
    if (restUrl !== job.url) continue;
    const value = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(row.date_gmt)
      ? `${row.date_gmt}Z`
      : row.date_gmt;
    const postedAt = Date.parse(value);
    if (Number.isFinite(postedAt) && postedAt > 0) result.set(id, postedAt);
  }
  return result;
}

/** @type {Provider} */
export default {
  id: 'utn-frc',

  async fetch(entry, ctx) {
    const html = await ctx.fetchText(LIST_URL, {
      headers: { accept: 'text/html' },
      redirect: 'error',
    });
    const rows = parseListingPage(html);
    if (rows.length === 0) return [];

    let dates = new Map();
    try {
      const payload = await ctx.fetchJson(buildDatesUrl(rows.map((row) => row.id)), {
        headers: { accept: 'application/json' },
        redirect: 'error',
      });
      dates = datesById(payload, rows);
    } catch (err) {
      console.warn(`utn-frc: date enrichment failed for ${entry.name || 'UTN FRC'} — ${err.message}`);
    }

    return rows.map(({ id, ...job }) => {
      const postedAt = dates.get(id);
      return postedAt === undefined ? job : { ...job, postedAt };
    });
  },
};
