import test from 'node:test';
import assert from 'node:assert/strict';
import provider, {
  DEFAULT_MAX_PAGES,
  MAX_PAGES_CAP,
  PAGE_SIZE,
  buildDetailUrl,
  buildPageUrl,
  normalizePosting,
} from '../../providers/universia.mjs';

const idFor = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;

const posting = (number, overrides = {}) => {
  const identifier = overrides.identifier ?? idFor(number);
  return {
    identifier,
    title: `Job ${number}`,
    postingType: 'job',
    anonymousPublished: false,
    metaCompany: { name: 'Acme' },
    hiringOrganization: { name: 'Fallback SA', legalName: 'Fallback Legal SA' },
    jobLocationType: 'presential',
    jobLocation: {
      address: {
        addressLocality: 'Córdoba',
        addressRegion: 'Córdoba',
        addressCountry: 'AR',
      },
    },
    description: '<p>Build <strong>software</strong> safely.</p>',
    datePosted: '2026-09-29T12:34:56.123456+00:00',
    url: `https://www.universia.net/ar/empleo/${identifier}/job-${number}.html?referer=board#top`,
    ...overrides,
  };
};

const postings = (start, count) => Array.from({ length: count }, (_, index) => posting(start + index));

const envelope = (results, overrides = {}) => {
  const limit = overrides.limit ?? PAGE_SIZE;
  const total = overrides.total ?? results.length;
  return {
    results,
    offset: overrides.offset ?? 0,
    size: overrides.size ?? results.length,
    totalPages: overrides.totalPages ?? (total === 0 ? 0 : Math.ceil(total / limit)),
    limit,
    total,
  };
};

const detailEnvelope = (row, overrides = {}) => ({
  results: row === undefined ? [] : [row],
  offset: 0,
  size: row === undefined ? 0 : 1,
  totalPages: row === undefined ? 0 : 1,
  limit: 10,
  total: row === undefined ? 0 : 1,
  ...overrides,
});

const makeCtx = (fetchJson, extra = {}) => ({
  transport: 'http',
  fetchJson,
  fetchText: async () => { throw new Error('fetchText must not be called'); },
  ...extra,
});

function offsetFrom(url) {
  return Number(new URL(url).searchParams.get('offset'));
}

function stable272(offset) {
  if (offset === 0) return envelope(postings(0, 100), { offset, total: 272, totalPages: 3 });
  if (offset === 100) return envelope(postings(100, 100), { offset, total: 272, totalPages: 3 });
  if (offset === 200) return envelope(postings(200, 72), { offset, total: 272, totalPages: 3 });
  throw new Error(`unexpected offset ${offset}`);
}

test('provider is explicit and builds the fixed Argentina listing request', () => {
  assert.equal(provider.id, 'universia');
  assert.equal('detect' in provider, false);
  assert.equal(PAGE_SIZE, 100);
  assert.equal(DEFAULT_MAX_PAGES, 50);
  assert.equal(MAX_PAGES_CAP, 100);

  const url = new URL(buildPageUrl(200));
  assert.equal(url.origin + url.pathname, 'https://api-manager.universia.net/orientacion-job-posting/v1/api/job-posting');
  assert.deepEqual(url.searchParams.getAll('postingType'), ['job', 'internship']);
  assert.equal(url.searchParams.get('filterAddressCountry'), 'false');
  assert.equal(url.searchParams.get('boards'), '00000000-0000-0000-0000-000000000005');
  assert.equal(url.searchParams.get('limit'), '100');
  assert.equal(url.searchParams.get('offset'), '200');
});

test('builds the fixed individual detail request', () => {
  const id = idFor(1);
  const url = new URL(buildDetailUrl(id));
  assert.equal(
    url.origin + url.pathname,
    `https://api-manager.universia.net/orientacion-job-posting/v1/api/job-posting/${id}`,
  );
  assert.deepEqual([...url.searchParams], [
    ['boards', '00000000-0000-0000-0000-000000000005'],
  ]);
  assert.throws(() => buildDetailUrl('not-a-uuid'), /must be a UUID/);
});

test('capturePosting ignores foreign URLs without requesting', async () => {
  let requests = 0;
  const ctx = makeCtx(async () => { requests += 1; });
  for (const url of [
    `https://example.com/ar/empleo/${idFor(1)}/job.html`,
    `https://www.universia.net.evil.example/ar/empleo/${idFor(1)}/job.html`,
    'not a URL',
  ]) {
    assert.equal(await provider.capturePosting(url, ctx), null);
  }
  assert.equal(requests, 0);
});

test('capturePosting rejects malformed Universia URLs before requesting', async () => {
  const id = idFor(1);
  let requests = 0;
  const ctx = makeCtx(async () => { requests += 1; });
  const invalid = [
    `http://www.universia.net/ar/empleo/${id}/job.html`,
    `https://user:pass@www.universia.net/ar/empleo/${id}/job.html`,
    `https://www.universia.net:443/ar/empleo/${id}/job.html`,
    `https://www.universia.net:444/ar/empleo/${id}/job.html`,
    'https://www.universia.net/ar/empleo/',
    'https://www.universia.net/ar/empleo/not-a-uuid/job.html',
    `https://www.universia.net/ar/trabajo/${id}/job.html`,
    `https://www.universia.net/ar/empleo/${id}/nested/job.html`,
  ];
  for (const url of invalid) {
    await assert.rejects(provider.capturePosting(url, ctx), /universia: (?:untrusted|invalid) posting URL/);
  }
  assert.equal(requests, 0);
});

test('capturePosting fetches one exact detail, reuses posting normalization, and captures all narrative sections', async () => {
  const id = idFor(8);
  const row = posting(8, {
    title: '  Desarrollador Trainee  ',
    description: '<p>Build <strong>software</strong> safely &amp; well.</p>',
    requirements: '<ul><li>Know Node.js</li><li>Know SQL</li></ul>',
    incentiveCompensation: '<p>Teamwork &amp; flexibility</p>',
    jobLocationType: 'remote',
  });
  const requests = [];
  const capture = await provider.capturePosting(
    `${row.url}?source=test#details`,
    makeCtx(async (url, opts) => {
      requests.push({ url, opts });
      return detailEnvelope(row);
    }),
  );
  const normalized = normalizePosting(row).job;

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, buildDetailUrl(id));
  assert.deepEqual(requests[0].opts, {
    headers: { accept: 'application/json' },
    redirect: 'error',
  });
  assert.equal(new URL(requests[0].url).searchParams.get('boards'), '00000000-0000-0000-0000-000000000005');
  assert.equal(new URL(requests[0].url).searchParams.has('limit'), false);
  assert.equal(new URL(requests[0].url).searchParams.has('offset'), false);
  assert.equal(capture.url, normalized.url);
  assert.equal(capture.title, normalized.title);
  assert.equal(normalized.description, 'Build software safely & well.');
  assert.equal(capture.text, [
    'description:\nBuild software safely & well.',
    'requirements:\nKnow Node.js Know SQL',
    'incentiveCompensation:\nTeamwork & flexibility',
  ].join('\n\n'));
  assert.deepEqual(capture.metadata, {
    provider: 'universia',
    company: normalized.company,
    location: normalized.location,
    jobLocationType: 'remote',
    postedAt: normalized.postedAt,
  });
});

test('capturePosting validates the real detail envelope and returned posting', async () => {
  const id = idFor(9);
  const url = `https://www.universia.net/ar/empleo/${id}/job-9.html`;
  const cases = [
    [null, /payload must be an object/],
    [{}, /exactly one result/],
    [detailEnvelope(undefined), /exactly one result/],
    [detailEnvelope(posting(9), { limit: 100 }), /pagination metadata/],
    [detailEnvelope(posting(10)), /UUID does not match/],
    [detailEnvelope(posting(9, { title: ' ' })), /has no title/],
    [detailEnvelope(posting(9, { url: `https://evil.example/ar/empleo/${id}/job-9.html` })), /untrusted URL/],
    [detailEnvelope(posting(9, {
      description: '', requirements: '', incentiveCompensation: '',
    })), /has no narrative text/],
  ];
  for (const [payload, message] of cases) {
    await assert.rejects(
      provider.capturePosting(url, makeCtx(async () => payload)),
      message,
    );
  }
});

test('normalizes company, location, modality, description, date and canonical URL', async () => {
  const rows = [
    posting(1, {
      title: '  Pasante de Software  ',
      anonymousPublished: true,
      jobLocationType: 'hybrid',
      jobLocation: { address: { addressLocality: 'Buenos Aires', addressRegion: 'Buenos Aires', addressCountry: 'AR' } },
      description: '<p>Datos &amp; <strong>automatización</strong></p>',
    }),
    posting(2, {
      metaCompany: { name: 'Meta Company' },
      hiringOrganization: { name: 'Org Name', legalName: 'Org Legal' },
      jobLocationType: 'teleworking',
      jobLocation: { address: { addressRegion: 'Mendoza', addressCountry: 'AR' } },
    }),
    posting(3, {
      metaCompany: null,
      hiringOrganization: { name: 'Org Name', legalName: 'Org Legal' },
      jobLocationType: 'remote',
      jobLocation: null,
      datePosted: 'not-an-iso-date',
      dateCreated: '2026-09-29T12:34:56+00:00',
      dateUpdated: '2026-09-30T12:34:56+00:00',
    }),
    posting(4, {
      metaCompany: { name: ' ' },
      hiringOrganization: { name: '', legalName: 'Org Legal' },
      jobLocation: { address: { addressCountry: 'UY' } },
    }),
    posting(5, {
      metaCompany: null,
      hiringOrganization: null,
      datePosted: '2026-02-30T12:34:56+00:00',
    }),
  ];
  const jobs = await provider.fetch({}, makeCtx(async () => envelope(rows)));

  assert.deepEqual(jobs[0], {
    title: 'Pasante de Software',
    url: `https://www.universia.net/ar/empleo/${idFor(1)}/job-1.html`,
    company: '',
    location: 'Buenos Aires, Argentina, Hybrid',
    description: 'Datos & automatización',
    postedAt: Date.parse('2026-09-29T12:34:56.123456+00:00'),
  });
  assert.equal(jobs[1].company, 'Meta Company');
  assert.equal(jobs[1].location, 'Mendoza, Argentina, Remote');
  assert.equal(jobs[2].company, 'Org Name');
  assert.equal(jobs[2].location, '');
  assert.equal('postedAt' in jobs[2], false);
  assert.equal(jobs[3].company, 'Org Legal');
  assert.equal(jobs[3].location, 'UY');
  assert.equal(jobs[4].company, '');
  assert.equal('postedAt' in jobs[4], false);
  for (const job of jobs) {
    assert.deepEqual(Object.keys(job).sort(), ['company', 'description', 'location', 'postedAt', 'title', 'url'].filter((key) => key in job).sort());
  }
});

test('accepts a coherently empty catalogue', async () => {
  let calls = 0;
  const jobs = await provider.fetch({}, makeCtx(async () => {
    calls++;
    return envelope([], { total: 0, totalPages: 0 });
  }));
  assert.deepEqual(jobs, []);
  assert.equal(calls, 1);
});

test('normal scan fetches 100 + 100 + 72 with pacing and no detail requests', async () => {
  const requests = [];
  const sleeps = [];
  const jobs = await provider.fetch({}, makeCtx(async (url, opts) => {
    requests.push({ url, opts });
    return stable272(offsetFrom(url));
  }, { sleep: async (ms) => sleeps.push(ms) }));

  assert.equal(jobs.length, 272);
  assert.deepEqual(requests.map(({ url }) => offsetFrom(url)), [0, 100, 200]);
  assert.deepEqual(sleeps, [200, 200]);
  assert.equal(new Set(jobs.map((job) => job.url)).size, 272);
  assert.ok(requests.every(({ url }) => new URL(url).pathname === '/orientacion-job-posting/v1/api/job-posting'));
  assert.ok(requests.every(({ opts }) => opts.redirect === 'error' && opts.headers.accept === 'application/json'));
});

test('ctx.maxPages=1 observes one valid page without a global completeness check', async () => {
  const requests = [];
  const sleeps = [];
  const jobs = await provider.fetch({}, makeCtx(async (url) => {
    requests.push(url);
    return envelope(postings(0, 100), { total: 272, totalPages: 3 });
  }, { maxPages: 1, sleep: async (ms) => sleeps.push(ms) }));

  assert.equal(jobs.length, 100);
  assert.equal(requests.length, 1);
  assert.deepEqual(sleeps, []);
});

test('probe still rejects an invalid first envelope', async () => {
  await assert.rejects(
    provider.fetch({}, makeCtx(async () => ({ results: [] }), { maxPages: 1 })),
    /offset must be a non-negative integer/,
  );
});

test('normal safety limits are strict while probes ignore completion bounds', async () => {
  let calls = 0;
  const overDefault = envelope(postings(0, 100), { total: 5001, totalPages: 51 });
  await assert.rejects(provider.fetch({}, makeCtx(async () => { calls++; return overDefault; })), /above max_pages=50/);
  assert.equal(calls, 1);

  calls = 0;
  await assert.rejects(provider.fetch({ max_pages: 2 }, makeCtx(async () => { calls++; return stable272(0); })), /above max_pages=2/);
  assert.equal(calls, 1);

  const observed = await provider.fetch({ max_pages: 1 }, makeCtx(async () => stable272(0), { maxPages: 1 }));
  assert.equal(observed.length, 100);

  const complete = await provider.fetch({ max_pages: 3 }, makeCtx(async (url) => stable272(offsetFrom(url)), { sleep: async () => {} }));
  assert.equal(complete.length, 272);
});

test('rejects invalid entry.max_pages and ctx.maxPages before requesting', async () => {
  for (const maxPages of [0, -1, 1.5, '3', MAX_PAGES_CAP + 1]) {
    let calls = 0;
    await assert.rejects(
      provider.fetch({ max_pages: maxPages }, makeCtx(async () => { calls++; return envelope([]); })),
      /max_pages must be an integer/,
    );
    assert.equal(calls, 0);
  }
  for (const maxPages of [null, 0, -1, 1.5, '1']) {
    let calls = 0;
    await assert.rejects(
      provider.fetch({}, makeCtx(async () => { calls++; return envelope([]); }, { maxPages })),
      /ctx\.maxPages must be a positive integer/,
    );
    assert.equal(calls, 0);
  }
});

async function succeedsAfterOneDrift(firstAttemptPage) {
  let attempt = 0;
  const offsets = [];
  const jobs = await provider.fetch({}, makeCtx(async (url) => {
    const offset = offsetFrom(url);
    offsets.push(offset);
    if (offset === 0) attempt++;
    if (attempt === 1 && offset > 0) return firstAttemptPage(offset);
    return stable272(offset);
  }, { sleep: async () => {} }));
  assert.equal(jobs.length, 272);
  assert.equal(attempt, 2);
  return offsets;
}

test('restarts once when total changes between pages', async () => {
  const offsets = await succeedsAfterOneDrift((offset) => envelope(postings(offset, 100), {
    offset,
    total: 273,
    totalPages: 3,
  }));
  assert.deepEqual(offsets, [0, 100, 0, 100, 200]);
});

test('treats a coherently empty later offset after a shrink as restartable drift', async () => {
  const offsets = await succeedsAfterOneDrift((offset) => envelope([], {
    offset,
    total: 50,
    totalPages: 1,
  }));
  assert.deepEqual(offsets, [0, 100, 0, 100, 200]);
});

test('restarts once when totalPages changes between pages', async () => {
  await succeedsAfterOneDrift((offset) => envelope(postings(offset, 100), {
    offset,
    total: 301,
    totalPages: 4,
  }));
});

test('restarts once for a UUID repeated across pages', async () => {
  await succeedsAfterOneDrift((offset) => {
    const rows = postings(offset, 100);
    rows[0] = posting(0);
    return envelope(rows, { offset, total: 272, totalPages: 3 });
  });
});

test('restarts once when final unique count does not equal total', async () => {
  let attempt = 0;
  const jobs = await provider.fetch({}, makeCtx(async (url) => {
    const offset = offsetFrom(url);
    if (offset === 0) attempt++;
    if (attempt === 1 && offset === 200) {
      return envelope(postings(200, 71), { offset, total: 272, totalPages: 3 });
    }
    return stable272(offset);
  }, { sleep: async () => {} }));
  assert.equal(jobs.length, 272);
  assert.equal(attempt, 2);
});

test('fails closed when the restarted catalogue also drifts', async () => {
  const offsets = [];
  await assert.rejects(provider.fetch({}, makeCtx(async (url) => {
    const offset = offsetFrom(url);
    offsets.push(offset);
    if (offset === 0) return stable272(0);
    return envelope(postings(offset, 100), { offset, total: 273, totalPages: 3 });
  }, { sleep: async () => {} })), /remained inconsistent after one complete restart/);
  assert.deepEqual(offsets, [0, 100, 0, 100]);
});

test('structural errors on later pages fail immediately without a catalogue restart', async () => {
  const offsets = [];
  await assert.rejects(provider.fetch({}, makeCtx(async (url) => {
    const requested = offsetFrom(url);
    offsets.push(requested);
    if (requested === 0) return stable272(0);
    return envelope(postings(100, 100), { offset: 99, total: 272, totalPages: 3 });
  }, { sleep: async () => {} })), /does not match requested offset/);
  assert.deepEqual(offsets, [0, 100]);
});

test('rejects untrusted or malformed posting URLs and identifiers', async () => {
  const goodId = idFor(50);
  const badId = idFor(51);
  const cases = [
    posting(50, { url: `http://www.universia.net/ar/empleo/${goodId}/job.html` }),
    posting(50, { url: `https://evil.example/ar/empleo/${goodId}/job.html` }),
    posting(50, { url: `https://user:pass@www.universia.net/ar/empleo/${goodId}/job.html` }),
    posting(50, { url: `https://www.universia.net:444/ar/empleo/${goodId}/job.html` }),
    posting(50, { url: `https://www.universia.net/ar/trabajo/${goodId}/job.html` }),
    posting(50, { url: `https://www.universia.net/ar/empleo/${badId}/job.html` }),
    posting(50, { identifier: 'not-a-uuid', url: 'https://www.universia.net/ar/empleo/not-a-uuid/job.html' }),
  ];
  for (const row of cases) {
    await assert.rejects(provider.fetch({}, makeCtx(async () => envelope([row]))), /universia: posting/);
  }
});

test('rejects malformed envelopes', async () => {
  const valid = envelope([posting(60)]);
  const cases = [
    null,
    { offset: 0, size: 0, totalPages: 0, limit: 100, total: 0 },
    { ...valid, results: null },
    { ...valid, offset: -1 },
    { ...valid, offset: 0.5 },
    { ...valid, limit: 99 },
    { ...valid, size: 2 },
    { ...valid, totalPages: 2 },
    envelope([], { total: 1, totalPages: 1 }),
  ];
  for (const payload of cases) {
    await assert.rejects(provider.fetch({}, makeCtx(async () => payload)), /universia:/);
  }

  await assert.rejects(
    provider.fetch({}, makeCtx(async () => envelope([posting(60)], { offset: 100 }))),
    /does not match requested offset/,
  );
});

test('rejects malformed postings and duplicate UUIDs within one page', async () => {
  const cases = [
    null,
    posting(70, { title: ' ' }),
    posting(70, { url: undefined }),
    posting(70, { postingType: 'volunteer' }),
  ];
  for (const row of cases) {
    await assert.rejects(provider.fetch({}, makeCtx(async () => envelope([row]))), /universia:/);
  }

  await assert.rejects(
    provider.fetch({}, makeCtx(async () => envelope([posting(71), posting(71)]))),
    /duplicate identifier.*within offset/,
  );
});
