import { extractCompensationFacts } from './compensation-extractor.mjs';

const PART_TIME = /\b(?:part[ -]?time|media jornada|medio tiempo|jornada parcial)\b/i;
const FULL_TIME = /\b(?:full[ -]?time|jornada completa|tiempo completo|dedicacion completa)\b/i;
const NET = /\b(?:net[oa]s?|net|take[ -]?home|de bolsillo|en mano)\b/i;
const GROSS = /\b(?:brut[oa]s?|gross)\b/i;
const FIXED = /\b(?:(?:sueldo|salario|remuneracion)\s+(?:(?:net[oa]|brut[oa]|mensual)\s+){0,2}(?:fij[oa]|base|basic[oa])|(?:fixed|base)\s+(?:(?:net|gross)\s+)?(?:salary|pay)|basic[oa]\s*:?\s*(?:ARS|USD|AR\$|US\$|\$))/i;
const VARIABLE = /\b(?:comision(?:es)?|commissions?|variable|ote|total compensation)\b/i;
const SALARY = /\b(?:sueldo|salario|remuneracion|salary|pay|basico|basica)\b/i;

function fold(value) {
  return String(value ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

function scheduleFrom(text) {
  const partTime = PART_TIME.test(text);
  const fullTime = FULL_TIME.test(text);
  // Multiple alternatives and negated schedules need a human decision.
  if (partTime === fullTime || /\b(?:no|not|sin)\b.{0,30}(?:part[ -]?time|full[ -]?time|jornada|tiempo completo)/i.test(text)) {
    return 'unknown';
  }
  return partTime ? 'part_time' : 'full_time';
}

/**
 * Conservative evidence for opt-in fixed-net monthly requirements. Never use
 * model salary guesses, country-based currency assumptions or hour conversion.
 * Qualifiers must belong to the same salary component as the amount.
 */
export function extractRequiredCompensationFacts(jdText) {
  const text = fold(jdText);
  const workSchedule = scheduleFrom(text);
  const candidates = [];
  const clauses = text.split(/\n|(?<=[.!?;])\s+/);
  const contradicted = clauses.some(clause =>
    SALARY.test(clause) && /\b(?:no se garantiza|no garantizado|not guaranteed|sin sueldo fijo|sin salario fijo|no tiene salario publicado|salary (?:is )?(?:undisclosed|not disclosed))\b/i.test(clause)
  );
  for (const clause of clauses) {
    // A separately stated commission is not part of the guaranteed base.
    for (const component of clause.split(/\s*(?:\+|\bmas\b)\s*/i)) {
      if (!SALARY.test(component)) continue;
      if (/\b(?:otra sucursal|otro puesto|other role|another position)\b/i.test(component)) continue;
      const fixed = FIXED.test(component) && !VARIABLE.test(component) &&
        !/\b(?:no|not|sin|without)\b.{0,35}\b(?:fij[oa]|fixed|base|basic[oa])\b/i.test(component) &&
        !/\b(?:estimad[oa]s?|aproximad[oa]s?|orientativ[oa]s?|estimated|potential)\b/i.test(component);
      const net = NET.test(component.replace(/\.net\b/gi, '')) &&
        !/\b(?:no|not|sin|without)\s+(?:net[oa]s?|net|take[ -]?home)\b/i.test(component);
      const gross = GROSS.test(component);
      // Allow qualifiers before the period without widening the legacy parser.
      const parseable = component
        .replace(/\b(?:de bolsillo|en mano|take[ -]?home|net[oa]s?|net|brut[oa]s?|gross|fij[oa]s?|fixed|basico|basica)\b/gi, ' ')
        .replace(/\bmensual(?:es)?\b/gi, 'por mes');
      const amountTokens = [...parseable.matchAll(/(?:USD|US\$|ARS|AR\$|\$)\s*(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*[KM]?/gi)];
      if (amountTokens.length > 1) {
        const [first, second] = amountTokens;
        const gap = parseable.slice(first.index + first[0].length, second.index);
        // Two amounts are comparable only as one explicitly connected range.
        if (amountTokens.length !== 2 || !/^\s*(?:[-–—]|to|a|hasta)\s*$/i.test(gap)) continue;
      }
      const facts = extractCompensationFacts(parseable);
      if (!facts) continue;
      candidates.push({
        ...facts,
        taxBasis: net && !gross ? 'net' : gross && !net ? 'gross' : 'unknown',
        component: fixed ? 'fixed' : 'unknown',
        evidence: component.trim(),
      });
    }
  }
  // Prefer a separately identified base, never a stated total with commissions.
  const fixedCandidates = candidates.filter(item => item.component === 'fixed');
  const selected = fixedCandidates.length ? fixedCandidates : candidates;
  const distinct = new Map(selected.map(item => [
    JSON.stringify([item.min, item.max, item.currency, item.period, item.taxBasis, item.component]), item,
  ]));
  if (distinct.size !== 1 || contradicted) {
    return { workSchedule, evidence: null, ambiguous: distinct.size > 1 || contradicted };
  }
  return { ...[...distinct.values()][0], workSchedule, ambiguous: false };
}

export function evaluateRequiredCompensation(facts = {}, requirements) {
  const pending = [];
  const floors = requirements.monthlyFixedNetFloors;
  const floor = floors[facts.currency]?.[facts.workSchedule];
  if (!['part_time', 'full_time'].includes(facts.workSchedule)) pending.push('work_schedule');
  if (!Number.isFinite(facts.min) && !Number.isFinite(facts.max)) pending.push('salary_amount');
  if (!floors[facts.currency]) pending.push('salary_currency');
  if (facts.period !== 'month') pending.push('salary_period');
  if (facts.taxBasis !== 'net') pending.push('salary_tax_basis');
  if (facts.component !== 'fixed') pending.push('salary_fixed_component');
  if (facts.ambiguous) pending.push('salary_alternatives');
  if (floor === undefined && floors[facts.currency]) pending.push('configured_floor');

  const neutral = {
    score: 3, hardDq: false, monthlyMin: null, monthlyMax: null,
    status: 'needs_review', pending,
  };
  if (pending.length) return neutral;
  if ((facts.min != null && (!Number.isFinite(facts.min) || facts.min < 0 || facts.min > 1_000_000_000_000)) ||
      (facts.max != null && (!Number.isFinite(facts.max) || facts.max < 0 || facts.max > 1_000_000_000_000)) ||
      (facts.min != null && facts.max != null && facts.min > facts.max)) {
    throw new Error('Invalid fixed-net compensation range.');
  }
  const amounts = { monthlyMin: facts.min ?? null, monthlyMax: facts.max ?? null };
  if (facts.max != null && facts.max < floor) {
    return { score: 1, hardDq: true, ...amounts, status: 'below_floor', pending: [] };
  }
  if (facts.min != null && facts.min >= floor) {
    // A floor is not a preferred target. Do not invent a five-point salary.
    return { score: 4, hardDq: false, ...amounts, status: 'meets_floor', pending: [] };
  }
  return { ...neutral, ...amounts, pending: ['salary_guarantee'] };
}
