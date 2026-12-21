// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */
/**
 * Empleos IT: bounded, server-rendered multi-page job-board scan.
 *
 * Configure the FIRST search/listing page via job_boards[].careers_url.
 * Follow only a verified same-path next-page link present in raw HTML.
 * Unlike a title-only provider, every emitted job has a verified JSON-LD JD.
 * No fabricated pagination, login, redirect following, challenge bypass or retries.
 */
import { DEFAULT_USER_AGENT } from '../user-agent.mjs';
import { decodeEntities } from './_html-entities.mjs';
import {
  normalizeEmpleosItUrl, parseEmpleosItJobHtml, parseEmpleosItJsonLd,
  robotsAllows, InvalidEmpleosItJobError,
} from '../lib/empleosit-jobposting.mjs';

const HOSTS = new Set(['empleosit.com.ar', 'www.empleosit.com.ar']);
const MAX_JOBS = 20;
const DEFAULT_JOBS = 5;
const DEFAULT_PAGES = 3;
const MAX_PAGES = 10;
const MAX_CANDIDATE_ATTEMPTS = 20;
const AGENT = 'career-ops';
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Preserve error classification (.status/.name), but identify the failing stage.
 * A timeout or HTTP 403 never triggers a retry or a transport fallback.
 */
async function fetchStage(ctx, url, stage) {
  try {
    return await ctx.fetchText(url, {
      redirect: 'error',
      headers: { 'user-agent': DEFAULT_USER_AGENT },
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  } catch (error) {
    const wrapped = new Error(
      `empleosit: ${stage} request failed (${REQUEST_TIMEOUT_MS / 1000}s limit) at ${url}: ${error?.message ?? String(error)}`,
      { cause: error },
    );
    if (typeof error?.status === 'number') wrapped.status = error.status;
    if (error?.name === 'AbortError') wrapped.name = 'AbortError';
    throw wrapped;
  }
}


function validateBoardUrl(raw) {
  let u;
  try { u = new URL(String(raw ?? '')); }
  catch { throw new Error('empleosit: configure a valid careers_url listing page.'); }
  if (u.protocol !== 'https:' || !HOSTS.has(u.hostname.toLowerCase()) ||
      u.username || u.password || u.port ||
      /^\/display-job\//i.test(u.pathname)) {
    throw new Error('empleosit: careers_url must be an HTTPS Empleos IT listing/search page, not a job detail URL.');
  }
  u.hash = '';
  return u.href;
}

function maxJobs(entry) {
  if (entry.max_jobs === undefined) return DEFAULT_JOBS;
  if (!Number.isInteger(entry.max_jobs) || entry.max_jobs < 1 || entry.max_jobs > MAX_JOBS) {
    throw new Error('empleosit: max_jobs must be an integer from 1 to 20.');
  }
  return entry.max_jobs;
}


function maxPages(entry, ctx) {
  const requested = entry.max_pages === undefined ? DEFAULT_PAGES : entry.max_pages;
  if (!Number.isInteger(requested) || requested < 1 || requested > MAX_PAGES) {
    throw new Error('empleosit: max_pages must be an integer from 1 to 10.');
  }
  return ctx.maxPages === 1 ? 1 : requested;
}

/**
 * Follow ONLY a real next-page anchor on the same HTTPS listing path.
 * page must increase by exactly one: an unrelated result cannot send us
 * to page 999, another host or a detail page.
 */
export function parseEmpleosItNextPage(html, currentUrl, firstUrl = currentUrl) {
  const current = new URL(currentUrl);
  const root = new URL(firstUrl);
  const currentPage = current.searchParams.get('page') ?? '1';
  if (!/^[1-9]\d*$/.test(currentPage)) return null;
  for (const match of String(html ?? '').matchAll(/<a\b([^>]*?)>([\s\S]*?)<\/a\s*>/gi)) {
    const attrs = match[1];
    const href = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!href) continue;
    const rel = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const css = attrs.match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const aria = attrs.match(/\baria-label\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    const isRelNext = (rel?.[1] ?? rel?.[2] ?? '').toLowerCase().split(/\s+/).includes('next');
    const isClassNext = (css?.[1] ?? css?.[2] ?? '').toLowerCase().split(/\s+/).includes('next');
    const visible = listingText(match[2]).toLowerCase();
    const ariaLabel = decodeEntities(aria?.[1] ?? aria?.[2] ?? '').trim().toLowerCase();
    // Real Empleos IT pagination exposes bare numeric links ("2", "3", ...)
    // and "Siguiente&nbsp;&#187;" (decoded as "Siguiente »").
    // Numeric anchors qualify only when their text matches the href page.
    const nextLabel = /^(?:(?:siguiente|next(?: page)?|página siguiente|pagina siguiente)(?:\s*[»›→>])?|[»›→>])$/;
    const numericLabel = /^[1-9]\d*$/.test(visible);
    if (!isRelNext && !isClassNext && !nextLabel.test(visible) &&
        !nextLabel.test(ariaLabel) && !numericLabel) continue;
    try {
      const next = new URL(decodeEntities(href[1] ?? href[2]), current);
      if (next.protocol !== 'https:' || next.host !== root.host ||
          next.username || next.password || next.pathname !== root.pathname ||
          next.search.length > 300 || next.searchParams.getAll('page').length !== 1) continue;
      const value = next.searchParams.get('page');
      if (!/^[1-9]\d*$/.test(value) || Number(value) !== Number(currentPage) + 1) continue;
      if (numericLabel && visible !== value) continue;
      next.hash = '';
      return next.href;
    } catch {
      // Invalid navigation must never be followed.
    }
  }
  return null;
}

function listingText(html) {
  // Decode only visible text. A card can include nested headings or spans.
  return decodeEntities(String(html ?? '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

function comparableTitle(text) {
  return String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Only a human-visible title corroborated by the URL slug is trusted.
 * An ambiguous anchor ("Ver oferta", a full card including company/location,
 * or SEO slug mismatching the heading) is UNKNOWN and MUST remain eligible
 * for detail fetching; never reject on slug alone.
 */
export function corroboratedListingTitle(anchorHtml, candidateUrl) {
  let slug;
  try {
    slug = decodeURIComponent(new URL(candidateUrl).pathname.split('/').pop())
      .replace(/\.html$/i, '').replace(/[-_]+/g, ' ');
  } catch {
    // An un-decodable slug must NEVER make the listing candidate disappear.
    return null;
  }
  const comparableSlug = comparableTitle(slug);
  if (!comparableSlug || comparableSlug.length < 5) return null;
  const headingBodies = [...String(anchorHtml).matchAll(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/gi)]
    .map(hit => hit[1]);
  for (const part of [...headingBodies, anchorHtml]) {
    const title = listingText(part);
    if (title.length < 5 || title.length > 180) continue;
    if (comparableTitle(title) === comparableSlug) return title;
  }
  return null;
}

export function parseEmpleosItListing(html, listUrl) {
  const jobs = [];
  const byId = new Map();
  // Capture anchor text as well as href. Prefilter evidence requires a title
  // confirmed by the slug; a nonmatching/generic anchor remains fail-open.
  for (const match of String(html ?? '').matchAll(/<a\b([^>]*?)>([\s\S]*?)<\/a\s*>/gi)) {
    const href = match[1].match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!href) continue;
    try {
      const resolved = new URL(decodeEntities(href[1] ?? href[2]), listUrl);
      const candidate = normalizeEmpleosItUrl(resolved.href);
      const corroborated = corroboratedListingTitle(match[2], candidate.url);
      if (byId.has(candidate.id)) {
        // A generic "Apply" link may precede the real title link in a card.
        const prior = byId.get(candidate.id);
        if (!prior.listingTitle && corroborated) prior.listingTitle = corroborated;
        continue;
      }
      const job = { ...candidate, listingTitle: corroborated };
      byId.set(candidate.id, job);
      jobs.push(job);
    } catch {
      // Ignore navigation, tracking and off-origin links. No guessed IDs.
    }
  }
  return jobs;
}

function wait(ms, ctx) {
  return typeof ctx.sleep === 'function'
    ? ctx.sleep(ms)
    : new Promise(resolve => setTimeout(resolve, ms));
}

async function getPolicy(ctx, origin) {
  const robots = await fetchStage(ctx, origin + '/robots.txt', 'robots.txt');
  return path => {
    const result = robotsAllows(robots, path, AGENT);
    if (!result.allowed) throw new Error('empleosit: robots.txt disallows ' + path);
    if (!Number.isFinite(result.delaySeconds) || result.delaySeconds < 0) {
      throw new Error('empleosit: invalid crawl delay.');
    }
    return Math.max(10, result.delaySeconds) * 1000;
  };
}

/**
 * JSON.parse() exceptions in recent Node versions may quote a fragment of the
 * rejected input, so NEVER print their raw .message for third-party JDs.
 * Keep a fixed category, integer offset, and script length only.
 */
export function describeJsonSyntaxFailure(error, scriptLength) {
  const message = String(error?.message ?? '');
  const kind = /bad control character/i.test(message) ? 'control-character'
    : /bad escaped character|bad unicode escape|escape sequence/i.test(message) ? 'invalid-escape'
      : /unterminated string/i.test(message) ? 'unterminated-string'
        : /unexpected end|end of JSON input/i.test(message) ? 'unexpected-end'
          : /expected|property name/i.test(message) ? 'missing-delimiter'
            : /unexpected token|unexpected character|unexpected non-whitespace/i.test(message)
              ? 'unexpected-token' : 'invalid-json';
  const offset = message.match(/(?:at\s+)?position\s+(\d+)/i)?.[1] ?? null;
  const location = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  return {
    kind,
    scriptChars: scriptLength,
    ...(offset !== null ? { offset: Number(offset) } : {}),
    ...(location ? { line: Number(location[1]), column: Number(location[2]) } : {}),
  };
}

/** Output only HTML structure, not the JD/body or cookie/session values. */
export function describeEmpleosItResponse(html) {
  const text = String(html ?? '');
  const title = decodeEntities((text.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? ''))
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
  const scripts = [...text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  let jsonLdScripts = 0;
  let parsedJsonLd = 0;
  let repairedControls = 0;
  const jsonParseFailures = [];
  for (const [, attrs, body] of scripts) {
    if (!/\btype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json)(?=\s|$)/i.test(attrs.trim())) continue;
    jsonLdScripts++;
    const payload = body.trim();
    try {
      const parsed = parseEmpleosItJsonLd(payload);
      parsedJsonLd++;
      repairedControls += parsed.escapedControls;
    } catch (error) {
      if (jsonParseFailures.length < 3) {
        jsonParseFailures.push(describeJsonSyntaxFailure(error, payload.length));
      }
    }
  }
  return { htmlChars: text.length, title, jsonLdScripts, parsedJsonLd, jsonParseFailures };
}

async function fetchPosting(ctx, canonical, check) {
  const delay = check(new URL(canonical.url).pathname);
  await wait(delay, ctx);
  const html = await fetchStage(ctx, canonical.url, `posting ID ${canonical.id}`);
  try {
    const job = parseEmpleosItJobHtml(html, canonical.url);
    if (job.repairedJsonLdControls) console.log(`empleosit: recovered ${job.repairedJsonLdControls} raw JSON-LD string control(s) in posting ${job.id}`);
    return job;
  } catch (error) {
    if (error instanceof InvalidEmpleosItJobError) {
      const shape = describeEmpleosItResponse(html);
      error.message +=
        ` [url=${canonical.url}; htmlChars=${shape.htmlChars}; pageTitle=${JSON.stringify(shape.title)};` +
        ` jsonLdScripts=${shape.jsonLdScripts}; parsedJsonLd=${shape.parsedJsonLd};` +
        ` jsonParseFailures=${JSON.stringify(shape.jsonParseFailures)}]`;
    }
    throw error;
  }
}

/** @type {Provider} */
export default {
  id: 'empleosit',
  detect(entry) {
    try {
      if (entry?.careers_url) {
        const url = validateBoardUrl(entry.careers_url);
        return { url };
      }
    } catch { /* A foreign URL should not claim this provider. */ }
    return null;
  },
  async fetch(entry, ctx) {
    const listingUrl = validateBoardUrl(entry.careers_url);
    const pageLimit = maxPages(entry, ctx);
    const limit = ctx.maxPages === 1 ? 1 : maxJobs(entry);
    const detailBudget = Math.min(limit * 3, MAX_CANDIDATE_ATTEMPTS);
    const titleFilter = entry?._filterPolicy?.titleFilter;
    const check = await getPolicy(ctx, new URL(listingUrl).origin);
    const seenIds = new Set();
    const visitedPages = new Set();
    const out = [];
    const invalid = [];
    let pageUrl = listingUrl;
    let pagesRead = 0;
    let totalListings = 0;
    let corroborated = 0;
    let unverified = 0;
    let titlePrefiltered = 0;
    let eligible = 0;
    let detailAttempts = 0;

    for (let page = 1; page <= pageLimit && pageUrl && out.length < limit &&
        detailAttempts < detailBudget; page++) {
      if (visitedPages.has(pageUrl)) break;
      visitedPages.add(pageUrl);
      const listingRequest = new URL(pageUrl);
      await wait(check(listingRequest.pathname + listingRequest.search), ctx);
      const html = await fetchStage(ctx, pageUrl, 'listing page ' + page);
      pagesRead++;
      const candidates = parseEmpleosItListing(html, pageUrl);
      if (!candidates.length) {
        if (page === 1) {
          throw new Error('empleosit: no job links found in original listing HTML; check careers_url or page rendering.');
        }
        console.warn('empleosit: listing page ' + page + ' contains no job links; stopping.');
        break;
      }
      for (const candidate of candidates) {
        if (seenIds.has(candidate.id)) continue;
        seenIds.add(candidate.id);
        totalListings++;
        if (candidate.listingTitle) corroborated++;
        else unverified++;
        if (typeof titleFilter === 'function' && candidate.listingTitle &&
            !titleFilter(candidate.listingTitle)) {
          titlePrefiltered++;
          continue;
        }
        eligible++;
        if (out.length >= limit || detailAttempts >= detailBudget) break;
        detailAttempts++;
        let job;
        try {
          job = await fetchPosting(ctx, candidate, check);
        } catch (error) {
          if (!(error instanceof InvalidEmpleosItJobError)) throw error;
          invalid.push({ id: candidate.id, reason: error.message });
          console.warn('empleosit: skipped posting ' + candidate.id + ': ' + error.message);
          continue;
        }
        console.log('empleosit: accepted posting ' + job.id + ': ' + job.title + ' (JD ' + job.cleanedChars + ' chars)');
        out.push({
          title: job.title, url: job.url, company: job.company, location: job.location,
          description: job.jdText,
          ...(job.datePosted && Number.isFinite(Date.parse(job.datePosted.replace(' ', 'T')))
            ? { postedAt: Date.parse(job.datePosted.replace(' ', 'T')) } : {}),
        });
      }
      if (out.length >= limit || detailAttempts >= detailBudget) break;
      const nextPage = parseEmpleosItNextPage(html, pageUrl, listingUrl);
      if (!nextPage || visitedPages.has(nextPage)) {
        console.log('empleosit: no verified next-page link after listing page ' + page + '; stopping without URL guesses.');
        break;
      }
      pageUrl = nextPage;
    }

    if (ctx.prefilterStats && typeof ctx.prefilterStats === 'object') {
      ctx.prefilterStats.titleSkipped = titlePrefiltered;
    }
    if (typeof titleFilter === 'function') {
      console.log('empleosit: listing prefilter: ' + titlePrefiltered + ' rejected by title; ' +
        corroborated + ' corroborated title(s); ' + unverified + ' unverified kept for detail.');
    }
    console.log('empleosit: read ' + pagesRead + '/' + pageLimit + ' listing page(s), ' +
      totalListings + ' unique link(s), ' + detailAttempts + '/' + detailBudget + ' detail request(s).');
    if (!out.length && invalid.length) {
      const first = invalid[0];
      throw new Error('empleosit: no valid complete JD found among ' + invalid.length + ' posting(s). ' +
        'First rejection: ID ' + first.id + ': ' + first.reason);
    }
    if (!out.length && eligible === 0 && titlePrefiltered > 0) {
      console.log('empleosit: all corroborated listing titles rejected by effective title_filter; no detail requests needed.');
    }
    if (invalid.length && out.length) {
      console.warn('empleosit: skipped ' + invalid.length + ' invalid JD(s); kept ' + out.length + ' complete posting(s).');
    }
    if (detailAttempts >= detailBudget) {
      console.warn('empleosit: reached bounded detail request budget (' + detailBudget + ').');
    }
    return out;
  },

  async capturePosting(url, ctx) {
    let canonical;
    try { canonical = normalizeEmpleosItUrl(url); } catch { return null; }
    const check = await getPolicy(ctx, new URL(canonical.url).origin);
    const job = await fetchPosting(ctx, canonical, check);
    return {
      url: job.url, title: job.title, text: [
        job.title, job.company, job.location, '', job.jdText,
      ].join('\n'),
      metadata: { source: 'empleosit', identifier: job.id, datePosted: job.datePosted,
        validThrough: job.validThrough },
    };
  },
};
