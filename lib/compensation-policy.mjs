import { DEFAULT_TRIAGE_CONFIG } from './triage-config.mjs';

const MONTHLY_FACTORS = {
  hour: 160,
  day: 20,
  week: 52 / 12,
  month: 1,
  year: 1 / 12,
};

function validateAmount(value, fieldName) {
  if (value === null || value === undefined) {
    return null;
  }

  const amount = Number(value);

  if (
    !Number.isFinite(amount) ||
    amount < 0 ||
    amount > 1_000_000_000_000
  ) {
    throw new Error(
      `Invalid ${fieldName}: ${value}`
    );
  }

  return amount;
}

export function evaluateCompensation({
  min = null,
  max = null,
  currency = null,
  period = null,
} = {}, thresholdsByCurrency = DEFAULT_TRIAGE_CONFIG.compensationMonthly) {
  const normalizedMin =
    validateAmount(min, 'compensation min');

  const normalizedMax =
    validateAmount(max, 'compensation max');

  const normalizedCurrency =
    typeof currency === 'string'
      ? currency.toUpperCase()
      : null;

  const normalizedPeriod =
    typeof period === 'string'
      ? period.toLowerCase()
      : null;

  const thresholds =
    thresholdsByCurrency[normalizedCurrency];

  const monthlyFactor =
    MONTHLY_FACTORS[normalizedPeriod];

  // No informada, moneda ambigua, moneda no soportada
  // o período desconocido: score neutral.
  if (
    !thresholds ||
    !monthlyFactor ||
    (
      normalizedMin === null &&
      normalizedMax === null
    )
  ) {
    return {
      score: 3,
      hardDq: false,
      monthlyMin: null,
      monthlyMax: null,
    };
  }

  const monthlyMin =
    normalizedMin === null
      ? null
      : normalizedMin * monthlyFactor;

  const monthlyMax =
    normalizedMax === null
      ? null
      : normalizedMax * monthlyFactor;

  if (
    monthlyMin !== null &&
    monthlyMax !== null &&
    monthlyMin > monthlyMax
  ) {
    throw new Error(
      'Compensation minimum exceeds maximum.'
    );
  }

  // Solo es Hard DQ cuando conocemos el techo
  // y todo el rango queda debajo del piso.
  if (
    monthlyMax !== null &&
    monthlyMax < thresholds.hardFloor
  ) {
    return {
      score: 1,
      hardDq: true,
      monthlyMin,
      monthlyMax,
    };
  }

  // Si solo conocemos el máximo, no lo tratamos
  // como ingreso garantizado.
  if (monthlyMin === null) {
    return {
      score: 3,
      hardDq: false,
      monthlyMin,
      monthlyMax,
    };
  }

  let score;

  if (monthlyMin >= thresholds.preferred) {
    score = 5;
  } else if (
    monthlyMin >= thresholds.acceptable
  ) {
    score = 4;
  } else {
    score = 3;
  }

  return {
    score,
    hardDq: false,
    monthlyMin,
    monthlyMax,
  };
}
