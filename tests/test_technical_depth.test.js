/**
 * Tests for v2 Checkpoint 3 technical-depth scripts (Node.js port).
 * Ported from test_technical_depth.py.
 *
 * unlighthouse_run and lcp_subparts are heavy network/process integrations;
 * only non-network paths are tested.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { analyse as analysePreload } from '../scripts/preload_check.js';
import { submit, verifyKeyPublished } from '../scripts/indexnow_submit.js';
import { analyse as analyseLcp } from '../scripts/lcp_subparts.js';
import { run as runUnlighthouse } from '../scripts/unlighthouse_run.js';

// ---------------------------------------------------------------------------
// preload_check
// ---------------------------------------------------------------------------

describe('preload_check.analyse', () => {
  test('detects speculation rules inline block', () => {
    const html = '<script type="speculationrules">{"prefetch":[{"urls":["/next"]}]}</script>';
    const result = analysePreload(html, {});
    assert.equal(result.speculation_rules.inline_blocks, 1);
    assert.ok(result.speculation_rules.actions.includes('prefetch'));
  });

  test('detects speculation rules header', () => {
    const result = analysePreload('', { 'Speculation-Rules': '/rules.json' });
    assert.equal(result.speculation_rules.header_present, true);
  });

  test('detects deprecated prerender link', () => {
    const result = analysePreload('<link rel="prerender" href="/next">', {});
    assert.equal(result.prerender_links, 1);
    assert.ok(result.recommendations.some(r => r.toLowerCase().includes('deprecated')));
  });

  test('detects bfcache killer no-store', () => {
    const result = analysePreload('<html></html>', { 'Cache-Control': 'no-store' });
    assert.equal(result.bfcache_signals.cache_control_no_store, true);
    assert.ok(result.recommendations.some(r => r.includes('no-store')));
  });

  test('detects bfcache killer unload listener', () => {
    const html = "<script>addEventListener('unload', () => {});</script>";
    const result = analysePreload(html, {});
    assert.equal(result.bfcache_signals.unload_listener, true);
  });

  test('detects LCP fetchpriority high', () => {
    const html = '<img src="/hero.webp" fetchpriority="high">';
    const result = analysePreload(html, {});
    assert.equal(result.lcp_resource_hints.preload_lcp_candidate, true);
    assert.ok(result.lcp_resource_hints.fetchpriority_high >= 1);
  });

  test('scores 100 on well-optimised page', () => {
    const html = (
      '<script type="speculationrules">{"prefetch":[{"urls":["/next"]}]}</script>' +
      '<link rel="preload" as="image" href="/hero.webp" fetchpriority="high">' +
      '<img src="/hero.webp" fetchpriority="high">'
    );
    const result = analysePreload(html, {});
    assert.equal(result.score, 100);
    assert.deepEqual(result.recommendations, []);
  });

  test('scores low on bfcache-killer page', () => {
    const html = "<script>addEventListener('unload', () => {});</script>";
    const result = analysePreload(html, { 'Cache-Control': 'no-store' });
    assert.ok(result.score <= 50);
  });
});

// ---------------------------------------------------------------------------
// indexnow_submit — validation only (no network)
// ---------------------------------------------------------------------------

describe('indexnow_submit.submit (validation)', () => {
  const KEY = 'k'.repeat(32);
  const KEY_LOC = 'https://example.com/k.txt';

  test('rejects empty URL list', async () => {
    const result = await submit('example.com', KEY, KEY_LOC, []);
    assert.equal(result.ok, false);
    assert.ok(result.error.toLowerCase().includes('empty'));
  });

  test('rejects key too short', async () => {
    const result = await submit('example.com', 'short', KEY_LOC, ['https://example.com/a']);
    assert.equal(result.ok, false);
    assert.ok(result.error.toLowerCase().includes('key must be'));
  });

  test('rejects cross-host URLs', async () => {
    const result = await submit(
      'example.com', KEY, KEY_LOC,
      ['https://example.com/ok', 'https://other.example/bad'],
    );
    assert.equal(result.ok, false);
    assert.ok(result.error.toLowerCase().includes('host'));
  });

  test('rejects batch above spec cap (10000)', async () => {
    const big = Array.from({ length: 10001 }, (_, i) => `https://example.com/p${i}`);
    const result = await submit('example.com', KEY, KEY_LOC, big);
    assert.equal(result.ok, false);
    assert.ok(result.error.includes('10000'));
  });

  test('rejects private IP in URL list', async () => {
    const result = await submit(
      '10.0.0.1', KEY, 'https://10.0.0.1/k.txt',
      ['http://10.0.0.1/admin'],
    );
    assert.equal(result.ok, false);
    assert.ok(result.error.toLowerCase().includes('url_safety') || result.error.toLowerCase().includes('private') || result.error.toLowerCase().includes('invalid'));
  });
});

// ---------------------------------------------------------------------------
// lcp_subparts — SSRF + missing-key paths
// ---------------------------------------------------------------------------

describe('lcp_subparts.analyse', () => {
  test('blocks SSRF targets', async () => {
    const result = await analyseLcp('http://10.0.0.1/');
    assert.ok('error' in result);
    assert.ok(
      result.error.toLowerCase().includes('url_safety') ||
      result.error.toLowerCase().includes('invalid') ||
      result.error.toLowerCase().includes('private'),
      `expected SSRF block, got: ${result.error}`
    );
  });
});

// ---------------------------------------------------------------------------
// unlighthouse_run — SSRF guard
// ---------------------------------------------------------------------------

describe('unlighthouse_run.run', () => {
  test('blocks SSRF targets', async () => {
    const result = await runUnlighthouse('http://192.168.1.1/');
    assert.equal(result.ok, false);
    assert.ok(
      result.error.toLowerCase().includes('url_safety') ||
      result.error.toLowerCase().includes('invalid') ||
      result.error.toLowerCase().includes('private'),
      `expected SSRF block, got: ${result.error}`
    );
  });
});
