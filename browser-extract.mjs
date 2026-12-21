#!/usr/bin/env node
/**
 * browser-extract.mjs — headless Playwright reader for the scan / JD-extraction
 * path (the opt-in alternative to the browser MCP; see #1449).
 *
 * The token cost of the MCP path is `browser_snapshot` streaming a page's whole
 * accessibility tree back to the model on every navigate. This helper renders
 * the same page headlessly and returns COMPACT JSON — just the fields the agent
 * needs — so the model processes a small result instead of a full snapshot.
 *
 * STRICTLY READ-ONLY: it navigates and reads the DOM. No clicks, typing, or form
 * fills — that boundary is exactly what keeps this separate from `apply`.
 *
 * Usage:
 *   node browser-extract.mjs <url> [--mode jd|listing] [--max N] [--max-chars N] [--timeout MS]
 *
 * `--max-chars` overrides the jd-mode text cap (default 12000) — raise it when a
 * long JD would otherwise be truncated at the tail, at the cost of more tokens.
 *
 * Modes:
 *   jd (default) — one posting page → { url, title, text, metadata? }. `text`
 *                  is the main visible text, whitespace-collapsed and
 *                  length-capped. LinkedIn results also include application
 *                  status and workplace type from explicit UI or structured\n *                  JobPosting data when available.
 *   listing      — a careers/board page → { url, jobs: [{ title, url }] }. Visible
 *                  anchors that look like individual postings, deduped. For scan
 *                  Level 1 (reading a company's open roles).
 *
 * Output: compact JSON to stdout. Exit 0 on success; exit 1 on a hard error,
 * printing `{ "error": "...", "code": "..." }` (so a caller/mode can fall back
 * to the MCP path silently). Reuses liveness-browser.mjs's SSRF host guard and
 * realistic-UA context so it isn't instantly bot-walled.
 */

import { readFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import * as yaml from 'js-yaml';
import { LIVENESS_CONTEXT_OPTIONS, rejectPrivateOrInvalid } from './liveness-browser.mjs';
import { flagValue, hasFlag, validateFlags } from './lib/cli-flags.mjs';
import {
  extractLinkedInJobMetadata,
} from './lib/linkedin-job-metadata.mjs';

const CAREER_OPS = dirname(fileURLToPath(import.meta.url));

const DEFAULT_TIMEOUT_MS = 15_000;
const HYDRATION_WAIT_MS = 2_000;
const JD_TEXT_CAP = 12_000;     // plenty for a JD; a fraction of a full snapshot
const DEFAULT_LISTING_MAX = 200;

// Anchor labels that are navigation chrome, not job postings. Kept small and
// lowercase; matched against the trimmed label.
const NAV_LABEL_STOPWORDS = new Set([
  'home', 'about', 'about us', 'contact', 'contact us', 'login', 'log in', 'sign in',
  'sign up', 'register', 'privacy', 'privacy policy', 'terms', 'cookies', 'cookie policy',
  'careers', 'jobs', 'search', 'menu', 'back', 'next', 'previous', 'apply', 'apply now',
  'learn more', 'read more', 'faq', 'blog', 'news', 'help', 'support', 'english',
]);

/**
 * Resolve the configured scan extractor: `cli` (this helper) or `mcp` (default).
 * Reads `scan.extractor` from config/profile.yml; anything unrecognized — or a
 * missing/unreadable file — yields `mcp` so behavior never breaks. Exported so
 * doctor.mjs reports the same value.
 * @param {string} [profilePath]
 * @returns {'cli'|'mcp'}
 */
export function resolveExtractorMode(profilePath = join(CAREER_OPS, 'config/profile.yml')) {
  try {
    if (!existsSync(profilePath)) return 'mcp';
    const raw = yaml.load(readFileSync(profilePath, 'utf-8')) || {};
    const v = raw?.scan?.extractor;
    return v === 'cli' ? 'cli' : 'mcp';
  } catch {
    return 'mcp';
  }
}

// Collapse runs of whitespace and cap length so the JD text stays compact.
export function compactText(s, cap = JD_TEXT_CAP) {
  const text = String(s ?? '').replace(/[ \t ]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

/**
 * Shape a JD-mode result from the raw DOM read. Pure — exported for tests.
 * @param {{ title?: string, text?: string, headerText?: string, labels?: string[], jobPosting?: object|null, hasApplyControl?: boolean, hasJobContent?: boolean }} raw
 * @param {string} finalUrl
 */
export function normalizeJd(raw, finalUrl, textCap = JD_TEXT_CAP) {
  const result = {
    url: finalUrl,
    title: compactText(raw?.title || '', 300),
    text: compactText(raw?.text || '', textCap),
  };

  let hostname = '';

  try {
    hostname = new URL(finalUrl).hostname.toLowerCase();
  } catch {
    // finalUrl was already validated by the caller. Keep the
    // generic shape if normalizeJd is used directly in a test.
  }

  if (hostname.includes('linkedin.com')) {
    result.metadata =
      extractLinkedInJobMetadata(raw);
  }

  return result;
}

/**
 * Shape a listing-mode result: keep visible anchors that look like individual
 * job postings, deduped by resolved URL, capped at `max`. Pure — exported for
 * tests. Anchors are dropped when the label is empty/too short or a nav
 * stopword, or the href isn't a resolvable http(s) URL.
 * @param {Array<{ href?: string, label?: string }>} anchors
 * @param {string} finalUrl - the page URL, used as the base to resolve relatives
 * @param {number} [max]
 */
export function normalizeListing(anchors, finalUrl, max = DEFAULT_LISTING_MAX) {
  const jobs = [];
  const seen = new Set();
  for (const a of Array.isArray(anchors) ? anchors : []) {
    const label = String(a?.label ?? '').replace(/\s+/g, ' ').trim();
    if (label.length < 3 || NAV_LABEL_STOPWORDS.has(label.toLowerCase())) continue;

    let url;
    try {
      url = new URL(String(a?.href ?? ''), finalUrl).href;
    } catch {
      continue;
    }
    if (!/^https?:$/.test(new URL(url).protocol)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    jobs.push({ title: label, url });
    if (jobs.length >= max) break;
  }
  return { url: finalUrl, jobs };
}

const VALUE_FLAGS = ['--mode', '--max', '--max-chars', '--timeout'];
const KNOWN_FLAGS = [...VALUE_FLAGS, '--help', '-h'];

// One synopsis, used by both --help and the no_url error, so the two cannot
// drift apart: the error's own copy already omitted --timeout.
const USAGE_SYNOPSIS = 'browser-extract.mjs <url> [--mode jd|listing] [--max N] [--max-chars N] [--timeout MS]';

const USAGE = `Usage:
  node ${USAGE_SYNOPSIS}

  --mode jd|listing   jd (default) returns { url, title, text }; listing returns { url, jobs }
  --max N             listing: maximum postings to return (default ${DEFAULT_LISTING_MAX})
  --max-chars N       jd: text cap (default ${JD_TEXT_CAP}); raise it for a long JD
  --timeout MS        navigation timeout (default ${DEFAULT_TIMEOUT_MS})
  --help, -h          Show this help`;

/**
 * Parse CLI args into { url, mode, max, maxChars, timeout }.
 *
 * Value reads go through lib/cli-flags.mjs so BOTH accepted forms reach the
 * extractor. The hand-rolled loop this replaces matched tokens exactly against
 * its own `FLAGS` set, so `--max-chars=50000` was never recognized as a flag:
 * it fell to the `!tok.startsWith('--')` branch, was not the URL either, and
 * the run silently proceeded at the 12000 default — a JD truncated at the tail
 * for a caller who explicitly asked for more. Same silent-wrong-answer shape as
 * the `--from=…` class in #2401/#2402 that lib/cli-flags.mjs exists to end.
 *
 * The URL is still found positionally, and an explicit `0` is still honored
 * rather than silently replaced by the default.
 *
 * @param {string[]} argv - process.argv.slice(2)
 */
export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];

  // A value token consumed by a space-separated flag is not the URL. Mirrors
  // validateFlags' own adjacency rule: only a token that does not itself start
  // with `--` is treated as a value, so `--mode --max 5` leaves `--max` to be
  // reported rather than swallowed as the mode.
  const consumed = new Set();
  args.forEach((a, i) => {
    if (VALUE_FLAGS.includes(a) && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) {
      consumed.add(i + 1);
    }
  });

  let url;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (typeof tok !== 'string' || consumed.has(i)) continue;
    if (!tok.startsWith('-') && url === undefined) url = tok;
  }

  // Each numeric read keeps its own range rule: `--max` admits 0 (a listing
  // capped at nothing is a meaningful request), the other two do not.
  const num = (flag, ok, fallback) => {
    if (!hasFlag(args, flag)) return fallback;
    const n = Number(flagValue(args, flag));
    return Number.isInteger(n) && ok(n) ? n : fallback;
  };

  const modeVal = hasFlag(args, '--mode') ? flagValue(args, '--mode') : undefined;

  return {
    url,
    mode: modeVal == null ? 'jd' : modeVal,
    max: num('--max', (n) => n >= 0, DEFAULT_LISTING_MAX),
    maxChars: num('--max-chars', (n) => n > 0, JD_TEXT_CAP),
    timeout: num('--timeout', (n) => n > 0, DEFAULT_TIMEOUT_MS),
  };
}

// Read the raw DOM inside the page: title, main visible text, and visible
// anchors. Runs in the browser context; returns plain data only.
async function readDom(page) {
  return page.evaluate(() => {
    const heading = document.querySelector('h1');
    const title = (
      heading?.innerText ||
      document.title ||
      ''
    ).trim();

    const isVisible = (element) => {
      const style = window.getComputedStyle(element);

      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        element.getClientRects().length > 0
      );
    };

    // LinkedIn's guest DOM often omits the visual workplace/status badges that
    // an authenticated browser shows. schema.org JobPosting survives that
    // difference and gives us a deterministic source for remote work and
    // expiration without asking the model to infer either.
    const findJobPosting = (value) => {
      if (Array.isArray(value)) {
        for (const item of value) {
          const found = findJobPosting(item);
          if (found) return found;
        }

        return null;
      }

      if (!value || typeof value !== 'object') {
        return null;
      }

      const types = Array.isArray(value['@type'])
        ? value['@type']
        : [value['@type']];

      if (types.some(type =>
        String(type ?? '').toLowerCase() === 'jobposting'
      )) {
        return value;
      }

      for (const child of Object.values(value)) {
        const found = findJobPosting(child);
        if (found) return found;
      }

      return null;
    };

    let jobPosting = null;

    for (const script of document.querySelectorAll(
      'script[type="application/ld+json"]'
    )) {
      try {
        const found = findJobPosting(
          JSON.parse(script.textContent || '')
        );

        if (found) {
          jobPosting = {
            jobLocationType:
              found.jobLocationType ?? null,
            validThrough:
              found.validThrough ?? null,
          };
          break;
        }
      } catch {
        // A malformed, unrelated JSON-LD block must not fail extraction.
      }
    }

    // Search every interactive control, including hidden responsive copies.
    // Requiring an actual button/link avoids interpreting prose such as
    // "applicants should..." as an open application signal.
    const hasApplyControl = Array.from(
      document.querySelectorAll(
        'button, a[href], [role="button"]'
      )
    ).some(element => {
      const label = [
        element.innerText,
        element.textContent,
        element.getAttribute('aria-label'),
        element.getAttribute('title'),
      ]
        .filter(Boolean)
        .join(' ')
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();

      return /(^|\b)(apply|solicitar|solicitud sencilla|postularme|aplicar)(\b|$)/.test(label);
    });

    // Capture the compact card around the current job title.
    // LinkedIn renders status and workplace badges outside the
    // description text, so relying only on <main>.innerText can
    // miss them.
    let headerRoot = heading;

    for (
      let current = heading?.parentElement;
      current && current !== document.body;
      current = current.parentElement
    ) {
      const candidateText =
        (current.innerText || '').trim();

      if (candidateText.length > 2_000) {
        break;
      }

      if (candidateText) {
        headerRoot = current;
      }
    }

    const headerText =
      (headerRoot?.innerText || '').trim();

    const labels = headerRoot
      ? [
          ...new Set(
            Array.from(
              headerRoot.querySelectorAll(
                'button, a, span, li, [role="button"]'
              )
            )
              .filter(isVisible)
              .map(element =>
                (element.innerText || '').trim()
              )
              .filter(label =>
                label.length > 0 &&
                label.length <= 100
              )
          ),
        ]
      : [];

    // Main text: prefer <main>/[role=main]/<article>, else body; strip nav chrome.
    const root =
      document.querySelector('main, [role="main"], article') || document.body;
    let text = '';

    if (root) {
      const clone = root.cloneNode(true);

      clone
        .querySelectorAll(
          'script, style, nav, header, footer, noscript'
        )
        .forEach(element => element.remove());

      text = clone.innerText || '';
    }

    // Confirm that this is a hydrated job detail page before allowing absence
    // of an Apply control to mean "closed". Prefer known LinkedIn description
    // containers; the length fallback covers layout variants without matching
    // a short login wall or generic error page.
    const descriptionRoot = document.querySelector([
      '.show-more-less-html__markup',
      '.description__text',
      '.jobs-description__content',
      '.jobs-description-content__text',
      '[data-test-id*="job-description"]',
    ].join(', '));
    const descriptionText =
      (descriptionRoot?.innerText || '').trim();
    const hasJobContent = Boolean(
      heading &&
      (
        descriptionText.length >= 200 ||
        text.trim().length >= 1_000
      )
    );

    const anchors = Array.from(
      document.querySelectorAll('a[href]')
    )
      .filter(element => {
        if (element.closest('nav, header, footer')) {
          return false;
        }

        return isVisible(element);
      })
      .map(element => ({
        href: element.getAttribute('href') || '',
        label: (element.innerText || '').trim(),
      }));

    return {
      title,
      text,
      anchors,
      headerText,
      labels,
      jobPosting,
      hasApplyControl,
      hasJobContent,
    };
  });
}



function extractorError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export async function createExtractorBrowser() {
  let chromium;

  try {
    ({ chromium } = await import('playwright'));
  } catch {
    throw extractorError('playwright not installed', 'no_playwright');
  }

  return chromium.launch({ headless: true });
}

export async function createExtractorPage(browser) {
  const context = await browser.newContext(LIVENESS_CONTEXT_OPTIONS);

  await context.route('**/*', (route) => {
    if (rejectPrivateOrInvalid(route.request().url())) {
      return route.abort('blockedbyclient');
    }

    return route.continue();
  });

  const page = await context.newPage();

  return {
    context,
    page,

    async close() {
      await context.close();
    },
  };
}

export async function createExtractorSession() {
  const browser = await createExtractorBrowser();

  try {
    const pageSession = await createExtractorPage(browser);

    return {
      browser,
      context: pageSession.context,
      page: pageSession.page,

      async close() {
        await browser.close();
      },
    };
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

export async function extractWithPage(
  page,
  url,
  { mode, max, maxChars, timeout }
) {
  const guard = rejectPrivateOrInvalid(url);

  if (guard) {
    throw extractorError(guard.reason, guard.code);
  }

  await page.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout,
  });

  await page.waitForTimeout(HYDRATION_WAIT_MS);

  const finalUrl = page.url();
  const finalGuard = rejectPrivateOrInvalid(finalUrl);

  if (finalGuard) {
    throw extractorError(
      `blocked final URL: ${finalGuard.reason}`,
      finalGuard.code
    );
  }

  const raw = await readDom(page);

  return mode === 'listing'
    ? normalizeListing(raw.anchors, finalUrl, max)
    : normalizeJd(raw, finalUrl, maxChars);
}







async function main() {
  const args = process.argv.slice(2);

  // Before anything launches a browser, because each of these used to fail in a
  // way that named the wrong thing (measured on 764f20f8):
  //   `--max-char 5000 <url>`  the typo was skipped, `5000` became the URL and
  //                            the real one was discarded — reported as
  //                            `invalid URL`, which is not what was wrong.
  //   `<url> --bogus`          skipped entirely; the scan ran and exited 0.
  //   `--help`                 exit 1 with a `no_url` error, never usage.
  //   `-h`                     one dash, so it was read AS the URL: `invalid URL`.
  // requireOperand: this script has nothing more specific to say about a missing
  // operand than the shared message, and without it `--max-chars --help` prints
  // usage and exits 0 with the malformed flag never reported (the ordering
  // CodeRabbit caught on #2961).
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });

  const { url, mode, max, maxChars, timeout } = parseArgs(args);

  if (!url) {
    console.error(JSON.stringify({ error: `usage: ${USAGE_SYNOPSIS}`, code: 'no_url' }));
    process.exit(1);
  }
  if (mode !== 'jd' && mode !== 'listing') {
    console.error(JSON.stringify({ error: `unknown mode "${mode}" (expected jd|listing)`, code: 'bad_mode' }));
    process.exit(1);
  }

  const guard = rejectPrivateOrInvalid(url);
  if (guard) {
    console.error(JSON.stringify({ error: guard.reason, code: guard.code }));
    process.exit(1);
  }



  let session;

  try {
    session = await createExtractorSession();

    const result = await extractWithPage(
      session.page,
      url,
      {
        mode,
        max,
        maxChars,
        timeout,
      }
    );

    process.stdout.write(JSON.stringify(result));
  } catch (err) {
    const code = err.code || 'navigation_error';

    const message =
      code === 'navigation_error'
        ? `navigation error: ${String(err.message).split('\n')[0]}`
        : err.message;

    console.error(JSON.stringify({
      error: message,
      code,
    }));

    process.exitCode = 1;
  } finally {
    if (session) {
      await session.close().catch(() => {});
    }
  }
}

// Only run main() when invoked directly, not when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
