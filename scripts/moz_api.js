#!/usr/bin/env node
/**
 * Moz Link Explorer API client for Claude SEO.
 *
 * Queries the Moz API (v2 REST) for Domain Authority, Page Authority,
 * Spam Score, link counts, and referring domain data. Free tier provides
 * 2,500 rows/month at 1 request per 10 seconds.
 *
 * Usage:
 *   node moz_api.js metrics https://example.com --json
 *   node moz_api.js domains https://example.com --json
 *   node moz_api.js anchors https://example.com --json
 *   node moz_api.js pages example.com --json
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import lockfile from 'proper-lockfile';

import { validateUrl, safeGet } from './url_safety.js';
import { getMozApiKey } from './backlinks_auth.js';

const MOZ_BASE = 'https://api.moz.com';

// Rate limit: 1 request per 10 seconds on free tier
const RATE_LIMIT_MS = 10_000;
const RATE_FILE = path.join(os.homedir(), '.cache/claude-seo/moz_rate.json');

// ── Rate limiting ─────────────────────────────────────────────────────────────

function ensureRateFile() {
  const dir = path.dirname(RATE_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(RATE_FILE)) fs.writeFileSync(RATE_FILE, JSON.stringify({ last: 0 }));
}

async function waitForRateLimit() {
  ensureRateFile();
  let release;
  try {
    release = await lockfile.lock(RATE_FILE, { retries: { retries: 5, minTimeout: 1000 } });
    const data = JSON.parse(fs.readFileSync(RATE_FILE, 'utf8'));
    const now = Date.now();
    const elapsed = now - (data.last || 0);
    if (elapsed < RATE_LIMIT_MS) {
      await new Promise(r => setTimeout(r, RATE_LIMIT_MS - elapsed));
    }
    fs.writeFileSync(RATE_FILE, JSON.stringify({ last: Date.now() }));
  } finally {
    if (release) await release();
  }
}

// ── Auth header ───────────────────────────────────────────────────────────────

/**
 * Build the appropriate Authorization header for a Moz API key.
 * The key may be "accessId:secret" (plain), base64-encoded "accessId:secret",
 * or a legacy "mozscape-xxx" token.
 *
 * @param {string} apiKey
 * @returns {{ headerName: string, headerValue: string }}
 */
export function mozAuthHeader(apiKey) {
  if (apiKey.includes(':')) {
    // "accessId:secret" — encode as Basic
    return {
      headerName: 'Authorization',
      headerValue: `Basic ${Buffer.from(apiKey).toString('base64')}`,
    };
  }
  // Try to detect base64-encoded "accessId:secret"
  try {
    const decoded = Buffer.from(apiKey, 'base64').toString('utf8');
    if (decoded.includes(':')) {
      return { headerName: 'Authorization', headerValue: `Basic ${apiKey}` };
    }
  } catch { /* fall through */ }
  // Legacy token key
  return { headerName: 'x-moz-token', headerValue: apiKey };
}

// ── Core request ──────────────────────────────────────────────────────────────

/**
 * Make a v2 REST POST request to the Moz API.
 *
 * @param {string} urlPath - API path, e.g. '/v2/url_metrics'
 * @param {object} body    - Request body
 * @param {string} apiKey  - Moz API key
 * @returns {Promise<object>} Standard response: { status, data, error, metadata }
 */
async function mozRequest(urlPath, body, apiKey) {
  await waitForRateLimit();

  const { headerName, headerValue } = mozAuthHeader(apiKey);
  const fullUrl = `${MOZ_BASE}${urlPath}`;

  let response;
  try {
    response = await safeGet(fullUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'ClaudeSEO/1.8.0',
        [headerName]: headerValue,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    return {
      status: 'error',
      data: null,
      error: String(err.message ?? err),
      metadata: { source: 'moz' },
    };
  }

  if (response.status === 429) {
    return {
      status: 'rate_limited',
      data: null,
      error: 'Moz free tier rate limit exceeded. Wait 10 seconds between requests.',
      metadata: { source: 'moz', rate_limited: true },
    };
  }
  if (response.status === 401) {
    return {
      status: 'error',
      data: null,
      error: 'Invalid Moz API key. Check your key at https://moz.com/products/api/keys',
      metadata: { source: 'moz' },
    };
  }
  if (response.status === 403) {
    return {
      status: 'error',
      data: null,
      error: 'Moz API access denied. Free tier may not include this endpoint.',
      metadata: { source: 'moz' },
    };
  }
  if (response.status >= 400) {
    let errMsg;
    try {
      const errBody = await response.json();
      errMsg = errBody.error ?? errBody.message ?? response.statusText;
    } catch {
      errMsg = `HTTP ${response.status}`;
    }
    return {
      status: 'error',
      data: null,
      error: `HTTP ${response.status}: ${errMsg}`,
      metadata: { source: 'moz', path: urlPath },
    };
  }

  let result;
  try {
    result = await response.json();
  } catch (err) {
    return {
      status: 'error',
      data: null,
      error: `Failed to parse JSON response: ${err.message}`,
      metadata: { source: 'moz', path: urlPath },
    };
  }

  return {
    status: 'success',
    data: result,
    error: null,
    metadata: {
      source: 'moz',
      path: urlPath,
      timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    },
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Strip protocol and trailing slash from a URL/domain for Moz targets.
 * @param {string} url
 * @returns {string}
 */
function stripProtocol(url) {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}

/**
 * Get URL-level metrics: Domain Authority, Page Authority, Spam Score, link counts.
 *
 * @param {string} url    - Target URL or domain
 * @param {string} apiKey - Moz API key
 * @returns {Promise<object>}
 */
export async function getUrlMetrics(url, apiKey) {
  const target = stripProtocol(url);
  const result = await mozRequest('/v2/url_metrics', { targets: [target] }, apiKey);

  if (result.status === 'success' && result.data) {
    const results = result.data.results ?? [];
    const data = results[0] ?? {};
    result.data = {
      url,
      domain_authority: data.domain_authority ?? null,
      page_authority: data.page_authority ?? null,
      spam_score: data.spam_score ?? null,
      links: data.external_pages_to_root_domain ?? 0,
      external_links: data.external_pages_to_root_domain ?? 0,
      linking_root_domains: data.root_domains_to_root_domain ?? 0,
      last_crawled: data.last_crawled ?? null,
      raw: data,
    };
  }

  return result;
}

/**
 * Get top referring domains linking to the target.
 *
 * @param {string} url    - Target URL or domain
 * @param {string} apiKey - Moz API key
 * @param {number} [limit=50] - Max domains to return
 * @returns {Promise<object>}
 */
export async function getLinkingDomains(url, apiKey, limit = 50) {
  const target = stripProtocol(url);
  const body = {
    target,
    target_scope: 'root_domain',
    limit: Math.min(limit, 50),
  };
  const result = await mozRequest('/v2/linking_root_domains', body, apiKey);

  if (result.status === 'success' && result.data) {
    const resultsList = result.data.results ?? [];
    const domains = resultsList.map(item => {
      const toTarget = item.to_target ?? {};
      return {
        domain: item.root_domain ?? '',
        domain_authority: item.domain_authority ?? null,
        page_authority: null,
        spam_score: item.spam_score ?? null,
        links_to_target: toTarget.pages ?? 1,
      };
    });
    result.data = {
      target: url,
      total_returned: domains.length,
      referring_domains: domains,
    };
  }

  return result;
}

/**
 * Get anchor text distribution for a target domain.
 *
 * @param {string} url    - Target URL or domain
 * @param {string} apiKey - Moz API key
 * @param {number} [limit=50] - Max anchor texts to return
 * @returns {Promise<object>}
 */
export async function getAnchorText(url, apiKey, limit = 50) {
  const target = stripProtocol(url);
  const body = {
    target,
    target_scope: 'root_domain',
    limit: Math.min(limit, 50),
  };
  const result = await mozRequest('/v2/anchor_text', body, apiKey);

  if (result.status === 'success' && result.data) {
    const resultsList = result.data.results ?? [];
    const anchors = resultsList.map(item => ({
      anchor_text: item.anchor_text ?? '',
      external_links: item.external_pages ?? 0,
      linking_domains: item.external_root_domains ?? 0,
    }));
    result.data = {
      target: url,
      total_returned: anchors.length,
      anchor_texts: anchors,
    };
  }

  return result;
}

/**
 * Get top pages by backlink count for a domain.
 *
 * @param {string} domain - Target domain
 * @param {string} apiKey - Moz API key
 * @param {number} [limit=50] - Max pages to return
 * @returns {Promise<object>}
 */
export async function getTopPages(domain, apiKey, limit = 50) {
  const target = stripProtocol(domain);
  const body = {
    target,
    target_scope: 'root_domain',
    limit: Math.min(limit, 50),
  };
  const result = await mozRequest('/v2/top_pages', body, apiKey);

  if (result.status === 'success' && result.data) {
    const resultsList = result.data.results ?? [];
    const pages = resultsList.map(item => ({
      url: item.page ?? '',
      page_authority: item.page_authority ?? null,
      links: item.external_pages_to_page ?? 0,
      linking_domains: item.root_domains_to_page ?? 0,
    }));
    result.data = {
      domain,
      total_returned: pages.length,
      top_pages: pages,
    };
  }

  return result;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('moz_api')
    .description('Moz Link Explorer API client for Claude SEO')
    .argument('<command>', 'API command: metrics (DA/PA), domains (referring), anchors (text), pages (top)')
    .argument('<url>', 'Target URL or domain to analyze')
    .option('--limit <n>', 'Max results to return (default: 50, max: 50)', v => parseInt(v, 10), 50)
    .option('--json', 'Output as JSON');

  program.action(async (command, url, opts) => {
    const validCommands = ['metrics', 'domains', 'anchors', 'pages'];
    if (!validCommands.includes(command)) {
      const errResult = {
        status: 'error', data: null,
        error: `Unknown command: ${command}. Valid: ${validCommands.join(', ')}`,
        metadata: { source: 'moz' },
      };
      if (opts.json) console.log(JSON.stringify(errResult, null, 2));
      else process.stderr.write(`Error: ${errResult.error}\n`);
      process.exit(1);
    }

    // SSRF protection
    if (url.toLowerCase().startsWith('http') && !validateUrl(url)) {
      const errResult = {
        status: 'error', data: null,
        error: `Invalid or blocked URL: ${url}`,
        metadata: { source: 'moz' },
      };
      if (opts.json) console.log(JSON.stringify(errResult, null, 2));
      else process.stderr.write(`Error: ${errResult.error}\n`);
      process.exit(1);
    }

    const apiKey = getMozApiKey();
    if (!apiKey) {
      const errResult = {
        status: 'error', data: null,
        error: 'No Moz API key configured. Run: node scripts/backlinks_auth.js --setup',
        metadata: { source: 'moz' },
      };
      if (opts.json) console.log(JSON.stringify(errResult, null, 2));
      else process.stderr.write(`Error: ${errResult.error}\n`);
      process.exit(1);
    }

    let result;
    if (command === 'metrics') result = await getUrlMetrics(url, apiKey);
    else if (command === 'domains') result = await getLinkingDomains(url, apiKey, opts.limit);
    else if (command === 'anchors') result = await getAnchorText(url, apiKey, opts.limit);
    else result = await getTopPages(url, apiKey, opts.limit);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.status === 'success' && result.data) {
        const data = result.data;
        if (command === 'metrics') {
          console.log(`Moz Metrics for: ${data.url ?? url}`);
          console.log(`  Domain Authority: ${data.domain_authority ?? 'N/A'}`);
          console.log(`  Page Authority:   ${data.page_authority ?? 'N/A'}`);
          console.log(`  Spam Score:       ${data.spam_score ?? 'N/A'}`);
          console.log(`  Linking Domains:  ${data.linking_root_domains ?? 'N/A'}`);
          console.log(`  External Links:   ${data.external_links ?? 'N/A'}`);
        } else if (command === 'domains') {
          console.log(`Referring Domains for: ${data.target ?? url} (${data.total_returned ?? 0} returned)`);
          for (const d of (data.referring_domains ?? []).slice(0, 20)) {
            console.log(`  ${(d.domain ?? '?').padEnd(40)} DA=${String(d.domain_authority ?? '?').padStart(5)} links=${d.links_to_target ?? '?'}`);
          }
        } else if (command === 'anchors') {
          console.log(`Anchor Text for: ${data.target ?? url} (${data.total_returned ?? 0} returned)`);
          for (const a of (data.anchor_texts ?? []).slice(0, 20)) {
            console.log(`  ${(a.anchor_text ?? '?').padEnd(50)} links=${a.external_links ?? '?'} domains=${a.linking_domains ?? '?'}`);
          }
        } else if (command === 'pages') {
          console.log(`Top Pages for: ${data.domain ?? url} (${data.total_returned ?? 0} returned)`);
          for (const p of (data.top_pages ?? []).slice(0, 20)) {
            console.log(`  PA=${String(p.page_authority ?? '?').padStart(5)} links=${String(p.links ?? '?').padStart(6)} ${p.url ?? '?'}`);
          }
        }
      } else if (result.error) {
        process.stderr.write(`Error: ${result.error}\n`);
      } else {
        process.stderr.write('No data returned.\n');
      }
    }
  });

  await program.parseAsync();
}
