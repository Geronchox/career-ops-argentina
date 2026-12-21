import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveTrustedRole,
} from '../lib/role-resolver.mjs';

test('preserves a verified level qualifier from the JD', () => {
  assert.equal(
    resolveTrustedRole({
      listingRole: 'Software Engineer',
      modelRole: 'Software Engineer II',
      jdText:
        'We are hiring a Software Engineer II to join our platform team.',
    }),
    'Software Engineer II'
  );
});

test('preserves a verified prefix qualifier from the JD', () => {
  assert.equal(
    resolveTrustedRole({
      listingRole:
        'Shopify Full Stack Developer',
      modelRole:
        'Junior/Intermediate Shopify Full Stack Developer',
      jdText:
        'Junior / Intermediate Shopify Full Stack Developer. Experience with Liquid is required.',
    }),
    'Junior/Intermediate Shopify Full Stack Developer'
  );
});

test('rejects a more specific title not evidenced by the JD', () => {
  assert.equal(
    resolveTrustedRole({
      listingRole: 'Software Engineer',
      modelRole: 'Senior Software Engineer',
      jdText:
        'Software Engineer wanted for a growing product team.',
    }),
    'Software Engineer'
  );
});

test('rejects an unrelated model title', () => {
  assert.equal(
    resolveTrustedRole({
      listingRole: 'Frontend Developer',
      modelRole: 'Backend Platform Engineer',
      jdText:
        'Backend Platform Engineer appears in a similar-jobs section.',
    }),
    'Frontend Developer'
  );
});

test('uses the model title when no listing title exists', () => {
  assert.equal(
    resolveTrustedRole({
      listingRole: null,
      modelRole: 'Python Developer',
      jdText: 'Python Developer',
    }),
    'Python Developer'
  );
});
