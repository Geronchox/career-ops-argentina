import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createTriageRunner,
} from '../lib/triage-engine.mjs';
import { parseTriageConfig } from '../lib/triage-config.mjs';

const BRIEF_TEMPLATE = join(
  dirname(fileURLToPath(import.meta.url)), '..', 'modes', '_brief.template.md'
);

test('keeps validated model compensation when a schedule follows a bare-dollar amount', async () => {
  const originalFetch = globalThis.fetch;
  const rawSignals = {
    company: 'AUMED',
    role: 'Desarrollador Full Stack',
    compensation_min: 600_000,
    compensation_max: 600_000,
    compensation_currency: 'ARS',
    compensation_period: 'month',
    archetype_score: 3,
    location_score: 5,
    cv_match_score: 4,
    required_experience_years: null,
    preferred_experience_years: null,
    soft_red_flags: [],
    hard_dq_flags: [],
    reason: 'The role matches the target profile.',
  };

  globalThis.fetch = async url => {
    if (String(url).endsWith('/api/tags')) {
      return {
        ok: true,
      };
    }

    if (String(url).endsWith('/api/chat')) {
      return {
        ok: true,
        json: async () => ({
          message: {
            content: JSON.stringify(rawSignals),
          },
        }),
      };
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const runner = await createTriageRunner({ briefPath: BRIEF_TEMPLATE });
    const result = await runner.triageJob(
      [
        'Desarrollador Full Stack',
        'AUMED',
        'Sueldo: $600.000',
        'Horario: lunes a viernes de 9 a 18.',
      ].join('\n')
    );

    assert.deepEqual(result.rawSignals, rawSignals);
    assert.equal(result.signals.compensation_min, 600_000);
    assert.equal(result.signals.compensation_max, 600_000);
    assert.equal(result.signals.compensation_currency, 'ARS');
    assert.equal(result.signals.compensation_period, 'month');
    assert.equal(result.signals.compensation_monthly_min, 600_000);
    assert.equal(result.signals.compensation_monthly_max, 600_000);
    assert.equal(result.signals.comp_score, 4);
    assert.equal(result.signals.hard_dq, false);
    assert.deepEqual(result.signals.hard_dq_flags, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runner applies the same clone-specific policy used by LinkedIn prefilter', async () => {
  const originalFetch = globalThis.fetch;
  const rawSignals = {
    company: 'Example', role: 'Analista financiero SSr',
    compensation_min: 1_200_000, compensation_max: 1_500_000,
    compensation_currency: 'ARS', compensation_period: 'month',
    archetype_score: 5, location_score: 5, cv_match_score: 5,
    required_experience_years: 4, preferred_experience_years: null,
    soft_red_flags: [], hard_dq_flags: [], reason: 'Good match.',
  };
  const triageConfig = parseTriageConfig({ triage: {
    blocked_title_terms: ['senior', 'sr'],
    experience: { soft_required_years: 5, hard_required_years: 8 },
    onsite_cities: ['Buenos Aires'],
  } });
  globalThis.fetch = async url => String(url).endsWith('/api/tags')
    ? { ok: true }
    : { ok: true, json: async () => ({ message: { content: JSON.stringify(rawSignals) } }) };
  try {
    const runner = await createTriageRunner({ triageConfig, briefPath: BRIEF_TEMPLATE });
    const result = await runner.triageJob(
      'Analista financiero SSr\nExample\nSe requieren 4 años de experiencia.',
      {
        company: 'Example', role: 'Analista financiero SSr',
        listingLocation: 'Buenos Aires, Argentina', workplaceType: 'hybrid',
      }
    );
    assert.equal(result.verdict, 'PASS');
    assert.deepEqual(result.signals.hard_dq_flags, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
