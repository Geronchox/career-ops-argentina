import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isClosedJobText,
} from '../lib/job-liveness.mjs';

test('detects LinkedIn closed status in English', () => {
  assert.equal(
    isClosedJobText(
      'Junior Software Engineer No longer accepting applications'
    ),
    true
  );
});

test('detects LinkedIn closed status in Spanish', () => {
  assert.equal(
    isClosedJobText(
      'Ya no se aceptan solicitudes'
    ),
    true
  );
});

test('detects closed status without accents', () => {
  assert.equal(
    isClosedJobText(
      'Este empleo ya no está disponible'
    ),
    true
  );
});

test('does not reject a normal open description', () => {
  assert.equal(
    isClosedJobText(
      'Applications are reviewed by our recruiting team.'
    ),
    false
  );
});
