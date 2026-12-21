/**
 * jd-cleaner.mjs
 *
 * Limpia texto extraído de portales de empleo antes de enviarlo
 * al modelo de triage.
 *
 * Objetivo:
 * - reducir ruido;
 * - conservar información útil de la oferta;
 * - permitir reglas genéricas;
 * - permitir reglas específicas por portal.
 */

export function cleanJobText(text, sourceUrl = '') {
  let cleaned = normalizeText(text);

  const hostname = getHostname(sourceUrl);

  cleaned = cleanGenericNoise(cleaned);

  if (hostname.includes('linkedin.com')) {
    cleaned = cleanLinkedIn(cleaned);
  }

  return cleaned.trim();
}


function normalizeText(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function getHostname(sourceUrl) {
  try {
    return new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function cleanGenericNoise(text) {
  return text;
}

// LinkedIn

function cleanLinkedIn(text) {
  let cleaned = text;

  const tailMarkers = [
    '\nReferrals increase your chances',
    '\nGet notified about new',
    '\nSimilar jobs',
  ];

  let earliestIndex = -1;

  for (const marker of tailMarkers) {
    const index = cleaned.indexOf(marker);

    if (index !== -1 && (earliestIndex === -1 || index < earliestIndex)) {
      earliestIndex = index;
    }
  }

  if (earliestIndex !== -1) {
    cleaned = cleaned.slice(0, earliestIndex);
  }


const noiseLines = new Set([
  'Be among the first 25 applicants',
  'Report this job',
  'Show more',
  'Show less',

  'Use AI to assess how you fit',
  'Get AI-powered advice on this job and more exclusive features.',
  'Am I a good fit for this job?',
  'Tailor my resume',
  'Sign in to access AI-powered advices',
  'Sign in to evaluate your skills',
  'Sign in to tailor your resume',

  'Email or phone',
  'Password',
  'Show',
  'Forgot password?',
  'Sign in',
  'Sign in with Email',
  'or',
  'New to LinkedIn? Join now',
  'By clicking Continue to join or sign in, you agree to LinkedIn’s User Agreement, Privacy Policy, and Cookie Policy.',
]);

cleaned = cleaned
  .split('\n')
  .filter(line => {
    if (noiseLines.has(line)) return false;
    if (/^\d+\s+(minute|minutes|hour|hours|day|days|week|weeks|month|months)\s+ago$/i.test(line)) {
      return false;
    }
    if (/^See who .+ has hired for this role$/i.test(line)) {
      return false;
    }
    return true;
  })
  .join('\n');

let lines = cleaned.split('\n');

const metadataLabels = new Set([
  'Seniority level',
]);

lines = lines.filter((line, index, originalLines) => {
  if (metadataLabels.has(line)) {
    return false;
  }

  if (index > 0 && metadataLabels.has(originalLines[index - 1])) {
    return false;
  }

  return true;
});



if (
  lines.length >= 6 &&
  lines[0] === lines[3] &&
  lines[1] === lines[4] &&
  lines[2] === lines[5]
) {
  lines.splice(3, 3);
}

cleaned = lines.join('\n');


  return cleaned.trim();
}
