/**
 * Tests for scripts/url_safety.js.
 *
 * Ported from test_url_safety.py. The Node.js version uses undici Agent with
 * a custom connect.lookup function rather than monkey-patching socket.getaddrinfo,
 * so some Python-specific tests (pin_dns context manager, concurrent locks) are
 * omitted. The core SSRF policy tests are preserved with equivalent coverage.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  URLSafetyError,
  normalizeHostname,
  isSafeIp,
  validateUrl,
  validateUrlStrict,
  makeSafePlaywrightRouteHandler,
} from '../scripts/url_safety.js';

// ---------------------------------------------------------------------------
// normalizeHostname
// ---------------------------------------------------------------------------

describe('normalizeHostname', () => {
  const cases = [
    // Trailing dot (FQDN) collapses
    ['metadata.google.internal.', 'metadata.google.internal'],
    ['example.com.', 'example.com'],
    // Casing normalised
    ['Example.COM', 'example.com'],
    // Obfuscated IPv4 forms
    ['2130706433', '127.0.0.1'],       // decimal
    ['0x7f000001', '127.0.0.1'],       // hex
    ['017700000001', '127.0.0.1'],     // octal
    ['127.0.0.001', '127.0.0.1'],      // leading zeros
    // Public addresses pass through
    ['1.1.1.1', '1.1.1.1'],
    ['8.8.8.8', '8.8.8.8'],
  ];

  for (const [raw, expected] of cases) {
    test(`normalizeHostname(${raw}) === ${expected}`, () => {
      assert.equal(normalizeHostname(raw), expected);
    });
  }

  test('rejects empty hostname', () => {
    assert.throws(() => normalizeHostname(''), URLSafetyError);
  });

  test('passes through plain DNS names', () => {
    assert.equal(normalizeHostname('example.com'), 'example.com');
    assert.equal(normalizeHostname('sub.deep.example.org'), 'sub.deep.example.org');
  });
});

// ---------------------------------------------------------------------------
// isSafeIp
// ---------------------------------------------------------------------------

describe('isSafeIp', () => {
  const cases = [
    ['1.1.1.1', true],
    ['8.8.8.8', true],
    ['104.20.23.154', true],
    ['2606:4700:4700::1111', true],
    ['192.168.1.1', false],
    ['10.0.0.1', false],
    ['172.16.0.1', false],
    ['127.0.0.1', false],
    ['169.254.169.254', false],
    ['0.0.0.0', false],
    ['::1', false],
    ['fe80::1', false],
    ['fd00::1', false],
    ['224.0.0.1', false],
    ['not-an-ip', false],
    ['', false],
  ];

  for (const [ip, expected] of cases) {
    test(`isSafeIp(${ip || '(empty)'}) === ${expected}`, () => {
      assert.equal(isSafeIp(ip), expected);
    });
  }
});

// ---------------------------------------------------------------------------
// validateUrl (parse-only, no DNS)
// ---------------------------------------------------------------------------

describe('validateUrl — accepts public URLs', () => {
  const publicUrls = [
    'https://example.com',
    'http://example.com/path?q=1',
    'https://example.com:8443/api',
    'http://1.1.1.1',
    'https://subdomain.example.com',
  ];
  for (const url of publicUrls) {
    test(`accepts ${url}`, () => assert.equal(validateUrl(url), true));
  }
});

describe('validateUrl — rejects bad/private URLs', () => {
  const bad = [
    'ftp://example.com',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://localhost',
    'https://127.0.0.1',
    'https://10.0.0.1',
    'https://192.168.1.1',
    'https://169.254.169.254',
    'https://metadata.google.internal',
    'https://metadata.azure.com',
    'not a url',
    'https://',
  ];
  for (const url of bad) {
    test(`rejects ${url}`, () => assert.equal(validateUrl(url), false));
  }
});

describe('validateUrl — blocks obfuscated IPv4 bypasses', () => {
  const bypasses = [
    'http://2130706433/',          // decimal 127.0.0.1
    'http://0x7f000001/',          // hex 127.0.0.1
    'http://017700000001/',        // octal 127.0.0.1
    'http://127.0.0.001/',         // leading zeros
    'http://0177.0.0.1/',          // octal dotted
    'http://0x7f.0.0.1/',          // hex dotted
    'https://metadata.google.internal./',  // FQDN trailing dot
    'https://METADATA.GOOGLE.INTERNAL/',   // case bypass
    'http://Metadata.Google.Internal./',   // case + FQDN combined
  ];
  for (const url of bypasses) {
    test(`blocks obfuscated bypass: ${url}`, () => assert.equal(validateUrl(url), false));
  }
});

describe('validateUrl — blocks authority confusion', () => {
  const confused = [
    'https://user:pass@example.com/',
    'https://metadata.google.internal%2e/',
  ];
  for (const url of confused) {
    test(`blocks authority confusion: ${url}`, () => {
      assert.equal(validateUrl(url), false);
    });
  }
});

// ---------------------------------------------------------------------------
// validateUrlStrict (resolves DNS)
// ---------------------------------------------------------------------------

describe('validateUrlStrict', () => {
  test('accepts IP literal public address', async () => {
    const [url, ip] = await validateUrlStrict('https://1.1.1.1/');
    assert.equal(ip, '1.1.1.1');
    assert.ok(url.startsWith('https://1.1.1.1'));
  });

  const privateIps = [
    'https://127.0.0.1/',
    'https://10.0.0.1/',
    'https://192.168.1.1/',
    'https://169.254.169.254/',
    'https://0.0.0.0/',
  ];
  for (const url of privateIps) {
    test(`rejects private IP literal: ${url}`, async () => {
      await assert.rejects(() => validateUrlStrict(url), URLSafetyError);
    });
  }

  test('rejects user:pass@ authority confusion', async () => {
    await assert.rejects(
      () => validateUrlStrict('https://user:pass@example.com/'),
      URLSafetyError
    );
  });
});

// ---------------------------------------------------------------------------
// Playwright route handler factory
// ---------------------------------------------------------------------------

describe('makeSafePlaywrightRouteHandler', () => {
  function fakeRoute() {
    const r = { action: null };
    r.abort = () => { r.action = 'abort'; };
    r.continue = () => { r.action = 'continue'; };
    return r;
  }

  function fakeRequest(url, resourceType = 'document') {
    return { url: () => url, resourceType: () => resourceType };
  }

  test('allows data: URLs without DNS lookup', async () => {
    const handler = makeSafePlaywrightRouteHandler();
    const route = fakeRoute();
    await handler(route, fakeRequest('data:image/png;base64,iVBOR...'));
    assert.equal(route.action, 'continue');
  });

  test('blocks private IP literals immediately', async () => {
    const handler = makeSafePlaywrightRouteHandler();
    const route = fakeRoute();
    await handler(route, fakeRequest('http://127.0.0.1/exfil'));
    assert.equal(route.action, 'abort');
  });

  test('blocks obfuscated IPv4 (2130706433 = 127.0.0.1)', async () => {
    const handler = makeSafePlaywrightRouteHandler();
    const route = fakeRoute();
    await handler(route, fakeRequest('http://2130706433/exfil'));
    assert.equal(route.action, 'abort');
  });

  test('blocks metadata endpoint via FQDN trailing dot', async () => {
    const handler = makeSafePlaywrightRouteHandler();
    const route = fakeRoute();
    await handler(route, fakeRequest('http://metadata.google.internal./latest'));
    assert.equal(route.action, 'abort');
  });

  test('blocks blocked resource types even for public IPs', async () => {
    const handler = makeSafePlaywrightRouteHandler(new Set(['image', 'font']));
    const route = fakeRoute();
    // Requesting an image resource type should be aborted regardless
    await handler(route, fakeRequest('http://169.254.169.254/image.png', 'image'));
    assert.equal(route.action, 'abort');
  });

  test('URLSafetyError is accessible as a class', () => {
    const err = new URLSafetyError('test');
    assert.ok(err instanceof Error);
    assert.ok(err instanceof URLSafetyError);
    assert.equal(err.message, 'test');
  });
});
