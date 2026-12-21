import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateLocation,
  isCordobaCapitalLocation,
} from '../lib/location-policy.mjs';

test('recognizes Córdoba Capital listing locations', () => {
  assert.equal(isCordobaCapitalLocation('Cordoba, Córdoba, Argentina'), true);
  assert.equal(isCordobaCapitalLocation('Córdoba Capital, Argentina'), true);
  assert.equal(isCordobaCapitalLocation('Villa María, Córdoba, Argentina'), false);
});

test('remote is preferred regardless of listing location', () => {
  assert.deepEqual(
    evaluateLocation({
      listingLocation: 'Buenos Aires, Argentina',
      workplaceType: 'remote',
      modelScore: 1,
    }),
    { score: 5, hardDq: false }
  );
});

test('hybrid in Córdoba Capital is allowed', () => {
  assert.deepEqual(
    evaluateLocation({
      listingLocation: 'Cordoba, Córdoba, Argentina',
      workplaceType: 'hybrid',
    }),
    { score: 4, hardDq: false }
  );
});

test('onsite in Córdoba Capital is allowed', () => {
  assert.deepEqual(
    evaluateLocation({
      listingLocation: 'Córdoba, Córdoba, Argentina',
      workplaceType: 'onsite',
    }),
    { score: 3.5, hardDq: false }
  );
});

test('required attendance outside Córdoba Capital is Hard DQ', () => {
  assert.deepEqual(
    evaluateLocation({
      listingLocation: 'Buenos Aires, Argentina',
      workplaceType: 'hybrid',
    }),
    { score: 1, hardDq: true }
  );
});

test('unknown modality keeps model score but cannot create Hard DQ', () => {
  assert.deepEqual(
    evaluateLocation({
      listingLocation: 'Buenos Aires, Argentina',
      workplaceType: 'unknown',
      modelScore: 3.5,
    }),
    { score: 3.5, hardDq: false }
  );
});

test('generic Argentina location cannot create Hard DQ', () => {
  assert.deepEqual(
    evaluateLocation({
      listingLocation: 'Argentina',
      workplaceType: 'hybrid',
      modelScore: 4,
    }),
    { score: 4, hardDq: false }
  );
});
