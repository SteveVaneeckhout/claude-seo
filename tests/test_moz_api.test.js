/**
 * Moz API authentication and credential-status regressions (Node.js port).
 * Ported from test_moz_api.py.
 *
 * Tests mozAuthHeader directly (pure function — no HTTP mock needed) and
 * checks backlinks_auth.checkCredentials for the "not live-verified" note.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mozAuthHeader } from '../scripts/moz_api.js';
import { checkCredentials } from '../scripts/backlinks_auth.js';

describe('mozAuthHeader', () => {
  test('colon credentials are encoded as HTTP Basic', () => {
    const result = mozAuthHeader('access-id:secret');
    const expected = Buffer.from('access-id:secret').toString('base64');
    assert.equal(result.headerName, 'Authorization');
    assert.equal(result.headerValue, `Basic ${expected}`);
    assert.ok(!('x-moz-token' in result));
  });

  test('accepts pre-encoded Basic credentials', () => {
    const encoded = Buffer.from('access-id:secret').toString('base64');
    const result = mozAuthHeader(encoded);
    assert.equal(result.headerName, 'Authorization');
    assert.equal(result.headerValue, `Basic ${encoded}`);
    assert.ok(!('x-moz-token' in result));
  });

  test('keeps x-moz-token header for plain API keys', () => {
    const result = mozAuthHeader('mozscape-key');
    assert.equal(result.headerName, 'x-moz-token');
    assert.equal(result.headerValue, 'mozscape-key');
    assert.ok(!('Authorization' in result));
  });
});

describe('backlinks_auth.checkCredentials', () => {
  test('configured Moz credentials are not reported as live-verified', () => {
    const prev = process.env.MOZ_API_KEY;
    process.env.MOZ_API_KEY = 'mozscape-key';
    try {
      const result = checkCredentials('moz');
      assert.equal(result.available, true);
      assert.equal(result.verified, false);
      assert.ok(
        result.note?.toLowerCase().includes('not live-verified'),
        `expected "not live-verified" in note: ${result.note}`,
      );
    } finally {
      if (prev === undefined) delete process.env.MOZ_API_KEY;
      else process.env.MOZ_API_KEY = prev;
    }
  });
});
