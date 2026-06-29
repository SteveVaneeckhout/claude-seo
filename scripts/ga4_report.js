#!/usr/bin/env node
/**
 * GA4 Data API v1beta - organic traffic reporting.
 *
 * Queries the Google Analytics Data API for organic search traffic,
 * top landing pages, and session metrics with channel filtering.
 *
 * Usage:
 *   node ga4_report.js --property 123456789
 *   node ga4_report.js --property 123456789 --days 90 --report top-pages
 *   node ga4_report.js --property 123456789 --report organic --json
 */

import { BetaAnalyticsDataClient } from '@google-analytics/data';
import { getOAuthCredentials, loadConfig } from './google_auth.js';

const GA4_SCOPES = ['https://www.googleapis.com/auth/analytics.readonly'];

/**
 * Build the GA4 BetaAnalyticsDataClient.
 * @returns {Promise<BetaAnalyticsDataClient|null>}
 */
async function buildGa4Client() {
  const credentials = await getOAuthCredentials(GA4_SCOPES);
  if (!credentials) return null;
  try {
    return new BetaAnalyticsDataClient({ authClient: credentials });
  } catch (e) {
    console.error(`Error building GA4 client: ${e.message}`);
    return null;
  }
}

/**
 * Ensure property ID is in the correct format.
 * @param {string} propertyId
 * @returns {string}
 */
function resolveProperty(propertyId) {
  if (!propertyId) return '';
  if (propertyId.startsWith('properties/')) return propertyId;
  return `properties/${propertyId}`;
}

/**
 * Build an organic search channel filter expression for GA4.
 * @returns {Object}
 */
function organicFilter() {
  return {
    filter: {
      fieldName: 'sessionDefaultChannelGroup',
      stringFilter: {
        matchType: 'EXACT',
        value: 'Organic Search',
      },
    },
  };
}

/**
 * Generate organic traffic report from GA4.
 * @param {string} propertyId - GA4 property ID.
 * @param {number} days - Number of days to query.
 * @param {number} limit - Max rows.
 * @returns {Promise<Object>}
 */
export async function organicTrafficReport(propertyId, days = 28, limit = 100) {
  const result = {
    property: propertyId,
    report: 'organic_traffic',
    date_range: null,
    totals: {},
    daily_data: [],
    top_pages: [],
    quota_tokens_used: null,
    error: null,
  };

  const client = await buildGa4Client();
  if (!client) {
    result.error =
      'Could not build GA4 client. Ensure the service account has ' +
      'Viewer access in GA4 Admin > Property Access Management.';
    return result;
  }

  const prop = resolveProperty(propertyId);
  const now = new Date();
  const startDate = new Date(now);
  startDate.setDate(startDate.getDate() - days);
  const endDate = new Date(now);
  endDate.setDate(endDate.getDate() - 1);

  const startStr = startDate.toISOString().split('T')[0];
  const endStr = endDate.toISOString().split('T')[0];
  result.date_range = { start: startStr, end: endStr };

  // Daily organic sessions
  try {
    const [dailyResponse] = await client.runReport({
      property: prop,
      dimensions: [{ name: 'date' }],
      metrics: [
        { name: 'sessions' },
        { name: 'totalUsers' },
        { name: 'screenPageViews' },
        { name: 'bounceRate' },
        { name: 'averageSessionDuration' },
        { name: 'engagementRate' },
      ],
      dateRanges: [{ startDate: startStr, endDate: endStr }],
      dimensionFilter: organicFilter(),
      orderBys: [{ dimension: { dimensionName: 'date' } }],
      limit: days + 5,
      returnPropertyQuota: true,
    });

    for (const row of dailyResponse.rows || []) {
      result.daily_data.push({
        date: row.dimensionValues[0].value,
        sessions: parseInt(row.metricValues[0].value, 10),
        users: parseInt(row.metricValues[1].value, 10),
        pageviews: parseInt(row.metricValues[2].value, 10),
        bounce_rate: Math.round(parseFloat(row.metricValues[3].value) * 1000) / 10,
        avg_session_duration: Math.round(parseFloat(row.metricValues[4].value) * 10) / 10,
        engagement_rate: Math.round(parseFloat(row.metricValues[5].value) * 1000) / 10,
      });
    }

    // Quota info
    if (dailyResponse.propertyQuota) {
      const pq = dailyResponse.propertyQuota;
      result.quota_tokens_used = {
        daily_consumed: pq.tokensPerDay ? pq.tokensPerDay.consumed : null,
        daily_remaining: pq.tokensPerDay ? pq.tokensPerDay.remaining : null,
        hourly_consumed: pq.tokensPerHour ? pq.tokensPerHour.consumed : null,
        hourly_remaining: pq.tokensPerHour ? pq.tokensPerHour.remaining : null,
      };
    }
  } catch (e) {
    const errorStr = String(e.message || e);
    if (errorStr.includes('403') || errorStr.includes('PERMISSION_DENIED')) {
      result.error =
        `Permission denied for property '${propertyId}'. ` +
        'Add the service account email as Viewer in ' +
        'GA4 Admin > Property Access Management.';
    } else if (errorStr.includes('404') || errorStr.includes('NOT_FOUND')) {
      result.error =
        `Property '${propertyId}' not found. ` +
        'Verify the numeric property ID in GA4 Admin > Property Details.';
    } else {
      result.error = `GA4 API error: ${e.message || e}`;
    }
    return result;
  }

  // Top landing pages by organic sessions
  try {
    const [pagesResponse] = await client.runReport({
      property: prop,
      dimensions: [{ name: 'landingPage' }],
      metrics: [
        { name: 'sessions' },
        { name: 'totalUsers' },
        { name: 'screenPageViews' },
        { name: 'bounceRate' },
        { name: 'engagementRate' },
      ],
      dateRanges: [{ startDate: startStr, endDate: endStr }],
      dimensionFilter: organicFilter(),
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit,
    });

    for (const row of pagesResponse.rows || []) {
      result.top_pages.push({
        landing_page: row.dimensionValues[0].value,
        sessions: parseInt(row.metricValues[0].value, 10),
        users: parseInt(row.metricValues[1].value, 10),
        pageviews: parseInt(row.metricValues[2].value, 10),
        bounce_rate: Math.round(parseFloat(row.metricValues[3].value) * 1000) / 10,
        engagement_rate: Math.round(parseFloat(row.metricValues[4].value) * 1000) / 10,
      });
    }
  } catch (e) {
    result.pages_error = `Error fetching top pages: ${e.message || e}`;
  }

  // Calculate totals
  if (result.daily_data.length > 0) {
    const totalSessions = result.daily_data.reduce((s, d) => s + d.sessions, 0);
    const totalUsers = result.daily_data.reduce((s, d) => s + d.users, 0);
    const totalPageviews = result.daily_data.reduce((s, d) => s + d.pageviews, 0);
    result.totals = {
      sessions: totalSessions,
      users: totalUsers,
      pageviews: totalPageviews,
      avg_daily_sessions: Math.round((totalSessions / result.daily_data.length) * 10) / 10,
    };
  }

  return result;
}

/**
 * Get top organic landing pages from GA4.
 * @param {string} propertyId
 * @param {number} days
 * @param {number} limit
 * @returns {Promise<Object>}
 */
export async function topPagesReport(propertyId, days = 28, limit = 50) {
  const report = await organicTrafficReport(propertyId, days, limit);
  return {
    property: propertyId,
    report: 'top_organic_pages',
    date_range: report.date_range,
    pages: report.top_pages || [],
    total_organic_sessions: (report.totals || {}).sessions || 0,
    quota_tokens_used: report.quota_tokens_used,
    error: report.error,
  };
}

/**
 * Organic sessions broken down by device category.
 * @param {string} propertyId
 * @param {number} days
 * @returns {Promise<Object>}
 */
export async function deviceBreakdown(propertyId, days = 28) {
  const result = {
    property: propertyId,
    report: 'device_breakdown',
    devices: [],
    error: null,
  };

  const client = await buildGa4Client();
  if (!client) {
    result.error = 'Could not build GA4 client.';
    return result;
  }

  const prop = resolveProperty(propertyId);
  const now = new Date();
  const startDate = new Date(now);
  startDate.setDate(startDate.getDate() - days);
  const endDate = new Date(now);
  endDate.setDate(endDate.getDate() - 1);

  const startStr = startDate.toISOString().split('T')[0];
  const endStr = endDate.toISOString().split('T')[0];
  result.date_range = { start: startStr, end: endStr };

  try {
    const [response] = await client.runReport({
      property: prop,
      dimensions: [{ name: 'deviceCategory' }],
      metrics: [
        { name: 'sessions' },
        { name: 'totalUsers' },
        { name: 'bounceRate' },
        { name: 'engagementRate' },
      ],
      dateRanges: [{ startDate: startStr, endDate: endStr }],
      dimensionFilter: organicFilter(),
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
    });

    for (const row of response.rows || []) {
      result.devices.push({
        category: row.dimensionValues[0].value,
        sessions: parseInt(row.metricValues[0].value, 10),
        users: parseInt(row.metricValues[1].value, 10),
        bounce_rate: Math.round(parseFloat(row.metricValues[2].value) * 1000) / 10,
        engagement_rate: Math.round(parseFloat(row.metricValues[3].value) * 1000) / 10,
      });
    }
  } catch (e) {
    result.error = `GA4 device breakdown error: ${e.message || e}`;
  }

  return result;
}

/**
 * Organic sessions broken down by country.
 * @param {string} propertyId
 * @param {number} days
 * @param {number} limit
 * @returns {Promise<Object>}
 */
export async function countryBreakdown(propertyId, days = 28, limit = 20) {
  const result = {
    property: propertyId,
    report: 'country_breakdown',
    countries: [],
    error: null,
  };

  const client = await buildGa4Client();
  if (!client) {
    result.error = 'Could not build GA4 client.';
    return result;
  }

  const prop = resolveProperty(propertyId);
  const now = new Date();
  const startDate = new Date(now);
  startDate.setDate(startDate.getDate() - days);
  const endDate = new Date(now);
  endDate.setDate(endDate.getDate() - 1);

  const startStr = startDate.toISOString().split('T')[0];
  const endStr = endDate.toISOString().split('T')[0];
  result.date_range = { start: startStr, end: endStr };

  try {
    const [response] = await client.runReport({
      property: prop,
      dimensions: [{ name: 'country' }],
      metrics: [{ name: 'sessions' }, { name: 'totalUsers' }],
      dateRanges: [{ startDate: startStr, endDate: endStr }],
      dimensionFilter: organicFilter(),
      orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
      limit,
    });

    for (const row of response.rows || []) {
      result.countries.push({
        country: row.dimensionValues[0].value,
        sessions: parseInt(row.metricValues[0].value, 10),
        users: parseInt(row.metricValues[1].value, 10),
      });
    }
  } catch (e) {
    result.error = `GA4 country breakdown error: ${e.message || e}`;
  }

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('ga4_report')
    .description('GA4 Data API - organic traffic reporting')
    .option(
      '-p, --property <property>',
      'GA4 property ID (numeric, e.g., 123456789). Uses config default if not specified.',
    )
    .option('-d, --days <days>', 'Number of days (default: 28)', '28')
    .option(
      '-r, --report <report>',
      'Report type: organic, top-pages, device, country (default: organic)',
      'organic',
    )
    .option('--limit <limit>', 'Max rows (default: 50)', '50')
    .option('-j, --json', 'Output as JSON')
    .action(async (opts) => {
      let prop = opts.property;
      if (!prop) {
        const config = loadConfig();
        prop = config.ga4_property_id || '';
        if (prop && prop.startsWith('properties/')) {
          prop = prop.substring('properties/'.length);
        }
      }
      if (!prop) {
        console.error(
          'Error: No GA4 property specified. Use --property or set ga4_property_id in config.',
        );
        process.exit(1);
      }

      const days = parseInt(opts.days, 10) || 28;
      const limit = parseInt(opts.limit, 10) || 50;

      let result;
      if (opts.report === 'top-pages') {
        result = await topPagesReport(prop, days, limit);
      } else if (opts.report === 'device') {
        result = await deviceBreakdown(prop, days);
      } else if (opts.report === 'country') {
        result = await countryBreakdown(prop, days, limit);
      } else {
        result = await organicTrafficReport(prop, days, limit);
      }

      if (result.error) {
        console.error(`Error: ${result.error}`);
        if (!opts.json) process.exit(1);
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (opts.report === 'top-pages') {
          console.log('=== Top Organic Landing Pages ===');
          const dr = result.date_range || {};
          console.log(`Property: ${prop} | Period: ${dr.start} to ${dr.end}`);
          console.log(`Total organic sessions: ${(result.total_organic_sessions || 0).toLocaleString()}`);
          console.log();
          for (let i = 0; i < Math.min(20, (result.pages || []).length); i++) {
            const page = result.pages[i];
            console.log(`  ${String(i + 1).padStart(2)}. ${page.landing_page}`);
            console.log(
              `      Sessions: ${page.sessions.toLocaleString()} | Users: ${page.users.toLocaleString()} | Bounce: ${page.bounce_rate}%`,
            );
          }
        } else {
          const totals = result.totals || {};
          console.log('=== GA4 Organic Traffic Report ===');
          console.log(`Property: ${prop}`);
          const dr = result.date_range || {};
          console.log(`Period: ${dr.start} to ${dr.end}`);
          console.log(
            `\nSessions: ${(totals.sessions || 0).toLocaleString()} | ` +
            `Users: ${(totals.users || 0).toLocaleString()} | ` +
            `Pageviews: ${(totals.pageviews || 0).toLocaleString()}`,
          );
          console.log(`Avg Daily Sessions: ${(totals.avg_daily_sessions || 0).toLocaleString()}`);

          const quota = result.quota_tokens_used;
          if (quota && quota.daily_remaining != null) {
            console.log(`\nQuota: ${quota.daily_consumed} tokens used / ${quota.daily_remaining} remaining (daily)`);
          }

          const pages = result.top_pages || [];
          if (pages.length > 0) {
            console.log(`\nTop ${Math.min(10, pages.length)} Organic Landing Pages:`);
            for (let i = 0; i < Math.min(10, pages.length); i++) {
              const page = pages[i];
              console.log(`  ${String(i + 1).padStart(2)}. ${page.landing_page} (${page.sessions.toLocaleString()} sessions)`);
            }
          }
        }
      }
    });

  program.parse();
}
