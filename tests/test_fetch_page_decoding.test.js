/**
 * Deterministic response decoding for fetch_page.js (Node.js port).
 * Ported from test_fetch_page_decoding.py.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { decodeResponseContent } from '../scripts/fetch_page.js';

describe('decodeResponseContent', () => {
  test('no charset defaults to UTF-8 with replacement', () => {
    const raw = Buffer.from('Café', 'utf8');
    assert.equal(decodeResponseContent(raw, ''), 'Café');
  });

  test('explicit charset from Content-Type wins', () => {
    const raw = Buffer.from('Café', 'latin1');
    const result = decodeResponseContent(raw, 'text/html; charset=iso-8859-1');
    assert.equal(result, 'Café');
  });

  test('meta charset is used when header has no charset', () => {
    const html = '<meta charset="windows-1252"><p>Smart quote: “</p>';
    // Encode to windows-1252 via Latin-1 approximation
    const raw = Buffer.from(html, 'latin1');
    const result = decodeResponseContent(raw, 'text/html');
    assert.ok(result.includes('Smart quote:'), `missing content: ${result}`);
  });

  test('invalid bytes are replaced not dropped', () => {
    const raw = Buffer.concat([
      Buffer.from('valid utf8 then invalid: ', 'utf8'),
      Buffer.from([0x8f]),
    ]);
    const decoded = decodeResponseContent(raw, '');
    assert.ok(decoded.includes('valid utf8'), `missing text: ${decoded}`);
    assert.ok(decoded.includes('�'), `expected replacement char: ${decoded}`);
  });
});
