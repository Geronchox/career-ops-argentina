// Run the actual policy with a fictional profile and fixed model scores.
// No profile, captures, API keys or network requests are needed.
import { parseTriageConfig } from '../lib/triage-config.mjs';
import { extractRequiredCompensationFacts } from '../lib/compensation-requirements.mjs';
import { applyTriagePolicy } from '../lib/triage-policy.mjs';

const config = parseTriageConfig({ triage: {
  onsite_cities: ['Rosario'],
  compensation_requirements: {
    monthly_fixed_net_floors: { ARS: { part_time: 800_000, full_time: 1_600_000 } },
  },
} });

const job = {
  company: 'Ejemplo', role: 'Soporte técnico', reason: 'Perfil de demostración',
  archetype_score: 5, cv_match_score: 5, location_score: 5,
  listing_location: 'Rosario, Argentina', workplace_type: 'onsite',
  required_experience_years: null, preferred_experience_years: null,
  soft_red_flags: [], hard_dq_flags: [],
};

const offers = [
  'Jornada parcial. Sueldo fijo ARS 900000 netos mensuales.',
  'Jornada parcial. Sueldo fijo ARS 900000 brutos mensuales.',
  'Jornada parcial. Sueldo fijo ARS 700000 netos mensuales + comisiones ARS 400000 mensuales.',
];
const verdicts = { PASS: 'Avanzar', MARGINAL: 'Revisar', FAIL: 'Descartar' };
const reasons = {
  meets_floor: 'El fijo neto alcanza el mínimo.',
  below_floor: 'El fijo queda por debajo del mínimo, incluso si hay comisiones.',
};

console.log('Soporte técnico · Rosario · Jornada parcial');
console.log('Mínimo del perfil ficticio: ARS 800.000 netos fijos por mes.');
for (const offer of offers) {
  const result = applyTriagePolicy({
    ...job, compensation_facts: extractRequiredCompensationFacts(offer),
  }, config);
  const reason = reasons[result.signals.compensation_status] ?? 'Falta confirmar el sueldo neto.';
  console.log('\n' + offer);
  console.log('→ ' + verdicts[result.verdict] + ' · ' + reason);
}
