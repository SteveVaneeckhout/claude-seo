/**
 * Tests for scripts/render_page.js (Node.js port).
 * Ported from test_render_page.py.
 *
 * Tests focus on:
 *   - SPA heuristic (isSpa)
 *   - Mode argument validation
 *   - SSRF pre-flight delegation to url_safety
 *   - Result shape contract
 *
 * Tests that launch Chromium are omitted from this unit suite.
 * Tests using network (render_page against example.com) are preserved
 * and will pass in environments with internet access.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { renderPage, isSpa } from '../scripts/render_page.js';

// ---------------------------------------------------------------------------
// isSpa: SPA shell detector
// ---------------------------------------------------------------------------

describe('isSpa positive cases', () => {
  const spaCases = [
    ['empty input', ''],
    ['React CRA', '<html><body><div id="root"></div></body></html>'],
    ['Next.js', '<html><body><div id="__next"><div></div></div></body></html>'],
    ['Vue', '<html><body><div id="app"></div></body></html>'],
    ['Nuxt', '<html><body><div id="__nuxt"></div></body></html>'],
    ['Svelte', '<html><body><div data-svelte-h="abc"></div></body></html>'],
    ['Astro', '<html><body><astro-island uid="x"></astro-island></body></html>'],
    ['noscript banner', '<html><body><noscript>You need to enable JavaScript to run this app.</noscript></body></html>'],
    ['thin body (<100 chars text)', '<html><body><h1>Hi</h1></body></html>'],
  ];

  for (const [label, html] of spaCases) {
    test(label, () => {
      assert.equal(isSpa(html), true, `expected isSpa(true) for: ${label}`);
    });
  }
});

describe('isSpa negative cases', () => {
  test('rich content page', () => {
    const html = '<html><body><article>' +
      'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(5) +
      '</article></body></html>';
    assert.equal(isSpa(html), false);
  });

  test('example.com-style minimal page (tuned threshold)', () => {
    const html = '<html><body><div><h1>Example Domain</h1>' +
      '<p>This domain is for use in illustrative examples in documents. ' +
      'You may use this domain in literature without prior coordination ' +
      'or asking for permission.</p>' +
      '<p><a href="https://www.iana.org/domains/example">More information...</a></p>' +
      '</div></body></html>';
    assert.equal(isSpa(html), false);
  });
});

// ---------------------------------------------------------------------------
// renderPage — argument validation
// ---------------------------------------------------------------------------

describe('renderPage argument validation', () => {
  test('rejects invalid mode', async () => {
    const result = await renderPage('https://example.com/', { mode: 'banana' });
    assert.ok(result.error && result.error.includes('Invalid mode'));
    assert.equal(result.content, null);
  });

  test('rejects invalid viewport', async () => {
    const result = await renderPage('https://example.com/', { viewport: 'hologram' });
    assert.ok(result.error && result.error.includes('Invalid viewport'));
  });
});

// ---------------------------------------------------------------------------
// renderPage — SSRF pre-flight
// ---------------------------------------------------------------------------

describe('renderPage SSRF blocking', () => {
  const ssrfUrls = [
    'http://127.0.0.1/',
    'http://10.0.0.7/',
    'http://169.254.169.254/latest/meta-data/',
    'http://2130706433/',
  ];

  for (const url of ssrfUrls) {
    test(`blocks ${url}`, async () => {
      const result = await renderPage(url, { mode: 'never' });
      assert.ok(result.error, `expected error for ${url}`);
      assert.ok(
        result.error.startsWith('url_safety:') ||
        result.error.toLowerCase().includes('block') ||
        result.error.toLowerCase().includes('private') ||
        result.error.toLowerCase().includes('invalid'),
        `expected SSRF block, got: ${result.error}`,
      );
      assert.equal(result.content, null);
    });
  }
});

// ---------------------------------------------------------------------------
// renderPage — result shape contract
// ---------------------------------------------------------------------------

describe('renderPage result shape', () => {
  test('accessibility_tree key always present (defaulting to null when not requested)', async () => {
    // Use an invalid host so this resolves without network
    const result = await renderPage(
      'http://this-host-should-not-resolve.invalid.example/',
      { mode: 'never' },
    );
    assert.ok('accessibility_tree' in result,
      'accessibility_tree key must always be present');
    assert.equal(result.accessibility_tree, null);
  });

  test('accepts extract_accessibility kwarg without throwing', async () => {
    const result = await renderPage(
      'http://this-host-should-not-resolve.invalid.example/',
      { mode: 'never', extractAccessibility: true },
    );
    assert.ok('accessibility_tree' in result);
  });

  test('result dict has all documented fields on error path', async () => {
    const result = await renderPage(
      'http://this-host-should-not-resolve.invalid.example/',
      { mode: 'never' },
    );
    const expectedFields = new Set([
      'url', 'status_code', 'content', 'raw_content', 'is_spa',
      'extracted_text', 'publication_date', 'accessibility_tree',
      'headers', 'redirect_chain', 'console_errors', 'render_engine',
      'render_ms', 'mode_used', 'error',
    ]);
    for (const field of expectedFields) {
      assert.ok(field in result, `result missing field: ${field}`);
    }
  });
});
