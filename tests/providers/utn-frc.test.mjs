import { pass, fail, ROOT } from '../helpers.mjs';
import { join } from 'path';
import { pathToFileURL } from 'url';

console.log('\nProvider — utn-frc (JetEngine SSR + WordPress date enrichment)');

const card = ({
  id,
  title,
  company = 'Empresa SA',
  href = `https://www.frc.utn.edu.ar/pasantias/oferta-${id}/`,
  modality = 'Presencial',
}) => `
  <div class="jet-listing-grid__item jet-listing-dynamic-post-${id} jet-equal-columns" data-post-id="${id}">
    <div data-elementor-type="jet-listing-items" data-elementor-id="9916">
      <a class="elementor-element e-con" href="${href}">
        ${title == null ? '' : `<h2 class="elementor-heading-title elementor-size-default">${title}</h2>`}
        <div class="jet-listing-dynamic-field__content"><span>EMPRESA/INSTITUCIÓN</span><br><strong>${company}</strong></div>
        <div class="jet-listing-dynamic-field__content"><span>MODALIDAD</span><br><strong>${modality}</strong></div>
      </a>
    </div>
  </div>`;

const page = (cards, {
  foundPosts = cards.length,
  dataPages = 1,
  maxPages = foundPosts > 0 ? 1 : 0,
  before = '',
  inside = '',
  after = '',
} = {}) => `
<html><body>
${before}
<div class="pasantias elementor-widget-jet-listing-grid">
  <div class="jet-listing-grid">
    <div class="jet-listing-grid__items grid-col-desk-3 jet-listing-grid--9916" data-page="1" data-pages="${dataPages}" data-listing-source="posts" data-listing-id="9916">
      ${inside}${cards.join('')}
    </div>
  </div>
</div>
${after}
<script>
var JetSmartFilterSettings = ${JSON.stringify({
  queries: { 'jet-engine': { default: { post_type: 'pasantias', posts_per_page: '40' } } },
  props: { 'jet-engine': { default: { found_posts: foundPosts, max_num_pages: maxPages, page: 1 } } },
})};
</script>
</body></html>`;

try {
  const mod = await import(pathToFileURL(join(ROOT, 'providers/utn-frc.mjs')).href);
  const provider = mod.default;
  const { parseListingPage, buildDatesUrl, visibleText } = mod;

  if (provider.id === 'utn-frc') pass('utn-frc.id is "utn-frc"');
  else fail(`utn-frc.id is ${JSON.stringify(provider.id)}`);
  if (!('detect' in provider)) pass('utn-frc has no detect() and is selected explicitly');
  else fail('utn-frc must not expose detect()');

  const valid = page([
    card({ id: '13624', title: 'Pasante de I&amp;D', company: 'Renault S.A', href: '/pasantias/oferta-13624/' }),
    card({ id: '13626', title: 'Auxiliar en &quot;Calidad&quot;', company: 'ALICAN &amp; Cía.' }),
  ]);
  const rows = parseListingPage(valid);
  if (rows.length === 2) pass('parseListingPage extracts multiple active offers');
  else fail(`parseListingPage returned ${rows.length} offers, expected 2`);
  if (rows[0]?.id === '13624'
      && rows[0]?.title === 'Pasante de I&D'
      && rows[0]?.company === 'Renault S.A'
      && rows[0]?.url === 'https://www.frc.utn.edu.ar/pasantias/oferta-13624/') {
    pass('cards preserve id/title/company and canonicalize relative posting URLs');
  } else {
    fail(`first parsed card is wrong: ${JSON.stringify(rows[0])}`);
  }
  if (rows[1]?.title === 'Auxiliar en "Calidad"' && rows[1]?.company === 'ALICAN & Cía.') {
    pass('title and company decode HTML entities exactly once');
  } else {
    fail(`entity decoding drift: ${JSON.stringify(rows[1])}`);
  }
  if (visibleText('&amp;quot;') === '&quot;') pass('visibleText does not double-decode entities');
  else fail(`visibleText double-decoded &amp;quot; to ${JSON.stringify(visibleText('&amp;quot;'))}`);

  const missingCompany = parseListingPage(page([
    card({ id: '13398', title: 'Pasante de Calidad', company: '', modality: 'Híbrida' }),
  ]));
  if (missingCompany[0]?.company === '' && missingCompany[0]?.location === '') {
    pass('missing employer stays empty and modality never becomes location');
  } else {
    fail(`empty-company/modality handling = ${JSON.stringify(missingCompany[0])}`);
  }

  const unrelated = '<div class="jet-listing-grid__item sponsored-banner" data-post-id="999"><h2 class="elementor-heading-title">Ad</h2></div>';
  const ignored = parseListingPage(page(
    [card({ id: '14000', title: 'Software Engineer' })],
    { before: unrelated, inside: unrelated, after: unrelated },
  ));
  if (ignored.length === 1 && ignored[0].id === '14000') pass('unrelated page and injected grid elements are ignored');
  else fail(`unrelated elements polluted results: ${JSON.stringify(ignored)}`);

  let externalRejected = false;
  try {
    parseListingPage(page([card({ id: '14001', title: 'Bad', href: 'https://evil.example/pasantias/bad/' })]));
  } catch (err) {
    externalRejected = /untrusted URL/.test(err.message);
  }
  if (externalRejected) pass('external posting URLs are rejected');
  else fail('external posting URL should be rejected');

  const empty = parseListingPage(page([], { foundPosts: 0, dataPages: 0, maxPages: 0 }));
  if (empty.length === 0) pass('a structurally valid empty listing returns []');
  else fail(`empty listing returned ${JSON.stringify(empty)}`);

  let absentRejected = false;
  try { parseListingPage('<html><script>var JetSmartFilterSettings = {};</script></html>'); }
  catch (err) { absentRejected = /listing grid/.test(err.message); }
  if (absentRejected) pass('missing JetEngine listing markup is rejected');
  else fail('missing listing markup should be rejected');

  let missingDataPagesRejected = false;
  try {
    parseListingPage(page([card({ id: '14005', title: 'No page marker' })]).replace(/\sdata-pages="1"/, ''));
  } catch (err) {
    missingDataPagesRejected = /data-pages marker/.test(err.message);
  }
  if (missingDataPagesRejected) pass('missing data-pages attribute is rejected fail-closed');
  else fail('missing data-pages attribute should be rejected');

  let countRejected = false;
  try { parseListingPage(page([card({ id: '14002', title: 'Only one' })], { foundPosts: 2 })); }
  catch (err) { countRejected = /found_posts=2 but parsed 1/.test(err.message); }
  if (countRejected) pass('found_posts/card-count mismatch is rejected');
  else fail('inconsistent found_posts should be rejected');

  let pagesRejected = 0;
  for (const fixture of [
    page([card({ id: '14003', title: 'Paged' })], { dataPages: 2, maxPages: 1 }),
    page([card({ id: '14004', title: 'Paged' })], { dataPages: 1, maxPages: 2 }),
    page([], { foundPosts: 41, dataPages: 1, maxPages: 1 }),
  ]) {
    try { parseListingPage(fixture); } catch (err) { if (/requires pagination/.test(err.message)) pagesRejected++; }
  }
  if (pagesRejected === 3) pass('declared pagination and >40 found posts are rejected');
  else fail(`only ${pagesRejected}/3 pagination violations were rejected`);

  const dateUrl = new URL(buildDatesUrl(['13624', '13626']));
  if (dateUrl.origin === 'https://www.frc.utn.edu.ar'
      && dateUrl.pathname === '/wp-json/wp/v2/pasantias'
      && dateUrl.searchParams.get('include') === '13624,13626'
      && dateUrl.searchParams.get('_fields') === 'id,date_gmt,link'
      && dateUrl.searchParams.get('per_page') === '40') {
    pass('buildDatesUrl makes one bounded WordPress collection request for all ids');
  } else {
    fail(`buildDatesUrl returned ${dateUrl.href}`);
  }

  const requests = [];
  const jobs = await provider.fetch({ name: 'UTN FRC — Pasantías', api: 'https://evil.example/' }, {
    fetchText: async (url, opts) => {
      requests.push({ kind: 'html', url, opts });
      return valid;
    },
    fetchJson: async (url, opts) => {
      requests.push({ kind: 'json', url, opts });
      return [
        { id: 13626, date_gmt: '2026-09-22T21:01:35', link: 'https://www.frc.utn.edu.ar/pasantias/oferta-13626/' },
        { id: 13624, date_gmt: '2026-09-22T20:54:45', link: 'https://www.frc.utn.edu.ar/pasantias/oferta-13624/' },
      ];
    },
  });
  if (requests.length === 2
      && requests[0].url === 'https://www.frc.utn.edu.ar/seu/pasantias/'
      && requests[0].opts?.redirect === 'error'
      && requests[1].opts?.redirect === 'error') {
    pass('fetch performs at most two fixed-host global requests, both redirect-protected');
  } else {
    fail(`request contract = ${JSON.stringify(requests)}`);
  }
  if (jobs[0]?.postedAt === Date.parse('2026-09-22T20:54:45Z')
      && jobs[1]?.postedAt === Date.parse('2026-09-22T21:01:35Z')
      && !('id' in jobs[0])) {
    pass('REST dates enrich matching jobs and internal ids are stripped');
  } else {
    fail(`date enrichment = ${JSON.stringify(jobs)}`);
  }

  const uncorrelatedPage = page([
    card({ id: '15001', title: 'Missing REST link' }),
    card({ id: '15002', title: 'Invalid REST link' }),
    card({ id: '15003', title: 'Discordant REST link' }),
  ]);
  const uncorrelated = await provider.fetch({ name: 'UTN FRC' }, {
    fetchText: async () => uncorrelatedPage,
    fetchJson: async () => [
      { id: 15001, date_gmt: '2026-09-20T10:00:00' },
      { id: 15002, date_gmt: '2026-09-20T10:00:00', link: 'https://evil.example/pasantias/oferta-15002/' },
      { id: 15003, date_gmt: '2026-09-20T10:00:00', link: 'https://www.frc.utn.edu.ar/pasantias/otra-oferta/' },
    ],
  });
  if (uncorrelated.length === 3 && uncorrelated.every((job) => !('postedAt' in job))) {
    pass('missing, invalid and discordant REST links leave HTML offers undated');
  } else {
    fail(`uncorrelated REST links should not enrich dates: ${JSON.stringify(uncorrelated)}`);
  }

  const originalWarn = console.warn;
  const untitledWarnings = [];
  const validIds = [];
  let jobsWithUntitledCards;
  try {
    console.warn = (message) => untitledWarnings.push(String(message));
    jobsWithUntitledCards = await provider.fetch({ name: 'UTN FRC' }, {
      fetchText: async () => page([
        card({ id: '15231', title: 'Pasante de Sistemas' }),
        card({ id: '15232' }),
        card({ id: '15233', title: '&nbsp;' }),
        card({ id: '15234', title: 'Pasante de Calidad' }),
      ]),
      fetchJson: async (url) => {
        validIds.push(new URL(url).searchParams.get('include'));
        return [];
      },
    });
  } finally {
    console.warn = originalWarn;
  }
  if (jobsWithUntitledCards.map((job) => job.title).join(',') === 'Pasante de Sistemas,Pasante de Calidad'
      && validIds.join(';') === '15231,15234'
      && untitledWarnings.length === 1
      && /skipped postings without a title \(15232, 15233\)/.test(untitledWarnings[0])) {
    pass('untitled cards are counted, warned about and skipped while valid cards reach date enrichment');
  } else {
    fail(`untitled card handling = ${JSON.stringify({ jobsWithUntitledCards, validIds, untitledWarnings })}`);
  }

  let allUntitledRejected = false;
  try {
    parseListingPage(page([card({ id: '15232' }), card({ id: '15233' })]));
  } catch (err) {
    allUntitledRejected = /no titles found/.test(err.message);
  }
  if (allUntitledRejected) pass('a nonempty listing with no recognizable titles fails visibly');
  else fail('an entirely untitled listing should be rejected');

  const warnings = [];
  let degraded;
  try {
    console.warn = (message) => warnings.push(String(message));
    degraded = await provider.fetch({ name: 'UTN FRC' }, {
      fetchText: async () => valid,
      fetchJson: async () => { throw new Error('REST unavailable'); },
    });
  } finally {
    console.warn = originalWarn;
  }
  if (degraded?.length === 2
      && degraded.every((job) => !('postedAt' in job))
      && warnings.length === 1
      && /date enrichment failed/.test(warnings[0])) {
    pass('REST failure warns once and safely preserves undated offers');
  } else {
    fail(`REST degradation = ${JSON.stringify({ degraded, warnings })}`);
  }

  let emptyJsonCalls = 0;
  const emptyFetch = await provider.fetch({ name: 'UTN FRC' }, {
    fetchText: async () => page([], { foundPosts: 0, dataPages: 0, maxPages: 0 }),
    fetchJson: async () => { emptyJsonCalls++; return []; },
  });
  if (emptyFetch.length === 0 && emptyJsonCalls === 0) pass('empty listing skips the REST enrichment request');
  else fail(`empty fetch made ${emptyJsonCalls} REST calls and returned ${JSON.stringify(emptyFetch)}`);
} catch (err) {
  fail(`utn-frc provider tests crashed: ${err.message}`);
}
