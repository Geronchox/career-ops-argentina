import { DEFAULT_TRIAGE_CONFIG } from './triage-config.mjs';

const WORKPLACE_TYPES = new Set([
  'remote',
  'hybrid',
  'onsite',
  'unknown',
]);

function normalize(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function isCordobaCapitalLocation(value) {
  const location = normalize(value);

  if (!location) {
    return false;
  }

  if (location.includes('cordoba capital')) {
    return true;
  }

  return location.split(',')[0].trim() === 'cordoba';
}

function isAllowedOnsiteCity(value, cities) {
  const location = normalize(value);
  const firstPart = location.split(',')[0].trim().replace(/ capital$/, '');
  return cities.some(city => {
    const normalizedCity = normalize(city).replace(/ capital$/, '');
    return firstPart === normalizedCity;
  });
}

function hasSpecificListingLocation(value) {
  const location = normalize(value);

  if (!location) {
    return false;
  }

  return ![
    'argentina',
    'latin america',
    'latam',
    'cordoba province, argentina',
    'provincia de cordoba, argentina',
  ].includes(location);
}

function explicitWorkplaceInDescription(description) {
  const labels = new Map([
    ['remoto', 'remote'], ['en remoto', 'remote'], ['remote', 'remote'],
    ['hibrido', 'hybrid'], ['hybrid', 'hybrid'],
    ['presencial', 'onsite'], ['on-site', 'onsite'], ['onsite', 'onsite'],
  ]);
  const matches = new Set();
  for (const line of String(description ?? '').split('\n')) {
    const match = normalize(line).match(
      /^(?:[-*•]\s*)?(?:modalidad(?: de trabajo)?|work(?:place| arrangement| model| modality))\s*:?\s+#?(?:100%\s+)?(remoto|en remoto|remote|hibrido|hybrid|presencial|on-site|onsite)\.?$/
    );
    if (match) matches.add(labels.get(match[1]));
  }
  return matches.size === 1 ? [...matches][0] : 'unknown';
}

export function evaluateLocation({
  listingLocation = '',
  workplaceType = 'unknown',
  modelScore = 3,
  reviewUnverified = false,
  description = '',
} = {}, onsiteCities = DEFAULT_TRIAGE_CONFIG.onsiteCities) {
  const normalizedType = normalize(workplaceType).replace('on-site', 'onsite');
  let type = WORKPLACE_TYPES.has(normalizedType)
    ? normalizedType
    : 'unknown';
  const fallbackScore = Number.isFinite(Number(modelScore))
    ? Math.max(1, Math.min(5, Number(modelScore)))
    : 3;

  if (reviewUnverified && type === 'unknown') {
    type = explicitWorkplaceInDescription(description);
  }

  if (type === 'remote') {
    return { score: 5, hardDq: false };
  }

  if (type === 'unknown') {
    if (reviewUnverified && !isAllowedOnsiteCity(listingLocation, onsiteCities)) {
      return { score: Math.min(fallbackScore, 3), hardDq: false, needsReview: true };
    }
    return { score: fallbackScore, hardDq: false };
  }

  if (!hasSpecificListingLocation(listingLocation)) {
    if (reviewUnverified) return { score: Math.min(fallbackScore, 3), hardDq: false, needsReview: true };
    return { score: fallbackScore, hardDq: false };
  }

  if (!isAllowedOnsiteCity(listingLocation, onsiteCities)) {
    return { score: 1, hardDq: true };
  }

  return {
    score: type === 'hybrid' ? 4 : 3.5,
    hardDq: false,
  };
}
