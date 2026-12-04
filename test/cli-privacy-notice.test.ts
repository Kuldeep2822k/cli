/**
 * Privacy-notice contract for interactive AI consumers (#636, AC#7).
 *
 * The ordering is the load-bearing part: preflight sends a real request, so the
 * notice must be shown before it. These tests pin the state machine, not a UI.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  privacyNoticeStamp,
  privacyOrigin,
  shouldShowPrivacyNotice,
} from '../src/cli/privacy-notice';

const base = { baseUrl: 'https://gw.example/v1' };

describe('privacy notice decision (#636 AC#7)', () => {
  test('a user who has never acknowledged the notice is shown it', () => {
    assert.deepStrictEqual(shouldShowPrivacyNotice(base), { show: true, reason: 'first-run' });
  });

  test('an acknowledged origin is not shown again', () => {
    const config = { ...base, aiPrivacyNoticeSeen: true, aiPrivacyNoticeOrigin: 'https://gw.example' };
    assert.deepStrictEqual(shouldShowPrivacyNotice(config), { show: false, reason: 'acknowledged' });
  });

  test('changing the provider origin re-shows the notice', () => {
    const config = {
      baseUrl: 'https://other.example/v1',
      aiPrivacyNoticeSeen: true,
      aiPrivacyNoticeOrigin: 'https://gw.example',
    };
    assert.deepStrictEqual(shouldShowPrivacyNotice(config), {
      show: true,
      reason: 'origin-changed',
    });
  });

  test('no configured endpoint counts as needing the notice, not as consent', () => {
    assert.deepStrictEqual(shouldShowPrivacyNotice({}), { show: true, reason: 'no-endpoint' });
    assert.deepStrictEqual(shouldShowPrivacyNotice({ baseUrl: '   ' }), {
      show: true,
      reason: 'no-endpoint',
    });
  });

  test('the stamp records the origin so a later provider change is detectable', () => {
    const stripped = privacyOrigin({ baseUrl: 'https://gw.example/v1/chat' });
    assert.strictEqual(stripped, 'https://gw.example');
    assert.deepStrictEqual(privacyNoticeStamp({ baseUrl: 'https://gw.example/v1' }), {
      aiPrivacyNoticeSeen: true,
      aiPrivacyNoticeOrigin: 'https://gw.example',
    });
  });

  test('an unparseable base URL is not treated as a consent question', () => {
    assert.strictEqual(privacyOrigin({ baseUrl: 'not a url' }), null);
  });
});
