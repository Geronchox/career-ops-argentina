// Test-only transport. Never falls through to the network.
import { appendFileSync } from 'node:fs';
import { ORIGIN, A, B, C, BODY, postingUrl, card, detail } from './hiringroom-pages.mjs';

const nativeTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, delay, ...args) => nativeTimeout(fn, delay === 2000 ? 0 : delay, ...args);
globalThis.fetch = async input => {
  const url = String(input);
  if (process.env.HIRINGROOM_TEST_REQUESTS) appendFileSync(process.env.HIRINGROOM_TEST_REQUESTS, url + '\n');
  if (url === ORIGIN + '/robots.txt') return new Response('User-agent: *\nAllow: /');
  if (url === ORIGIN + '/jobs') return new Response(card(A) + card(C, 'Senior Manager') + '<a href="?page=2">2</a>');
  if (url === ORIGIN + '/jobs?page=2') return new Response(card(A) + card(B, 'Desarrollador QA Junior'));
  if (url === postingUrl(A)) {
    if (process.env.HIRINGROOM_TEST_DENIED === '1') return new Response('denied', { status: 403, statusText: 'Forbidden' });
    return new Response(detail('Desarrollador Junior', BODY));
  }
  if (url === postingUrl(B)) return new Response(detail('Desarrollador QA Junior', 'COBOL maintenance and support. '.repeat(12)));
  throw new Error('Unexpected HiringRoom fixture request: ' + url);
};
