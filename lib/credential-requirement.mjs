const REQUIREMENT_PATTERNS = [
  /\b(?:must|required|mandatory)\b[^.\n;]{0,80}\b(?:license|licence|certification|certificate|security\s+clearance|work\s+authorization|work\s+permit)\b/i,
  /\b(?:license|licence|certification|certificate|security\s+clearance|work\s+authorization|work\s+permit)\b[^.\n;]{0,60}\b(?:required|mandatory|must\s+be\s+held)\b/i,
  /\bmust\s+(?:hold|have|possess|maintain)\b[^.\n;]{0,80}\b(?:license|licence|certification|certificate|security\s+clearance|work\s+authorization|work\s+permit)\b/i,
  /\b(?:must\s+be|are)\s+(?:legally\s+)?authorized\s+to\s+work\b/i,
  /\b(?:no|without)\s+(?:employment\s+)?visas?\s+sponsorship\b/i,
  /\b(?:unable|not\s+able)\s+to\s+sponsor\b[^.\n;]{0,50}\b(?:visas?|work\s+authorization)\b/i,
  /\b(?:licencia|matricula|certificacion|habilitacion|permiso\s+de\s+trabajo|autorizacion\s+laboral)\b[^.\n;]{0,60}\b(?:obligatori[oa]|requerid[oa]|excluyente)\b/i,
  /\b(?:debe|debera|requisito)\b[^.\n;]{0,80}\b(?:licencia|matricula|certificacion|habilitacion|permiso\s+de\s+trabajo|autorizacion\s+laboral)\b/i,
];

function normalize(value) {
  return String(value ?? '')
    .replaceAll('\u00a0', ' ')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractMandatoryCredentialRequirement(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return null;
  }

  const normalized = normalize(text);

  for (const pattern of REQUIREMENT_PATTERNS) {
    const match = pattern.exec(normalized);

    if (match) {
      return {
        evidence: match[0]
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180),
      };
    }
  }

  return null;
}
