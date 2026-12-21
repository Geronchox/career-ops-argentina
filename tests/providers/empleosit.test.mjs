import test from 'node:test';
import assert from 'node:assert/strict';
import provider, { parseEmpleosItListing, parseEmpleosItNextPage, corroboratedListingTitle, describeEmpleosItResponse, describeJsonSyntaxFailure } from '../../providers/empleosit.mjs';
import { buildTitleFilter } from '../../title-keywords.mjs';
import {
  parseEmpleosItJobHtml, parseEmpleosItJsonLd, escapeRawJsonStringControls,
  normalizeEmpleosItUrl, descriptionToText, robotsAllows,
} from '../../lib/empleosit-jobposting.mjs';

const ROOT = 'https://www.empleosit.com.ar/';
const URL_A = ROOT + 'display-job/101562/Python-Dev-(WebScraping).html?searchId=abc&page=1';
const URL_B = ROOT + 'display-job/98606/Devops-Engineer.html?page=1';
const BODY = [
  'Buscamos una persona desarrolladora Python para integrarse en nuestro equipo.',
  'Responsabilidades: desarrollar y mantener scripts, automatización, limpieza e integración de datos.',
  'Requisitos: Python, pandas, SQL, control de versiones, APIs y comunicación con distintos equipos.',
  'Modalidad: remoto LATAM. Se valoran las ganas de aprender y colaborar con los demás.',
].join(' ');
function fixture(id, title = 'Python Dev (WebScraping)', description = BODY) {
  const data = {
    '@context': 'https://schema.org/', '@type': 'JobPosting', title,
    description: description.replace(/ó/g, '&oacute;'),
    hiringOrganization: { name: 'Werben HR' },
    jobLocation: { address: { addressLocality: 'CABA', addressRegion: 'Buenos Aires' } },
    identifier: { value: String(id), name: 'Werben HR' },
    datePosted: '2026-09-23 07:06:24',
    validThrough: '2099-10-23 07:06:24',
  };
  return '<html><script type="application/ld+json">' + JSON.stringify(data) +
    '</script><div>Other page content</div></html>';
}
const listFixture = '<a href="' + URL_A.replaceAll('&', '&amp;') + '">Python</a>' +
  '<a href="/display-job/101562/Python-Dev-(WebScraping).html">duplicate</a>' +
  '<a href="/display-job/98606/Devops-Engineer.html?page=1">Devops</a>' +
  '<a href="https://example.com/display-job/2/wrong.html">external</a>';

function context({ robots = 'User-agent: *\nAllow: /\nCrawl-delay: 10',
  list = listFixture, details = {}, fail = null } = {}) {
  const calls = [];
  const pages = {
    [ROOT]: list,
    [normalizeEmpleosItUrl(URL_A).url]: fixture(101562),
    [normalizeEmpleosItUrl(URL_B).url]: fixture(98606, 'Devops Engineer'),
    ...details,
  };
  return {
    calls,
    sleep: async ms => { calls.push(['sleep', ms]); },
    fetchText: async (url, opts) => {
      calls.push(['fetch', url, opts?.redirect]);
      if (url === fail) {
        const err = new Error('HTTP 403 Forbidden'); err.status = 403;
        throw err;
      }
      if (url.endsWith('/robots.txt')) return robots;
      if (!Object.hasOwn(pages, url)) throw new Error('Unexpected URL ' + url);
      return pages[url];
    },
  };
}

test('provider is explicit and resolves correctly for a job_boards configuration', () => {
  assert.equal(provider.id, 'empleosit');
  assert.ok(provider.detect({ provider: 'empleosit', careers_url: ROOT }));
  assert.equal(provider.detect({ careers_url: 'https://other.example/jobs' }), null);
  assert.equal(provider.detect({ careers_url: URL_A }), null);
});

test('parses only canonical posting links, deduplicated by numeric ID', () => {
  const urls = parseEmpleosItListing(listFixture, ROOT);
  assert.deepEqual(urls.map(x => x.id), ['101562', '98606']);
  assert.ok(urls.every(x => !x.url.includes('?')));
});

test('normalizes JSON-LD description and requires matching ID/full body', () => {
  const parsed = parseEmpleosItJobHtml(fixture(101562), URL_A);
  assert.equal(parsed.company, 'Werben HR');
  assert.equal(parsed.id, '101562');
  assert.match(parsed.jdText, /automatización/);
  assert.ok(parsed.cleanedChars > 160);
  assert.equal(descriptionToText('<p>Uno&nbsp;dos</p><p>Tres<br>Cuatro</p>'),
    'Uno dos\nTres\nCuatro');
  assert.throws(() => parseEmpleosItJobHtml(fixture(98606), URL_A), /identifier/);
  assert.throws(() => parseEmpleosItJobHtml(fixture(101562, 'Python', 'Too short'), URL_A), /Insufficient/);
});

test('scan fetch uses existing ctx, honors robots pacing, emits descriptions and dates', async () => {
  const ctx = context();
  const jobs = await provider.fetch({ name: 'Empleos IT Argentina', careers_url: ROOT, max_jobs: 2 }, ctx);
  assert.deepEqual(jobs.map(j => j.title), ['Python Dev (WebScraping)', 'Devops Engineer']);
  assert.equal(jobs[0].company, 'Werben HR');
  assert.match(jobs[1].description, /Responsabilidades/);
  assert.ok(Number.isFinite(jobs[0].postedAt));
  assert.equal(ctx.calls.filter(c => c[0] === 'sleep').length, 3);
  assert.ok(ctx.calls.filter(c => c[0] === 'sleep').every(c => c[1] >= 10000));
  assert.equal(ctx.calls[0][1], ROOT + 'robots.txt');
  assert.ok(ctx.calls.filter(c => c[0] === 'fetch').every(c => c[2] === 'error'));
});

test('provider fails closed on robots block, 403, or incomplete individual posting', async () => {
  const blocked = context({ robots: 'User-agent: *\nDisallow: /' });
  await assert.rejects(
    provider.fetch({ careers_url: ROOT, max_jobs: 2 }, blocked), /robots.txt/);
  assert.equal(blocked.calls.filter(c => c[0] === 'fetch').length, 1);

  const denied = context({ fail: ROOT });
  await assert.rejects(provider.fetch({ careers_url: ROOT }, denied), /403/);
  assert.equal(denied.calls.filter(c => c[0] === 'fetch').length, 2);

  const incomplete = context({ details: {
    [normalizeEmpleosItUrl(URL_B).url]: fixture(98606, 'Devops Engineer', 'Tiny'),
  } });
  const jobs = await provider.fetch({ careers_url: ROOT, max_jobs: 2 }, incomplete);
  assert.deepEqual(jobs.map(j => j.title), ['Python Dev (WebScraping)']);
  assert.equal(jobs[0].description.length > 160, true);
});

test('structured pipeline can capture one complete Empleos IT JD independently', async () => {
  const ctx = context();
  const capture = await provider.capturePosting(URL_A, ctx);
  assert.equal(capture.metadata.source, 'empleosit');
  assert.equal(capture.metadata.identifier, '101562');
  assert.match(capture.text, /Responsabilidades/);
  assert.equal(await provider.capturePosting('https://example.com/jobs/1', ctx), null);
});

test('rejects unrecognized or unconfigured broad scans instead of guessing URL/pagination', async () => {
  const ctx = context({ list: '<div>JavaScript-only jobs; no links in original HTML</div>' });
  await assert.rejects(provider.fetch({ careers_url: ROOT }, ctx), /no job links/);
  await assert.rejects(provider.fetch({ careers_url: ROOT, max_jobs: 21 }, context()), /max_jobs/);
  const specific = robotsAllows('User-agent: career-ops\nDisallow: /display-job/\nUser-agent: *\nAllow: /',
    '/display-job/101562/example.html', 'career-ops');
  assert.equal(specific.allowed, false);
});

test('invalid first posting does not discard a later valid candidate or count toward limit', async () => {
  const ctx = context({ details: {
    [normalizeEmpleosItUrl(URL_A).url]: fixture(101562, 'Python Dev', 'Tiny'),
  } });
  const jobs = await provider.fetch({ careers_url: ROOT, max_jobs: 1 }, ctx);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].title, 'Devops Engineer');
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch').length, 4);
});

test('all unusable JDs report the first candidate ID and exact missing field', async () => {
  const ctx = context({ details: {
    [normalizeEmpleosItUrl(URL_A).url]: fixture(101562, 'Python Dev', 'Tiny'),
    [normalizeEmpleosItUrl(URL_B).url]: fixture(98606, 'Devops Engineer', 'Tiny'),
  } });
  await assert.rejects(
    provider.fetch({ careers_url: ROOT, max_jobs: 2 }, ctx),
    /no valid complete JD found among 2 posting\(s\).*ID 101562.*description: 4 characters/
  );
});

test('missing company has field-specific rejection rather than generic insufficient JD', () => {
  const source = fixture(101562).replace('"name":"Werben HR"', '"name":""');
  assert.throws(
    () => parseEmpleosItJobHtml(source, URL_A),
    /Missing JobPosting hiringOrganization.name/
  );
});

test('HTTP 403 on an individual detail aborts, not skipped as a malformed JD', async () => {
  const denied = context({ fail: normalizeEmpleosItUrl(URL_A).url });
  await assert.rejects(
    provider.fetch({ careers_url: ROOT, max_jobs: 2 }, denied), /HTTP 403/
  );
  assert.equal(denied.calls.filter(c => c[0] === 'fetch').length, 3);
});

test('timeout diagnostics identify robots, listing and detail stage without retry', async () => {
  for (const [failureUrl, label] of [
    [ROOT + 'robots.txt', 'robots.txt'],
    [ROOT, 'listing'],
    [normalizeEmpleosItUrl(URL_A).url, 'posting ID 101562'],
  ]) {
    const ctx = context();
    ctx.fetchText = async (url, opts) => {
      ctx.calls.push(['fetch', url, opts?.redirect, opts?.timeoutMs]);
      if (url === failureUrl) {
        const error = new Error('This operation was aborted');
        error.name = 'AbortError';
        throw error;
      }
      if (url.endsWith('/robots.txt')) return 'User-agent: *\nAllow: /\nCrawl-delay: 10';
      if (url === ROOT) return listFixture;
      throw new Error('Unexpected URL ' + url);
    };
    await assert.rejects(provider.fetch({ careers_url: ROOT, max_jobs: 1 }, ctx),
      error => error.name === 'AbortError' && error.message.includes(label) &&
        error.message.includes('15s limit') && error.message.includes(failureUrl));
    assert.equal(ctx.calls.filter(call => call[0] === 'fetch' && call[1] === failureUrl).length, 1);
    assert.ok(ctx.calls.filter(call => call[0] === 'fetch').every(call => call[3] === 15000));
  }
});

test('failed JSON-LD includes bounded HTML-shape diagnostics without JD contents', async () => {
  const broken = '<html><head><title>Job not available</title></head><body>Missing posting</body></html>';
  const ctx = context({ details: { [normalizeEmpleosItUrl(URL_A).url]: broken } });
  // A second posting is valid, so we can assert the diagnostic from warn().
  const warnings = [];
  const previous = console.warn;
  console.warn = value => warnings.push(String(value));
  try {
    const jobs = await provider.fetch({ careers_url: ROOT, max_jobs: 1 }, ctx);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].title, 'Devops Engineer');
  } finally {
    console.warn = previous;
  }
  assert.match(warnings.join('\n'), /posting 101562.*found 0/);
  assert.match(warnings.join('\n'), /htmlChars=\d+/);
  assert.match(warnings.join('\n'), /pageTitle="Job not available"/);
  assert.match(warnings.join('\n'), /url=https:\/\/www\.empleosit\.com\.ar\/display-job\/101562\//);
  assert.match(warnings.join('\n'), /jsonLdScripts=0; parsedJsonLd=0/);
  assert.doesNotMatch(warnings.join('\n'), /Missing posting/);
  assert.equal(describeEmpleosItResponse(fixture(101562)).jsonLdScripts, 1);
});

test('malformed JSON-LD diagnostics expose category/offset without source fragments', () => {
  const malformed = '<script type="application/ld+json">' +
    '{"@type":"JobPosting","description":"secret phrase", BAD}' +
    '</script>';
  const result = describeEmpleosItResponse(malformed);
  assert.equal(result.jsonLdScripts, 1);
  assert.equal(result.parsedJsonLd, 0);
  assert.equal(result.jsonParseFailures.length, 1);
  const failure = result.jsonParseFailures[0];
  assert.ok(failure.scriptChars > 0);
  assert.match(failure.kind, /^(control-character|invalid-escape|unterminated-string|unexpected-end|missing-delimiter|unexpected-token|invalid-json)$/);
  assert.doesNotMatch(JSON.stringify(failure), /secret phrase|BAD|JobPosting/);

  const synthetic = describeJsonSyntaxFailure(
    new SyntaxError('Expected double-quoted property name in JSON at position 52 (line 1 column 53)'),
    72,
  );
  assert.deepEqual(synthetic, {
    kind: 'missing-delimiter', scriptChars: 72, offset: 52, line: 1, column: 53,
  });
});

test('recovers raw control characters only inside JSON-LD string values', () => {
  const original = fixture(101562, 'Python Dev',
    BODY + ' Responsabilidad:\nCoordinar equipos\tY preservar comillas "importantes" y rutas C:\\datos.');
  const malformed = original
    .replaceAll('\\n', '\n')
    .replaceAll('\\t', '\t');
  const script = malformed.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1];
  assert.throws(() => JSON.parse(script), SyntaxError);
  const parsed = parseEmpleosItJsonLd(script);
  assert.equal(parsed.escapedControls, 2);
  assert.match(parsed.value.description, /Responsabilidad:\nCoordinar equipos\tY preservar comillas/);
  assert.match(parsed.value.description, /C:\\datos/);
  const posting = parseEmpleosItJobHtml(malformed, URL_A);
  assert.equal(posting.repairedJsonLdControls, 2);
  assert.ok(posting.cleanedChars >= 160);
  assert.match(posting.jdText, /Coordinar equipos/);
});

test('strict valid JSON stays unchanged and structural whitespace is not rewritten', () => {
  const valid = '{\n "description": "Line\\nTab\\tQuote \\"ok\\" Backslash \\\\ end"\n}';
  const parsed = parseEmpleosItJsonLd(valid);
  assert.equal(parsed.escapedControls, 0);
  assert.equal(parsed.value.description, 'Line\nTab\tQuote "ok" Backslash \\ end');
  const repair = escapeRawJsonStringControls('{\n "text": "a\nb\tc"\n}');
  assert.equal(repair.escapedControls, 2);
  assert.equal(JSON.parse(repair.payload).text, 'a\nb\tc');
  assert.ok(repair.payload.startsWith('{\n ')); // valid external whitespace preserved
});

test('non-control malformed JSON remains rejected after bounded recovery', () => {
  assert.throws(() => parseEmpleosItJsonLd('{"description":"valid", broken}'), SyntaxError);
  const rawControlAndOtherSyntaxError = '{"description":"line\nbreak", broken}';
  assert.throws(() => parseEmpleosItJsonLd(rawControlAndOtherSyntaxError), SyntaxError);
  assert.deepEqual(escapeRawJsonStringControls('{"x":"escaped quote \\" and slash \\\\ ok"}'),
    { payload: '{"x":"escaped quote \\" and slash \\\\ ok"}', escapedControls: 0 });
});

test('provider accepts repaired JD while still rejecting empty descriptions', async () => {
  const broken = fixture(101562).replace('Requisitos:', 'Requisitos:\n');
  const ctx = context({ details: { [normalizeEmpleosItUrl(URL_A).url]: broken } });
  const jobs = await provider.fetch({ careers_url: ROOT, max_jobs: 1 }, ctx);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0].description, /Requisitos:/);
  assert.throws(() => parseEmpleosItJobHtml(fixture(101562, 'Python', ''), URL_A),
    /Insufficient/);
});

test('normalizes adjacent inline tags as word boundaries and Spanish inverted punctuation', () => {
  const raw = '<p>&iexcl;Buscamos <strong>Junior</strong><strong>Tecnolog&iacute;as</strong>!</p>' +
    '<p>&iquest;Qu&eacute; buscamos?</p><ul>' +
    '<li>COBOL</li><li>Conocimientos en Mainframe</li></ul>';
  const text = descriptionToText(raw);
  assert.match(text, /¡Buscamos Junior Tecnologías!/);
  assert.match(text, /¿Qué buscamos\?/);
  assert.match(text, /COBOL\n• Conocimientos en Mainframe/);
  assert.doesNotMatch(text, /JuniorTecnologías|COBOLConocimientos|&iexcl;|&iquest;/);
});

test('preserves normal inline prose while joining formatting-only boundaries safely', () => {
  const text = descriptionToText('<div>Rol: <b>Desarrollador</b> / <em>Junior</em> ' +
    '<span>Horario:</span> lunes a viernes.<br>Modalidad: híbrida</div>');
  assert.match(text, /Rol: Desarrollador \/ Junior Horario: lunes a viernes\./);
  assert.match(text, /viernes\.\nModalidad: híbrida/);
});

test('prefilters only corroborated listing titles using the scanner predicate', async () => {
  const listing =
    '<a href="' + URL_A.replaceAll('&', '&amp;') + '">' +
      '<h3>Python Dev (WebScraping)</h3><p>Werben HR</p></a>' +
    '<a href="' + URL_B.replaceAll('&', '&amp;') + '">' +
      '<h3>Devops Engineer</h3><p>Werben HR</p></a>';
  const ctx = { ...context({ list: listing }), prefilterStats: { titleSkipped: 0 } };
  const entry = { careers_url: ROOT, max_jobs: 2,
    _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['Devops'] }) } };
  const jobs = await provider.fetch(entry, ctx);
  assert.deepEqual(jobs.map(job => job.title), ['Devops Engineer']);
  assert.equal(ctx.prefilterStats.titleSkipped, 1);
  const detailFetches = ctx.calls.filter(c => c[0] === 'fetch' && c[1].includes('/display-job/'));
  assert.deepEqual(detailFetches.map(c => c[1]), [normalizeEmpleosItUrl(URL_B).url]);
  assert.equal(detailFetches[0][2], 'error');
});

test('ambiguous, generic or contradictory listing anchor is fail-open for detail fetch', async () => {
  const listing =
    '<a href="' + URL_A.replaceAll('&', '&amp;') + '">Ver oferta</a>' +
    '<a href="' + URL_B.replaceAll('&', '&amp;') + '">Python Dev (WebScraping)</a>';
  const ctx = { ...context({ list: listing }), prefilterStats: { titleSkipped: 0 } };
  const entry = { careers_url: ROOT, max_jobs: 2,
    _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['Devops'] }) } };
  const parsed = parseEmpleosItListing(listing, ROOT);
  assert.ok(parsed.every(candidate => candidate.listingTitle === null));
  const jobs = await provider.fetch(entry, ctx);
  assert.equal(jobs.length, 2); // scanner still makes final title decisions
  assert.equal(ctx.prefilterStats.titleSkipped, 0);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1].includes('/display-job/')).length, 2);
});

test('duplicate generic anchor cannot hide a later corroborated heading', () => {
  const listing =
    '<a href="' + URL_A + '">Ver oferta</a>' +
    '<a href="' + URL_A + '"><h4>Python Dev (WebScraping)</h4><p>Werben HR</p></a>';
  const jobs = parseEmpleosItListing(listing, ROOT);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].listingTitle, 'Python Dev (WebScraping)');
  assert.equal(corroboratedListingTitle('<h3>Devops Engineer</h3><p>Werben HR</p>',
    normalizeEmpleosItUrl(URL_B).url), 'Devops Engineer');
  assert.equal(corroboratedListingTitle('<h3>Different title</h3>',
    normalizeEmpleosItUrl(URL_B).url), null);
});

test('all listing titles rejected returns an empty board without detail requests', async () => {
  const listing =
    '<a href="' + URL_A + '"><h3>Python Dev (WebScraping)</h3></a>' +
    '<a href="' + URL_B + '"><h3>Devops Engineer</h3></a>';
  const ctx = { ...context({ list: listing }), prefilterStats: { titleSkipped: 0 } };
  const entry = { careers_url: ROOT,
    _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['C# Developer'] }) } };
  const jobs = await provider.fetch(entry, ctx);
  assert.deepEqual(jobs, []);
  assert.equal(ctx.prefilterStats.titleSkipped, 2);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1].includes('/display-job/')).length, 0);
});

test('profile-specific compiled title filter is used without a second policy', async () => {
  const listing =
    '<a href="' + URL_A + '"><h3>Python Dev (WebScraping)</h3></a>' +
    '<a href="' + URL_B + '"><h3>Devops Engineer</h3></a>';
  const ctx = { ...context({ list: listing }), prefilterStats: { titleSkipped: 0 } };
  // scan.mjs supplies the effective (global OR filter_profile) predicate here.
  const effectiveProfilePredicate = buildTitleFilter({ positive: ['Python'] });
  const jobs = await provider.fetch({ careers_url: ROOT,
    _filterPolicy: { titleFilter: effectiveProfilePredicate } }, ctx);
  assert.deepEqual(jobs.map(j => j.title), ['Python Dev (WebScraping)']);
  assert.equal(ctx.prefilterStats.titleSkipped, 1);
});


const PAGE2 = ROOT + '?page=2';
const PAGE3 = ROOT + '?page=3';
const URL_C = ROOT + 'display-job/100205/React-Developer.html';
const URL_D = ROOT + 'display-job/100206/Backend-Engineer.html';
const anchor = (url, title) => '<a href="' + url.replaceAll('&', '&amp;') +
  '"><h3>' + title + '</h3></a>';
const nextLink = (url) => '<a rel="next" href="' + url.replaceAll('&', '&amp;') + '">Siguiente</a>';

function paginationContext(pages, { details = {}, fail = null } = {}) {
  const ctx = context({ list: pages[ROOT] ?? '', details: {
    [URL_C]: fixture(100205, 'React Developer'),
    [URL_D]: fixture(100206, 'Backend Engineer'),
    ...details,
  } });
  const original = ctx.fetchText;
  ctx.fetchText = async (url, opts) => {
    if (url === fail) {
      ctx.calls.push(['fetch', url, opts?.redirect]);
      const err = new Error('HTTP 403 Forbidden'); err.status = 403;
      throw err;
    }
    if (Object.hasOwn(pages, url) && url !== ROOT) {
      ctx.calls.push(['fetch', url, opts?.redirect]);
      return pages[url];
    }
    return original(url, opts);
  };
  ctx.prefilterStats = { titleSkipped: 0 };
  return ctx;
}

test('next-page navigation requires an explicit same-path sequential anchor', () => {
  const valid = '<a href="?page=99">99</a>' +
    '<a href="https://example.com/?page=2">Siguiente</a>' +
    '<a href="/display-job/123/x.html?page=2">Siguiente</a>' +
    '<a href="?page=3">Siguiente</a>' +
    '<a href="?page=2&amp;searchId=abc">Siguiente</a>';
  assert.equal(parseEmpleosItNextPage(valid, ROOT),
    ROOT + '?page=2&searchId=abc');
  assert.equal(parseEmpleosItNextPage('<a rel="next" href="?page=3">More</a>', PAGE2, ROOT), PAGE3);
  assert.equal(parseEmpleosItNextPage('<a class="page-numbers next" href="?page=2">2</a>', ROOT), PAGE2);
  assert.equal(parseEmpleosItNextPage('<a aria-label="Siguiente" href="?page=2"><i></i></a>', ROOT), PAGE2);
  assert.equal(parseEmpleosItNextPage('<a href="?page=2">Anterior</a>', ROOT), null);
  assert.equal(parseEmpleosItNextPage('<a rel="next" href="?page=1">Back</a>', PAGE2, ROOT), null);
  assert.equal(parseEmpleosItNextPage('<a rel="next" href="?page=999">Skip</a>', ROOT), null);
  assert.equal(parseEmpleosItNextPage('<a rel="next" href="//evil.test/?page=2">Skip</a>', ROOT), null);
  assert.equal(parseEmpleosItNextPage('<a rel="next" href="/another/?page=2">Skip</a>', ROOT), null);
  assert.equal(parseEmpleosItNextPage('<a rel="next" href="?page=2&page=3">Skip</a>', ROOT), null);
});

test('real Empleos IT numbered pagination preserves complete server-provided query', () => {
  const params = 'searchId=abc123&amp;action=search&amp;page=2&amp;view=list&amp;sorting_field=date&amp;sorting_order=desc';
  const page2 = ROOT + '?searchId=abc123&action=search&page=2&view=list&sorting_field=date&sorting_order=desc';
  const html = '<a href="?page=53">53</a>' +
    '<a href="?' + params + '">2</a>' +
    '<a href="?page=3">3</a>' +
    '<a href="?' + params + '">Siguiente&nbsp;&#187;</a>';
  assert.equal(parseEmpleosItNextPage(html, ROOT), page2);
  assert.equal(parseEmpleosItNextPage(
    '<a href="?page=2">3</a><a href="?' + params + '">Siguiente&nbsp;&#187;</a>',
    ROOT), page2);
  assert.equal(parseEmpleosItNextPage('<a href="?page=2">3</a>', ROOT), null);
  assert.equal(parseEmpleosItNextPage('<a href="?page=53">53</a>', ROOT), null);
  assert.equal(parseEmpleosItNextPage('<a href="?page=3">3</a>', PAGE2, ROOT), PAGE3);
  assert.equal(parseEmpleosItNextPage('<a href="?page=2">2</a>', PAGE2, ROOT), null);
});

test('real Empleos IT numeric link advances from page one to page two with zero accepted titles on first page', async () => {
  const page2 = ROOT + '?searchId=abc123&action=search&page=2&view=list&sorting_field=date&sorting_order=desc';
  const page1Html = anchor(URL_A, 'Python Dev (WebScraping)') +
    '<a href="?page=53">53</a>' +
    '<a href="?searchId=abc123&amp;action=search&amp;page=2&amp;view=list&amp;sorting_field=date&amp;sorting_order=desc">2</a>';
  const ctx = paginationContext({
    [ROOT]: page1Html,
    [page2]: anchor(URL_C, 'React Developer'),
  });
  const jobs = await provider.fetch({
    careers_url: ROOT, max_pages: 3, max_jobs: 1,
    _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['React'] }) },
  }, ctx);
  assert.deepEqual(jobs.map(job => job.title), ['React Developer']);
  assert.equal(ctx.prefilterStats.titleSkipped, 1);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1] === page2).length, 1);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1].includes('/display-job/')).length, 1);
});

test('page one fully rejected still proceeds to page two and retrieves matching JD', async () => {
  const ctx = paginationContext({
    [ROOT]: anchor(URL_A, 'Python Dev (WebScraping)') +
      anchor(URL_B, 'Devops Engineer') + nextLink(PAGE2),
    [PAGE2]: anchor(URL_C, 'React Developer') + nextLink(PAGE3),
    [PAGE3]: anchor(URL_D, 'Backend Engineer'),
  });
  const jobs = await provider.fetch({ careers_url: ROOT, max_pages: 3, max_jobs: 1,
    _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['React'] }) } }, ctx);
  assert.deepEqual(jobs.map(job => job.title), ['React Developer']);
  assert.equal(ctx.prefilterStats.titleSkipped, 2);
  const reads = ctx.calls.filter(c => c[0] === 'fetch').map(c => c[1]);
  assert.ok(reads.includes(PAGE2));
  assert.ok(!reads.includes(PAGE3));
  assert.ok(!reads.includes(normalizeEmpleosItUrl(URL_A).url));
  assert.ok(!reads.includes(normalizeEmpleosItUrl(URL_B).url));
  assert.ok(reads.includes(URL_C));
  assert.equal(ctx.calls.filter(c => c[0] === 'sleep').length, 3);
});

test('duplicate IDs are not fetched or counted twice across paginated listings', async () => {
  const ctx = paginationContext({
    [ROOT]: anchor(URL_A, 'Python Dev (WebScraping)') + nextLink(PAGE2),
    [PAGE2]: anchor(URL_A, 'Python Dev (WebScraping)') +
      anchor(URL_B, 'Devops Engineer'),
  });
  const jobs = await provider.fetch({ careers_url: ROOT, max_pages: 3,
    _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['Devops'] }) } }, ctx);
  assert.deepEqual(jobs.map(job => job.title), ['Devops Engineer']);
  assert.equal(ctx.prefilterStats.titleSkipped, 1);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' &&
    c[1] === normalizeEmpleosItUrl(URL_B).url).length, 1);
});

test('max_pages caps actual list requests and maxPages health hint caps to one', async () => {
  const pages = {
    [ROOT]: anchor(URL_A, 'Python Dev (WebScraping)') + nextLink(PAGE2),
    [PAGE2]: anchor(URL_B, 'Devops Engineer') + nextLink(PAGE3),
    [PAGE3]: anchor(URL_C, 'React Developer'),
  };
  const filter = buildTitleFilter({ positive: ['React'] });
  const ctx = paginationContext(pages);
  assert.deepEqual(await provider.fetch({ careers_url: ROOT, max_pages: 2,
    _filterPolicy: { titleFilter: filter } }, ctx), []);
  assert.equal(ctx.prefilterStats.titleSkipped, 2);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1] === PAGE3).length, 0);
  const health = paginationContext(pages);
  health.maxPages = 1;
  assert.deepEqual(await provider.fetch({ careers_url: ROOT, max_pages: 3,
    _filterPolicy: { titleFilter: filter } }, health), []);
  assert.equal(health.calls.filter(c => c[0] === 'fetch' && c[1] === PAGE2).length, 0);
  await assert.rejects(provider.fetch({ careers_url: ROOT, max_pages: 11 }, context()), /max_pages/);
});

test('pagination never guesses a page when next anchor is absent', async () => {
  const ctx = paginationContext({
    [ROOT]: anchor(URL_A, 'Python Dev (WebScraping)'),
    [PAGE2]: anchor(URL_C, 'React Developer'),
  });
  const jobs = await provider.fetch({ careers_url: ROOT, max_pages: 3,
    _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['React'] }) } }, ctx);
  assert.deepEqual(jobs, []);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1] === PAGE2).length, 0);
});

test('HTTP 403 on next page aborts instead of returning partially collected JDs', async () => {
  const ctx = paginationContext({
    [ROOT]: anchor(URL_A, 'Python Dev (WebScraping)') + nextLink(PAGE2),
  }, { fail: PAGE2 });
  await assert.rejects(provider.fetch({ careers_url: ROOT, max_pages: 3, max_jobs: 2 }, ctx),
    /listing page 2.*HTTP 403/);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1] === PAGE2).length, 1);
});

test('invalid details consume one global budget across listing pages', async () => {
  const ctx = paginationContext({
    [ROOT]: anchor(URL_A, 'Python Dev (WebScraping)') + nextLink(PAGE2),
    [PAGE2]: anchor(URL_B, 'Devops Engineer') + nextLink(PAGE3),
    [PAGE3]: anchor(URL_C, 'React Developer'),
  }, { details: {
    [normalizeEmpleosItUrl(URL_A).url]: fixture(101562, 'Python Dev', ''),
    [normalizeEmpleosItUrl(URL_B).url]: fixture(98606, 'Devops Engineer', ''),
    [URL_C]: fixture(100205, 'React Developer', ''),
  } });
  await assert.rejects(provider.fetch({ careers_url: ROOT, max_pages: 3, max_jobs: 1 }, ctx),
    /no valid complete JD found among 3 posting\(s\)/);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' &&
    c[1].includes('/display-job/')).length, 3);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1] === PAGE3).length, 1);
});

test('pagination checks robots against pathname plus query before requesting page two', async () => {
  const ctx = paginationContext({
    [ROOT]: anchor(URL_A, 'Python Dev (WebScraping)') + nextLink(PAGE2),
    [PAGE2]: anchor(URL_C, 'React Developer'),
  });
  const original = ctx.fetchText;
  ctx.fetchText = (url, opts) => url.endsWith('/robots.txt')
    ? Promise.resolve('User-agent: *\nAllow: /\nDisallow: /?page=2')
    : original(url, opts);
  await assert.rejects(provider.fetch({ careers_url: ROOT, max_pages: 3,
    _filterPolicy: { titleFilter: buildTitleFilter({ positive: ['React'] }) } }, ctx),
    /robots\.txt disallows \/\?page=2/);
  assert.equal(ctx.calls.filter(c => c[0] === 'fetch' && c[1] === PAGE2).length, 0);
});
