#!/usr/bin/env node
/**
 * Google Search Console Search Analytics query helper.
 *
 * Queries the GSC Search Analytics API for clicks, impressions, CTR, and position
 * data. Supports filtering by dimensions, auto-pagination, and quick-win detection.
 *
 * Usage:
 *   node gsc_query.js --property sc-domain:example.com
 *   node gsc_query.js --property sc-domain:example.com --days 90 --dimensions query
 *   node gsc_query.js sitemaps --property sc-domain:example.com
 *   node gsc_query.js sites
 */

import { google } from 'googleapis';
import { getOAuthCredentials, loadConfig } from './google_auth.js';

const GSC_SCOPES = ['https://www.googleapis.com/auth/webmasters.readonly'];
const INDEXATION_NOTE =
  'Sitemaps API contents[].submitted reflects submitted URL counts only. ' +
  'Use the URL Inspection API as the indexation truth for whether specific ' +
  'URLs are indexed.';

/**
 * Build the Search Console API service.
 * @returns {Promise<Object|null>}
 */
async function buildGscService() {
  const auth = await getOAuthCredentials(GSC_SCOPES);
  if (!auth) return null;
  try {
    return google.searchconsole({ version: 'v1', auth });
  } catch (e) {
    console.error(`Error building GSC service: ${e.message}`);
    return null;
  }
}

/**
 * Dependency-injection shim — tests replace _impl.buildGscService with a
 * factory that returns a fake googleapis service without making real calls.
 * @internal
 */
export const _impl = { buildGscService };

/**
 * Fetch true site-wide totals via a dimensionless query.
 * GSC anonymizes click data for low-volume ("rare") queries, so summing
 * the per-query rows undercounts clicks. A query with empty dimensions
 * returns a single aggregate row carrying the real site totals.
 * @param {Object} service
 * @param {string} siteUrl
 * @param {string} startDate
 * @param {string} endDate
 * @param {string} searchType
 * @param {string} dataState
 * @param {Array|null} filters
 * @returns {Promise<Object|null>}
 */
async function querySiteTotals(service, siteUrl, startDate, endDate, searchType, dataState, filters) {
  const body = {
    startDate,
    endDate,
    dimensions: [],
    type: searchType,
    rowLimit: 1,
    dataState,
  };
  if (filters && filters.length > 0) {
    body.dimensionFilterGroups = [{ filters }];
  }
  try {
    const response = await service.searchanalytics.query({ siteUrl, requestBody: body });
    const rows = response.data.rows || [];
    if (rows.length === 0) {
      return { clicks: 0, impressions: 0, ctr: 0, position: 0 };
    }
    const agg = rows[0];
    return {
      clicks: agg.clicks || 0,
      impressions: agg.impressions || 0,
      ctr: Math.round((agg.ctr || 0) * 10000) / 100,
      position: Math.round((agg.position || 0) * 10) / 10,
    };
  } catch {
    return null;
  }
}

/**
 * Query GSC Search Analytics API.
 * @param {string} siteUrl - GSC property.
 * @param {string|null} startDate
 * @param {string|null} endDate
 * @param {string[]|null} dimensions
 * @param {string} searchType
 * @param {number} rowLimit
 * @param {Array|null} filters
 * @param {string} dataState
 * @returns {Promise<Object>}
 */
export async function querySearchAnalytics(
  siteUrl,
  startDate = null,
  endDate = null,
  dimensions = null,
  searchType = 'web',
  rowLimit = 1000,
  filters = null,
  dataState = 'final',
) {
  const result = {
    property: siteUrl,
    rows: [],
    totals: { clicks: 0, impressions: 0, ctr: 0, position: 0 },
    quick_wins: [],
    row_count: 0,
    error: null,
  };

  const service = await _impl.buildGscService();
  if (!service) {
    result.error = 'Could not build GSC service. Check service account credentials.';
    return result;
  }

  const now = new Date();
  if (!startDate) {
    const d = new Date(now);
    d.setDate(d.getDate() - 28);
    startDate = d.toISOString().split('T')[0];
  }
  if (!endDate) {
    const d = new Date(now);
    d.setDate(d.getDate() - 3);
    endDate = d.toISOString().split('T')[0];
  }
  if (!dimensions) dimensions = ['query', 'page'];

  result.date_range = { start: startDate, end: endDate };

  const pageSize = Math.min(rowLimit, 25000);
  const body = {
    startDate,
    endDate,
    dimensions,
    type: searchType,
    rowLimit: pageSize,
    dataState,
  };
  if (filters && filters.length > 0) {
    body.dimensionFilterGroups = [{ filters }];
  }

  const allRows = [];
  let startRow = 0;

  try {
    while (true) {
      body.startRow = startRow;
      body.rowLimit = pageSize;

      const response = await service.searchanalytics.query({
        siteUrl,
        requestBody: body,
      });
      const rows = response.data.rows || [];
      allRows.push(...rows);

      if (rows.length < pageSize) break;
      startRow += pageSize;
      if (startRow >= 100000) break;
    }
  } catch (e) {
    const errorStr = String(e.message || e);
    if (errorStr.includes('403')) {
      result.error =
        `Permission denied for property '${siteUrl}'. ` +
        'Ensure the service account email is added as a user in ' +
        'Google Search Console > Settings > Users and permissions.';
    } else if (errorStr.includes('404')) {
      result.error =
        `Property '${siteUrl}' not found. ` +
        "Use 'sc-domain:example.com' for domain properties or " +
        "'https://example.com/' for URL-prefix properties.";
    } else {
      result.error = `GSC API error: ${e.message || e}`;
    }
    return result;
  }

  // Process rows
  let totalClicks = 0;
  let totalImpressions = 0;

  for (const row of allRows) {
    const keys = row.keys || [];
    const clicks = row.clicks || 0;
    const impressions = row.impressions || 0;
    const ctr = row.ctr || 0;
    const position = row.position || 0;

    const processed = {
      keys,
      clicks,
      impressions,
      ctr: Math.round(ctr * 10000) / 100,
      position: Math.round(position * 10) / 10,
    };

    for (let i = 0; i < dimensions.length; i++) {
      if (i < keys.length) {
        processed[dimensions[i]] = keys[i];
      }
    }

    result.rows.push(processed);
    totalClicks += clicks;
    totalImpressions += impressions;
  }

  result.row_count = allRows.length;

  // Site totals from dimensionless query
  const siteTotals = await querySiteTotals(
    service, siteUrl, startDate, endDate, searchType, dataState, filters,
  );
  if (siteTotals !== null) {
    result.totals = siteTotals;
  } else {
    result.totals.clicks = totalClicks;
    result.totals.impressions = totalImpressions;
    if (totalImpressions > 0) {
      result.totals.ctr = Math.round((totalClicks / totalImpressions) * 10000) / 100;
    }
  }

  // Quick wins: position 4-10 with high impressions
  if (dimensions.includes('query')) {
    const sortedByImpressions = [...allRows].sort(
      (a, b) => (b.impressions || 0) - (a.impressions || 0),
    );
    for (const row of sortedByImpressions.slice(0, 200)) {
      const pos = row.position || 0;
      if (pos >= 4 && pos <= 10 && (row.impressions || 0) > 50) {
        result.quick_wins.push({
          keys: row.keys || [],
          position: Math.round(pos * 10) / 10,
          impressions: row.impressions || 0,
          clicks: row.clicks || 0,
          ctr: Math.round((row.ctr || 0) * 10000) / 100,
          opportunity:
            'Position 4-10 with high impressions -- small ranking improvement yields significant traffic gain',
        });
      }
    }
    result.quick_wins = result.quick_wins.slice(0, 20);
  }

  return result;
}

/**
 * List sitemaps for a GSC property.
 * @param {string} siteUrl
 * @returns {Promise<Object>}
 */
export async function listSitemaps(siteUrl) {
  const result = { property: siteUrl, sitemaps: [], error: null };

  const service = await _impl.buildGscService();
  if (!service) {
    result.error = 'Could not build GSC service.';
    return result;
  }

  try {
    const response = await service.sitemaps.list({ siteUrl });
    for (const sm of response.data.sitemap || []) {
      const contents = (sm.contents || []).map((item) => {
        const { indexed: _unused, ...rest } = item;
        return rest;
      });
      result.sitemaps.push({
        path: sm.path,
        last_submitted: sm.lastSubmitted,
        is_pending: sm.isPending,
        is_index: sm.isSitemapsIndex,
        type: sm.type,
        warnings: sm.warnings || 0,
        errors: sm.errors || 0,
        contents,
        indexation_note: INDEXATION_NOTE,
      });
    }
  } catch (e) {
    result.error = `Error listing sitemaps: ${e.message || e}`;
  }

  return result;
}

/**
 * List all verified GSC properties.
 * @returns {Promise<Object>}
 */
export async function listSites() {
  const result = { sites: [], error: null };

  const service = await _impl.buildGscService();
  if (!service) {
    result.error = 'Could not build GSC service.';
    return result;
  }

  try {
    const response = await service.sites.list();
    for (const site of response.data.siteEntry || []) {
      result.sites.push({
        url: site.siteUrl,
        permission: site.permissionLevel,
      });
    }
  } catch (e) {
    result.error = `Error listing sites: ${e.message || e}`;
  }

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('gsc_query')
    .description('Google Search Console Search Analytics query helper')
    .argument('[command]', 'Command: query (default), sitemaps, sites', 'query')
    .option('-p, --property <property>', 'GSC property (e.g., sc-domain:example.com)')
    .option('-d, --days <days>', 'Number of days (default: 28)', '28')
    .option('--start-date <date>', 'Start date (YYYY-MM-DD)')
    .option('--end-date <date>', 'End date (YYYY-MM-DD)')
    .option('--dimensions <dims>', 'Comma-separated dimensions (default: query,page)', 'query,page')
    .option('--type <type>', 'Search type (default: web)', 'web')
    .option('--limit <limit>', 'Row limit (default: 1000)', '1000')
    .option('--device <device>', 'Filter by device type (desktop/mobile/tablet)')
    .option('--country <country>', 'Filter by country (ISO 3166-1 alpha-3, e.g., USA)')
    .option('-j, --json', 'Output as JSON')
    .action(async (command, opts) => {
      let prop = opts.property;
      if (!prop) {
        const config = loadConfig();
        prop = config.default_property;
      }
      if (!prop && command !== 'sites') {
        console.error('Error: No property specified. Use --property or set default_property in config.');
        process.exit(1);
      }

      let result;
      if (command === 'sites') {
        result = await listSites();
      } else if (command === 'sitemaps') {
        result = await listSitemaps(prop);
      } else {
        const now = new Date();
        const days = parseInt(opts.days, 10) || 28;

        let start = opts.startDate;
        if (!start) {
          const d = new Date(now);
          d.setDate(d.getDate() - days);
          start = d.toISOString().split('T')[0];
        }

        let end = opts.endDate;
        if (!end) {
          const d = new Date(now);
          d.setDate(d.getDate() - 3);
          end = d.toISOString().split('T')[0];
        }

        const dims = opts.dimensions.split(',').map((d) => d.trim());
        const filters = [];
        if (opts.device) {
          filters.push({
            dimension: 'device',
            operator: 'equals',
            expression: opts.device.toUpperCase(),
          });
        }
        if (opts.country) {
          filters.push({
            dimension: 'country',
            operator: 'equals',
            expression: opts.country.toUpperCase(),
          });
        }

        result = await querySearchAnalytics(
          prop,
          start,
          end,
          dims,
          opts.type,
          parseInt(opts.limit, 10) || 1000,
          filters.length > 0 ? filters : null,
        );
      }

      if (result.error) {
        console.error(`Error: ${result.error}`);
        if (!opts.json) process.exit(1);
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (command === 'sites') {
          console.log('=== Verified GSC Properties ===');
          for (const site of result.sites || []) {
            console.log(`  ${site.url} (${site.permission})`);
          }
        } else if (command === 'sitemaps') {
          console.log(`=== Sitemaps for ${prop} ===`);
          for (const sm of result.sitemaps || []) {
            const status = sm.is_pending ? 'pending' : 'processed';
            console.log(`  ${sm.path} [${status}] errors=${sm.errors || 0} warnings=${sm.warnings || 0}`);
          }
          if (result.sitemaps && result.sitemaps.length > 0) {
            console.log(`\nNote: ${INDEXATION_NOTE}`);
          }
        } else {
          const totals = result.totals || {};
          console.log(`=== Search Analytics: ${prop} ===`);
          const dr = result.date_range || {};
          console.log(`Period: ${dr.start} to ${dr.end}`);
          console.log(
            `Clicks: ${(totals.clicks || 0).toLocaleString()} | ` +
            `Impressions: ${(totals.impressions || 0).toLocaleString()} | ` +
            `CTR: ${totals.ctr || 0}% | ` +
            `Rows: ${result.row_count || 0}`,
          );

          const qw = result.quick_wins || [];
          if (qw.length > 0) {
            console.log(`\nQuick Wins (${qw.length} found):`);
            for (const w of qw.slice(0, 10)) {
              const keys = (w.keys || []).join(' | ');
              console.log(`  Pos ${w.position} | ${(w.impressions || 0).toLocaleString()} imp | ${w.clicks} clicks | ${keys}`);
            }
          }
        }
      }
    });

  program.parse();
}
