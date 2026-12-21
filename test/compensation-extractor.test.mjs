import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractCompensationFacts,
} from '../lib/compensation-extractor.mjs';

test('extracts repeated-currency USD range', () => {
  assert.deepEqual(
    extractCompensationFacts(
      'Compensation: USD 9,600 to USD 12,000 per year.'
    ),
    { min: 9_600, max: 12_000, currency: 'USD', period: 'year' }
  );
});

test('extracts K range and yearly shorthand', () => {
  assert.deepEqual(
    extractCompensationFacts('Salary: USD 180K–250K/yr'),
    { min: 180_000, max: 250_000, currency: 'USD', period: 'year' }
  );
});

test('extracts ARS range with local separators', () => {
  assert.deepEqual(
    extractCompensationFacts('Sueldo: AR$ 600.000 a 900.000 por mes'),
    { min: 600_000, max: 900_000, currency: 'ARS', period: 'month' }
  );
});

test('preserves an explicit upper bound', () => {
  assert.deepEqual(
    extractCompensationFacts('Compensation up to USD 1,000/month'),
    { min: null, max: 1_000, currency: 'USD', period: 'month' }
  );
});

test('does not infer USD from a bare dollar sign', () => {
  assert.deepEqual(
    extractCompensationFacts('Payout: $800-$1,000 per month'),
    { min: 800, max: 1_000, currency: 'UNKNOWN', period: 'month' }
  );
});

test('reads an explicit USD qualifier after a bare-dollar range', () => {
  assert.deepEqual(
    extractCompensationFacts(
      'The salary range is $3,500 - $9,500 per month (Gross in USD).'
    ),
    {
      min: 3_500,
      max: 9_500,
      currency: 'USD',
      period: 'month',
    }
  );
});

test('returns null without a high-confidence period', () => {
  assert.equal(
    extractCompensationFacts('Salary: USD 800 to USD 1,000'),
    null
  );
});

test('does not mistake a schedule heading for hourly compensation', () => {
  assert.equal(
    extractCompensationFacts(
      'Sueldo: $600.000\nHorario: lunes a viernes de 9 a 18.'
    ),
    null
  );
});

test('keeps an explicit Spanish hourly payment period', () => {
  assert.deepEqual(
    extractCompensationFacts('Pago: ARS 5.000 por hora.'),
    { min: 5_000, max: 5_000, currency: 'ARS', period: 'hour' }
  );
});

test('ignores a learning and development budget', () => {
  assert.equal(
    extractCompensationFacts(
      'Personal learning and development budget of USD 2,000 per year'
    ),
    null
  );
});

test('ignores benefit allowances and bonuses', () => {
  assert.equal(
    extractCompensationFacts(
      'Home office allowance: USD 800 per year'
    ),
    null
  );

  assert.equal(
    extractCompensationFacts(
      'Annual performance bonus of USD 1,000 per year'
    ),
    null
  );
});

test('continues after a benefit amount to find actual salary', () => {
  assert.deepEqual(
    extractCompensationFacts(
      'Learning budget: USD 2,000 per year. Compensation: USD 1,000 per month.'
    ),
    {
      min: 1_000,
      max: 1_000,
      currency: 'USD',
      period: 'month',
    }
  );
});
