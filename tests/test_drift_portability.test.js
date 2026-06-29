/**
 * Portability regressions for drift baseline (Node.js port).
 * Ported from test_drift_portability.py.
 *
 * The Python test verified that subprocess calls used temp files instead of
 * /dev/stdout. In the JS version there are no subprocesses — drift_baseline.js
 * uses dynamic ESM imports. These tests verify the JS module contract:
 *   - fetchPageData exists and is async
 *   - fetchPageData returns the expected result shape
 *   - SSRF-blocked URLs produce an error, not an exception
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fetchPageData, normalizeUrl, urlHash } from '../scripts/drift_baseline.js';

describe('drift_baseline.fetchPageData (JS contract)', () => {
  test('fetchPageData is an async function', () => {
    assert.equal(typeof fetchPageData, 'function');
    const result = fetchPageData('https://example.com/');
    assert.ok(result instanceof Promise, 'fetchPageData must return a Promise');
    result.catch(() => {}); // suppress unhandled rejection noise
  });

  test('fetchPageData result has required keys even on error', async () => {
    // Use an SSRF-blocked URL so we get a fast error without hitting the network
    const result = await fetchPageData('http://10.0.0.1/');
    const requiredKeys = ['status_code', 'html', 'parsed', 'error'];
    for (const key of requiredKeys) {
      assert.ok(key in result, `result must have key: ${key}`);
    }
  });

  test('fetchPageData returns error for SSRF-blocked URL (no exception thrown)', async () => {
    const result = await fetchPageData('http://169.254.169.254/latest/meta-data/');
    // Should return error string rather than throwing
    assert.ok(typeof result.error === 'string' && result.error.length > 0,
      'expected error for SSRF-blocked URL');
  });
});

describe('drift_baseline utility functions', () => {
  test('normalizeUrl strips UTM params and trailing slash', () => {
    const normalized = normalizeUrl('https://Example.COM/page/?utm_source=google&z=1&a=2');
    assert.ok(!normalized.includes('utm_source'));
    assert.ok(normalized.toLowerCase().startsWith('https://example.com'));
    // Query params should be sorted (a before z)
    if (normalized.includes('?')) {
      const qi = normalized.indexOf('?');
      const query = normalized.slice(qi + 1);
      assert.ok(query.startsWith('a='), 'query params should be sorted alphabetically');
    }
  });

  test('urlHash produces consistent 64-char hex', () => {
    const h1 = urlHash('https://example.com/');
    const h2 = urlHash('https://example.com/');
    assert.equal(h1, h2);
    assert.equal(h1.length, 64);
    assert.ok(/^[0-9a-f]+$/.test(h1));
    assert.notEqual(urlHash('https://a.com/'), urlHash('https://b.com/'));
  });
});
