/**
 * Regression tests for Google API key handling (Node.js port).
 * Ported from test_google_api_key_safety.py.
 *
 * Tests ensure API keys are passed in headers (not URLs), and that
 * error messages cannot leak API key literals into CLI output.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { redactGoogleApiKey, googleApiKeyHeaders } from '../scripts/google_auth.js';
import { PSI_ENDPOINT, CRUX_ENDPOINT } from '../scripts/pagespeed_check.js';
import { CRUX_HISTORY_ENDPOINT } from '../scripts/crux_history.js';
import { NLP_ENDPOINT } from '../scripts/nlp_analyze.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SECRET = 'AIzaSyDUMMYSECRET';
const QUERY_KEY = 'key';
const QUERY_KEY_ASSIGNMENT = 'key=';

// ---------------------------------------------------------------------------
// redactGoogleApiKey
// ---------------------------------------------------------------------------

describe('redactGoogleApiKey', () => {
  test('scrubs query params and key literals from error messages', () => {
    const leaked = `https://example.test/path?foo=1&${QUERY_KEY_ASSIGNMENT}${SECRET} failed with ${SECRET}`;
    const redacted = redactGoogleApiKey(leaked);
    assert.ok(!redacted.includes(SECRET), 'secret must be scrubbed');
    assert.ok(!redacted.includes(QUERY_KEY_ASSIGNMENT), 'key= must be scrubbed');
    assert.ok(!redacted.includes('AIza'), 'AIza prefix must be scrubbed');
  });
});

// ---------------------------------------------------------------------------
// googleApiKeyHeaders
// ---------------------------------------------------------------------------

describe('googleApiKeyHeaders', () => {
  test('puts API key in X-Goog-Api-Key header, not in a key= query param', () => {
    const headers = googleApiKeyHeaders(SECRET);
    assert.equal(headers['X-Goog-Api-Key'], SECRET);
    assert.ok(!('key' in headers), '"key" param must not be in headers');
  });

  test('returns empty object when apiKey is falsy', () => {
    assert.deepEqual(googleApiKeyHeaders(null), {});
    assert.deepEqual(googleApiKeyHeaders(''), {});
    assert.deepEqual(googleApiKeyHeaders(undefined), {});
  });
});

// ---------------------------------------------------------------------------
// Endpoint URL checks — keys must NOT appear in endpoint URLs
// ---------------------------------------------------------------------------

describe('API endpoint URL safety', () => {
  test('PSI_ENDPOINT does not contain key=', () => {
    assert.ok(!PSI_ENDPOINT.includes('key='),
      `PSI_ENDPOINT must not embed key= query param: ${PSI_ENDPOINT}`);
  });

  test('CRUX_ENDPOINT does not contain key=', () => {
    assert.ok(!CRUX_ENDPOINT.includes('key='),
      `CRUX_ENDPOINT must not embed key= param: ${CRUX_ENDPOINT}`);
  });

  test('CRUX_HISTORY_ENDPOINT does not contain key=', () => {
    assert.ok(!CRUX_HISTORY_ENDPOINT.includes('key='),
      `CRUX_HISTORY_ENDPOINT must not embed key= param: ${CRUX_HISTORY_ENDPOINT}`);
  });

  test('NLP_ENDPOINT does not contain key=', () => {
    assert.ok(!NLP_ENDPOINT.includes('key='),
      `NLP_ENDPOINT must not embed key= param: ${NLP_ENDPOINT}`);
  });
});

// ---------------------------------------------------------------------------
// MCP docs must use X-Goog-Api-Key, not key= query param examples
// ---------------------------------------------------------------------------

describe('MCP integration docs', () => {
  test('MCP-INTEGRATION.md does not show key= query param examples', () => {
    const mdPath = path.join(REPO_ROOT, 'docs', 'MCP-INTEGRATION.md');
    if (!fs.existsSync(mdPath)) return; // skip if not present
    const text = fs.readFileSync(mdPath, 'utf8');
    assert.ok(!text.includes('"key": api_key'), 'doc must not show key= in params');
    assert.ok(!text.includes('params = {"key": api_key}'), 'doc must not show key= in params dict');
    assert.ok(text.includes('X-Goog-Api-Key'), 'doc must mention X-Goog-Api-Key header');
  });
});
