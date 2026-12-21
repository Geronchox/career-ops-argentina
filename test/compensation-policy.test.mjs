import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateCompensation,
} from '../lib/compensation-policy.mjs';

test('undisclosed compensation is neutral', () => {
  const result = evaluateCompensation();

  assert.equal(result.score, 3);
  assert.equal(result.hardDq, false);
});

test('ARS ceiling below floor is Hard DQ', () => {
  const result = evaluateCompensation({
    min: 400_000,
    max: 450_000,
    currency: 'ARS',
    period: 'month',
  });

  assert.equal(result.score, 1);
  assert.equal(result.hardDq, true);
});

test('ARS 500K monthly remains neutral', () => {
  const result = evaluateCompensation({
    min: 500_000,
    max: 500_000,
    currency: 'ARS',
    period: 'month',
  });

  assert.equal(result.score, 3);
  assert.equal(result.hardDq, false);
});

test('ARS 600K monthly is acceptable', () => {
  const result = evaluateCompensation({
    min: 600_000,
    max: 700_000,
    currency: 'ARS',
    period: 'month',
  });

  assert.equal(result.score, 4);
  assert.equal(result.hardDq, false);
  assert.equal(result.monthlyMin, 600_000);
  assert.equal(result.monthlyMax, 700_000);
});

test('ARS 600K exact monthly compensation stays non-null', () => {
  const result = evaluateCompensation({
    min: 600_000,
    max: 600_000,
    currency: 'ARS',
    period: 'month',
  });

  assert.equal(result.score, 4);
  assert.equal(result.hardDq, false);
  assert.equal(result.monthlyMin, 600_000);
  assert.equal(result.monthlyMax, 600_000);
});

test('USD 800 monthly is preferred', () => {
  const result = evaluateCompensation({
    min: 800,
    max: 1_000,
    currency: 'USD',
    period: 'month',
  });

  assert.equal(result.score, 5);
  assert.equal(result.hardDq, false);
});

test('USD annual salary is converted monthly', () => {
  const result = evaluateCompensation({
    min: 180_000,
    max: 250_000,
    currency: 'USD',
    period: 'year',
  });

  assert.equal(result.score, 5);
  assert.equal(result.hardDq, false);
  assert.equal(result.monthlyMin, 15_000);
  assert.equal(
    Math.round(result.monthlyMax),
    20_833
  );
});

test('ambiguous currency remains neutral', () => {
  const result = evaluateCompensation({
    min: 180_000,
    max: 250_000,
    currency: 'UNKNOWN',
    period: 'year',
  });

  assert.equal(result.score, 3);
  assert.equal(result.hardDq, false);
});
