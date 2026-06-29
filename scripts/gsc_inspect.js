#!/usr/bin/env node
/**
 * Google Search Console URL Inspection API helper.
 *
 * Inspects URLs for indexing status, canonical selection, crawl info,
 * mobile usability, and rich results. Supports single URL and batch mode.
 *
 * Usage:
 *   node gsc_inspect.js https://example.com/page --site-url sc-domain:example.com
 *   node gsc_inspect.js --batch urls.txt --site-url sc-domain:example.com
 *   node gsc_inspect.js https://example.com/page --json
 */

import { readFileSync } from 'fs';
import { google } from 'googleapis';
import { getOAuthCredentials, loadConfig } from './google_auth.js';

const GSC_SCOPES = ['https://www.googleapis.com/auth/webmasters.readonly'];

// Daily limit per site
const DAILY_LIMIT = 2000;
const QPM_LIMIT = 600;

/**
 * Build the Search Console v1 service for URL Inspection.
 * @returns {Promise<Object|null>}
 */
async function buildInspectionService() {
  const auth = await getOAuthCredentials(GSC_SCOPES);
  if (!auth) return null;
  try {
    return google.searchconsole({ version: 'v1', auth });
  } catch (e) {
    console.error(`Error building service: ${e.message}`);
    return null;
  }
}

/**
 * Inspect a single URL via the GSC URL Inspection API.
 * @param {string} inspectionUrl - The URL to inspect.
 * @param {string} siteUrl - The GSC property.
 * @param {string} languageCode - Language for localized messages.
 * @returns {Promise<Object>}
 */
export async function inspectUrl(inspectionUrl, siteUrl, languageCode = 'en') {
  const result = {
    url: inspectionUrl,
    property: siteUrl,
    index_status: null,
    crawl_info: null,
    canonical: null,
    mobile_usability: null,
    rich_results: null,
    verdict: null,
    error: null,
  };

  const service = await buildInspectionService();
  if (!service) {
    result.error = 'Could not build GSC service. Check service account credentials.';
    return result;
  }

  const body = {
    inspectionUrl,
    siteUrl,
    languageCode,
  };

  let response;
  try {
    response = await service.urlInspection.index.inspect({ requestBody: body });
  } catch (e) {
    const errorStr = String(e.message || e);
    if (errorStr.includes('403')) {
      result.error =
        `Permission denied. Add the service account as an Owner ` +
        `in GSC property '${siteUrl}'.`;
    } else if (errorStr.includes('429')) {
      result.error =
        `Rate limit exceeded. URL Inspection: ${QPM_LIMIT} QPM / ${DAILY_LIMIT} QPD per site.`;
    } else if (errorStr.includes('400')) {
      result.error =
        `Invalid request. Ensure the URL '${inspectionUrl}' belongs to ` +
        `property '${siteUrl}'.`;
    } else {
      result.error = `URL Inspection API error: ${e.message || e}`;
    }
    return result;
  }

  const ir = (response.data.inspectionResult) || {};

  // Index status
  const idx = ir.indexStatusResult || {};
  result.verdict = idx.verdict || 'VERDICT_UNSPECIFIED';
  result.index_status = {
    verdict: idx.verdict || null,
    coverage_state: idx.coverageState || null,
    robots_txt_state: idx.robotsTxtState || null,
    indexing_state: idx.indexingState || null,
    page_fetch_state: idx.pageFetchState || null,
    last_crawl_time: idx.lastCrawlTime || null,
    crawled_as: idx.crawledAs || null,
    referring_urls: idx.referringUrls || [],
  };

  // Canonical
  result.canonical = {
    google_canonical: idx.googleCanonical || null,
    user_canonical: idx.userCanonical || null,
    match:
      idx.googleCanonical && idx.userCanonical
        ? idx.googleCanonical === idx.userCanonical
        : null,
  };

  // Mobile usability
  const mu = ir.mobileUsabilityResult || {};
  if (Object.keys(mu).length > 0) {
    result.mobile_usability = {
      verdict: mu.verdict || null,
      issues: (mu.issues || []).map((issue) => ({
        type: issue.issueType || null,
        message: issue.message || null,
      })),
    };
  }

  // Rich results
  const rr = ir.richResultsResult || {};
  if (Object.keys(rr).length > 0) {
    result.rich_results = {
      verdict: rr.verdict || null,
      detected_items: (rr.detectedItems || []).map((item) => ({
        type: item.richResultType || null,
        items: (item.items || []).map((i) => ({
          name: i.name || null,
          issues: i.issues || [],
        })),
      })),
    };
  }

  return result;
}

/**
 * Batch inspect multiple URLs with rate limiting.
 * @param {string[]} urls - List of URLs to inspect.
 * @param {string} siteUrl - GSC property.
 * @param {number} delay - Seconds between requests.
 * @param {string} languageCode - Language code.
 * @returns {Promise<Object>}
 */
export async function batchInspect(urls, siteUrl, delay = 1.0, languageCode = 'en') {
  const result = {
    property: siteUrl,
    total: urls.length,
    results: [],
    summary: { pass: 0, fail: 0, neutral: 0, error: 0 },
    error: null,
  };

  let processUrls = urls;
  if (urls.length > DAILY_LIMIT) {
    result.error =
      `Batch size (${urls.length}) exceeds daily limit (${DAILY_LIMIT}). ` +
      `Only the first ${DAILY_LIMIT} URLs will be processed.`;
    processUrls = urls.slice(0, DAILY_LIMIT);
  }

  for (let i = 0; i < processUrls.length; i++) {
    const url = processUrls[i].trim();
    if (!url) continue;

    process.stderr.write(`Inspecting [${i + 1}/${processUrls.length}]: ${url}\n`);

    const inspection = await inspectUrl(url, siteUrl, languageCode);
    result.results.push(inspection);

    const verdict = inspection.verdict || '';
    if (inspection.error) {
      result.summary.error++;
    } else if (verdict === 'PASS') {
      result.summary.pass++;
    } else if (verdict === 'FAIL') {
      result.summary.fail++;
    } else {
      result.summary.neutral++;
    }

    // Rate limiting
    if (i < processUrls.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, delay * 1000));
    }
  }

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('gsc_inspect')
    .description('Google Search Console URL Inspection API helper')
    .argument('[url]', 'URL to inspect')
    .option(
      '-s, --site-url <siteUrl>',
      'GSC property (e.g., sc-domain:example.com). Uses default from config if not specified.',
    )
    .option('-b, --batch <file>', 'File with URLs to inspect (one per line)')
    .option('--delay <delay>', 'Delay between batch requests in seconds (default: 1.0)', '1.0')
    .option('-j, --json', 'Output as JSON')
    .action(async (url, opts) => {
      let siteUrl = opts.siteUrl;
      if (!siteUrl) {
        const config = loadConfig();
        siteUrl = config.default_property;
      }
      if (!siteUrl) {
        console.error('Error: No site URL specified. Use --site-url or set default_property in config.');
        process.exit(1);
      }

      let result;
      if (opts.batch) {
        let urls;
        try {
          urls = readFileSync(opts.batch, 'utf-8')
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean);
        } catch (e) {
          console.error(`Error reading batch file: ${e.message}`);
          process.exit(1);
        }
        result = await batchInspect(urls, siteUrl, parseFloat(opts.delay) || 1.0);
      } else if (url) {
        result = await inspectUrl(url, siteUrl);
      } else {
        program.help();
        process.exit(1);
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (opts.batch) {
          const summary = result.summary || {};
          console.log('=== URL Inspection Batch Results ===');
          console.log(`Property: ${siteUrl}`);
          console.log(
            `Total: ${result.total || 0} | Pass: ${summary.pass || 0} | ` +
            `Fail: ${summary.fail || 0} | Errors: ${summary.error || 0}`,
          );
          console.log();
          for (const r of result.results || []) {
            const verdict = r.verdict || '?';
            const status = { PASS: 'OK', FAIL: 'FAIL', NEUTRAL: '--' }[verdict] || 'ERR';
            console.log(`  [${status}] ${r.url}`);
            if (r.error) {
              console.log(`       Error: ${r.error}`);
            } else if (verdict === 'FAIL') {
              const idx = r.index_status || {};
              console.log(`       Coverage: ${idx.coverage_state} | Fetch: ${idx.page_fetch_state}`);
            }
          }
        } else {
          if (result.error) {
            console.error(`Error: ${result.error}`);
            process.exit(1);
          }

          const verdict = result.verdict || '?';
          console.log(`=== URL Inspection: ${result.url} ===`);
          console.log(`Verdict: ${verdict}`);

          const idx = result.index_status || {};
          if (idx) {
            console.log('\nIndex Status:');
            console.log(`  Coverage: ${idx.coverage_state}`);
            console.log(`  Robots.txt: ${idx.robots_txt_state}`);
            console.log(`  Indexing: ${idx.indexing_state}`);
            console.log(`  Page Fetch: ${idx.page_fetch_state}`);
            console.log(`  Last Crawl: ${idx.last_crawl_time || 'N/A'}`);
            console.log(`  Crawled As: ${idx.crawled_as}`);
          }

          const canon = result.canonical || {};
          if (canon) {
            console.log('\nCanonical:');
            console.log(`  Google: ${canon.google_canonical || 'N/A'}`);
            console.log(`  User: ${canon.user_canonical || 'N/A'}`);
            if (canon.match != null) {
              console.log(`  Match: ${canon.match ? 'Yes' : 'MISMATCH'}`);
            }
          }

          const rr = result.rich_results;
          if (rr && rr.detected_items && rr.detected_items.length > 0) {
            console.log(`\nRich Results: ${rr.verdict}`);
            for (const item of rr.detected_items) {
              console.log(`  Type: ${item.type}`);
            }
          }
        }
      }
    });

  program.parse();
}
