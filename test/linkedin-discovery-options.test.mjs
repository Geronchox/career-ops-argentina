import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseLinkedInDiscoveryOptions,
} from '../lib/linkedin-discovery-options.mjs';

test(
  'targeted triage enables triage and strips tracking data',
  () => {
    const options = parseLinkedInDiscoveryOptions([
      '--triage-url',
      'https://www.linkedin.com/jobs/view/4462415350?trackingId=test#fragment',
    ]);

    assert.equal(options.triageRequested, true);
    assert.equal(
      options.triageUrl,
      'https://www.linkedin.com/jobs/view/4462415350'
    );
    assert.equal(options.triageLimit, null);
  }
);

test(
  'supports existing triage flags and inline limit',
  () => {
    assert.deepEqual(
      parseLinkedInDiscoveryOptions([
        '--triage-limit=2',
        '--debug',
      ]),
      {
        debug: true,
        triageLimit: 2,
        triageUrl: null,
        triageRequested: true,
      }
    );
  }
);

test(
  'rejects non-LinkedIn and malformed target URLs',
  () => {
    assert.throws(
      () => parseLinkedInDiscoveryOptions([
        '--triage-url',
        'https://example.com/jobs/view/123',
      ]),
      /LinkedIn \/jobs\/view\//
    );

    assert.throws(
      () => parseLinkedInDiscoveryOptions([
        '--triage-url',
        'not-a-url',
      ]),
      /valid LinkedIn job URL/
    );
  }
);

test(
  'rejects ambiguous targeted limits',
  () => {
    assert.throws(
      () => parseLinkedInDiscoveryOptions([
        '--triage-url=https://linkedin.com/jobs/view/123',
        '--triage-limit',
        '1',
      ]),
      /cannot be combined/
    );
  }
);

test(
  'rejects unknown options instead of silently ignoring them',
  () => {
    assert.throws(
      () => parseLinkedInDiscoveryOptions([
        '--triage-urll',
      ]),
      /Unknown option/
    );
  }
);
