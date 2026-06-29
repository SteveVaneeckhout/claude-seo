/**
 * Tests for gbp_deprecation_lint.js and related reference files.
 * Ported from test_gbp_lint_and_polish.py.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scan } from '../scripts/gbp_deprecation_lint.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

describe('gbp_deprecation_lint.scan', () => {
  test('clean page returns ok=true with no findings', () => {
    const result = scan('<html><body>Contact us at +1-555-1234.</body></html>');
    assert.equal(result.ok, true);
    assert.deepEqual(result.findings, []);
  });

  test('detects GBP chat CTA', () => {
    const html = '<a class="cta">Message us on Google</a>';
    const result = scan(html);
    assert.equal(result.ok, false);
    const feats = new Set(result.findings.map(f => f.feature));
    assert.ok(feats.has('gbp-chat'));
    assert.ok(result.summary.critical >= 1);
  });

  test('detects business.site URL', () => {
    const html = '<a href="https://shopname-456.business.site/menu">our menu</a>';
    const result = scan(html);
    const feats = new Set(result.findings.map(f => f.feature));
    assert.ok(feats.has('business-site-url'));
    assert.ok(result.summary.high >= 1);
  });

  test('detects GBP Q&A embed', () => {
    const html = '<div data-google-business-qa>...</div>';
    const result = scan(html);
    const feats = new Set(result.findings.map(f => f.feature));
    assert.ok(feats.has('gbp-qa-embed'));
  });

  test('does not flag generic chat widget (only GBP-specific chat)', () => {
    const html = '<div id="intercom"><button>Message us</button></div>';
    const result = scan(html);
    const feats = new Set(result.findings.map(f => f.feature));
    assert.ok(!feats.has('gbp-chat'));
  });

  test('summary counts match number of findings', () => {
    const html = (
      '<a href="https://x.business.site/">a</a>' +
      '<a href="https://y.business.site/">b</a>' +
      '<span>Message us on Google</span>'
    );
    const result = scan(html);
    const s = result.summary;
    const total = (s.critical ?? 0) + (s.high ?? 0) + (s.medium ?? 0);
    assert.equal(total, result.findings.length);
    assert.ok(s.critical >= 1);
    assert.ok(s.high >= 1);
  });
});

describe('DMA consent-mode v2 reference', () => {
  test('reference file exists and cites primary sources', () => {
    const p = path.join(REPO_ROOT, 'skills', 'seo-google', 'references', 'dma-consent-mode-v2.md');
    assert.ok(fs.existsSync(p), `missing: ${p}`);
    const text = fs.readFileSync(p, 'utf8');
    assert.ok(text.includes('DMA'));
    assert.ok(text.toLowerCase().includes('consent'));
    assert.ok(text.toLowerCase().includes('third-party cookie'));
    assert.ok(text.includes('2024-03-07') || text.includes('Mar'));
    assert.ok(text.includes('digital-markets-act.ec.europa.eu'));
    const hasReversal = text.toLowerCase().includes('abandoned') ||
      text.toLowerCase().includes('reversal') ||
      text.toLowerCase().includes('no longer urgent');
    assert.ok(hasReversal);
  });
});

describe('Machine-translation QA reference', () => {
  test('reference file exists and cites QRG', () => {
    const p = path.join(REPO_ROOT, 'skills', 'seo-hreflang', 'references', 'machine-translation-qa.md');
    assert.ok(fs.existsSync(p), `missing: ${p}`);
    const text = fs.readFileSync(p, 'utf8');
    assert.ok(text.includes('Jan') && text.includes('2025'));
    assert.ok(text.includes('§4.6.5') || text.includes('4.6.5'));
    assert.ok(text.includes('services.google.com'));
    assert.ok(text.toLowerCase().includes('hreflang'));
    assert.ok(text.toLowerCase().includes('scaled content abuse'));
  });
});
