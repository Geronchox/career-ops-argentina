const CURRENCY_PATTERN = String.raw`(?:USD|US\$|ARS|AR\$|\$)`;
const AMOUNT_PATTERN = String.raw`(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*[KM]?`;

const CURRENCY_AMOUNT_RE = new RegExp(
  String.raw`(?<currency>${CURRENCY_PATTERN})\s*(?<amount>${AMOUNT_PATTERN})`,
  'gi'
);

const RANGE_TAIL_RE = new RegExp(
  String.raw`^\s*(?:[-–—]|to\b|a\b|hasta\b)\s*(?:(?<currency>${CURRENCY_PATTERN})\s*)?(?<amount>${AMOUNT_PATTERN})`,
  'i'
);

const NON_SALARY_AMOUNT_RE =
  /\b(?:budget|allowance|reimbursement|stipend|bonus|learning\s+and\s+development|professional\s+development|home\s+office|equipment|wellness|training|presupuesto|reintegro|asignacion|bono|capacitacion)\b/i;

const PERIOD_PATTERNS = [
  { period: 'year', re: /^(?:\s|[/_-])*(?:per\s+year|a\s+year|\/\s*(?:yr|year)|annually|annual(?:ly)?|yearly|por\s+a(?:ñ|n)o|anual(?:es)?)/i },
  { period: 'month', re: /^(?:\s|[/_-])*(?:per\s+month|a\s+month|\/\s*(?:mo|month)|monthly|por\s+mes|mensual(?:es)?)/i },
  { period: 'week', re: /^(?:\s|[/_-])*(?:per\s+week|a\s+week|\/\s*(?:wk|week)|weekly|por\s+semana|semanal(?:es)?)/i },
  { period: 'day', re: /^(?:\s|[/_-])*(?:per\s+day|a\s+day|\/\s*day|daily|por\s+d[ií]a|diari[oa]s?)/i },
  { period: 'hour', re: /^(?:\s|[/_-])*(?:per\s+hour|an\s+hour|\/\s*(?:hr|hour)|hourly|por\s+hora)/i },
];

function normalizeCurrency(value) {
  const currency = value.toUpperCase();

  if (currency === 'USD' || currency === 'US$') {
    return 'USD';
  }

  if (currency === 'ARS' || currency === 'AR$') {
    return 'ARS';
  }

  return 'UNKNOWN';
}

function detectExplicitCurrency(text) {
  const currencies = new Set();

  if (/\bUSD\b|US\$/i.test(text)) {
    currencies.add('USD');
  }

  if (/\bARS\b|AR\$/i.test(text)) {
    currencies.add('ARS');
  }

  return currencies.size === 1
    ? [...currencies][0]
    : null;
}

function normalizeAmount(value) {
  const compact = value.replace(/\s/g, '').toUpperCase();
  const suffix = compact.endsWith('K') || compact.endsWith('M')
    ? compact.at(-1)
    : null;
  const numericText = suffix ? compact.slice(0, -1) : compact;
  const lastComma = numericText.lastIndexOf(',');
  const lastDot = numericText.lastIndexOf('.');
  let normalized;

  if (lastComma !== -1 && lastDot !== -1) {
    const decimalSeparator = lastComma > lastDot ? ',' : '.';
    const thousandsSeparator = decimalSeparator === ',' ? '.' : ',';
    normalized = numericText
      .replaceAll(thousandsSeparator, '')
      .replace(decimalSeparator, '.');
  } else {
    const separator = lastComma !== -1 ? ',' : lastDot !== -1 ? '.' : null;

    if (separator) {
      const groups = numericText.split(separator);
      const usesThousands = groups.length > 2 || groups.at(-1).length === 3;
      normalized = usesThousands
        ? groups.join('')
        : numericText.replace(separator, '.');
    } else {
      normalized = numericText;
    }
  }

  const amount = Number(normalized);
  const factor = suffix === 'K' ? 1_000 : suffix === 'M' ? 1_000_000 : 1;

  return amount * factor;
}

function detectPeriod(text) {
  const candidate = text.slice(0, 48);

  for (const { period, re } of PERIOD_PATTERNS) {
    if (re.test(candidate)) {
      return period;
    }
  }

  return null;
}

function detectBound(prefix) {
  if (/(?:up\s+to|hasta)\s*$/i.test(prefix)) {
    return 'max';
  }

  if (/(?:from|desde|a\s+partir\s+de)\s*$/i.test(prefix)) {
    return 'min';
  }

  return 'exact';
}

function hasNonSalaryContext(text, index, length) {
  const rawPrefix = text.slice(
    Math.max(0, index - 100),
    index
  );
  const prefixBoundary = Math.max(
    rawPrefix.lastIndexOf('.'),
    rawPrefix.lastIndexOf('!'),
    rawPrefix.lastIndexOf('?'),
    rawPrefix.lastIndexOf(';'),
    rawPrefix.lastIndexOf('\n')
  );
  const prefix = rawPrefix.slice(
    prefixBoundary + 1
  );

  const rawSuffix = text.slice(
    index + length,
    index + length + 60
  );
  const suffixBoundary = rawSuffix.search(
    /[.!?;\n]/
  );
  const suffix = suffixBoundary === -1
    ? rawSuffix
    : rawSuffix.slice(0, suffixBoundary);

  return (
    NON_SALARY_AMOUNT_RE.test(prefix) ||
    NON_SALARY_AMOUNT_RE.test(suffix)
  );
}

export function extractCompensationFacts(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return null;
  }

  const normalizedText = text.replaceAll('\u00a0', ' ');
  CURRENCY_AMOUNT_RE.lastIndex = 0;

  for (const match of normalizedText.matchAll(CURRENCY_AMOUNT_RE)) {
    if (
      hasNonSalaryContext(
        normalizedText,
        match.index,
        match[0].length
      )
    ) {
      continue;
    }

    let firstCurrency = normalizeCurrency(match.groups.currency);
    const firstAmount = normalizeAmount(match.groups.amount);
    const afterFirst = normalizedText.slice(match.index + match[0].length);
    const range = RANGE_TAIL_RE.exec(afterFirst);

    if (firstCurrency === 'UNKNOWN') {
      const nearbyCurrency = detectExplicitCurrency(
        normalizedText.slice(
          Math.max(0, match.index - 48),
          match.index +
            match[0].length +
            (range?.[0].length ?? 0) +
            96
        )
      );

      if (nearbyCurrency) {
        firstCurrency = nearbyCurrency;
      }
    }

    if (range) {
      let secondCurrency = range.groups.currency
        ? normalizeCurrency(range.groups.currency)
        : firstCurrency;

      if (
        secondCurrency === 'UNKNOWN' &&
        firstCurrency !== 'UNKNOWN'
      ) {
        secondCurrency = firstCurrency;
      }

      if (secondCurrency !== firstCurrency) {
        continue;
      }

      const period = detectPeriod(afterFirst.slice(range[0].length));

      if (!period) {
        continue;
      }

      return {
        min: firstAmount,
        max: normalizeAmount(range.groups.amount),
        currency: firstCurrency,
        period,
      };
    }

    const period = detectPeriod(afterFirst);

    if (!period) {
      continue;
    }

    const prefix = normalizedText.slice(Math.max(0, match.index - 24), match.index);
    const bound = detectBound(prefix);

    return {
      min: bound === 'max' ? null : firstAmount,
      max: bound === 'min' ? null : firstAmount,
      currency: firstCurrency,
      period,
    };
  }

  return null;
}
