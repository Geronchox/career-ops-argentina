import { isClosedJobText } from './job-liveness.mjs';

const WORKPLACE_LABELS = new Map([
  ['remote', 'remote'],
  ['en remoto', 'remote'],
  ['remoto', 'remote'],
  ['hybrid', 'hybrid'],
  ['hibrido', 'hybrid'],
  ['hybrido', 'hybrid'],
  ['on-site', 'onsite'],
  ['onsite', 'onsite'],
  ['presencial', 'onsite'],
]);

const OPEN_APPLICATION_LABELS = new Set([
  'apply',
  'apply now',
  'easy apply',
  'solicitar',
  'solicitud sencilla',
  'postularme',
  'aplicar',
]);

function normalize(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizedLines(values) {
  return values
    .flatMap(value => String(value ?? '').split('\n'))
    .map(normalize)
    .filter(Boolean);
}

function workplaceFromStructuredPosting(jobPosting) {
  const values = Array.isArray(jobPosting?.jobLocationType)
    ? jobPosting.jobLocationType
    : [jobPosting?.jobLocationType];

  const normalized = values
    .map(normalize)
    .filter(Boolean);

  if (normalized.some(value =>
    value.includes('telecommute') ||
    value.includes('remote')
  )) {
    return 'remote';
  }

  if (normalized.some(value =>
    value.includes('hybrid') ||
    value.includes('hibrido')
  )) {
    return 'hybrid';
  }

  if (normalized.some(value =>
    value.includes('on-site') ||
    value.includes('onsite') ||
    value.includes('presencial')
  )) {
    return 'onsite';
  }

  return 'unknown';
}

function isExpired(validThrough, now) {
  const expiry = Date.parse(String(validThrough ?? ''));

  return Number.isFinite(expiry) && expiry < now.getTime();
}

export function extractLinkedInJobMetadata({
  headerText = '',
  labels = [],
  jobPosting = null,
  hasApplyControl,
  hasJobContent,
  now = new Date(),
} = {}) {
  const lines = normalizedLines([
    headerText,
    ...(Array.isArray(labels) ? labels : []),
  ]);

  const workplaceMatches = new Set(
    lines
      .map(line => WORKPLACE_LABELS.get(line))
      .filter(Boolean)
  );

  let workplaceType = workplaceMatches.size === 1
    ? [...workplaceMatches][0]
    : 'unknown';
  let workplaceEvidence = workplaceType === 'unknown'
    ? 'none'
    : 'explicit_label';

  if (workplaceType === 'unknown') {
    workplaceType = workplaceFromStructuredPosting(jobPosting);

    if (workplaceType !== 'unknown') {
      workplaceEvidence = 'structured_job_location_type';
    }
  }

  const statusText = [headerText, ...labels]
    .filter(Boolean)
    .join('\n');

  let applicationStatus = 'unknown';
  let applicationEvidence = 'none';

  if (isClosedJobText(statusText)) {
    applicationStatus = 'closed';
    applicationEvidence = 'explicit_closed_text';
  } else if (isExpired(jobPosting?.validThrough, now)) {
    applicationStatus = 'closed';
    applicationEvidence = 'expired_valid_through';
  } else if (
    hasApplyControl === true ||
    lines.some(line => OPEN_APPLICATION_LABELS.has(line))
  ) {
    applicationStatus = 'open';
    applicationEvidence = 'apply_control';
  } else if (jobPosting && hasApplyControl === false) {
    // A parsed schema.org JobPosting proves that this is the real job page.
    // LinkedIn renders an application control for active public postings; when
    // that control is absent after hydration, the posting is no longer
    // actionable even if the guest DOM omits its visible "closed" banner.
    applicationStatus = 'closed';
    applicationEvidence = 'structured_posting_without_apply';
  } else if (
    hasJobContent === true &&
    hasApplyControl === false
  ) {
    // Some LinkedIn guest pages omit both the visible closed banner and JSON-LD.
    // A real, hydrated JD without any apply control is still non-actionable.
    // Requiring verified job content prevents login walls and generic error
    // pages from being mislabeled as closed postings.
    applicationStatus = 'closed';
    applicationEvidence = 'job_content_without_apply';
  }

  return {
    applicationStatus,
    workplaceType,
    evidence: {
      applicationStatus: applicationEvidence,
      workplaceType: workplaceEvidence,
    },
  };
}
