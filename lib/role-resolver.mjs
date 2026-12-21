function cleanTitle(value) {
  return String(value ?? '')
    .trim();
}

function normalizeTitle(value) {
  return cleanTitle(value)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Prefer a more specific model title only when the JD itself proves it and the
 * title extends the trusted listing title. This preserves level markers such
 * as "II" or "Senior" without accepting an unrelated model invention.
 */
export function resolveTrustedRole({
  listingRole,
  modelRole,
  jdText,
} = {}) {
  const listing = cleanTitle(listingRole);
  const model = cleanTitle(modelRole);

  if (!listing) {
    return model || 'Unknown';
  }

  if (!model || typeof jdText !== 'string') {
    return listing;
  }

  const normalizedListing =
    normalizeTitle(listing);
  const normalizedModel =
    normalizeTitle(model);
  const normalizedJd =
    normalizeTitle(jdText);

  if (
    !normalizedListing ||
    !normalizedModel ||
    normalizedModel === normalizedListing ||
    normalizedModel.length <=
      normalizedListing.length
  ) {
    return listing;
  }

  const paddedModel =
    ` ${normalizedModel} `;
  const paddedListing =
    ` ${normalizedListing} `;
  const paddedJd =
    ` ${normalizedJd} `;

  const extendsListing =
    paddedModel.includes(paddedListing);

  const appearsInJd =
    paddedJd.includes(paddedModel);

  return extendsListing && appearsInJd
    ? model
    : listing;
}
