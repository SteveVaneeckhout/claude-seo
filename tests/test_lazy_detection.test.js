/**
 * Tests for detectLazyMethod in scripts/parse_html.js (Node.js port).
 * Ported from test_lazy_detection.py.
 *
 * Background: closes issue #41. Sites optimized by Perfmatters, EWWW, or
 * other JS lazy-loaders strip native loading="lazy" and replace src with
 * a placeholder + a data attribute. A check on loading alone reports
 * "not lazy-loaded" when the page is heavily lazy-loaded.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { load as cheerioLoad } from 'cheerio';
import { detectLazyMethod, parseHtml } from '../scripts/parse_html.js';

/**
 * Return the raw DOM element for the first <img> from an HTML snippet.
 * detectLazyMethod expects a Cheerio element + Cheerio API.
 */
function getImgAndCheerio(html) {
  const $ = cheerioLoad(html);
  const el = $('img')[0];
  return { el, $ };
}

describe('detectLazyMethod', () => {
  test('native lazy loading', () => {
    const { el, $ } = getImgAndCheerio('<img src="hero.jpg" loading="lazy">');
    assert.equal(detectLazyMethod(el, $), 'native');
  });

  test('native eager loading is none', () => {
    const { el, $ } = getImgAndCheerio('<img src="hero.jpg" loading="eager">');
    assert.equal(detectLazyMethod(el, $), 'none');
  });

  test('no loading attr, no data-src is none', () => {
    const { el, $ } = getImgAndCheerio('<img src="hero.jpg">');
    assert.equal(detectLazyMethod(el, $), 'none');
  });

  test('perfmatters via data attribute', () => {
    const { el, $ } = getImgAndCheerio('<img src="placeholder.png" data-perfmatters-src="hero.jpg">');
    assert.equal(detectLazyMethod(el, $), 'perfmatters');
  });

  test('perfmatters via class', () => {
    const { el, $ } = getImgAndCheerio('<img class="perfmatters-lazy" data-src="hero.jpg">');
    assert.equal(detectLazyMethod(el, $), 'perfmatters');
  });

  test('ewww via data attribute', () => {
    const { el, $ } = getImgAndCheerio('<img src="placeholder.png" data-ewww-src="hero.jpg">');
    assert.equal(detectLazyMethod(el, $), 'ewww');
  });

  test('js-generic via data-src', () => {
    const { el, $ } = getImgAndCheerio('<img src="placeholder.png" data-src="hero.jpg">');
    assert.equal(detectLazyMethod(el, $), 'js-generic');
  });

  test('js-generic via data-lazy-src', () => {
    const { el, $ } = getImgAndCheerio('<img src="placeholder.png" data-lazy-src="hero.jpg">');
    assert.equal(detectLazyMethod(el, $), 'js-generic');
  });

  test('js-generic via lazyloaded class', () => {
    const { el, $ } = getImgAndCheerio('<img class="lazyloaded" data-src="hero.jpg">');
    assert.equal(detectLazyMethod(el, $), 'js-generic');
  });

  test('native wins over data-src (most explicit signal)', () => {
    const { el, $ } = getImgAndCheerio('<img src="hero.jpg" loading="lazy" data-src="hero.jpg">');
    assert.equal(detectLazyMethod(el, $), 'native');
  });
});

describe('parseHtml lazy_method integration', () => {
  test('parseHtml surfaces lazy_method per image entry', () => {
    const html = `
    <html><body>
        <img src="a.jpg" loading="lazy" alt="native">
        <img src="b-placeholder.png" data-perfmatters-src="b.jpg" alt="pm">
        <img src="c.jpg" alt="plain">
    </body></html>`;
    const result = parseHtml(html);
    const methods = result.images.map(im => im.lazy_method);
    assert.deepEqual(methods, ['native', 'perfmatters', 'none']);
  });
});
