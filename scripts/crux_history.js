#!/usr/bin/env node
/**
 * CrUX History API for Core Web Vitals trends over time.
 *
 * Fetches up to 25 weekly data points from the Chrome UX Report History API
 * and identifies improving, stable, or degrading trends per metric.
 *
 * Usage:
 *   node crux_history.js https://example.com
 *   node crux_history.js https://example.com --form-factor PHONE --json
 *   node crux_history.js https://example.com --origin
 */

import { URL } from 'url';
import {
  getApiKey,
  googleApiKeyHeaders,
  redactGoogleApiKey,
} from './google_auth.js';
import { validateUrl } from './url_safety.js';

export const CRUX_HISTORY_ENDPOINT =
  'https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord';

const CWV_THRESHOLDS = {
  largest_contentful_paint: { good: 2500, poor: 4000, label: 'LCP', unit: 'ms' },
  interaction_to_next_paint: { good: 200, poor: 500, label: 'INP', unit: 'ms' },
  cumulative_layout_shift: { good: 0.1, poor: 0.25, label: 'CLS', unit: '' },
  first_contentful_paint: { good: 1800, poor: 3000, label: 'FCP', unit: 'ms' },
  experimental_time_to_first_byte: { good: 800, poor: 1800, label: 'TTFB', unit: 'ms' },
};

/**
 * Analyze p75 timeseries to detect trends.
 * Compares the average of the last 4 weeks to the average of the first 4 weeks.
 * @param {Object} metrics
 * @returns {Object}
 */
export function detectTrends(metrics) {
  const trends = {};

  for (const [metricName, data] of Object.entries(metrics)) {
    const p75s = data.p75_values || [];
    const valid = p75s.filter((v) => v != null);

    if (valid.length < 8) {
      trends[metricName] = {
        direction: 'insufficient_data',
        label: data.label || metricName,
      };
      continue;
    }

    const first4 = valid.slice(0, 4);
    const last4 = valid.slice(-4);
    const avgFirst = first4.reduce((a, b) => a + b, 0) / first4.length;
    const avgLast = last4.reduce((a, b) => a + b, 0) / last4.length;

    let changePct = 0;
    if (avgFirst !== 0) {
      changePct = ((avgLast - avgFirst) / avgFirst) * 100;
    }

    let direction;
    if (Math.abs(changePct) < 5) {
      direction = 'stable';
    } else if (changePct < 0) {
      direction = 'improving';
    } else {
      direction = 'degrading';
    }

    const isFloat = data.unit === '';
    trends[metricName] = {
      direction,
      change_pct: Math.round(changePct * 10) / 10,
      earliest_avg: isFloat
        ? Math.round(avgFirst * 1000) / 1000
        : Math.round(avgFirst),
      latest_avg: isFloat
        ? Math.round(avgLast * 1000) / 1000
        : Math.round(avgLast),
      label: data.label || metricName,
      data_points: valid.length,
    };
  }

  return trends;
}

/**
 * Query CrUX History API for weekly CWV trends.
 * @param {string} urlOrOrigin - Full URL or origin.
 * @param {string} apiKey - Google API key.
 * @param {string|null} formFactor - DESKTOP, PHONE, or TABLET.
 * @returns {Promise<Object>}
 */
export async function queryHistory(urlOrOrigin, apiKey, formFactor = null) {
  const result = {
    target: urlOrOrigin,
    form_factor: formFactor || 'ALL',
    metrics: {},
    collection_periods: [],
    trends: {},
    error: null,
  };

  if (!validateUrl(urlOrOrigin)) {
    result.error = 'Invalid URL. Only http/https URLs to public hosts are accepted.';
    return result;
  }

  const parsed = new URL(urlOrOrigin);
  const isOrigin = (parsed.pathname === '' || parsed.pathname === '/') && !parsed.search;

  const body = {};
  if (isOrigin) {
    body.origin = `${parsed.protocol}//${parsed.host}`;
  } else {
    body.url = urlOrOrigin;
  }
  if (formFactor) {
    body.formFactor = formFactor.toUpperCase();
  }

  let data;
  try {
    const resp = await fetch(CRUX_HISTORY_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...googleApiKeyHeaders(apiKey),
      },
      body: JSON.stringify(body),
    });

    if (resp.status === 404) {
      const targetType = isOrigin ? 'origin' : 'URL';
      result.error = `No CrUX history data for this ${targetType}. Insufficient Chrome traffic volume for eligibility.`;
      return result;
    }
    if (resp.status === 429) {
      result.error = 'CrUX API rate limit exceeded (150 QPM shared). Wait and retry.';
      return result;
    }
    if (!resp.ok) {
      const text = await resp.text();
      result.error = `CrUX History API error ${resp.status}: ${redactGoogleApiKey(text)}`;
      return result;
    }
    data = await resp.json();
  } catch (e) {
    result.error = `CrUX History API request failed: ${redactGoogleApiKey(String(e.message))}`;
    return result;
  }

  const record = data.record || {};

  // Collection periods
  for (const period of record.collectionPeriods || []) {
    const first = period.firstDate || {};
    const last = period.lastDate || {};
    result.collection_periods.push({
      first: `${first.year}-${String(first.month || 0).padStart(2, '0')}-${String(first.day || 0).padStart(2, '0')}`,
      last: `${last.year}-${String(last.month || 0).padStart(2, '0')}-${String(last.day || 0).padStart(2, '0')}`,
    });
  }

  // Metrics timeseries
  for (const [metricName, metricData] of Object.entries(record.metrics || {})) {
    if (!CWV_THRESHOLDS[metricName]) continue;

    const thresholds = CWV_THRESHOLDS[metricName];
    const p75sData = metricData.percentilesTimeseries || {};
    const p75sRaw = p75sData.p75s || [];

    // Parse p75 values
    const p75s = p75sRaw.map((val) => {
      if (val == null) return null;
      if (metricName === 'cumulative_layout_shift') {
        const f = parseFloat(String(val));
        return isNaN(f) ? null : f;
      }
      const i = parseInt(val, 10);
      if (!isNaN(i)) return i;
      const f = parseFloat(val);
      return isNaN(f) ? null : f;
    });

    // Distributions timeseries
    const histogramTs = metricData.histogramTimeseries || [];
    const goodPcts = [];
    const niPcts = [];
    const poorPcts = [];

    if (histogramTs.length >= 3) {
      const goodDensities = histogramTs[0].densities || [];
      for (const d of goodDensities) {
        if (d == null || String(d) === 'NaN') {
          goodPcts.push(null);
        } else {
          const f = parseFloat(d);
          goodPcts.push(isNaN(f) ? null : Math.round(f * 1000) / 10);
        }
      }

      for (const [binIdx, targetList] of [[1, niPcts], [2, poorPcts]]) {
        const binDensities = histogramTs[binIdx].densities || [];
        for (const d of binDensities) {
          if (d == null || String(d) === 'NaN') {
            targetList.push(null);
          } else {
            const f = parseFloat(d);
            targetList.push(isNaN(f) ? null : Math.round(f * 1000) / 10);
          }
        }
      }
    }

    const latestP75 = p75s.length > 0 ? p75s[p75s.length - 1] : null;

    result.metrics[metricName] = {
      label: thresholds.label,
      unit: thresholds.unit,
      p75_values: p75s,
      good_percentages: goodPcts,
      needs_improvement_percentages: niPcts,
      poor_percentages: poorPcts,
      latest_p75: latestP75,
      good_threshold: thresholds.good,
      poor_threshold: thresholds.poor,
    };
  }

  result.trends = detectTrends(result.metrics);

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('crux_history')
    .description('CrUX History API - Core Web Vitals trends over time')
    .argument('<url>', 'URL or origin to analyze')
    .option('--form-factor <factor>', 'Filter by form factor (PHONE/DESKTOP/TABLET)')
    .option('--api-key <key>', 'Google API key (overrides config/env)')
    .option('--origin', 'Force origin-level query (strip path/query)')
    .option('-j, --json', 'Output as JSON')
    .action(async (url, opts) => {
      const apiKey = opts.apiKey || getApiKey();
      if (!apiKey) {
        console.error('Error: API key required. Use --api-key or configure GOOGLE_API_KEY.');
        process.exit(1);
      }

      let target = url;
      if (opts.origin) {
        const parsed = new URL(target);
        target = `${parsed.protocol}//${parsed.host}`;
      }

      const result = await queryHistory(target, apiKey, opts.formFactor);

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      if (result.error) {
        console.error(`Error: ${result.error}`);
        process.exit(1);
      }

      console.log(`=== CrUX History (${result.form_factor || 'ALL'}) ===`);
      console.log(`Target: ${result.target}`);

      const periods = result.collection_periods || [];
      if (periods.length > 0) {
        console.log(`Range: ${periods[0].first} to ${periods[periods.length - 1].last} (${periods.length} weeks)`);
      }

      console.log('\nTrend Analysis:');
      for (const [name, trend] of Object.entries(result.trends || {})) {
        const label = trend.label || name;
        const direction = trend.direction || '?';
        if (direction === 'insufficient_data') {
          console.log(`  ${label}: Insufficient data`);
          continue;
        }
        const arrow = { improving: 'IMPROVING', stable: 'STABLE', degrading: 'DEGRADING' }[direction] || '?';
        const change = trend.change_pct || 0;
        const earliest = trend.earliest_avg;
        const latest = trend.latest_avg;
        const sign = change >= 0 ? '+' : '';
        console.log(`  ${label}: ${arrow} (${sign}${change.toFixed(1)}%) | ${earliest} -> ${latest}`);
      }
    });

  program.parse();
}
