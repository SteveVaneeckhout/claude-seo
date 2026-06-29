/**
 * Policy regression for the JSON-LD validation hook.
 * Ported from test_schema_hook_policy.py; updated to run validate-schema.js with node.
 *
 * FAQPage must NOT block (FAQ rich results were retired May 2026 but the markup
 * still aids AI Mode), while genuinely deprecated types must block (exit 2).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const HOOK = path.join(REPO_ROOT, 'hooks', 'validate-schema.js');
const NODE = process.execPath;

function run(tmpDir, schemaType, extra = '') {
  const html = path.join(tmpDir, 'page.html');
  fs.writeFileSync(html,
    `<html><head><script type="application/ld+json">\n` +
    `{"@context":"https://schema.org","@type":"${schemaType}"${extra}}\n` +
    `</script></head></html>`
  );
  const proc = spawnSync(NODE, [HOOK, html], { encoding: 'utf8', timeout: 15000 });
  return proc.status;
}

describe('validate-schema.js hook policy', () => {
  let tmpDir;

  test('create temp dir', () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'schema-hook-'));
  });

  test('FAQPage is NOT blocked (aids AI Mode despite rich-result retirement)', () => {
    assert.equal(run(tmpDir, 'FAQPage'), 0,
      'FAQPage should not be blocked — it still aids AI entity signals');
  });

  test('ClaimReview (deprecated type) still blocks with exit 2', () => {
    assert.equal(run(tmpDir, 'ClaimReview'), 2,
      'ClaimReview should exit 2 (deprecated type)');
  });

  test('HowTo (deprecated type) blocks with exit 2', () => {
    assert.equal(run(tmpDir, 'HowTo'), 2,
      'HowTo should exit 2 (deprecated type)');
  });

  test('valid Article schema exits 0', () => {
    assert.equal(run(tmpDir, 'Article', ', "headline": "Test"'), 0,
      'Article should not be blocked');
  });

  test('non-HTML file exits 0 without error', () => {
    const jsFile = path.join(tmpDir, 'script.js');
    fs.writeFileSync(jsFile, 'console.log("hello");');
    const proc = spawnSync(NODE, [HOOK, jsFile], { encoding: 'utf8', timeout: 10000 });
    assert.equal(proc.status, 0);
  });

  test('cleanup temp dir', () => {
    rmSync(tmpDir, { recursive: true });
  });
});
