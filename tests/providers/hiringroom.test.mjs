import test from 'node:test';
import assert from 'node:assert/strict';
import provider from '../../providers/hiringroom.mjs';
import {
  hiringRoomUrl, hiringRoomText, parseHiringRoomListing, parseHiringRoomPosting,
  hiringRoomNextPage, hiringRoomRobots, hiringRoomClosed,
  hiringRoomPortalNextPage, parseHiringRoomPortalPage,
} from '../../providers/_hiringroom.mjs';
import { loadProviders, resolveProvider, resolvePostingCapture } from '../../providers/_registry.mjs';
import { buildTitleFilter } from '../../title-keywords.mjs';
import { buildLocationFilter } from '../../scan.mjs';
import { ORIGIN, A, B, C, BODY, postingUrl, card, structured, detail } from '../fixtures/hiringroom-pages.mjs';
import { fileURLToPath } from 'node:url';

function context(pages = {}, fail = {}) {
  const calls = [], sleeps = [];
  return {
    calls, sleeps, prefilterStats: { titleSkipped: 0 },
    sleep: async ms => { sleeps.push(ms); },
    fetchText: async (url, opts) => {
      calls.push({ url, opts });
      if (Object.hasOwn(fail, url)) throw fail[url];
      if (Object.hasOwn(pages, url)) return pages[url];
      if (url === ORIGIN + '/robots.txt') return 'User-agent: *\nAllow: /';
      if (url === ORIGIN + '/jobs') return card();
      if (url === postingUrl(A)) return detail();
      throw new Error('Unexpected fixture URL ' + url);
    },
  };
}
const entry = fields => ({ name: 'Example', careers_url: ORIGIN + '/jobs', ...fields });

test('detects HTTPS tenant listings; rejects foreign, private, credential and malformed URLs without I/O', async () => {
  for (const url of [ORIGIN + '/jobs', ORIGIN + '/portal/jobs']) assert.ok(provider.detect({ careers_url: url }));
  for (const url of ['http://example.hiringroom.com/jobs', 'https://hiringroom.com/jobs',
    'https://api.hiringroom.com/jobs', 'https://example.hiringroom.com.evil.test/jobs',
    'https://example.hiringroom.com:8443/jobs', 'https://user:pass@example.hiringroom.com/jobs',
    ORIGIN + '/internal_jobs', postingUrl(A), 'bad']) {
    assert.equal(provider.detect({ careers_url: url }), null, url);
  }
  const ctx = context();
  await assert.rejects(provider.fetch(entry({ careers_url: 'https://evil.test/jobs' }), ctx), /tenant/);
  assert.equal(ctx.calls.length, 0);
});

test('canonicalizes public posting IDs and tracking without crossing tenants', () => {
  assert.equal(hiringRoomUrl(postingUrl(A) + '/?source=linkedin#x', { kind: 'posting' }), postingUrl(A));
  assert.equal(hiringRoomUrl(postingUrl(A).replace('https:', 'http:'), { base: ORIGIN, embedded: true, kind: 'posting' }), postingUrl(A));
  assert.throws(() => hiringRoomUrl('https://other.hiringroom.com/jobs/get_vacancy/' + A, { base: ORIGIN, kind: 'posting' }), /tenant/);
  assert.throws(() => hiringRoomUrl(ORIGIN + '/jobs/get_vacancy/123/candidates/new', { kind: 'posting' }), /public/);
});

test('parses legacy cards, entities, locations, duplicates and excludes application links', () => {
  const html = card(A, 'Desarrollador &amp; QA') + card(A) + `<a href='/jobs/get_vacancy/${B}/candidates/new'>Apply</a>`;
  const jobs = parseHiringRoomListing(html, ORIGIN + '/jobs', 'Agency');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].title, 'Desarrollador & QA');
  assert.equal(jobs[0].company, 'Agency');
  assert.equal(jobs[0].location, 'Córdoba, Argentina');
});

test('reads ItemList, @graph, type arrays and HTTPS-normalized JobPosting URLs', () => {
  const item = JSON.parse(structured().match(/>(.*)</s)[1]);
  item.url = item.url.replace('https:', 'http:'); item['@type'] = ['Thing', 'JobPosting'];
  const html = "<script type='application/ld+json'>" + JSON.stringify({ '@graph': [{ itemListElement: [{ item }] }] }) + '</script>';
  const jobs = parseHiringRoomListing(html, ORIGIN + '/portal/jobs', 'Agency');
  assert.equal(jobs.length, 1); assert.equal(jobs[0].url, postingUrl(A));
  assert.equal(jobs[0].description, BODY);
  assert.equal(jobs[0].postedAt, Date.parse('2026-10-01'));
});

test('preserves explicit remote card modality alongside the office city through full-JD fetch', async () => {
  const remoteCard = card().replace('Córdoba, Argentina', 'Capital Federal, Argentina')
    .replace('</div></a>', '<span><i class="hrc-black hr-Remote mr-1"></i> Remoto</span></div></a>');
  const jobs = await provider.fetch(entry(), context({ [ORIGIN + '/jobs']: remoteCard }));
  assert.equal(jobs[0].location, 'Capital Federal, Argentina — Remoto');
  const accepts = buildLocationFilter({ allow: ['Remote', 'Remoto', 'Córdoba', 'Cordoba'] });
  assert.equal(accepts(jobs[0].location, jobs[0].url, jobs[0].title), true);
  const onsite = card().replace('Córdoba, Argentina', 'Capital Federal, Argentina');
  assert.equal(accepts(parseHiringRoomListing(onsite, ORIGIN + '/jobs')[0].location), false);
});

test('card modality comes only from its own tag, never JD prose or another card/footer', () => {
  const onsite = card().replace('Córdoba, Argentina', 'Capital Federal, Argentina');
  const remoteTag = '<span><i class="hr-Remote"></i> Remoto</span>';
  assert.equal(parseHiringRoomListing(onsite + remoteTag, ORIGIN + '/jobs')[0].location, 'Capital Federal, Argentina');
  assert.equal(parseHiringRoomPosting(detail(), postingUrl(A)).location, '', 'remote benefit prose is not a modality tag');
  const hybrid = onsite.replace('</div></a>', '<span><i class="hr-Remote"></i> Híbrido</span></div></a>');
  const job = parseHiringRoomListing(hybrid, ORIGIN + '/jobs')[0];
  assert.equal(job.location, 'Capital Federal, Argentina — Híbrido');
  assert.equal(buildLocationFilter({ allow: ['Remoto', 'Córdoba'] })(job.location), false);
});

test('structured TELECOMMUTE preserves the city and supplies a remote location signal', () => {
  const html = structured(A, { jobLocationType: 'TELECOMMUTE',
    jobLocation: { address: { addressLocality: 'Capital Federal', addressCountry: 'Argentina' } } });
  for (const job of [parseHiringRoomListing(html, ORIGIN + '/jobs')[0], parseHiringRoomPosting(html, postingUrl(A))]) {
    assert.equal(job.location, 'Capital Federal, Argentina — Remote');
    assert.equal(buildLocationFilter({ allow: ['Remote', 'Córdoba'] })(job.location), true);
  }
});

test('malformed JSON-LD does not leak payload or prevent valid legacy cards', () => {
  const html = '<script type="application/ld+json">{"PRIVATE_INVALID_SOURCE"</script>' + card();
  assert.equal(parseHiringRoomListing(html, ORIGIN + '/jobs').length, 1);
});

test('foreign structured URLs and cards never enter the tenant results', () => {
  const html = structured(A, { url: 'https://other.hiringroom.com/jobs/get_vacancy/' + A }) +
    card().replace("href='/jobs", "href='https://evil.test/jobs");
  assert.deepEqual(parseHiringRoomListing(html, ORIGIN + '/jobs'), []);
});

test('HTML detail includes requirements and benefits, excludes footer and preserves long evidence', () => {
  const job = parseHiringRoomPosting(detail(), postingUrl(A), 'Agency');
  assert.equal(job.title, 'Desarrollador Junior');
  assert.match(job.description, /Requisitos.*programación.*Beneficios.*Capacitación/);
  assert.doesNotMatch(job.description, /FOOTER|Datos adicionales/);
  const long = parseHiringRoomPosting(detail('Developer', BODY.repeat(25)), postingUrl(A));
  assert.ok(long.description.length > 4000);
});

test('HTML h1 and h2 titles work; missing title/section/boundary and short descriptions fail', () => {
  assert.equal(parseHiringRoomPosting(detail().replace('<h2>', '<h1>').replace('</h2>', '</h1>'), postingUrl(A)).title, 'Desarrollador Junior');
  for (const html of [detail().replace(/<h2>.*?<\/h2>/, ''), '<h2>Developer</h2><p>' + BODY + '</p>',
    '<h2>Developer</h2><h6>Descripción del puesto</h6>' + BODY, detail('Developer', 'short')
      .replace('Conocimientos de programación.', '').replace('Capacitación.', '')]) {
    assert.throws(() => parseHiringRoomPosting(html, postingUrl(A)), /missing|160/);
  }
});

test('structured detail validates exact URL, ambiguity, expiry and complete description', () => {
  assert.equal(parseHiringRoomPosting(structured(), postingUrl(A)).description, BODY);
  assert.throws(() => parseHiringRoomPosting(structured(B), postingUrl(A)), /does not match/);
  assert.throws(() => parseHiringRoomPosting(structured() + structured(), postingUrl(A)), /ambiguous/);
  assert.throws(() => parseHiringRoomPosting(structured(A, { validThrough: '2020-01-01' }), postingUrl(A)), /expired/);
  assert.throws(() => parseHiringRoomPosting(structured(A, { description: 'short' }), postingUrl(A)), /160/);
});

test('covered titles and explicit closed detail cannot be emitted as full JDs', () => {
  assert.equal(hiringRoomClosed({ title: 'Developer — POSICIÓN CUBIERTA' }), true);
  assert.throws(() => parseHiringRoomPosting(detail('POSICIÓN CUBIERTA'), postingUrl(A)), /closed/);
  assert.throws(() => parseHiringRoomPosting(detail('Developer', 'La búsqueda finalizada. ' + BODY), postingUrl(A)), /closed/);
});

test('strips scripts, style and encoded HTML while preserving Spanish entities', () => {
  assert.equal(hiringRoomText('<script>SECRET</script><style>CSS</style><p>Programaci&oacute;n &amp; SQL</p>'), 'Programación & SQL');
  assert.equal(hiringRoomText('&lt;p&gt;React&lt;/p&gt;'), 'React');
});

test('capture derives a source-backed company without replacing configured agency labels', () => {
  const html = '<title>Nuevas oportunidades de empleo: Desarrollador Junior en Example Company</title>' + detail();
  assert.equal(parseHiringRoomPosting(html, postingUrl(A)).company, 'Example Company');
  assert.equal(parseHiringRoomPosting(html, postingUrl(A), 'Agency').company, 'Agency');
  assert.equal(parseHiringRoomPosting(structured(A, { hiringOrganization: { name: 'Original Employer' } }), postingUrl(A)).company, 'Original Employer');
});

test('pagination follows only published sequential links with the same tenant/path/filters', () => {
  const current = ORIGIN + '/jobs?area=it';
  assert.equal(hiringRoomNextPage('<a href="?area=it&amp;page=2">2</a>', current), ORIGIN + '/jobs?area=it&page=2');
  assert.equal(hiringRoomNextPage('<a rel="next" href="?page=2">more</a>', ORIGIN + '/jobs'), ORIGIN + '/jobs?page=2');
  for (const href of ['https://other.hiringroom.com/jobs?area=it&page=2', '/portal/jobs?area=it&page=2',
    '?area=it&page=9', '?area=it&page=1', '?page=2', '?area=it&page=2&page=3', 'http://example.hiringroom.com/jobs?area=it&page=2']) {
    assert.equal(hiringRoomNextPage(`<a rel='next' href='${href}'>Siguiente</a>`, current), null, href);
  }
  assert.equal(hiringRoomNextPage('<button onclick="next()">2</button>', current), null);
});

const portalPager = (page, next = true) => `<div id="paginacion"><ul class="pagination m-0"><li class="actual"><a>${page}</a></li>${next ? `<li><a class="transition dd_siguiente" title="Siguiente" name="paginator_name_buton${page * 20}">next</a></li>` : ''}</ul></div>`;
const portalResponse = (page, html = card(), next = false) => JSON.stringify({ result: 'success', data: { total_vacancies: 42, htmlContent: html, pagination: portalPager(page, next) } });
const externalPortal = '<script>const typePortal = "external";</script>';

test('external portal pagination requires a matching current page and explicit public next control', () => {
  assert.equal(hiringRoomPortalNextPage(portalPager(1), 1), 2);
  assert.equal(hiringRoomPortalNextPage(portalPager(2), 2), 3);
  assert.equal(hiringRoomPortalNextPage(portalPager(10), 10), 11);
  for (const html of [portalPager(1, false), portalPager(2),
    portalPager(1).replace('pagination m-0', 'footer'),
    portalPager(1).replace('title="Siguiente"', 'title="Anterior"'),
    portalPager(1).replace('name="paginator_name_buton20"', 'name="bad"'),
    portalPager(1).replace('class="transition dd_siguiente"', 'href="https://evil.test/" class="dd_siguiente"'),
  ]) assert.equal(hiringRoomPortalNextPage(html, 1), null);
  assert.equal(hiringRoomPortalNextPage(portalPager(1), NaN), null);
  assert.equal(hiringRoomPortalNextPage(portalPager(1), 0), null);
});

test('public portal responses must contain complete recognized card and pagination fields', () => {
  assert.match(parseHiringRoomPortalPage(portalResponse(2)), /name__vacancy/);
  assert.equal(parseHiringRoomPortalPage(JSON.stringify({ result: 'success', data: { total_vacancies: 0, htmlContent: '', pagination: '' } })), 'No hay vacantes');
  for (const raw of ['<html>login</html>', 'null', '{}', JSON.stringify({ result: 'failed' }),
    portalResponse(2).replace('"total_vacancies":42', '"total_vacancies":"42"'),
    JSON.stringify({ result: 'success', data: { total_vacancies: 1, htmlContent: '', pagination: '' } }),
  ]) assert.throws(() => parseHiringRoomPortalPage(raw), /portal page/);
});

test('external portal walks published POST pages after title skips and verifies each individual JD', async () => {
  const ctx = context({
    [ORIGIN + '/jobs']: externalPortal + card(B, 'Senior Manager') + portalPager(1),
    [ORIGIN + '/jobs/getVacanciesForPortal/2']: portalResponse(2, card(A), true),
    [ORIGIN + '/jobs/getVacanciesForPortal/3']: portalResponse(3, card(C, 'Junior QA'), false),
    [postingUrl(C)]: detail('Junior QA'),
  });
  const result = await provider.fetch(entry({ max_pages: 3, _filterPolicy: { titleFilter: title => !title.includes('Senior') } }), ctx);
  assert.equal(result.length, 2);
  assert.equal(ctx.prefilterStats.titleSkipped, 1);
  const pages = ctx.calls.filter(c => c.url.includes('/getVacanciesForPortal/'));
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map(c => c.opts.body), ['typePortal=external&selectedPage=2', 'typePortal=external&selectedPage=3']);
  assert.ok(pages.every(c => c.opts.method === 'POST' && c.opts.redirect === 'error'));
  assert.ok(pages.every(c => /application\/x-www-form-urlencoded/.test(c.opts.headers['content-type'])));
  assert.ok(ctx.calls.some(c => c.url === postingUrl(A)));
  assert.ok(ctx.calls.some(c => c.url === postingUrl(C)));
  assert.ok(ctx.sleeps.every(ms => ms >= 2000));
});

test('external portal POST pagination respects page, detail and health-probe budgets', async () => {
  for (const options of [{ max_pages: 2 }, { max_jobs: 1 }, { probe: true }]) {
    const ctx = context({
      [ORIGIN + '/jobs']: externalPortal + card(A) + portalPager(1),
      [ORIGIN + '/jobs/getVacanciesForPortal/2']: portalResponse(2, card(B), true),
      [postingUrl(B)]: detail(),
    });
    if (options.probe) ctx.maxPages = 1;
    const result = await provider.fetch(entry(options), ctx);
    assert.ok(result.length >= 1);
    assert.equal(ctx.calls.some(c => c.url.endsWith('/getVacanciesForPortal/3')), false);
    if (options.max_jobs || options.probe) assert.equal(ctx.calls.some(c => c.url.endsWith('/getVacanciesForPortal/2')), false);
    if (options.probe) assert.equal(ctx.calls.some(c => c.url === postingUrl(A)), false);
  }
});

test('external POST page errors and robots denial remain source errors', async () => {
  for (const response of ['<html>challenge</html>', '{"result":"failed"}']) {
    const ctx = context({ [ORIGIN + '/jobs']: externalPortal + card(A) + portalPager(1), [ORIGIN + '/jobs/getVacanciesForPortal/2']: response });
    await assert.rejects(provider.fetch(entry(), ctx), /portal page/);
  }
  const ctx = context({
    [ORIGIN + '/robots.txt']: 'User-agent: *\nDisallow: /jobs/getVacanciesForPortal/',
    [ORIGIN + '/jobs']: externalPortal + card(A) + portalPager(1),
  });
  await assert.rejects(provider.fetch(entry(), ctx), /robots.txt disallows/);
  assert.equal(ctx.calls.some(c => c.url.includes('/getVacanciesForPortal/')), false);
});

test('external pagination never silently drops configured query filters or follows microsites', async () => {
  for (const careers_url of [ORIGIN + '/jobs?area=it', ORIGIN + '/portal/jobs']) {
    const ctx = context({ [careers_url]: externalPortal + card(A) + portalPager(1) });
    assert.equal((await provider.fetch(entry({ careers_url }), ctx)).length, 1);
    assert.equal(ctx.calls.some(c => c.url.includes('/getVacanciesForPortal/')), false);
  }
});

test('robots handles wildcard/end rules, allow ties, agent precedence and delays', () => {
  const robots = 'User-agent: *\nDisallow: /jobs/*?page=2$\nAllow: /jobs/public\nCrawl-delay: 3';
  assert.equal(hiringRoomRobots(robots, '/jobs/list?page=2').allowed, false);
  assert.equal(hiringRoomRobots(robots, '/jobs/list?page=20').allowed, true);
  assert.equal(hiringRoomRobots(robots, '/jobs').delayMs, 3000);
  assert.equal(hiringRoomRobots('User-agent: *\nDisallow: /\nAllow: /jobs', '/jobs').allowed, true);
  assert.equal(hiringRoomRobots('User-agent: *\nDisallow: /\nUser-agent: career-ops\nAllow: /', '/jobs').allowed, true);
  assert.equal(hiringRoomRobots('', '/jobs').allowed, true);
  assert.throws(() => hiringRoomRobots('<html>Challenge</html>', '/jobs'), /HTML/);
  assert.throws(() => hiringRoomRobots('User-agent: *\nCrawl-delay: invalid', '/jobs'), /invalid/);
  assert.throws(() => hiringRoomRobots('User-agent: *\nCrawl-delay: 1000', '/jobs'), /budget/);
});

test('scanner fetch returns full normalized JD using bounded, paced, HTTPS-only requests', async () => {
  const ctx = context(); const jobs = await provider.fetch(entry(), ctx);
  assert.equal(jobs.length, 1); assert.ok(jobs[0].description.length > 160);
  assert.equal(jobs[0].company, 'Example'); assert.equal(jobs[0].location, 'Córdoba, Argentina');
  assert.deepEqual(ctx.calls.map(c => c.url), [ORIGIN + '/robots.txt', ORIGIN + '/jobs', postingUrl(A)]);
  assert.ok(ctx.calls.every(c => c.opts.redirect === 'error' && c.opts.timeoutMs === 15000));
  assert.deepEqual(ctx.sleeps, [2000, 2000]);
});

test('fetch verifies detail even when listing JSON-LD has a description', async () => {
  const ctx = context({ [ORIGIN + '/jobs']: structured(), [postingUrl(A)]: detail('Updated title') });
  const jobs = await provider.fetch(entry(), ctx);
  assert.equal(jobs[0].title, 'Updated title');
  assert.ok(ctx.calls.some(c => c.url === postingUrl(A)));
});

test('effective title predicate prunes before detail and continues to the next page', async () => {
  const ctx = context({
    [ORIGIN + '/jobs']: card(B, 'Senior Manager') + '<a href="?page=2">2</a>',
    [ORIGIN + '/jobs?page=2']: card(),
  });
  const jobs = await provider.fetch(entry({ _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['Desarrollador'], negative: ['Senior'] }) } }), ctx);
  assert.equal(jobs.length, 1); assert.equal(ctx.prefilterStats.titleSkipped, 1);
  assert.ok(!ctx.calls.some(c => c.url === postingUrl(B)));
});

test('legacy seniority feeds the same title-plus-seniority predicate used by the scanner', async () => {
  const html = card(A).replace('</div></a>', '<i class="hr-Campus mr-1"></i>Semi Senior</div></a>');
  assert.equal(parseHiringRoomListing(html, ORIGIN + '/jobs')[0].seniority, 'Semi Senior');
  const ctx = context({ [ORIGIN + '/jobs']: html });
  const jobs = await provider.fetch(entry({ _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['Desarrollador'], negative: ['Senior'] }) } }), ctx);
  assert.deepEqual(jobs, []); assert.equal(ctx.calls.length, 2); assert.equal(ctx.prefilterStats.titleSkipped, 1);
});

test('deduplicates posting IDs across bounded pages and avoids repeated detail I/O', async () => {
  const ctx = context({ [ORIGIN + '/jobs']: card() + '<a href="?page=2">2</a>',
    [ORIGIN + '/jobs?page=2']: card() + card(B), [postingUrl(B)]: structured(B) });
  assert.equal((await provider.fetch(entry(), ctx)).length, 2);
  assert.equal(ctx.calls.filter(c => c.url === postingUrl(A)).length, 1);
});

test('max_pages and max_jobs limit work; invalid configuration fails before network', async () => {
  let ctx = context({ [ORIGIN + '/jobs']: card() + '<a href="?page=2">2</a>' });
  assert.equal((await provider.fetch(entry({ max_pages: 1 }), ctx)).length, 1);
  assert.ok(!ctx.calls.some(c => c.url.includes('page=2')));
  ctx = context({ [ORIGIN + '/jobs']: card() + card(B) });
  assert.equal((await provider.fetch(entry({ max_jobs: 1 }), ctx)).length, 1);
  assert.ok(!ctx.calls.some(c => c.url === postingUrl(B)));
  for (const config of [{ max_jobs: 0 }, { max_jobs: 51 }, { max_pages: 11 }, { max_pages: '2' }]) {
    ctx = context(); await assert.rejects(provider.fetch(entry(config), ctx), /integer/); assert.equal(ctx.calls.length, 0);
  }
});

test('detail budget stops an all-invalid batch and does not fetch more pages', async () => {
  const ctx = context({ [ORIGIN + '/jobs']: card(A) + card(B) + card(C) + '<a href="?page=2">2</a>',
    [postingUrl(A)]: 'bad', [postingUrl(B)]: 'bad', [postingUrl(C)]: 'bad' });
  await assert.rejects(provider.fetch(entry({ max_jobs: 1 }), ctx), /3 posting/);
  assert.equal(ctx.calls.filter(c => c.url.includes('get_vacancy')).length, 3);
  assert.ok(!ctx.calls.some(c => c.url.includes('page=2')));
});

test('health probe reads one listing and no individual posting', async () => {
  const ctx = context({ [ORIGIN + '/jobs']: card() + card(B) + '<a href="?page=2">2</a>' }); ctx.maxPages = 1;
  assert.equal((await provider.fetch(entry(), ctx)).length, 2);
  assert.equal(ctx.calls.length, 2); assert.ok(!ctx.calls.some(c => c.url.includes('get_vacancy')));
});

test('malformed posting content is isolated; transport failures abort the whole source', async () => {
  let ctx = context({ [ORIGIN + '/jobs']: card(A) + card(B), [postingUrl(A)]: 'bad', [postingUrl(B)]: structured(B) });
  assert.equal((await provider.fetch(entry(), ctx)).length, 1);
  for (const status of [403, 429, 500]) {
    const error = Object.assign(new Error('HTTP ' + status), { status });
    ctx = context({ [ORIGIN + '/jobs']: card(A) + card(B) }, { [postingUrl(B)]: error });
    await assert.rejects(provider.fetch(entry(), ctx), e => e.status === status && /posting/.test(e.message));
    assert.equal(ctx.calls.filter(c => c.url === postingUrl(B)).length, 1);
  }
});

test('robots denial prevents the forbidden request, including pagination query strings', async () => {
  let ctx = context({ [ORIGIN + '/robots.txt']: 'User-agent: *\nDisallow: /jobs' });
  await assert.rejects(provider.fetch(entry(), ctx), /disallows/); assert.equal(ctx.calls.length, 1);
  ctx = context({ [ORIGIN + '/robots.txt']: 'User-agent: *\nDisallow: /jobs?page=2$',
    [ORIGIN + '/jobs']: card() + '<a href="?page=2">2</a>' });
  await assert.rejects(provider.fetch(entry(), ctx), /disallows/);
  assert.ok(!ctx.calls.some(c => c.url.includes('page=2')));
});

test('removed detail 404/410 is isolated without hiding a source-level 403', async () => {
  for (const status of [404, 410]) {
    const ctx = context({ [ORIGIN + '/jobs']: card(A) + card(B), [postingUrl(B)]: structured(B) },
      { [postingUrl(A)]: Object.assign(new Error('gone'), { status }) });
    const jobs = await provider.fetch(entry(), ctx);
    assert.equal(jobs.length, 1); assert.equal(jobs[0].url, postingUrl(B));
  }
});

test('absent robots is distinguished from denied/error responses', async () => {
  for (const status of [404, 410]) {
    const ctx = context({}, { [ORIGIN + '/robots.txt']: Object.assign(new Error('missing'), { status }) });
    assert.equal((await provider.fetch(entry(), ctx)).length, 1);
  }
  const ctx = context({}, { [ORIGIN + '/robots.txt']: Object.assign(new Error('forbidden'), { status: 403 }) });
  await assert.rejects(provider.fetch(entry(), ctx), e => e.status === 403); assert.equal(ctx.calls.length, 1);
});

test('unknown/client-rendered listing errors; explicit empty board returns no offers', async () => {
  await assert.rejects(provider.fetch(entry(), context({ [ORIGIN + '/jobs']: '<div id="app"></div>' })), /server rendering/);
  assert.deepEqual(await provider.fetch(entry(), context({ [ORIGIN + '/jobs']: '<p>Ver 0 vacantes</p>' })), []);
});

test('covered listings are skipped without downloading their details', async () => {
  const ctx = context({ [ORIGIN + '/jobs']: card(A, 'Developer POSICIÓN CUBIERTA') });
  assert.deepEqual(await provider.fetch(entry(), ctx), []); assert.equal(ctx.calls.length, 2);
});

test('single-posting capture participates in dispatcher and propagates owned failures', async () => {
  const providers = new Map([['hiringroom', provider]]);
  const ctx = context();
  assert.equal(await resolvePostingCapture('https://other.test/job', providers, ctx), null);
  assert.equal(ctx.calls.length, 0);
  const capture = await resolvePostingCapture(postingUrl(A) + '?source=linkedin', providers, ctx);
  assert.equal(capture.url, postingUrl(A)); assert.equal(capture.metadata.source, 'hiringroom');
  assert.match(capture.text, /Requisitos/);
  await assert.rejects(resolvePostingCapture(postingUrl(A), providers, context({ [postingUrl(A)]: 'bad' })), /missing/);
});

test('registry discovers hiringroom and routes tenant listings without a scan.mjs change', async () => {
  const providers = await loadProviders(fileURLToPath(new URL('../../providers/', import.meta.url)));
  assert.equal(resolveProvider(entry(), providers).provider.id, 'hiringroom');
  assert.equal(resolveProvider(entry({ provider: 'hiringroom' }), providers).provider.id, 'hiringroom');
});
