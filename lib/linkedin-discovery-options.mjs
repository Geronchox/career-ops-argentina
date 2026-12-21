function parsePositiveInteger(raw, flag) {
  const value = Number(raw);

  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(
      `${flag} requires a positive integer.`
    );
  }

  return value;
}

function normalizeLinkedInJobUrl(raw) {
  let url;

  try {
    url = new URL(String(raw ?? ''));
  } catch {
    throw new TypeError(
      '--triage-url requires a valid LinkedIn job URL.'
    );
  }

  const linkedinHost =
    url.hostname === 'linkedin.com' ||
    url.hostname.endsWith('.linkedin.com');

  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !linkedinHost ||
    !/^\/jobs\/view\/[^/]+\/?$/.test(url.pathname)
  ) {
    throw new TypeError(
      '--triage-url requires a LinkedIn /jobs/view/ URL.'
    );
  }

  url.search = '';
  url.hash = '';

  return url.href;
}

function valueAfter(args, index, flag) {
  const value = args[index + 1];

  if (!value || value.startsWith('--')) {
    throw new TypeError(
      `${flag} requires a value.`
    );
  }

  return value;
}

export function parseLinkedInDiscoveryOptions(args) {
  let triage = false;
  let debug = false;
  let triageLimit = null;
  let triageUrl = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--triage') {
      triage = true;
      continue;
    }

    if (arg === '--debug') {
      debug = true;
      continue;
    }

    if (
      arg === '--triage-limit' ||
      arg.startsWith('--triage-limit=')
    ) {
      if (triageLimit !== null) {
        throw new TypeError(
          '--triage-limit may only be provided once.'
        );
      }

      const inline = arg.startsWith(
        '--triage-limit='
      );
      const raw = inline
        ? arg.slice('--triage-limit='.length)
        : valueAfter(args, i, '--triage-limit');

      triageLimit = parsePositiveInteger(
        raw,
        '--triage-limit'
      );

      if (!inline) {
        i++;
      }

      continue;
    }

    if (
      arg === '--triage-url' ||
      arg.startsWith('--triage-url=')
    ) {
      if (triageUrl !== null) {
        throw new TypeError(
          '--triage-url may only be provided once.'
        );
      }

      const inline = arg.startsWith(
        '--triage-url='
      );
      const raw = inline
        ? arg.slice('--triage-url='.length)
        : valueAfter(args, i, '--triage-url');

      triageUrl = normalizeLinkedInJobUrl(raw);

      if (!inline) {
        i++;
      }

      continue;
    }

    throw new TypeError(
      `Unknown option: ${arg}`
    );
  }

  if (
    triageUrl !== null &&
    triageLimit !== null
  ) {
    throw new TypeError(
      '--triage-url cannot be combined with --triage-limit.'
    );
  }

  return {
    debug,
    triageLimit,
    triageUrl,
    triageRequested:
      triage ||
      triageLimit !== null ||
      triageUrl !== null,
  };
}
