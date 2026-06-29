#!/usr/bin/env node
/**
 * Backlink verification crawler for Claude SEO.
 *
 * Verifies whether known backlinks still exist by fetching source pages and
 * checking if the target URL appears in their outbound links. Uses HTTP HEAD
 * for fast existence checks and full GET + HTML parsing for link verification.
 *
 * Usage:
 *   node verify_backlinks.js --target https://example.com --links links.json --json
 *   node verify_backlinks.js --target https://example.com --links links.json --head-only --json
 *   echo '[{"source_url": "https://blog.example.org/post"}]' | node verify_backlinks.js --target https://example.com --links - --json
 */

import fs from 'node:fs';
import { URL } from 'node:url';

import { URLSafetyError, validateUrl, safeGet, safeHead } from './url_safety.js';
import { fetchPage } from './fetch_page.js';

// Polite crawling: 1 second delay between requests to the same domain
const DOMAIN_DELAY_MS = 1000;
const _domainLastRequest = new Map();

// ── Polite delay ──────────────────────────────────────────────────────────────

async function politeDelay(domain) {
  const now = Date.now();
  const last = _domainLastRequest.get(domain) ?? 0;
  const elapsed = now - last;
  if (last > 0 && elapsed < DOMAIN_DELAY_MS) {
    await new Promise(r => setTimeout(r, DOMAIN_DELAY_MS - elapsed));
  }
  _domainLastRequest.set(domain, Date.now());
}

// ── URL normalization ─────────────────────────────────────────────────────────

/**
 * Normalize a URL for comparison: lowercase, strip trailing slash and fragment.
 * @param {string} url
 * @returns {string}
 */
function normalizeUrl(url) {
  try {
    const parsed = new URL(url.toLowerCase());
    const path = parsed.pathname.replace(/\/$/, '') || '/';
    return `${parsed.protocol}//${parsed.host}${path}`;
  } catch {
    return url.toLowerCase().replace(/\/$/, '');
  }
}

// ── Link extraction ───────────────────────────────────────────────────────────

/**
 * Extract all href values from an HTML string using a simple regex.
 * Returns an array of objects: { href, text, rel }.
 *
 * Falls back to regex when parse_html.js is unavailable.
 *
 * @param {string} html     - Raw HTML content
 * @param {string} baseUrl  - Page URL for resolving relative links
 * @returns {{ href: string, text: string, rel: string }[]}
 */
function extractLinks(html, baseUrl) {
  const links = [];
  // Match <a ...> tags
  const anchorRe = /<a\s[^>]*>/gi;
  const hrefRe = /\bhref\s*=\s*(?:"([^"]*?)"|'([^']*?)'|([^\s>]+))/i;
  const relRe = /\brel\s*=\s*(?:"([^"]*?)"|'([^']*?)'|([^\s>]+))/i;
  const textRe = /<a[^>]*>([\s\S]*?)<\/a>/gi;

  // Extract text content per anchor
  const textMap = new Map();
  let tm;
  while ((tm = textRe.exec(html)) !== null) {
    const stripped = tm[1].replace(/<[^>]+>/g, '').trim().slice(0, 200);
    textMap.set(tm[0], stripped);
  }

  let m;
  while ((m = anchorRe.exec(html)) !== null) {
    const tag = m[0];
    const hrefMatch = hrefRe.exec(tag);
    if (!hrefMatch) continue;
    const rawHref = hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '';
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;

    let href;
    try {
      href = new URL(rawHref, baseUrl).href;
    } catch {
      continue;
    }

    const relMatch = relRe.exec(tag);
    const rel = relMatch ? (relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? '') : '';

    links.push({ href, text: '', rel });
  }

  return links;
}

// ── JS-rendered page detection ────────────────────────────────────────────────

const JS_INDICATORS = [
  '<div id="root"', '<div id="app"', '<div id="__next"',
  '__NEXT_DATA__', '__nuxt', 'ng-app=', 'ng-version=',
  'react-root', 'data-reactroot', '_reactListening',
];

function isLikelyJsRendered(html) {
  const lower = html.toLowerCase();
  if (JS_INDICATORS.some(ind => lower.includes(ind.toLowerCase()))) return true;
  // Count approximate word count via stripping tags
  const textContent = html.replace(/<[^>]+>/g, ' ');
  const wordCount = textContent.split(/\s+/).filter(Boolean).length;
  if (html.length > 5000 && wordCount < 50) return true;
  return false;
}

// ── HEAD check ────────────────────────────────────────────────────────────────

/**
 * Quick HTTP HEAD check to see if a page exists.
 *
 * @param {string} url
 * @param {number} [timeoutMs=15000]
 * @returns {Promise<{ status_code: number|null, exists: boolean, redirect_url: string|null, error: string|null }>}
 */
async function headCheck(url, timeoutMs = 15_000) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let resp;
    try {
      resp = await safeHead(url, {
        headers: { 'User-Agent': 'ClaudeSEO/1.8.0 BacklinkVerifier' },
        signal: controller.signal,
        redirect: 'follow',
      });
    } finally {
      clearTimeout(timer);
    }
    const finalUrl = resp.url ?? url;
    return {
      status_code: resp.status,
      exists: resp.status === 200,
      redirect_url: finalUrl !== url ? finalUrl : null,
      error: null,
    };
  } catch (err) {
    if (err instanceof URLSafetyError) {
      return { status_code: null, exists: false, redirect_url: null, error: `blocked by SSRF protection: ${err.message}` };
    }
    if (err.name === 'AbortError') {
      return { status_code: null, exists: false, redirect_url: null, error: 'timeout' };
    }
    return { status_code: null, exists: false, redirect_url: null, error: String(err.message ?? err) };
  }
}

// ── Single backlink verification ──────────────────────────────────────────────

/**
 * Verify a single backlink by checking if target_url appears on source_url page.
 *
 * @param {string}  sourceUrl  - The page that should contain the backlink
 * @param {string}  targetUrl  - The URL that should be linked to
 * @param {boolean} [headOnly=false] - Only check page existence
 * @param {number}  [timeoutMs=30000]
 * @returns {Promise<object>} Verification result dict
 */
export async function verifySingleBacklink(sourceUrl, targetUrl, headOnly = false, timeoutMs = 30_000) {
  const result = {
    source_url: sourceUrl,
    target_url: targetUrl,
    status: 'unknown',
    http_status: null,
    target_found: false,
    anchor_text: null,
    rel_attributes: [],
    link_context: null,
    error: null,
  };

  // SSRF protection
  if (!validateUrl(sourceUrl)) {
    result.status = 'error';
    result.error = 'Source URL blocked by SSRF protection';
    return result;
  }

  let sourceDomain;
  try { sourceDomain = new URL(sourceUrl).hostname; } catch { sourceDomain = sourceUrl; }

  await politeDelay(sourceDomain);

  // Step 1: HEAD check
  const headResult = await headCheck(sourceUrl, Math.min(timeoutMs, 15_000));
  result.http_status = headResult.status_code;

  if (!headResult.exists) {
    if (headResult.status_code === 404) {
      result.status = 'lost';
    } else if (headResult.status_code !== null && headResult.status_code >= 300 && headResult.status_code < 400) {
      result.status = 'moved';
      result.redirect_url = headResult.redirect_url;
    } else if (headResult.error) {
      result.status = 'error';
      result.error = headResult.error;
    } else {
      result.status = 'error';
    }
    return result;
  }

  if (headOnly) {
    result.status = 'exists';
    result.target_found = null; // Unknown without full check
    return result;
  }

  // Step 2: Full GET + parse
  await politeDelay(sourceDomain);
  const pageData = await fetchPage(sourceUrl, { timeout: timeoutMs });

  if (pageData.error) {
    result.status = 'error';
    result.error = pageData.error;
    result.http_status = pageData.status_code ?? null;
    return result;
  }

  if (!pageData.content) {
    result.status = 'error';
    result.error = 'Page returned no content';
    return result;
  }

  result.http_status = pageData.status_code ?? 200;

  // Step 3: Extract links and find target
  const pageLinks = extractLinks(pageData.content, sourceUrl);

  const normalizedTarget = normalizeUrl(targetUrl);
  let rawTargetHost;
  try { rawTargetHost = new URL(targetUrl).hostname.toLowerCase(); } catch { rawTargetHost = ''; }
  const targetDomain = rawTargetHost.startsWith('www.') ? rawTargetHost.slice(4) : rawTargetHost;

  for (const link of pageLinks) {
    const href = link.href;
    if (!href) continue;

    const normalizedHref = normalizeUrl(href);
    let rawLinkHost;
    try { rawLinkHost = new URL(href).hostname.toLowerCase(); } catch { continue; }
    const linkDomain = rawLinkHost.startsWith('www.') ? rawLinkHost.slice(4) : rawLinkHost;

    let matchType;
    if (normalizedHref === normalizedTarget) {
      matchType = 'exact_url';
    } else if (linkDomain === targetDomain) {
      matchType = 'domain_match';
    } else if (linkDomain.endsWith(`.${targetDomain}`)) {
      matchType = 'subdomain_match';
    } else {
      continue;
    }

    result.target_found = true;
    result.match_type = matchType;
    result.anchor_text = (link.text ?? '').trim().slice(0, 200);
    const rel = link.rel ?? '';
    if (rel) {
      result.rel_attributes = rel.split(/\s+/).filter(Boolean);
    } else {
      result.rel_attributes = ['follow']; // No rel = dofollow
    }
    result.status = 'verified';
    return result;
  }

  // Target not found — check if page is JS-rendered (false negative risk)
  if (isLikelyJsRendered(pageData.content)) {
    result.status = 'unverifiable_js';
    result.target_found = null;
    result.error = 'Page appears JS-rendered; link may exist but cannot be confirmed via HTTP GET';
    return result;
  }

  result.status = 'link_removed';
  result.target_found = false;
  return result;
}

// ── Batch verification ────────────────────────────────────────────────────────

/**
 * Verify a batch of backlinks.
 *
 * @param {string}   targetUrl          - The URL that should be linked to
 * @param {object[]} links              - Array of { source_url, ... }
 * @param {boolean}  [headOnly=false]   - Only check page existence
 * @param {number}   [timeoutMs=30000]  - Per-request timeout
 * @returns {Promise<object>} Standard response dict with results and summary
 */
export async function verifyBacklinks(targetUrl, links, headOnly = false, timeoutMs = 30_000) {
  const results = [];
  const summary = {
    total: 0,
    verified: 0,
    lost: 0,
    moved: 0,
    link_removed: 0,
    unverifiable_js: 0,
    exists: 0,
    error: 0,
  };

  for (const item of links) {
    const sourceUrl = item.source_url ?? '';
    if (!sourceUrl) continue;

    summary.total++;
    const result = await verifySingleBacklink(sourceUrl, targetUrl, headOnly, timeoutMs);
    results.push(result);

    const status = result.status ?? 'error';
    if (status in summary) {
      summary[status]++;
    } else {
      summary.error++;
    }
  }

  return {
    status: 'success',
    data: {
      target_url: targetUrl,
      summary,
      results,
    },
    error: null,
    metadata: {
      source: 'verify_crawler',
      head_only: headOnly,
      timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    },
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('verify_backlinks')
    .description('Backlink verification crawler for Claude SEO')
    .requiredOption('--target <url>', 'Target URL to verify backlinks for')
    .requiredOption(
      '--links <file>',
      'JSON file with backlink list (or \'-\' for stdin). Format: [{"source_url": "..."}]'
    )
    .option('--head-only', 'Only check page existence (faster, no link verification)')
    .option('--timeout <s>', 'Per-request timeout in seconds (default: 30)', v => parseInt(v, 10), 30)
    .option('--json', 'Output as JSON');

  program.action(async (opts) => {
    // Validate target URL
    if (!validateUrl(opts.target)) {
      const errResult = {
        status: 'error', data: null,
        error: `Invalid or blocked target URL: ${opts.target}`,
        metadata: { source: 'verify_crawler' },
      };
      if (opts.json) console.log(JSON.stringify(errResult, null, 2));
      else process.stderr.write(`Error: ${errResult.error}\n`);
      process.exit(1);
    }

    // Load links
    let links;
    try {
      let raw;
      if (opts.links === '-') {
        raw = fs.readFileSync('/dev/stdin', 'utf8');
      } else {
        raw = fs.readFileSync(opts.links, 'utf8');
      }
      links = JSON.parse(raw);
    } catch (err) {
      const errResult = {
        status: 'error', data: null,
        error: `Could not load links file: ${err.message}`,
        metadata: { source: 'verify_crawler' },
      };
      if (opts.json) console.log(JSON.stringify(errResult, null, 2));
      else process.stderr.write(`Error: ${errResult.error}\n`);
      process.exit(1);
    }

    if (!Array.isArray(links)) links = [links];

    const result = await verifyBacklinks(
      opts.target,
      links,
      Boolean(opts.headOnly),
      (opts.timeout ?? 30) * 1000,
    );

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const data = result.data ?? {};
      const summary = data.summary ?? {};
      console.log(`Backlink Verification: ${data.target_url ?? opts.target}`);
      console.log(`  Total checked:  ${summary.total ?? 0}`);
      console.log(`  Verified:       ${summary.verified ?? 0}`);
      console.log(`  Lost (404):     ${summary.lost ?? 0}`);
      console.log(`  Moved (3xx):    ${summary.moved ?? 0}`);
      console.log(`  Link removed:   ${summary.link_removed ?? 0}`);
      console.log(`  Errors:         ${summary.error ?? 0}`);
      if (opts.headOnly) console.log(`  Exists (HEAD):  ${summary.exists ?? 0}`);
      console.log('');
      for (const r of (data.results ?? [])) {
        const status = r.status ?? '?';
        const anchor = r.anchor_text ?? '';
        const anchorDisplay = anchor ? ` [${anchor.slice(0, 30)}]` : '';
        const rel = r.rel_attributes ?? [];
        const relDisplay = (rel.length > 0 && !(rel.length === 1 && rel[0] === 'follow'))
          ? ` rel=${rel.join(',')}`
          : '';
        console.log(`  [${status.padEnd(13)}] ${r.source_url ?? '?'}${anchorDisplay}${relDisplay}`);
      }
    }
  });

  await program.parseAsync();
}
