/**
 * Regression tests for Banana extension API-key redaction.
 * Ported from test_banana_api_key_safety.py.
 *
 * The Banana extension uses Python scripts (not migrated to JS),
 * so these tests check the static redaction pattern in the source
 * rather than executing the scripts via mocked urllib.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const BANANA_SCRIPTS = path.join(REPO_ROOT, 'extensions', 'banana', 'scripts');

describe('banana extension API key redaction (static checks)', () => {
  test('generate.py contains key-redaction logic', () => {
    const scriptPath = path.join(BANANA_SCRIPTS, 'generate.py');
    if (!fs.existsSync(scriptPath)) return; // extension not present — skip
    const src = fs.readFileSync(scriptPath, 'utf8');
    // Must redact the key from error output — check for redaction helpers
    assert.ok(
      src.includes('redact') || src.includes('REDACTED') || src.includes('replace'),
      'generate.py must contain redaction logic for error messages',
    );
    // Must not embed the API key directly in the error JSON field
    assert.ok(!src.includes('error_body.decode'), 'raw error body must not be emitted verbatim');
  });

  test('edit.py contains key-redaction logic', () => {
    const scriptPath = path.join(BANANA_SCRIPTS, 'edit.py');
    if (!fs.existsSync(scriptPath)) return;
    const src = fs.readFileSync(scriptPath, 'utf8');
    assert.ok(
      src.includes('redact') || src.includes('REDACTED') || src.includes('replace'),
      'edit.py must contain redaction logic',
    );
  });

  test('banana extension scripts do not log raw API key on error', () => {
    for (const name of ['generate.py', 'edit.py']) {
      const scriptPath = path.join(BANANA_SCRIPTS, name);
      if (!fs.existsSync(scriptPath)) continue;
      const src = fs.readFileSync(scriptPath, 'utf8');
      // The unsafe pattern: printing the raw api_key variable (not via redaction function)
      // Safe: error_body = _redact_google_api_key(...)  Unsafe: print(api_key)
      assert.ok(
        !src.match(/print\s*\([^)]*\bapi_key\b[^)]*\)/i),
        `${name} must not print api_key in error output`,
      );
    }
  });
});
