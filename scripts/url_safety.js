#!/usr/bin/env node
/**
 * Canonical URL safety module for claude-seo.
 *
 * Centralizes SSRF protection, DNS rebinding mitigation, and DNS-pinned HTTP
 * fetching. Every script in this repository that accepts a user-supplied URL
 * MUST validate it through this module before issuing any network request.
 *
 * Public API
 * ==========
 * validateUrl(url) -> bool
 *     Back-compat boolean check. Rejects non-http(s) schemes, missing
 *     hostnames, hard-blocked hostnames, and IP literals in private ranges.
 *     Does NOT resolve DNS.
 *
 * validateUrlStrict(url) -> Promise<[string, string]>
 *     Resolves the hostname via dns.promises.lookup (all: true), validates
 *     every returned A record, and returns [normalizedUrl, pinnedIpv4].
 *     Throws URLSafetyError if any resolved IP is non-public.
 *
 * safeGet(url, opts?) -> Promise<Response>
 *     fetch() with DNS-rebinding protection via a custom undici Agent whose
 *     DNS lookup function pins the target host to the pre-validated IP and
 *     re-validates every other host (redirect targets, etc.).
 *
 * safeHead(url, opts?) -> Promise<Response>
 *     Same protection as safeGet for HEAD requests.
 *
 * isSafeIp(ipStr) -> bool
 *     True iff the address is a public unicast address.
 *
 * URLSafetyError
 *     Error subclass raised by the strict validator and pinning helpers.
 *
 * Limitations
 * ===========
 * Playwright/Chromium-based fetches perform their own DNS resolution inside
 * Chromium and therefore cannot be DNS-pinned at the Node layer. Those
 * scripts must call validateUrlStrict() as a pre-flight AND attach a
 * Playwright route() handler via makeSafePlaywrightRouteHandler().
 * The residual DNS-rebinding risk for browser-based fetches is documented
 * in SECURITY.md.
 *
 * DNS-pinning note (vs Python version)
 * =====================================
 * The Python version monkey-patches socket.getaddrinfo globally.
 * This Node.js port passes a custom lookup function to undici's Agent
 * connect option, which is scoped to that Agent instance — no global state
 * is modified and no lock is needed.
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import { URL } from 'node:url';
import { Agent, fetch as undiciFetch } from 'undici';

export class URLSafetyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'URLSafetyError';
  }
}

// Hard-blocked hostnames. Refused before DNS resolution.
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'metadata.azure.com',
  'metadata.ec2.internal',
  'metadata.oraclecloud.com',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '169.254.169.254',
  'fd00:ec2::254',
]);

// Matches IPv4 obfuscated forms: decimal int, hex, octal, dotted variants.
const IPV4_OBFUSCATED_RE = /^(?:0x[0-9a-f]+|[0-9]+)(?:\.(?:0x[0-9a-f]+|[0-9]+)){0,3}$/i;

/**
 * Parse an IPv4 string (possibly obfuscated) into [a, b, c, d] octets,
 * or return null if it doesn't look like an IPv4 address.
 */
function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map(p => {
    if (/^0x/i.test(p)) return parseInt(p, 16);
    if (p.startsWith('0') && p.length > 1) return parseInt(p, 8);
    return parseInt(p, 10);
  });
  if (octets.some(o => isNaN(o) || o < 0 || o > 255)) return null;
  return octets;
}

/**
 * Canonicalize an IPv4 obfuscated form to dotted-quad. Returns null if
 * the string does not match the obfuscated pattern.
 */
function canonicalizeIpv4Obfuscation(h) {
  if (!IPV4_OBFUSCATED_RE.test(h)) return null;
  // Single integer (decimal/hex/octal) -> convert to 32-bit, then dotted-quad
  const parts = h.split('.');
  if (parts.length === 1) {
    let n;
    if (/^0x/i.test(h)) n = parseInt(h, 16);
    else if (h.startsWith('0') && h.length > 1) n = parseInt(h, 8);
    else n = parseInt(h, 10);
    if (isNaN(n) || n < 0 || n > 0xFFFFFFFF) return null;
    return [(n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF].join('.');
  }
  const octets = parseIpv4Octets(h);
  if (!octets) return null;
  return octets.join('.');
}

/**
 * Normalize a hostname: lowercase, strip trailing dot, canonicalize
 * obfuscated IPv4 forms. Throws URLSafetyError on empty or malformed input.
 */
export function normalizeHostname(hostname) {
  if (!hostname) throw new URLSafetyError('Empty hostname');
  let h = hostname.toLowerCase().trim();
  if (h.endsWith('.') && !h.endsWith('..')) h = h.slice(0, -1);
  const canonical = canonicalizeIpv4Obfuscation(h);
  if (canonical !== null) return canonical;
  return h;
}

/**
 * Return true iff ipStr is a public unicast address (IPv4 or IPv6).
 * Rejects: private, loopback, reserved, link-local, multicast, unspecified.
 */
export function isSafeIp(ipStr) {
  if (!ipStr) return false;

  // IPv4
  const v4octets = parseIpv4Octets(ipStr);
  if (v4octets) {
    const [a, b, c, d] = v4octets;
    return !(
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a === 127 ||
      (a === 169 && b === 254) ||
      a === 0 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      (a >= 224 && a <= 239) ||
      a >= 240 ||
      (a === 255 && b === 255 && c === 255 && d === 255)
    );
  }

  // IPv6
  if (net.isIPv6(ipStr)) {
    const ip = ipStr.toLowerCase();
    if (ip === '::1') return false;                          // loopback
    if (ip === '::' || ip === '0:0:0:0:0:0:0:0') return false; // unspecified
    if (ip.startsWith('fe80:') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return false; // link-local fe80::/10
    if (/^f[cd]/i.test(ip)) return false;                   // fc00::/7 unique-local
    if (/^ff/i.test(ip)) return false;                      // multicast ff00::/8
    if (ip.startsWith('::ffff:')) {
      // IPv4-mapped: extract and validate the IPv4 part
      const v4 = ip.slice('::ffff:'.length);
      return isSafeIp(v4);
    }
    if (ip.startsWith('64:ff9b::') || ip.startsWith('64:ff9b:1::')) return false; // NAT64
    return true;
  }

  return false;
}

/**
 * Reject URL forms where parsers can disagree (backslash, percent-encoding
 * in authority, userinfo). claude-seo never needs credentials in audit URLs.
 */
function rejectAuthorityConfusion(rawUrl, parsed) {
  const authorityMatch = rawUrl.match(/^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/);
  const authority = authorityMatch ? authorityMatch[1] : '';
  const authorityLower = authority.toLowerCase();

  if (authority.includes('\\') || authorityLower.includes('%5c'))
    throw new URLSafetyError('URL authority contains a backslash');
  if (authority.includes('%'))
    throw new URLSafetyError('URL authority contains percent-encoding');
  if (parsed.username || parsed.password || authority.includes('@'))
    throw new URLSafetyError('URL userinfo is not allowed');
  const urlLower = rawUrl.toLowerCase();
  if (rawUrl.includes('#@') || urlLower.includes('%23@'))
    throw new URLSafetyError('URL fragment/userinfo confusion refused');
}

/**
 * Back-compat boolean validator. Does not resolve DNS.
 * Returns false when the URL fails any parse-time SSRF check.
 */
export function validateUrl(url) {
  try {
    const parsed = new URL(url);
    rejectAuthorityConfusion(url, parsed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    const hostname = normalizeHostname(parsed.hostname);
    if (BLOCKED_HOSTNAMES.has(hostname)) return false;
    if (net.isIP(hostname)) return isSafeIp(hostname);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve and validate the URL's hostname.
 * Returns [url, pinnedIpv4] on success. Throws URLSafetyError on failure.
 * Multi-A-record: every resolved IP must be public.
 */
export async function validateUrlStrict(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new URLSafetyError(`Invalid URL: ${url}`);
  }

  rejectAuthorityConfusion(url, parsed);

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new URLSafetyError(`Invalid URL scheme: ${parsed.protocol}`);
  if (!parsed.hostname)
    throw new URLSafetyError('URL has no hostname');

  const hostname = normalizeHostname(parsed.hostname);
  if (BLOCKED_HOSTNAMES.has(hostname))
    throw new URLSafetyError(`Blocked hostname: ${hostname}`);

  // IP literal — validate directly without DNS
  if (net.isIP(hostname)) {
    if (!isSafeIp(hostname))
      throw new URLSafetyError(`Blocked IP literal: ${hostname}`);
    return [url, hostname];
  }

  // DNS resolution
  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true, family: 4 });
  } catch (err) {
    throw new URLSafetyError(`DNS resolution failed for ${hostname}: ${err.message}`);
  }

  if (!addresses || addresses.length === 0)
    throw new URLSafetyError(`No A records for ${hostname}`);

  for (const { address } of addresses) {
    if (!isSafeIp(address))
      throw new URLSafetyError(
        `DNS rebinding refused: ${hostname} resolves to non-public IP ${address}`
      );
  }

  return [url, addresses[0].address];
}

/**
 * Build a custom undici Agent that:
 * - Pins `targetHostname` to `pinnedIp` (no further DNS for that host)
 * - Validates all other hostnames (redirect targets) against isSafeIp()
 */
function makePinnedAgent(targetHostname, pinnedIp) {
  return new Agent({
    connect: {
      lookup: (reqHostname, _opts, callback) => {
        if (reqHostname.toLowerCase() === targetHostname.toLowerCase()) {
          callback(null, pinnedIp, 4);
          return;
        }
        // Redirect target or other host — resolve and validate all records
        dns.lookup(reqHostname, { all: true }).then(addrs => {
          for (const { address } of addrs) {
            if (!isSafeIp(address)) {
              callback(new Error(
                `url_safety: refused ${reqHostname} → non-public IP ${address}`
              ));
              return;
            }
          }
          callback(null, addrs[0].address, addrs[0].family);
        }).catch(err => callback(err));
      },
    },
  });
}

/**
 * fetch() with DNS-rebinding protection. Pins the target host to a
 * pre-validated IP for the duration of the request; validates all other
 * hostnames (e.g. redirect targets) against isSafeIp().
 */
export async function safeGet(url, opts = {}) {
  const [normalizedUrl, pinnedIp] = await validateUrlStrict(url);
  const parsed = new URL(normalizedUrl);
  const dispatcher = makePinnedAgent(parsed.hostname, pinnedIp);
  const { dispatcher: _ignored, ...restOpts } = opts;
  return undiciFetch(normalizedUrl, { ...restOpts, dispatcher });
}

/**
 * Same protection as safeGet for HEAD requests.
 */
export async function safeHead(url, opts = {}) {
  return safeGet(url, { ...opts, method: 'HEAD' });
}

/**
 * Build a Playwright page.route() callback that aborts subresource requests
 * whose hostname resolves to a non-public IP.
 *
 * @param {Set<string>} [blockedResourceTypes] - Playwright resource types to
 *   abort unconditionally (e.g. new Set(['image', 'font'])).
 * @returns {Function} (route, request) => void
 */
export function makeSafePlaywrightRouteHandler(blockedResourceTypes = new Set()) {
  return async (route, request) => {
    try {
      if (blockedResourceTypes.size > 0 && blockedResourceTypes.has(request.resourceType())) {
        await route.abort();
        return;
      }

      let parsed;
      try {
        parsed = new URL(request.url());
      } catch {
        await route.abort();
        return;
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        await route.continue();
        return;
      }

      const host = parsed.hostname;
      if (!host) { await route.abort(); return; }

      let normalized;
      try {
        normalized = normalizeHostname(host);
      } catch {
        await route.abort();
        return;
      }

      if (BLOCKED_HOSTNAMES.has(normalized)) { await route.abort(); return; }

      // Resolve and validate all IPs
      let addrs;
      try {
        addrs = await dns.lookup(normalized, { all: true });
      } catch {
        await route.abort();
        return;
      }

      if (!addrs || addrs.length === 0 || addrs.some(a => !isSafeIp(a.address))) {
        await route.abort();
        return;
      }

      await route.continue();
    } catch {
      try { await route.abort(); } catch { /* fail-closed */ }
    }
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('url_safety')
    .description("Validate a URL against claude-seo's SSRF policy.")
    .argument('<url>', 'URL to validate')
    .option('--strict', 'Run DNS resolution and refuse on any non-public A record')
    .option('--json', 'Emit a JSON object instead of a one-line summary')
    .action(async (url, opts) => {
      const result = {
        url,
        mode: opts.strict ? 'strict' : 'parse',
        ok: null,
        pinned_ip: null,
        error: null,
      };

      try {
        if (opts.strict) {
          const [, ip] = await validateUrlStrict(url);
          result.ok = 'true';
          result.pinned_ip = ip;
        } else {
          result.ok = validateUrl(url) ? 'true' : 'false';
        }
      } catch (err) {
        result.ok = 'false';
        result.error = err.message;
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        if (result.ok !== 'true') process.exit(2);
      } else {
        if (result.ok === 'true') {
          const extra = result.pinned_ip ? ` -> ${result.pinned_ip}` : '';
          console.log(`OK: ${url}${extra}`);
        } else {
          console.log(`BLOCKED: ${url} (${result.error || 'parse-time reject'})`);
          process.exit(2);
        }
      }
    });

  await program.parseAsync();
}
