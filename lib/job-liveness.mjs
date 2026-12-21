const CLOSED_APPLICATION_PATTERNS = [
  'no longer accepting applications',
  'applications are closed',
  'application period has ended',
  'job is closed',
  'job is no longer available',
  'position has been filled',

  'ya no se aceptan solicitudes',
  'no se reciben mas solicitudes',
  'este empleo ya no esta disponible',
  'este trabajo ya no esta disponible',

  'nao aceita mais candidaturas',
  'nao estamos mais aceitando candidaturas',
];

function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function isClosedJobText(text) {
  const normalized = normalizeText(text);

  return CLOSED_APPLICATION_PATTERNS.some(
    pattern => normalized.includes(pattern)
  );
}
