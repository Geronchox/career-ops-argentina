// scan-filter-policy.mjs — pure validation and resolution for per-source
// scan filter profiles. This module deliberately knows nothing about matcher
// compilation: scan.mjs owns compiled predicates, while validate-portals.mjs
// reuses the same structural contract without importing the scanner.

export const FILTER_PROFILE_ALLOWED_KEYS = Object.freeze([
  'title_filter',
  'content_filter',
]);

export const TITLE_FILTER_FIELDS = Object.freeze([
  'positive',
  'negative',
  'seniority_boost',
]);

export const CONTENT_FILTER_FIELDS = Object.freeze([
  'positive',
  'negative',
  'by_title_keyword',
]);

const CONTENT_RULE_FIELDS = Object.freeze(['positive', 'negative']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function add(list, path, message) {
  list.push({ path, message });
}

function validateKeywordList(value, path, errors, { requireArray = false } = {}) {
  if (value === undefined || value === null) return;
  if (requireArray && !Array.isArray(value)) {
    add(errors, path, 'keyword list must be an array');
    return;
  }
  const arr = Array.isArray(value) ? value : [value];
  for (const [idx, item] of arr.entries()) {
    if (typeof item !== 'string') {
      add(errors, `${path}[${idx}]`, 'keyword must be a string');
      continue;
    }
    if (item.trim() === '') add(errors, `${path}[${idx}]`, 'keyword must not be empty');
  }
}

function rejectUnknownFields(value, path, allowed, errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      add(errors, `${path}.${key}`, `unknown field - expected one of ${allowed.join(', ')}`);
    }
  }
}

/**
 * Validate one title_filter block using the scanner's existing keyword-list
 * semantics. Unknown fields can be rejected for the stricter profile scope
 * without changing compatibility for historical global blocks.
 */
export function validateTitleFilterBlock(
  value,
  path,
  errors,
  { rejectUnknown = false, requireArrays = false } = {},
) {
  if (!isObject(value)) {
    add(errors, path, 'title_filter must be an object');
    return;
  }
  if (rejectUnknown) rejectUnknownFields(value, path, TITLE_FILTER_FIELDS, errors);
  validateKeywordList(value.positive, `${path}.positive`, errors, { requireArray: requireArrays });
  validateKeywordList(value.negative, `${path}.negative`, errors, { requireArray: requireArrays });
  validateKeywordList(value.seniority_boost, `${path}.seniority_boost`, errors, { requireArray: requireArrays });
}

/** Validate one content_filter block and its optional title-keyword rules. */
export function validateContentFilterBlock(
  value,
  path,
  titleFilter,
  errors,
  warnings,
  { rejectUnknown = false } = {},
) {
  if (!isObject(value)) {
    add(errors, path, 'content_filter must be an object');
    return;
  }
  if (rejectUnknown) rejectUnknownFields(value, path, CONTENT_FILTER_FIELDS, errors);
  validateKeywordList(value.positive, `${path}.positive`, errors);
  validateKeywordList(value.negative, `${path}.negative`, errors);

  if (value.by_title_keyword === undefined) return;
  if (!isObject(value.by_title_keyword)) {
    add(errors, `${path}.by_title_keyword`, 'by_title_keyword must be an object keyed by title_filter.positive keyword');
    return;
  }

  const titlePositive = new Set(
    (Array.isArray(titleFilter?.positive) ? titleFilter.positive : [])
      .filter(k => typeof k === 'string')
      .map(k => k.trim().toLowerCase()),
  );
  for (const [kw, rule] of Object.entries(value.by_title_keyword)) {
    const rulePath = `${path}.by_title_keyword.${kw}`;
    if (!titlePositive.has(kw.trim().toLowerCase())) {
      add(warnings, rulePath, `"${kw}" does not match any title_filter.positive keyword and will never apply`);
    }
    if (!isObject(rule)) {
      add(errors, rulePath, 'must be an object with positive/negative keyword lists');
      continue;
    }
    if (rejectUnknown) rejectUnknownFields(rule, rulePath, CONTENT_RULE_FIELDS, errors);
    validateKeywordList(rule.positive, `${rulePath}.positive`, errors);
    validateKeywordList(rule.negative, `${rulePath}.negative`, errors);
  }
}

/**
 * Validate filter_profiles and filter_profile references from both source
 * collections. Profile names are exact and case-sensitive; no normalization
 * is performed when resolving a reference.
 */
export function validateFilterProfiles(config) {
  const errors = [];
  const warnings = [];
  const profiles = config?.filter_profiles;

  if (profiles !== undefined && !isObject(profiles)) {
    add(errors, 'filter_profiles', 'filter_profiles must be an object mapping names to profiles');
  }

  if (isObject(profiles)) {
    for (const [name, profile] of Object.entries(profiles)) {
      const base = `filter_profiles.${name}`;
      if (name.trim() === '') {
        add(errors, 'filter_profiles', 'profile names must be non-empty strings');
      }
      if (!isObject(profile)) {
        add(errors, base, 'filter profile must be an object');
        continue;
      }
      rejectUnknownFields(profile, base, FILTER_PROFILE_ALLOWED_KEYS, errors);

      if (hasOwn(profile, 'title_filter')) {
        validateTitleFilterBlock(profile.title_filter, `${base}.title_filter`, errors, {
          rejectUnknown: true,
          requireArrays: true,
        });
      }
      if (hasOwn(profile, 'content_filter')) {
        const effectiveTitle = hasOwn(profile, 'title_filter') ? profile.title_filter : config.title_filter;
        validateContentFilterBlock(
          profile.content_filter,
          `${base}.content_filter`,
          effectiveTitle,
          errors,
          warnings,
          { rejectUnknown: true },
        );
      }
    }
  }

  for (const collection of ['tracked_companies', 'job_boards']) {
    const entries = config?.[collection];
    if (!Array.isArray(entries)) continue;
    for (const [idx, entry] of entries.entries()) {
      if (!isObject(entry) || entry.enabled === false || entry.filter_profile === undefined) continue;
      const path = `${collection}[${idx}].filter_profile`;
      const entryName = typeof entry.name === 'string' && entry.name.trim()
        ? ` for entry "${entry.name}"`
        : '';
      if (typeof entry.filter_profile !== 'string' || entry.filter_profile.trim() === '') {
        add(errors, path, `filter_profile must be a non-empty string${entryName}`);
        continue;
      }
      if (!isObject(profiles) || !hasOwn(profiles, entry.filter_profile)) {
        add(errors, path, `unknown filter profile "${entry.filter_profile}"${entryName}`);
      }
    }
  }

  return { errors, warnings };
}

/**
 * Resolve raw filter blocks for one source. Each allowed block is replaced as
 * a whole: an omitted block inherits the global object; fields inside an
 * explicitly supplied block never deep-merge with global fields.
 */
export function resolveFilterPolicy(config, entry) {
  const globalPolicy = {
    profileName: null,
    titleFilter: config?.title_filter,
    contentFilter: config?.content_filter,
  };
  if (entry?.filter_profile === undefined) return globalPolicy;

  const name = entry.filter_profile;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error('filter_profile must be a non-empty string');
  }
  const profiles = config?.filter_profiles;
  if (!isObject(profiles) || !hasOwn(profiles, name)) {
    const entryName = typeof entry?.name === 'string' && entry.name.trim() ? ` for entry "${entry.name}"` : '';
    throw new Error(`unknown filter profile "${name}"${entryName}`);
  }
  const profile = profiles[name];
  if (!isObject(profile)) throw new Error(`filter profile "${name}" must be an object`);

  return {
    profileName: name,
    titleFilter: hasOwn(profile, 'title_filter') ? profile.title_filter : config?.title_filter,
    contentFilter: hasOwn(profile, 'content_filter') ? profile.content_filter : config?.content_filter,
  };
}
