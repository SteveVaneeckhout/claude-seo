#!/usr/bin/env node
/**
 * Bing Webmaster Tools API client for Claude SEO.
 *
 * Queries the Bing Webmaster API for inbound link data, referring domain
 * counts, and competitor backlink comparison. Free for verified site owners.
 *
 * Usage:
 *   node bing_webmaster.js links https://example.com --json
 *   node bing_webmaster.js counts https://example.com --json
 *   node bing_webmaster.js compare https://example.com https://competitor.com --json
 */

import { URL } from 'node:url';

import { validateUrl, safeGet } from './url_safety.js';
import { getBingApiKey, getBingVerifiedSites } from './backlinks_auth.js';

const BING_API_BASE = 'https://ssl.bing.com/webmaster/api.svc/json';

// Polite delay between requests (in-process only; 1 second)
let _lastRequestTime = 0;
const REQUEST_DELAY_MS = 1000;

// Regex to redact API keys from error strings (case-insensitive via /gi flag)
const BING_APIKEY_RE = /apikey=[^&\s'"<>)]*/gi;

// ── Helpers ───────────────────────────────────────────────────────────────────

function redactBingApiKey(errorText, apiKey) {
  let text = String(errorText);
  if (apiKey) text = text.replaceAll(apiKey, '***REDACTED***');
  text = text.replace(BING_APIKEY_RE, m => m.replace(/=.*/, '=***REDACTED***'));
  return text;
}

async function rateLimitDelay() {
  const now = Date.now();
  const elapsed = now - _lastRequestTime;
  if (_lastRequestTime > 0 && elapsed < REQUEST_DELAY_MS) {
    await new Promise(r => setTimeout(r, REQUEST_DELAY_MS - elapsed));
  }
  _lastRequestTime = Date.now();
}

/**
 * Normalize a site URL for Bing API (needs trailing slash for root domains).
 * @param {string} url
 * @returns {string}
 */
function normalizeSiteUrl(url) {
  if (!url.toLowerCase().startsWith('http')) url = `https://${url}`;
  const parsed = new URL(url);
  if (!parsed.pathname || parsed.pathname === '/') {
    return `${parsed.protocol}//${parsed.host}/`;
  }
  return url;
}

// ── Core request ──────────────────────────────────────────────────────────────

/**
 * Make a GET request to the Bing Webmaster API.
 *
 * @param {string} endpoint  - API endpoint name (appended to BING_API_BASE)
 * @param {string} apiKey    - Bing Webmaster API key
 * @param {object} [params]  - Additional query parameters
 * @returns {Promise<object>} Standard response: { status, data, error, metadata }
 */
async function bingRequest(endpoint, apiKey, params = {}) {
  await rateLimitDelay();

  const qs = new URLSearchParams({ ...params, apikey: apiKey }).toString();
  const fullUrl = `${BING_API_BASE}/${endpoint}?${qs}`;

  let response;
  try {
    response = await safeGet(fullUrl, {
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'ClaudeSEO/1.8.0',
      },
    });
  } catch (err) {
    return {
      status: 'error',
      data: null,
      error: redactBingApiKey(err.message ?? err, apiKey),
      metadata: { source: 'bing_webmaster' },
    };
  }

  if (response.status === 401) {
    return {
      status: 'error',
      data: null,
      error: 'Invalid Bing Webmaster API key. Get one at https://www.bing.com/webmasters',
      metadata: { source: 'bing_webmaster' },
    };
  }
  if (response.status === 403) {
    return {
      status: 'error',
      data: null,
      error: 'Access denied. Ensure the site is verified in Bing Webmaster Tools.',
      metadata: { source: 'bing_webmaster' },
    };
  }
  if (response.status >= 400) {
    return {
      status: 'error',
      data: null,
      error: `HTTP ${response.status}: ${response.statusText}`,
      metadata: { source: 'bing_webmaster' },
    };
  }

  let resultData = {};
  const text = await response.text();
  if (text.trim()) {
    try { resultData = JSON.parse(text); } catch { /* ignore parse failures */ }
  }

  return {
    status: 'success',
    data: resultData,
    error: null,
    metadata: {
      source: 'bing_webmaster',
      endpoint,
      timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    },
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Get inbound link details for a verified site.
 *
 * @param {string} siteUrl  - Verified site URL
 * @param {string} apiKey   - Bing API key
 * @param {number} [page=0] - Page number (0-based)
 * @returns {Promise<object>}
 */
export async function getLinkDetails(siteUrl, apiKey, page = 0) {
  const normalized = normalizeSiteUrl(siteUrl);
  const result = await bingRequest('GetLinkDetails', apiKey, {
    siteUrl: normalized,
    page,
  });

  if (result.status === 'success' && result.data) {
    const rawData = result.data;
    let linkList;
    if (Array.isArray(rawData)) {
      linkList = rawData;
    } else {
      linkList = rawData.d ?? rawData.results ?? [];
    }

    const links = Array.isArray(linkList)
      ? linkList.map(item => ({
          source_url: item.SourceUrl ?? item.sourceUrl ?? '',
          target_url: item.TargetUrl ?? item.targetUrl ?? '',
          anchor_text: item.AnchorText ?? item.anchorText ?? '',
          date_discovered: item.DateDiscovered ?? item.dateDiscovered ?? '',
        }))
      : [];

    result.data = {
      site_url: siteUrl,
      page,
      total_returned: links.length,
      links,
    };
  }

  return result;
}

/**
 * Get total backlink and referring domain counts for a site.
 *
 * @param {string} siteUrl - Site URL to query
 * @param {string} apiKey  - Bing API key
 * @returns {Promise<object>}
 */
export async function getLinkCounts(siteUrl, apiKey) {
  const normalized = normalizeSiteUrl(siteUrl);
  const result = await bingRequest('GetUrlTrafficInfo', apiKey, { siteUrl: normalized });

  // Also get link details page 0 for basic counts
  const linksResult = await getLinkDetails(siteUrl, apiKey, 0);

  if (result.status === 'success') {
    const raw = result.data ?? {};
    const linkCount =
      linksResult.status === 'success' && linksResult.data
        ? (linksResult.data.total_returned ?? 0)
        : 0;

    result.data = {
      site_url: siteUrl,
      total_links_sample: linkCount,
      traffic_info: raw,
      note: 'Link counts are sampled from Bing\'s index. For comprehensive data, use Moz API or DataForSEO.',
    };
  }

  return result;
}

/**
 * Compare backlink profiles between your site and a competitor.
 *
 * @param {string} siteUrl       - Your verified site URL
 * @param {string} competitorUrl - Competitor URL to compare against
 * @param {string} apiKey        - Bing API key
 * @returns {Promise<object>}
 */
export async function compareLinks(siteUrl, competitorUrl, apiKey) {
  const [ownResult, competitorResult] = await Promise.all([
    getLinkDetails(siteUrl, apiKey),
    getLinkDetails(competitorUrl, apiKey),
  ]);

  const ownLinks = ownResult.status === 'success' ? (ownResult.data?.links ?? []) : [];
  const competitorLinks = competitorResult.status === 'success' ? (competitorResult.data?.links ?? []) : [];

  const ownDomains = new Set(
    ownLinks.map(l => { try { return new URL(l.source_url).hostname; } catch { return ''; } }).filter(Boolean)
  );
  const competitorDomains = new Set(
    competitorLinks.map(l => { try { return new URL(l.source_url).hostname; } catch { return ''; } }).filter(Boolean)
  );

  const gapDomains = [...competitorDomains].filter(d => !ownDomains.has(d));
  const sharedDomains = [...ownDomains].filter(d => competitorDomains.has(d));
  const uniqueDomains = [...ownDomains].filter(d => !competitorDomains.has(d));

  return {
    status: 'success',
    data: {
      site_url: siteUrl,
      competitor_url: competitorUrl,
      your_linking_domains: ownDomains.size,
      competitor_linking_domains: competitorDomains.size,
      gap_domains: gapDomains.sort().slice(0, 50),
      shared_domains: sharedDomains.sort().slice(0, 50),
      unique_to_you: uniqueDomains.sort().slice(0, 50),
      gap_count: gapDomains.length,
      shared_count: sharedDomains.length,
      unique_count: uniqueDomains.length,
      note: 'Based on Bing\'s index sample. Bing indexes ~15% of the web.',
    },
    error: null,
    metadata: {
      source: 'bing_webmaster',
      comparison: true,
      timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    },
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('bing_webmaster')
    .description('Bing Webmaster Tools API client for Claude SEO')
    .argument('<command>', 'API command: links (inbound), counts (totals), compare (vs competitor)')
    .argument('<url>', 'Target site URL')
    .argument('[competitor_url]', 'Competitor URL (required for compare)')
    .option('--page <n>', 'Page number for pagination (default: 0)', v => parseInt(v, 10), 0)
    .option('--json', 'Output as JSON');

  program.action(async (command, url, competitorUrl, opts) => {
    const validCommands = ['links', 'counts', 'compare'];
    if (!validCommands.includes(command)) {
      process.stderr.write(`Error: Unknown command: ${command}\n`);
      process.exit(1);
    }

    // SSRF protection
    if (url.toLowerCase().startsWith('http') && !validateUrl(url)) {
      const errResult = {
        status: 'error', data: null,
        error: `Invalid or blocked URL: ${url}`,
        metadata: { source: 'bing_webmaster' },
      };
      if (opts.json) console.log(JSON.stringify(errResult, null, 2));
      else process.stderr.write(`Error: ${errResult.error}\n`);
      process.exit(1);
    }

    if (command === 'compare' && !competitorUrl) {
      process.stderr.write('Error: compare command requires a competitor URL\n');
      process.exit(1);
    }

    if (competitorUrl && competitorUrl.toLowerCase().startsWith('http') && !validateUrl(competitorUrl)) {
      const errResult = {
        status: 'error', data: null,
        error: `Invalid or blocked competitor URL: ${competitorUrl}`,
        metadata: { source: 'bing_webmaster' },
      };
      if (opts.json) console.log(JSON.stringify(errResult, null, 2));
      else process.stderr.write(`Error: ${errResult.error}\n`);
      process.exit(1);
    }

    const apiKey = getBingApiKey();
    if (!apiKey) {
      const errResult = {
        status: 'error', data: null,
        error: 'No Bing Webmaster API key configured. Run: node scripts/backlinks_auth.js --setup',
        metadata: { source: 'bing_webmaster' },
      };
      if (opts.json) console.log(JSON.stringify(errResult, null, 2));
      else process.stderr.write(`Error: ${errResult.error}\n`);
      process.exit(1);
    }

    // Warn if site not in verified list
    const verified = getBingVerifiedSites();
    let targetHost;
    try {
      const parsed = new URL(url.startsWith('http') ? url : `https://${url}`);
      targetHost = parsed.hostname;
    } catch { targetHost = url; }

    if (
      verified.length > 0 &&
      !verified.includes(targetHost) &&
      !verified.includes(targetHost.replace(/^www\./, ''))
    ) {
      process.stderr.write(
        `Warning: ${targetHost} not in bing_verified_sites config. API may return limited data.\n`
      );
    }

    let result;
    if (command === 'links') result = await getLinkDetails(url, apiKey, opts.page);
    else if (command === 'counts') result = await getLinkCounts(url, apiKey);
    else result = await compareLinks(url, competitorUrl, apiKey);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.status === 'success' && result.data) {
        const data = result.data;
        if (command === 'links') {
          console.log(`Bing Inbound Links for: ${data.site_url ?? url} (${data.total_returned ?? 0} returned)`);
          for (const link of (data.links ?? []).slice(0, 20)) {
            const anchor = (link.anchor_text ?? '').slice(0, 40);
            console.log(`  ${(link.source_url ?? '?').padEnd(60)} [${anchor}]`);
          }
        } else if (command === 'counts') {
          console.log(`Bing Link Counts for: ${data.site_url ?? url}`);
          console.log(`  Sample links found: ${data.total_links_sample ?? 'N/A'}`);
        } else if (command === 'compare') {
          console.log(`Backlink Gap: ${data.site_url ?? ''} vs ${data.competitor_url ?? ''}`);
          console.log(`  Your linking domains:       ${data.your_linking_domains ?? 0}`);
          console.log(`  Competitor linking domains:  ${data.competitor_linking_domains ?? 0}`);
          console.log(`  Gap (they have, you don't): ${data.gap_count ?? 0}`);
          console.log(`  Shared:                     ${data.shared_count ?? 0}`);
          console.log(`  Unique to you:              ${data.unique_count ?? 0}`);
          if (data.gap_domains?.length) {
            console.log('\n  Top gap domains:');
            for (const d of data.gap_domains.slice(0, 10)) console.log(`    ${d}`);
          }
        }
      } else if (result.error) {
        process.stderr.write(`Error: ${result.error}\n`);
      }
    }
  });

  await program.parseAsync();
}
