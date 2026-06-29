#!/usr/bin/env node
/**
 * PageSpeed Insights v5 + CrUX API combined checker.
 *
 * Runs Lighthouse lab analysis via PSI and fetches real Chrome UX field data
 * via the CrUX API. Merges both perspectives into a single report.
 *
 * Usage:
 *   node pagespeed_check.js https://example.com
 *   node pagespeed_check.js https://example.com --strategy mobile
 *   node pagespeed_check.js https://example.com --crux-only
 *   node pagespeed_check.js https://example.com --psi-only --json
 */

import { URL } from 'url';
import { safeGet } from './url_safety.js';
import {
  getApiKey,
  googleApiKeyHeaders,
  redactGoogleApiKey,
  loadConfig,
} from './google_auth.js';
import { validateUrl } from './url_safety.js';

export const PSI_ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
export const CRUX_ENDPOINT = 'https://chromeuxreport.googleapis.com/v1/records:queryRecord';

// Core Web Vitals thresholds (March 2026)
const CWV_THRESHOLDS = {
  largest_contentful_paint: { good: 2500, poor: 4000, unit: 'ms', label: 'LCP' },
  interaction_to_next_paint: { good: 200, poor: 500, unit: 'ms', label: 'INP' },
  cumulative_layout_shift: { good: 0.1, poor: 0.25, unit: '', label: 'CLS' },
  first_contentful_paint: { good: 1800, poor: 3000, unit: 'ms', label: 'FCP' },
  experimental_time_to_first_byte: { good: 800, poor: 1800, unit: 'ms', label: 'TTFB' },
};

const PSI_METRIC_MAP = {
  LARGEST_CONTENTFUL_PAINT_MS: 'largest_contentful_paint',
  INTERACTION_TO_NEXT_PAINT: 'interaction_to_next_paint',
  CUMULATIVE_LAYOUT_SHIFT_SCORE: 'cumulative_layout_shift',
  FIRST_CONTENTFUL_PAINT_MS: 'first_contentful_paint',
  EXPERIMENTAL_TIME_TO_FIRST_BYTE: 'experimental_time_to_first_byte',
};

/**
 * Rate a CWV metric as good/needs-improvement/poor.
 * @param {string} metricName
 * @param {number} value
 * @returns {string}
 */
function rateMetric(metricName, value) {
  const thresholds = CWV_THRESHOLDS[metricName];
  if (!thresholds) return 'unknown';
  if (value <= thresholds.good) return 'good';
  if (value <= thresholds.poor) return 'needs-improvement';
  return 'poor';
}

/**
 * Run PageSpeed Insights v5 analysis.
 * @param {string} url - URL to analyze.
 * @param {string} strategy - 'mobile' or 'desktop'.
 * @param {string|null} apiKey - Google API key (optional).
 * @param {string[]|null} categories - List of categories.
 * @returns {Promise<Object>}
 */
export async function runPagespeed(url, strategy = 'mobile', apiKey = null, categories = null) {
  const result = {
    url,
    strategy,
    lighthouse_scores: {},
    lab_metrics: {},
    field_metrics: {},
    opportunities: [],
    diagnostics: [],
    failed_audits: [],
    passed_audits_count: 0,
    seo_audits: [],
    accessibility_audits: [],
    audit_details: {},
    analysis_timestamp: null,
    error: null,
  };

  if (!validateUrl(url)) {
    result.error = 'Invalid URL. Only http/https URLs to public hosts are accepted.';
    return result;
  }

  if (!categories) {
    categories = ['PERFORMANCE', 'ACCESSIBILITY', 'BEST_PRACTICES', 'SEO'];
  }

  const params = new URLSearchParams({ url, strategy: strategy.toUpperCase() });
  for (const cat of categories) {
    params.append('category', cat);
  }

  const headers = apiKey ? googleApiKeyHeaders(apiKey) : {};

  let data;
  try {
    const fullUrl = `${PSI_ENDPOINT}?${params.toString()}`;
    const resp = await safeGet(fullUrl, { headers });
    if (!resp.ok) {
      const text = await resp.text();
      if (resp.status === 429) {
        result.error = 'PSI rate limit exceeded (240 QPM / 25,000 QPD). Wait and retry.';
      } else if (resp.status === 400) {
        result.error = `Invalid URL or parameters: ${redactGoogleApiKey(text)}`;
      } else {
        result.error = `PSI API error ${resp.status}: ${redactGoogleApiKey(text)}`;
      }
      return result;
    }
    data = await resp.json();
  } catch (e) {
    if (e.message && e.message.includes('timeout')) {
      result.error = 'PageSpeed Insights request timed out (120s). The target page may be very slow.';
    } else {
      result.error = `Request failed: ${redactGoogleApiKey(String(e.message))}`;
    }
    return result;
  }

  result.analysis_timestamp = data.analysisUTCTimestamp || null;

  // Lighthouse scores
  const lr = data.lighthouseResult || {};
  for (const [catKey, catData] of Object.entries(lr.categories || {})) {
    result.lighthouse_scores[catKey] = Math.round((catData.score || 0) * 100);
  }

  // Lab metrics from Lighthouse audits
  const audits = lr.audits || {};
  const labAuditIds = [
    'first-contentful-paint',
    'largest-contentful-paint',
    'total-blocking-time',
    'cumulative-layout-shift',
    'speed-index',
    'interactive',
  ];
  for (const auditId of labAuditIds) {
    const audit = audits[auditId] || {};
    if (audit.numericValue != null) {
      result.lab_metrics[auditId] = {
        value: audit.numericValue,
        display: audit.displayValue || '',
        score: audit.score ?? null,
      };
    }
  }

  // Field data from PSI (loading experience)
  for (const expKey of ['loadingExperience', 'originLoadingExperience']) {
    const exp = data[expKey] || {};
    const metrics = exp.metrics || {};
    if (Object.keys(metrics).length > 0) {
      const fieldSource = expKey === 'loadingExperience' ? 'url' : 'origin';
      for (const [psiName, cruxName] of Object.entries(PSI_METRIC_MAP)) {
        const metricData = metrics[psiName] || {};
        if (Object.keys(metricData).length > 0) {
          let p75 = metricData.percentile;
          const category = metricData.category || 'NONE';
          if (p75 != null) {
            let p75Val;
            if (cruxName === 'cumulative_layout_shift') {
              p75Val = p75 > 1 ? p75 / 100 : p75;
            } else {
              p75Val = p75;
            }
            result.field_metrics[`${fieldSource}_${cruxName}`] = {
              p75: p75Val,
              rating: category.toLowerCase().replace(/_/g, '-'),
              source: `PSI ${fieldSource}-level`,
            };
          }
        }
      }
    }
  }

  // Opportunities
  for (const [auditId, audit] of Object.entries(audits)) {
    const details = audit.details || {};
    if (details.type === 'opportunity') {
      const savings = details.overallSavingsMs;
      if (savings && savings > 0) {
        result.opportunities.push({
          id: auditId,
          title: audit.title || auditId,
          savings_ms: savings,
          description: audit.description || '',
        });
      }
    }
  }
  result.opportunities.sort((a, b) => b.savings_ms - a.savings_ms);

  // Diagnostics
  const diagnosticIds = [
    'dom-size', 'render-blocking-resources', 'uses-long-cache-ttl',
    'total-byte-weight', 'mainthread-work-breakdown', 'bootup-time',
    'font-display', 'third-party-summary', 'largest-contentful-paint-element',
    'layout-shifts', 'long-tasks', 'duplicated-javascript',
    'legacy-javascript', 'unused-javascript', 'unused-css-rules',
  ];
  for (const diagId of diagnosticIds) {
    const audit = audits[diagId];
    if (audit) {
      result.diagnostics.push({
        id: diagId,
        title: audit.title || diagId,
        display: audit.displayValue || '',
        score: audit.score ?? null,
        description: audit.description || '',
      });
    }
  }

  // Failed and warning audits
  const opportunityIds = new Set(result.opportunities.map((o) => o.id));
  let passedCount = 0;
  for (const [auditId, audit] of Object.entries(audits)) {
    const score = audit.score;
    if (score == null) continue;
    if (score >= 0.9) {
      passedCount++;
      continue;
    }
    if (opportunityIds.has(auditId)) continue;
    result.failed_audits.push({
      id: auditId,
      title: audit.title || auditId,
      score,
      display: audit.displayValue || '',
      description: audit.description || '',
    });
  }
  result.passed_audits_count = passedCount;
  result.failed_audits.sort((a, b) => (a.score ?? 1) - (b.score ?? 1));

  // SEO audits
  const seoCat = (lr.categories || {}).seo || {};
  for (const ref of seoCat.auditRefs || []) {
    const audit = audits[ref.id];
    if (audit && audit.score != null) {
      result.seo_audits.push({
        id: ref.id,
        title: audit.title || ref.id,
        score: audit.score,
        pass: audit.score >= 0.9,
      });
    }
  }

  // Accessibility audits
  const a11yCat = (lr.categories || {}).accessibility || {};
  for (const ref of a11yCat.auditRefs || []) {
    const audit = audits[ref.id];
    if (audit && audit.score != null && audit.score < 0.9) {
      result.accessibility_audits.push({
        id: ref.id,
        title: audit.title || ref.id,
        score: audit.score,
        display: audit.displayValue || '',
      });
    }
  }

  // Audit details: extract top items
  for (const [auditId, audit] of Object.entries(audits)) {
    const details = audit.details || {};
    const items = details.items || [];
    const headings = details.headings || [];
    if (items.length > 0 && headings.length > 0) {
      const headingKeys = headings.map((h) => h.key || '').filter(Boolean);
      const extractedItems = [];
      for (const item of items.slice(0, 5)) {
        const row = {};
        for (const key of headingKeys) {
          const val = item[key];
          if (val != null) {
            if (typeof val === 'object') {
              row[key] = val.url || val.text || String(val).substring(0, 200);
            } else {
              row[key] = val;
            }
          }
        }
        if (Object.keys(row).length > 0) extractedItems.push(row);
      }
      if (extractedItems.length > 0) {
        result.audit_details[auditId] = {
          title: audit.title || auditId,
          headings: headingKeys,
          items: extractedItems,
          total_items: items.length,
        };
      }
    }
  }

  return result;
}

/**
 * Query the CrUX API for field data (28-day rolling average).
 * @param {string} urlOrOrigin - Full URL or origin.
 * @param {string} apiKey - Google API key.
 * @param {string|null} formFactor - DESKTOP, PHONE, or TABLET.
 * @returns {Promise<Object>}
 */
export async function queryCrux(urlOrOrigin, apiKey, formFactor = null) {
  const result = {
    target: urlOrOrigin,
    metrics: {},
    collection_period: null,
    form_factor: formFactor || 'ALL',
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
    const resp = await fetch(CRUX_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...googleApiKeyHeaders(apiKey),
      },
      body: JSON.stringify(body),
    });

    if (resp.status === 404) {
      const targetType = isOrigin ? 'origin' : 'URL';
      result.error = `No CrUX data for this ${targetType}. The site likely has insufficient Chrome traffic volume for eligibility.`;
      return result;
    }
    if (resp.status === 429) {
      result.error = 'CrUX API rate limit exceeded (150 QPM shared with History API). Wait and retry.';
      return result;
    }
    if (!resp.ok) {
      const text = await resp.text();
      result.error = `CrUX API error ${resp.status}: ${redactGoogleApiKey(text)}`;
      return result;
    }
    data = await resp.json();
  } catch (e) {
    result.error = `CrUX API request failed: ${redactGoogleApiKey(String(e.message))}`;
    return result;
  }

  const record = data.record || {};

  // Collection period
  const cp = record.collectionPeriod || {};
  if (Object.keys(cp).length > 0) {
    const first = cp.firstDate || {};
    const last = cp.lastDate || {};
    result.collection_period = {
      first: `${first.year}-${String(first.month || 0).padStart(2, '0')}-${String(first.day || 0).padStart(2, '0')}`,
      last: `${last.year}-${String(last.month || 0).padStart(2, '0')}-${String(last.day || 0).padStart(2, '0')}`,
    };
  }

  // Metrics
  for (const [metricName, metricData] of Object.entries(record.metrics || {})) {
    const p75s = metricData.percentiles || {};
    let p75 = p75s.p75;
    if (p75 == null) continue;

    let p75Val;
    if (metricName === 'cumulative_layout_shift') {
      p75Val = parseFloat(String(p75)) || 0.0;
    } else {
      p75Val = parseInt(p75, 10);
      if (isNaN(p75Val)) p75Val = parseFloat(p75);
      if (isNaN(p75Val)) continue;
    }

    const rating = rateMetric(metricName, p75Val);
    const thresholds = CWV_THRESHOLDS[metricName] || {};

    result.metrics[metricName] = {
      p75: p75Val,
      rating,
      label: thresholds.label || metricName,
      unit: thresholds.unit || '',
      good_threshold: thresholds.good || null,
      poor_threshold: thresholds.poor || null,
    };

    // Distributions
    const histogram = metricData.histogram || [];
    if (histogram.length > 0) {
      const densities = histogram.map((bin) => bin.density || 0);
      if (densities.length >= 3) {
        result.metrics[metricName].distribution = {
          good: Math.round(densities[0] * 1000) / 10,
          needs_improvement: Math.round(densities[1] * 1000) / 10,
          poor: Math.round(densities[2] * 1000) / 10,
        };
      }
    }
  }

  return result;
}

/**
 * Run combined PSI + CrUX check.
 * @param {string} url - URL to analyze.
 * @param {string|null} apiKey - Google API key.
 * @param {string} strategy - 'mobile', 'desktop', or 'both'.
 * @returns {Promise<Object>}
 */
export async function combinedCheck(url, apiKey = null, strategy = 'both') {
  const result = { url, psi: {}, crux: null, error: null };
  const strategies = strategy === 'both' ? ['mobile', 'desktop'] : [strategy];

  for (const strat of strategies) {
    const psiResult = await runPagespeed(url, strat, apiKey);
    result.psi[strat] = psiResult;
    if (psiResult.error) result.error = psiResult.error;
  }

  // CrUX
  if (apiKey) {
    const cruxResult = await queryCrux(url, apiKey);
    result.crux = cruxResult;
    if (cruxResult.error && cruxResult.error.includes('insufficient')) {
      const parsed = new URL(url);
      const origin = `${parsed.protocol}//${parsed.host}`;
      const originResult = await queryCrux(origin, apiKey);
      if (!originResult.error) {
        result.crux = originResult;
        result.crux.note = 'URL-level data unavailable; showing origin-level data';
      }
    }
  }

  return result;
}

function printPsiSummary(psi) {
  if (psi.error) {
    console.log(`PSI Error (${psi.strategy || '?'}): ${psi.error}`);
    return;
  }
  console.log(`\n=== PageSpeed Insights (${psi.strategy || 'unknown'}) ===`);
  console.log(`URL: ${psi.url}`);
  console.log(`Timestamp: ${psi.analysis_timestamp || 'N/A'}`);

  const scores = psi.lighthouse_scores || {};
  if (Object.keys(scores).length > 0) {
    console.log('\nLighthouse Scores:');
    for (const [cat, score] of Object.entries(scores)) {
      console.log(`  ${cat}: ${score}/100`);
    }
  }

  const lab = psi.lab_metrics || {};
  if (Object.keys(lab).length > 0) {
    console.log('\nLab Metrics:');
    for (const [metricId, d] of Object.entries(lab)) {
      console.log(`  ${metricId}: ${d.display || d.value}`);
    }
  }

  const opps = psi.opportunities || [];
  if (opps.length > 0) {
    console.log('\nTop Opportunities:');
    for (const opp of opps.slice(0, 5)) {
      console.log(`  - ${opp.title} (save ~${opp.savings_ms}ms)`);
    }
  }

  const failed = psi.failed_audits || [];
  if (failed.length > 0) {
    console.log(`\nFailed/Warning Audits (${failed.length}):`);
    for (const a of failed.slice(0, 10)) {
      const scorePct = a.score != null ? `${Math.round(a.score * 100)}%` : '?';
      console.log(`  [${scorePct}] ${a.title} ${a.display || ''}`);
    }
  }

  const diags = psi.diagnostics || [];
  const notableDiags = diags.filter((d) => d.score != null && d.score < 0.9);
  if (notableDiags.length > 0) {
    console.log('\nDiagnostics (needs attention):');
    for (const d of notableDiags.slice(0, 5)) {
      const scorePct = d.score != null ? `${Math.round(d.score * 100)}%` : 'info';
      console.log(`  [${scorePct}] ${d.title}: ${d.display || ''}`);
    }
  }

  const seo = psi.seo_audits || [];
  const seoFailed = seo.filter((a) => !a.pass);
  if (seoFailed.length > 0) {
    console.log(`\nSEO Issues (${seoFailed.length}):`);
    for (const a of seoFailed) console.log(`  [FAIL] ${a.title}`);
  } else if (seo.length > 0) {
    console.log(`\nSEO: All ${seo.length} checks passed`);
  }

  const a11y = psi.accessibility_audits || [];
  if (a11y.length > 0) {
    console.log(`\nAccessibility Issues (${a11y.length}):`);
    for (const a of a11y.slice(0, 5)) {
      console.log(`  [${Math.round(a.score * 100)}%] ${a.title}`);
    }
  }

  const passed = psi.passed_audits_count || 0;
  if (passed > 0) console.log(`\nPassed: ${passed} audits`);
}

function printCruxSummary(crux) {
  if (crux.error) {
    console.log(`CrUX Error: ${crux.error}`);
    return;
  }
  console.log(`=== CrUX Field Data (${crux.form_factor || 'ALL'}) ===`);
  console.log(`Target: ${crux.target}`);
  if (crux.note) console.log(`Note: ${crux.note}`);

  const cp = crux.collection_period || {};
  if (cp.first) console.log(`Period: ${cp.first} to ${cp.last}`);

  const metrics = crux.metrics || {};
  if (Object.keys(metrics).length > 0) {
    console.log('\nCore Web Vitals (p75):');
    for (const [name, d] of Object.entries(metrics)) {
      const label = d.label || name;
      const p75 = d.p75;
      const unit = d.unit || '';
      const rating = d.rating || '?';
      const good = d.good_threshold;
      const ratingIcon = { good: 'GOOD', 'needs-improvement': 'NEEDS IMPROVEMENT', poor: 'POOR' }[rating] || '?';

      if (name === 'cumulative_layout_shift') {
        console.log(`  ${label}: ${p75.toFixed(3)} [${ratingIcon}] (threshold: <=${good})`);
      } else {
        console.log(`  ${label}: ${p75}${unit} [${ratingIcon}] (threshold: <=${good}${unit})`);
      }

      const dist = d.distribution;
      if (dist) {
        console.log(`       Good: ${dist.good}% | NI: ${dist.needs_improvement}% | Poor: ${dist.poor}%`);
      }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('pagespeed_check')
    .description('PageSpeed Insights v5 + CrUX API combined checker')
    .argument('<url>', 'URL to analyze')
    .option('-s, --strategy <strategy>', 'Analysis strategy (mobile/desktop/both)', 'both')
    .option('--api-key <key>', 'Google API key (overrides config/env)')
    .option('--crux-only', 'Only fetch CrUX field data (skip PSI Lighthouse)')
    .option('--psi-only', 'Only run PSI Lighthouse (skip CrUX API)')
    .option('--form-factor <factor>', 'CrUX form factor filter (PHONE/DESKTOP/TABLET)')
    .option('-j, --json', 'Output as JSON')
    .action(async (url, opts) => {
      const apiKey = opts.apiKey || getApiKey();

      let result;
      if (opts.cruxOnly) {
        if (!apiKey) {
          console.error('Error: CrUX API requires an API key. Use --api-key or configure GOOGLE_API_KEY.');
          process.exit(1);
        }
        result = await queryCrux(url, apiKey, opts.formFactor);
      } else if (opts.psiOnly) {
        const strategies = opts.strategy === 'both' ? ['mobile', 'desktop'] : [opts.strategy];
        result = { psi: {} };
        for (const strat of strategies) {
          result.psi[strat] = await runPagespeed(url, strat, apiKey);
        }
      } else {
        result = await combinedCheck(url, apiKey, opts.strategy);
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (opts.cruxOnly) {
          printCruxSummary(result);
        } else if (opts.psiOnly) {
          for (const [, psi] of Object.entries(result.psi || {})) {
            printPsiSummary(psi);
          }
        } else {
          for (const [, psi] of Object.entries(result.psi || {})) {
            printPsiSummary(psi);
          }
          if (result.crux) {
            console.log();
            printCruxSummary(result.crux);
          }
        }
      }

      if (result && result.error) process.exit(1);
    });

  program.parse();
}
