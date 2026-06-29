#!/usr/bin/env node
/**
 * Google Ads API - Keyword Planner for SEO keyword research.
 *
 * Gold-standard source for keyword search volume, CPC, and competition data.
 * Requires a Google Ads Manager account with a developer token.
 *
 * Usage:
 *   node keyword_planner.js ideas "seo tools" --json
 *   node keyword_planner.js volume "seo tools,seo audit,seo checker" --json
 *
 * Prerequisites:
 *   - Google Ads Manager account (can be free)
 *   - Developer Token (apply at Google Ads API Center)
 *   - OAuth credentials
 *   - Config: ~/.config/claude-seo/google-api.json with:
 *     {
 *       "ads_developer_token": "YOUR_DEV_TOKEN",
 *       "ads_customer_id": "123-456-7890",
 *       "ads_login_customer_id": "123-456-7890"
 *     }
 *
 * Note: The Google Ads REST API is used via direct HTTP requests.
 * Accounts without active ad spend receive bucketed volume ranges.
 */

import { readFileSync, existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { loadConfig } from './google_auth.js';
import { safeGet } from './url_safety.js';

const ADS_API_VERSION = 'v18';
const ADS_BASE_URL = `https://googleads.googleapis.com/${ADS_API_VERSION}`;

/**
 * Load Google Ads configuration and build HTTP headers.
 * @returns {Object|null} { customerId, loginCustomerId, headers } or null on failure.
 */
function buildAdsConfig() {
  const config = loadConfig();
  const devToken = config.ads_developer_token;
  const customerId = (config.ads_customer_id || '').replace(/-/g, '');
  const loginCustomerId = (config.ads_login_customer_id || '').replace(/-/g, '');
  const oauthClientPath = config.oauth_client_path;

  if (!devToken) {
    console.error(
      "Error: No Google Ads developer token configured. " +
      "Add 'ads_developer_token' to ~/.config/claude-seo/google-api.json. " +
      "Get a token at: https://ads.google.com/aw/apicenter",
    );
    return null;
  }
  if (!customerId) {
    console.error(
      "Error: No Google Ads customer ID configured. " +
      "Add 'ads_customer_id' (format: 123-456-7890) to config.",
    );
    return null;
  }

  // Load OAuth token
  const tokenPath = join(homedir(), '.config', 'claude-seo', 'oauth-token.json');
  if (!existsSync(tokenPath)) {
    console.error(
      'Error: OAuth token not found. Run `node google_auth.js --setup` first.',
    );
    return null;
  }

  let accessToken;
  try {
    const tokenData = JSON.parse(readFileSync(tokenPath, 'utf-8'));
    accessToken = tokenData.access_token;
    if (!accessToken) {
      console.error('Error: No access_token in OAuth token file. Please re-authenticate.');
      return null;
    }
  } catch (e) {
    console.error(`Error reading OAuth token: ${e.message}`);
    return null;
  }

  const headers = {
    'Authorization': `Bearer ${accessToken}`,
    'developer-token': devToken,
    'Content-Type': 'application/json',
  };
  if (loginCustomerId) {
    headers['login-customer-id'] = loginCustomerId;
  }

  return { customerId, loginCustomerId, headers };
}

/**
 * Generate keyword ideas from seed keywords using the Keyword Plan Idea Service REST API.
 * @param {string[]} seedKeywords
 * @param {string} languageId
 * @param {string} locationId
 * @param {number} limit
 * @returns {Promise<Object>}
 */
export async function generateKeywordIdeas(
  seedKeywords,
  languageId = '1000',
  locationId = '2840',
  limit = 50,
) {
  const result = { seed_keywords: seedKeywords, ideas: [], error: null };

  const adsConfig = buildAdsConfig();
  if (!adsConfig) {
    result.error = 'Could not build Google Ads client. Check config.';
    return result;
  }

  const { customerId, headers } = adsConfig;

  const requestBody = {
    customerId,
    language: `languageConstants/${languageId}`,
    geoTargetConstants: [`geoTargetConstants/${locationId}`],
    keywordPlanNetwork: 'GOOGLE_SEARCH',
    keywordSeed: { keywords: seedKeywords },
    pageSize: Math.min(limit, 1000),
  };

  try {
    const url = `${ADS_BASE_URL}/customers/${customerId}:generateKeywordIdeas`;
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
    });

    if (!resp.ok) {
      const text = await resp.text();
      result.error = `Google Ads API error ${resp.status}: ${text.substring(0, 500)}`;
      return result;
    }

    const data = await resp.json();
    const ideas = [];

    for (const item of (data.results || []).slice(0, limit)) {
      const metrics = item.keywordIdeaMetrics || {};
      const monthlyVolumes = (metrics.monthlySearchVolumes || []).map((mv) => ({
        year: mv.year,
        month: mv.month,
        volume: mv.monthlySearches,
      }));

      ideas.push({
        keyword: item.text || '',
        avg_monthly_searches: metrics.avgMonthlySearches || null,
        competition: metrics.competition || 'UNSPECIFIED',
        competition_index: metrics.competitionIndex || null,
        low_top_of_page_bid:
          metrics.lowTopOfPageBidMicros
            ? metrics.lowTopOfPageBidMicros / 1_000_000
            : null,
        high_top_of_page_bid:
          metrics.highTopOfPageBidMicros
            ? metrics.highTopOfPageBidMicros / 1_000_000
            : null,
        monthly_volumes: monthlyVolumes.slice(-12),
      });
    }

    // Sort by volume descending
    ideas.sort(
      (a, b) => (b.avg_monthly_searches || 0) - (a.avg_monthly_searches || 0),
    );
    result.ideas = ideas;
  } catch (e) {
    result.error = `Keyword Planner error: ${e.message || e}`;
  }

  return result;
}

/**
 * Get search volume for specific keywords.
 * @param {string[]} keywords
 * @param {string} languageId
 * @param {string} locationId
 * @returns {Promise<Object>}
 */
export async function getKeywordVolumes(keywords, languageId = '1000', locationId = '2840') {
  const result = { keywords: [], error: null };

  const adsConfig = buildAdsConfig();
  if (!adsConfig) {
    result.error = 'Could not build Google Ads client.';
    return result;
  }

  const { customerId, headers } = adsConfig;

  const requestBody = {
    customerId,
    keywords,
    language: `languageConstants/${languageId}`,
    geoTargetConstants: [`geoTargetConstants/${locationId}`],
    keywordPlanNetwork: 'GOOGLE_SEARCH',
  };

  try {
    const url = `${ADS_BASE_URL}/customers/${customerId}:generateKeywordHistoricalMetrics`;
    const resp = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
    });

    if (!resp.ok) {
      const text = await resp.text();
      result.error = `Google Ads API error ${resp.status}: ${text.substring(0, 500)}`;
      return result;
    }

    const data = await resp.json();

    for (const kwResult of data.results || []) {
      const metrics = kwResult.keywordMetrics || {};
      result.keywords.push({
        keyword: kwResult.text || '',
        avg_monthly_searches: metrics.avgMonthlySearches || null,
        competition: metrics.competition || 'UNSPECIFIED',
        competition_index: metrics.competitionIndex || null,
        low_top_of_page_bid:
          metrics.lowTopOfPageBidMicros
            ? metrics.lowTopOfPageBidMicros / 1_000_000
            : null,
        high_top_of_page_bid:
          metrics.highTopOfPageBidMicros
            ? metrics.highTopOfPageBidMicros / 1_000_000
            : null,
      });
    }
  } catch (e) {
    result.error = `Keyword volume error: ${e.message || e}`;
  }

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('keyword_planner')
    .description('Google Ads Keyword Planner - SEO keyword research')
    .argument('<command>', 'Command: ideas (keyword suggestions), volume (search volume lookup)')
    .argument('<keywords>', 'Seed keyword(s), comma-separated for volume')
    .option('--limit <limit>', 'Max results for ideas (default: 50)', '50')
    .option('--language <language>', 'Language ID (default: 1000 = English)', '1000')
    .option('--location <location>', 'Location ID (default: 2840 = US)', '2840')
    .option('-j, --json', 'Output as JSON')
    .action(async (command, keywords, opts) => {
      let result;

      if (command === 'ideas') {
        const seeds = keywords.split(',').map((k) => k.trim());
        result = await generateKeywordIdeas(
          seeds,
          opts.language,
          opts.location,
          parseInt(opts.limit, 10) || 50,
        );
      } else if (command === 'volume') {
        const kws = keywords.split(',').map((k) => k.trim());
        result = await getKeywordVolumes(kws, opts.language, opts.location);
      } else {
        console.error(`Unknown command: ${command}. Use ideas or volume.`);
        process.exit(1);
      }

      if (result.error) {
        console.error(`Error: ${result.error}`);
        if (!opts.json) process.exit(1);
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (command === 'ideas') {
          console.log('=== Keyword Ideas ===');
          for (let i = 0; i < Math.min(20, (result.ideas || []).length); i++) {
            const idea = result.ideas[i];
            const vol = idea.avg_monthly_searches ?? '?';
            const comp = idea.competition || '?';
            const bidLow = idea.low_top_of_page_bid;
            const bidHigh = idea.high_top_of_page_bid;
            const bidStr =
              bidLow != null && bidHigh != null
                ? `$${bidLow.toFixed(2)}-$${bidHigh.toFixed(2)}`
                : 'N/A';
            const kw = (idea.keyword || '').padEnd(40);
            const volStr = String(vol).padStart(8);
            const compStr = comp.padEnd(8);
            console.log(`  ${String(i + 1).padStart(2)}. ${kw} | Vol: ${volStr} | Comp: ${compStr} | CPC: ${bidStr}`);
          }
        } else if (command === 'volume') {
          console.log('=== Keyword Volumes ===');
          for (const kw of result.keywords || []) {
            const vol = kw.avg_monthly_searches ?? '?';
            const comp = kw.competition || '?';
            const k = (kw.keyword || '').padEnd(40);
            console.log(`  ${k} | Vol: ${String(vol).padStart(8)} | Comp: ${comp}`);
          }
        }
      }
    });

  program.parse();
}
