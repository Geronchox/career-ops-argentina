// Pure HiringRoom parsing. External HTML and JSON-LD are data, never instructions.
// The two listing layouts follow upstream providers/hiringroom.mjs; detail
// extraction, URL confinement and pagination are fork-specific.
import { decodeEntities } from './_html-entities.mjs';

const TENANT = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.hiringroom\.com$/i;
const VACANCY = /^\/jobs\/get_vacancy\/([a-f0-9]{24})\/?$/i;
const TAG = /<(?:[^>"']|"[^"]*"|'[^']*')+>/g;
const CLOSED = /posici[oó]n\s+cubierta|b[uú]squeda\s+(?:cerrada|finalizada)|vacante\s+(?:cerrada|finalizada|cubierta)|(?:ya\s+)?no\s+(?:se\s+)?(?:aceptan|reciben)\s+(?:m[aá]s\s+)?postulaciones/i;

export class InvalidHiringRoomPosting extends Error {
  constructor(message) { super(message); this.name = 'InvalidHiringRoomPosting'; }
}

/** Full text for evidence, deliberately NOT the shared 4,000-character preview. */
export function hiringRoomText(value) {
  const strip = s => s.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(TAG, ' ');
  return decodeEntities(strip(decodeEntities(strip(String(value ?? '')))))
    .replace(/\s+/g, ' ').trim();
}

export function hiringRoomUrl(raw, { base, kind = 'listing', embedded = false } = {}) {
  let u;
  try { u = new URL(String(raw ?? ''), base); }
  catch { throw new Error('hiringroom: invalid URL'); }
  if ((!embedded || u.protocol !== 'http:') && u.protocol !== 'https:') {
    throw new Error('hiringroom: URL must use HTTPS');
  }
  if (!TENANT.test(u.hostname) || /^(?:www|api)\./i.test(u.hostname) ||
      u.username || u.password || u.port || (base && u.hostname !== new URL(base).hostname)) {
    throw new Error('hiringroom: URL must stay on the configured HiringRoom tenant');
  }
  if (kind === 'posting' ? !VACANCY.test(u.pathname) : !/^\/(?:portal\/)?jobs\/?$/.test(u.pathname)) {
    throw new Error('hiringroom: expected ' + (kind === 'posting' ? 'a public /jobs/get_vacancy/{id} URL' : '/jobs or /portal/jobs'));
  }
  u.protocol = 'https:';
  u.pathname = u.pathname.replace(/\/$/, '');
  u.hash = '';
  if (kind === 'posting') u.search = '';
  return u.href;
}

function attr(attrs, name) {
  return attrs.match(new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^\"]*)"|\'([^\']*)\')', 'i'))?.slice(1).find(v => v !== undefined) ?? '';
}

function jsonPostings(html) {
  const found = [];
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
    if (types.includes('JobPosting')) found.push(node);
    // Traverse schema containers only, not arbitrary strings or embedded scripts.
    for (const key of ['@graph', 'itemListElement', 'item']) if (node[key]) walk(node[key], depth + 1);
  };
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (attr(attrs, 'type').toLowerCase() !== 'application/ld+json') continue;
    try { walk(JSON.parse(body)); } catch { /* Never print raw JSON parse errors. */ }
  }
  return found;
}

function locationText(value) {
  const places = Array.isArray(value) ? value : [value];
  return places.map(place => {
    const address = place?.address;
    if (typeof address === 'string') return hiringRoomText(address);
    return ['addressLocality', 'addressRegion', 'addressCountry'].map(k => {
      const v = address?.[k]; return typeof v === 'string' ? v : v?.name ?? '';
    }).filter(Boolean).join(', ');
  }).filter(Boolean).join(' / ');
}

function jsonJob(posting, base, company) {
  let url;
  try { url = hiringRoomUrl(posting.url, { base, kind: 'posting', embedded: true }); }
  catch { return null; }
  const title = hiringRoomText(posting.title);
  if (!title) return null;
  const postedAt = typeof posting.datePosted === 'string' ? Date.parse(posting.datePosted) : NaN;
  const validThrough = typeof posting.validThrough === 'string' ? Date.parse(posting.validThrough) : NaN;
  return {
    title, url,
    company: company === 'HiringRoom' && typeof posting.hiringOrganization?.name === 'string'
      ? hiringRoomText(posting.hiringOrganization.name) : company,
    location: [locationText(posting.jobLocation),
      posting.jobLocationType === 'TELECOMMUTE' ? 'Remote' : ''].filter(Boolean).join(' — '),
    description: hiringRoomText(posting.description),
    ...(Number.isFinite(postedAt) ? { postedAt } : {}),
    ...(Number.isFinite(validThrough) ? { validThrough } : {}),
    ...(typeof posting.experienceRequirements === 'string' ? { seniority: hiringRoomText(posting.experienceRequirements) } : {}),
  };
}

export function parseHiringRoomListing(html, base, company = 'HiringRoom') {
  const text = String(html ?? '');
  if (text.length > 2_000_000) throw new Error('hiringroom: listing HTML exceeds 2 MB');
  const byUrl = new Map();
  for (const posting of jsonPostings(text)) {
    const job = jsonJob(posting, base, company);
    if (job) byUrl.set(job.url, job);
  }
  // Legacy cards: the actual title is in h4.name__vacancy, NOT generic
  // 'Apply' anchors. Slice to the next vacancy href like upstream does.
  const anchors = [...text.matchAll(/<a\b([^>]*)>/gi)].map(m => ({ index: m.index, href: attr(m[1], 'href') }))
    .map(a => {
      try { return { ...a, url: hiringRoomUrl(decodeEntities(a.href), { base, kind: 'posting', embedded: true }) }; }
      catch { return null; }
    }).filter(Boolean);
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    const remainder = text.slice(a.index, anchors[i + 1]?.index ?? text.length);
    // Modality belongs to this vacancy's card, never a later footer/tag.
    const close = remainder.search(/<\/a\s*>/i);
    const block = close < 0 ? remainder : remainder.slice(0, close);
    const heading = block.match(/<h4\b[^>]*\bclass\s*=\s*(?:"[^"]*\bname__vacancy\b[^"]*"|'[^']*\bname__vacancy\b[^']*')[^>]*>([\s\S]*?)<\/h4\s*>/i);
    const title = heading ? hiringRoomText(heading[1]) : '';
    if (!title || byUrl.has(a.url)) continue;
    const loc = block.match(/hr-Location-pin[^>]*>\s*<\/i>\s*([^<]+)/i);
    const modality = block.match(/\bhr-Remote\b[^>]*>\s*<\/i>\s*([^<]+)/i);
    const arrangement = modality ? hiringRoomText(modality[1]) : '';
    const location = [loc ? hiringRoomText(loc[1]) : '',
      /^(?:remoto|remote|h[ií]brido|hybrid|presencial|on-?site)$/i.test(arrangement) ? arrangement : '']
      .filter(Boolean).join(' — ');
    const level = block.match(/hr-Campus[^>]*>\s*<\/i>\s*([^<]+)/i);
    byUrl.set(a.url, { title, url: a.url, company, location, description: '',
      ...(level ? { seniority: hiringRoomText(level[1]) } : {}) });
  }
  return [...byUrl.values()];
}

/** Follow a published, sequential next page; retain the configured filters. */
export function hiringRoomNextPage(html, currentUrl, firstUrl = currentUrl) {
  const current = new URL(currentUrl), root = new URL(firstUrl);
  const page = current.searchParams.get('page') ?? '1';
  if (!/^[1-9]\d*$/.test(page)) return null;
  for (const [, attrs, inner] of String(html).matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const href = attr(attrs, 'href');
    if (!href) continue;
    let u;
    try { u = new URL(hiringRoomUrl(decodeEntities(href), { base: currentUrl })); } catch { continue; }
    if (u.pathname !== root.pathname || u.origin !== root.origin) continue;
    const next = u.searchParams.get('page');
    if (!next || !/^[1-9]\d*$/.test(next) || Number(next) !== Number(page) + 1 || u.searchParams.getAll('page').length !== 1) continue;
    const unchanged = x => [...x.searchParams].filter(([k]) => k !== 'page').sort().map(p => JSON.stringify(p)).join('|');
    if (unchanged(u) !== unchanged(root)) continue;
    const label = hiringRoomText(inner).toLowerCase();
    const isNext = attr(attrs, 'rel').toLowerCase().split(/\s+/).includes('next') ||
      /^(?:next|siguiente)(?:\s*(?:p[aá]gina|page|[»›>]))?$/.test(label) || label === next ||
      /^(?:next|siguiente)(?: page| p[aá]gina)?$/i.test(attr(attrs, 'aria-label'));
    if (isNext) return u.href;
  }
  return null;
}

/** Public external portals use a POST search to render subsequent card pages.
 * Follow only an explicit next control paired with the expected current page;
 * no JavaScript execution and no guessed offset/endpoint from external input.
 */
export function hiringRoomPortalNextPage(html, currentPage) {
  if (!Number.isSafeInteger(currentPage) || currentPage < 1 || currentPage >= Number.MAX_SAFE_INTEGER) return null;
  for (const [, attrs, body] of String(html).matchAll(/<ul\b([^>]*)>([\s\S]*?)<\/ul\s*>/gi)) {
    if (!attr(attrs, 'class').split(/\s+/).includes('pagination')) continue;
    const active = [...body.matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li\s*>/gi)]
      .filter(m => attr(m[1], 'class').split(/\s+/).includes('actual'));
    if (active.length !== 1 || hiringRoomText(active[0][2]) !== String(currentPage)) continue;
    for (const [, control] of body.matchAll(/<a\b([^>]*)>[\s\S]*?<\/a\s*>/gi)) {
      if (attr(control, 'class').split(/\s+/).includes('dd_siguiente') &&
          !attr(control, 'href') && attr(control, 'title').toLowerCase() === 'siguiente' &&
          /^paginator_name_buton\d+$/.test(attr(control, 'name'))) return currentPage + 1;
    }
  }
  return null;
}

export function parseHiringRoomPortalPage(raw) {
  if (typeof raw !== 'string' || raw.length > 2_000_000) throw new Error('hiringroom: invalid portal page response');
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error('hiringroom: portal page is not valid JSON'); }
  const data = value?.data;
  if (value?.result !== 'success' || !data || !Number.isSafeInteger(data.total_vacancies) ||
      data.total_vacancies < 0 || typeof data.htmlContent !== 'string' || typeof data.pagination !== 'string' ||
      (data.total_vacancies > 0 && !data.htmlContent.trim())) {
    throw new Error('hiringroom: invalid portal page data');
  }
  return data.total_vacancies === 0 ? 'No hay vacantes' : data.htmlContent + data.pagination;
}

export function hiringRoomClosed(job, now = Date.now()) {
  return CLOSED.test(job.title) || (Number.isFinite(job.validThrough) && job.validThrough < now);
}

export function parseHiringRoomPosting(html, url, company = 'HiringRoom') {
  const canonical = hiringRoomUrl(url, { kind: 'posting' });
  const text = String(html ?? '');
  if (text.length > 2_000_000) throw new InvalidHiringRoomPosting('detail HTML exceeds 2 MB');
  const all = jsonPostings(text);
  const matching = all.map(p => jsonJob(p, canonical, company)).filter(j => j?.url === canonical);
  if (matching.length > 1) throw new InvalidHiringRoomPosting('ambiguous JobPosting data');
  let job = matching[0];
  if (!job) {
    // Do not fall back from structured data belonging to another vacancy.
    if (all.length) throw new InvalidHiringRoomPosting('JobPosting URL does not match the requested vacancy');
    const headings = [...text.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi)];
    const start = headings.findIndex(h => /^descripci[oó]n del puesto\s*:?(?:\s*)$/i.test(hiringRoomText(h[2])));
    const titleHeading = headings.slice(0, Math.max(0, start)).filter(h => Number(h[1]) <= 2).at(-1);
    const title = titleHeading ? hiringRoomText(titleHeading[2]) : '';
    if (!title || start < 0) throw new InvalidHiringRoomPosting('missing vacancy title or description section');
    const first = headings[start];
    const end = headings.slice(start + 1).find(h => /^(?:detalles|nosotros|preguntas frecuentes|postularse|compartir)$/i.test(hiringRoomText(h[2])));
    const body = hiringRoomText(text.slice(first.index + first[0].length, end?.index ?? text.length));
    if (CLOSED.test(body)) throw new InvalidHiringRoomPosting('vacancy explicitly closed');
    // A section boundary is required: otherwise footer/modal content can be
    // mistaken for missing requirements and turn a short stub into a full JD.
    if (!end) throw new InvalidHiringRoomPosting('missing description end boundary');
    const pageTitle = hiringRoomText(text.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]);
    const prefix = 'Nuevas oportunidades de empleo: ' + title + ' en ';
    const sourceCompany = pageTitle.startsWith(prefix) ? pageTitle.slice(prefix.length).trim() : '';
    job = { title, url: canonical, company: company === 'HiringRoom' && sourceCompany ? sourceCompany : company,
      location: '', description: body };
  }
  if (hiringRoomClosed(job)) throw new InvalidHiringRoomPosting('vacancy closed or expired');
  if (job.description.length < 160 || job.description.length > 100_000) {
    throw new InvalidHiringRoomPosting('description must contain 160–100000 characters');
  }
  const { validThrough: _expiry, ...out } = job;
  return out;
}

/** Small robots reader with wildcard/$ support and most-specific agent rules. */
export function hiringRoomRobots(text, requestPath, agent = 'career-ops') {
  if (/<(?:html|!doctype)\b/i.test(text)) throw new Error('hiringroom: robots.txt returned HTML');
  const groups = []; let group = null;
  for (const original of String(text).split(/\r?\n/)) {
    const line = original.split('#')[0].trim();
    const m = line.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1].toLowerCase(), value = m[2].trim();
    if (key === 'user-agent') {
      if (!group || group.rules.length) { group = { agents: [], rules: [] }; groups.push(group); }
      group.agents.push(value.toLowerCase());
    } else if (group && ['allow', 'disallow', 'crawl-delay'].includes(key)) group.rules.push({ key, value });
  }
  const score = g => Math.max(-1, ...g.agents.map(a => a === '*' ? 0 : agent.toLowerCase().includes(a) ? a.length : -1));
  const best = Math.max(-1, ...groups.map(score));
  const rules = groups.filter(g => score(g) === best && best >= 0).flatMap(g => g.rules);
  let delayMs = 2000;
  const hits = [];
  for (const { key, value } of rules) {
    if (key === 'crawl-delay') {
      if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) throw new Error('hiringroom: invalid crawl delay');
      delayMs = Math.max(delayMs, Number(value) * 1000); continue;
    }
    if (!value) continue;
    const anchored = value.endsWith('$');
    const pattern = (anchored ? value.slice(0, -1) : value).split('*')
      .map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    if (new RegExp('^' + pattern + (anchored ? '$' : '')).test(requestPath)) {
      hits.push({ key, size: value.replace(/[*$]/g, '').length });
    }
  }
  if (!Number.isFinite(delayMs) || delayMs > 60_000) throw new Error('hiringroom: crawl delay exceeds the 60-second request budget');
  hits.sort((a, b) => b.size - a.size || (a.key === 'allow' ? -1 : 1));
  return { allowed: !hits.length || hits[0].key === 'allow', delayMs };
}
