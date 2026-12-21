// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */
import { DEFAULT_USER_AGENT } from '../user-agent.mjs';
import {
  hiringRoomUrl, parseHiringRoomListing, parseHiringRoomPosting,
  hiringRoomNextPage, hiringRoomClosed, hiringRoomRobots, InvalidHiringRoomPosting,
  hiringRoomPortalNextPage, parseHiringRoomPortalPage,
} from './_hiringroom.mjs';

function limit(value, fallback, max, name) {
  const n = value === undefined ? fallback : value;
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`hiringroom: ${name} must be an integer from 1 to ${max}`);
  return n;
}

/** @param {import('./_types.js').FetchOptions} [options] */
async function request(ctx, url, stage, options = {}) {
  try {
    return await ctx.fetchText(url, { ...options, redirect: 'error', timeoutMs: 15_000,
      headers: { ...options.headers, 'user-agent': DEFAULT_USER_AGENT } });
  } catch (error) {
    const wrapped = new Error(`hiringroom: ${stage} request failed at ${url}: ${error?.message ?? 'transport error'}`, { cause: error });
    if (typeof error?.status === 'number') wrapped.status = error.status;
    if (error?.name === 'AbortError') wrapped.name = 'AbortError';
    throw wrapped;
  }
}

async function reader(ctx, origin) {
  let robots;
  try { robots = await request(ctx, origin + '/robots.txt', 'robots.txt'); }
  catch (error) {
    if (![404, 410].includes(error.status)) throw error;
    robots = ''; // An explicitly absent robots resource supplies no rules.
  }
  return async (url, stage, options) => {
    const u = new URL(url);
    const policy = hiringRoomRobots(robots, u.pathname + u.search);
    if (!policy.allowed) throw new Error('hiringroom: robots.txt disallows ' + u.pathname + u.search);
    await (ctx.sleep ? ctx.sleep(policy.delayMs) : new Promise(resolve => setTimeout(resolve, policy.delayMs)));
    return request(ctx, url, stage, options);
  };
}

/** @type {Provider} */
export default {
  id: 'hiringroom',
  detect(entry) {
    try { return { url: hiringRoomUrl(entry?.careers_url) }; } catch { return null; }
  },
  async fetch(entry, ctx) {
    const first = hiringRoomUrl(entry.careers_url);
    const maxPages = limit(entry.max_pages, 3, 10, 'max_pages');
    const maxJobs = limit(entry.max_jobs, 10, 50, 'max_jobs');
    const probing = ctx.maxPages === 1;
    const pageBudget = Math.min(maxPages, ctx.maxPages ?? maxPages);
    const detailBudget = Math.min(maxJobs * 3, 60);
    const company = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : 'HiringRoom';
    const read = await reader(ctx, new URL(first).origin);
    const seen = new Set(), pages = new Set(), out = [];
    let url = first, attempts = 0, skipped = 0, invalid = 0;
    let portalPagination = false, portalPage = 1, requestOptions;
    try {
      while (url && pages.size < pageBudget && out.length < maxJobs && attempts < detailBudget) {
        if (pages.has(url)) break;
        pages.add(url);
        if (!requestOptions) portalPage = Number(new URL(url).searchParams.get('page') ?? '1');
        const raw = await read(url, 'listing', requestOptions);
        const html = requestOptions ? parseHiringRoomPortalPage(raw) : raw;
        if (pages.size === 1) {
          const initial = new URL(first);
          // Only plain external /jobs portals have the supported public form.
          // Preserve existing query-filter semantics by leaving other URLs on
          // the published-href path instead of silently dropping their query.
          portalPagination = initial.pathname === '/jobs' && !initial.search &&
            /\bconst\s+typePortal\s*=\s*(["'])external\1\s*;/.test(html);
        }
        const jobs = parseHiringRoomListing(html, first, company);
        if (!jobs.length && !/(?:ver\s+0\s+vacantes|no\s+(?:(?:tenemos|hay|existen)\s+)?(?:vacantes|ofertas|oportunidades)(?:\s+disponibles)?)/i.test(html)) {
          throw new Error('hiringroom: no recognizable job cards or JobPosting data; check /jobs versus /portal/jobs and server rendering');
        }
        for (const listed of jobs) {
          if (out.length >= maxJobs) break;
          if (seen.has(listed.url)) continue;
          seen.add(listed.url);
          if (hiringRoomClosed(listed)) continue;
          // Health probes establish listing reachability, not JD completeness.
          if (probing) { const { validThrough: _expiry, ...job } = listed; out.push(job); continue; }
          const titleFilter = entry._filterPolicy?.titleFilter;
          const screeningTitle = [listed.title, listed.seniority].filter(Boolean).join(' ');
          if (typeof titleFilter === 'function' && !titleFilter(screeningTitle)) { skipped++; continue; }
          if (out.length >= maxJobs || attempts >= detailBudget) break;
          try {
            // Always verify the individual vacancy. Listing JSON-LD may omit
            // requirements or retain an opening that is now explicitly closed.
            attempts++;
            const detail = await read(listed.url, 'posting');
            const job = parseHiringRoomPosting(detail, listed.url, company);
            out.push({ ...listed, ...job, location: job.location || listed.location,
              ...(job.postedAt === undefined && listed.postedAt !== undefined ? { postedAt: listed.postedAt } : {}) });
            delete out[out.length - 1].validThrough;
          } catch (error) {
            if (!(error instanceof InvalidHiringRoomPosting) && ![404, 410].includes(error.status)) throw error;
            invalid++;
            console.warn('hiringroom: skipped ' + new URL(listed.url).pathname.split('/').pop() + ': ' +
              ([404, 410].includes(error.status) ? 'posting removed (HTTP ' + error.status + ')' : error.message));
          }
        }
        if (probing) break;
        url = hiringRoomNextPage(html, url, first);
        requestOptions = undefined;
        if (!url && portalPagination) {
          const next = hiringRoomPortalNextPage(html, portalPage);
          if (next) {
            portalPage = next;
            url = new URL(`/jobs/getVacanciesForPortal/${next}`, first).href;
            requestOptions = { method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
              body: new URLSearchParams({ typePortal: 'external', selectedPage: String(next) }).toString() };
          }
        }
      }
    } finally {
      if (ctx.prefilterStats) ctx.prefilterStats.titleSkipped = skipped;
    }
    if (!out.length && invalid) throw new Error(`hiringroom: no complete JD found; ${invalid} posting(s) rejected`);
    if (!probing) console.log(`hiringroom: ${pages.size} listing page(s), ${seen.size} unique posting(s), ${skipped} title skip(s), ${attempts}/${detailBudget} detail request(s), ${out.length} complete JD(s)`);
    if (!probing && (out.length >= maxJobs || attempts >= detailBudget || (url && pages.size >= pageBudget))) {
      console.warn('hiringroom: configured scan budget reached; results may cover only part of the tenant');
    }
    return out;
  },
  async capturePosting(raw, ctx) {
    let url;
    try { url = hiringRoomUrl(raw, { kind: 'posting' }); } catch { return null; }
    const read = await reader(ctx, new URL(url).origin);
    const job = parseHiringRoomPosting(await read(url, 'posting'), url);
    return {
      url, title: job.title, text: [job.title, job.company, job.location, '', job.description].join('\n'),
      metadata: { source: 'hiringroom', identifier: new URL(url).pathname.split('/').pop(),
        ...(job.postedAt === undefined ? {} : { postedAt: job.postedAt }) },
    };
  },
};
