#!/usr/bin/env node
/**
 * LCP subparts breakdown via CrUX API.
 *
 * Since 2024 CrUX has exposed the four LCP sub-metrics:
 *   - largest_contentful_paint_image_time_to_first_byte
 *   - largest_contentful_paint_image_resource_load_delay
 *   - largest_contentful_paint_image_resource_load_duration
 *   - largest_contentful_paint_image_element_render_delay
 *
 * These let you decompose a slow LCP into network, scheduling, fetch,
 * and render phases.
 *
 * Usage:
 *   node lcp_subparts.js https://example.com/
 *   node lcp_subparts.js https://example.com/ --form-factor PHONE --json
 *
 * Requires the same Google API key used by crux_history.js.
 */

import { URLSafetyError, validateUrlStrict } from './url_safety.js';
import { getApiKey, googleApiKeyHeaders, redactGoogleApiKey } from './google_auth.js';

const CRUX_ENDPOINT = 'https://chromeuxreport.googleapis.com/v1/records:queryRecord';

const LCP_SUBPART_METRICS = [
  'largest_contentful_paint_image_time_to_first_byte',
  'largest_contentful_paint_image_resource_load_delay',
  'largest_contentful_paint_image_resource_load_duration',
  'largest_contentful_paint_image_element_render_delay',
];

/**
 * Query CrUX API for LCP subpart metrics.
 * @param {string} url
 * @param {string} formFactor
 * @param {string} apiKey
 * @returns {Promise<Object>}
 */
async function queryCrux(url, formFactor, apiKey) {
  const payload = {
    url,
    formFactor,
    metrics: [...LCP_SUBPART_METRICS, 'largest_contentful_paint'],
  };

  try {
    const resp = await fetch(CRUX_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...googleApiKeyHeaders(apiKey),
      },
      body: JSON.stringify(payload),
    });

    if (!resp.ok) {
      const text = await resp.text();
      return {
        error: `CrUX HTTP ${resp.status}: ${redactGoogleApiKey(text)}`,
      };
    }
    return await resp.json();
  } catch (e) {
    return { error: `CrUX request failed: ${redactGoogleApiKey(String(e.message))}` };
  }
}

/**
 * Extract p75 percentile from a metric object.
 * @param {Object} metric
 * @returns {number|null}
 */
function getPercentile(metric) {
  if (!metric) return null;
  const p = (metric.percentiles || {}).p75;
  if (p == null) return null;
  const f = parseFloat(p);
  return isNaN(f) ? null : f;
}

/**
 * Analyse LCP subparts for a URL.
 * @param {string} url
 * @param {string} formFactor
 * @returns {Promise<Object>}
 */
export async function analyse(url, formFactor = 'PHONE') {
  let validatedUrl;
  try {
    [validatedUrl] = await validateUrlStrict(url);
  } catch (e) {
    if (e instanceof URLSafetyError) {
      return { error: `url_safety: ${e.message}` };
    }
    return { error: `url_safety: ${String(e)}` };
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    return {
      error: 'Google API key not configured. Run `node google_auth.js --setup`.',
    };
  }

  const raw = await queryCrux(validatedUrl, formFactor, apiKey);
  if (raw.error) return raw;

  const metrics = (raw.record || {}).metrics || {};
  const breakdown = {};
  for (const key of LCP_SUBPART_METRICS) {
    const m = metrics[key];
    breakdown[key] = m ? getPercentile(m) : null;
  }

  const overallLcp = metrics.largest_contentful_paint
    ? getPercentile(metrics.largest_contentful_paint)
    : null;

  // Identify dominant subparts (>= 40% of overall LCP)
  const dominant = [];
  if (overallLcp) {
    for (const [key, val] of Object.entries(breakdown)) {
      if (val == null) continue;
      const share = val / overallLcp;
      if (share >= 0.4) {
        dominant.push({ metric: key, p75_ms: val, share: Math.round(share * 100) / 100 });
      }
    }
  }

  const recommendations = [];
  for (const d of dominant) {
    if (d.metric.endsWith('time_to_first_byte')) {
      recommendations.push(
        'TTFB dominates LCP. Check origin response time, server-side ' +
          'compute, CDN edge cache hit rate. Aim for TTFB < 0.8s.',
      );
    } else if (d.metric.endsWith('resource_load_delay')) {
      recommendations.push(
        'Resource load delay dominates. The LCP element is discovered ' +
          'late; preload the hero image with fetchpriority=high or move ' +
          'it ahead of blocking resources.',
      );
    } else if (d.metric.endsWith('resource_load_duration')) {
      recommendations.push(
        'Resource load duration dominates. The LCP image is large. ' +
          'Serve responsive sizes (srcset), modern formats (AVIF/WebP), ' +
          'and add async decoding hints.',
      );
    } else if (d.metric.endsWith('element_render_delay')) {
      recommendations.push(
        'Element render delay dominates. The element is loaded but ' +
          'painting is blocked. Reduce render-blocking CSS/JS above the ' +
          'fold and avoid font-blocking layout shifts.',
      );
    }
  }

  return {
    url: validatedUrl,
    form_factor: formFactor,
    p75_lcp_ms: overallLcp,
    subparts_p75_ms: breakdown,
    dominant_subparts: dominant,
    recommendations,
    raw,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('lcp_subparts')
    .description('Decompose LCP into its four subparts via CrUX.')
    .argument('<url>', 'URL to analyze')
    .option(
      '--form-factor <factor>',
      'Form factor (PHONE/DESKTOP/TABLET/ALL_FORM_FACTORS)',
      'PHONE',
    )
    .option('--json', 'Output as JSON')
    .action(async (url, opts) => {
      const result = await analyse(url, opts.formFactor);

      if (result.error) {
        console.error(`Error: ${result.error}`);
        process.exit(1);
      }

      if (opts.json) {
        const out = Object.fromEntries(
          Object.entries(result).filter(([k]) => k !== 'raw'),
        );
        console.log(JSON.stringify(out, null, 2));
      } else {
        console.log(`URL: ${result.url}`);
        console.log(`Form factor: ${result.form_factor}`);
        console.log(`Overall p75 LCP: ${result.p75_lcp_ms} ms`);
        console.log('Subparts (p75 ms):');
        for (const [k, v] of Object.entries(result.subparts_p75_ms)) {
          const label = k.replace('largest_contentful_paint_image_', '').padEnd(35);
          console.log(`  ${label} ${v != null ? v : '—'}`);
        }
        if (result.dominant_subparts.length > 0) {
          console.log('\nDominant subparts (>= 40% of LCP):');
          for (const d of result.dominant_subparts) {
            const short = d.metric.replace('largest_contentful_paint_image_', '');
            console.log(`  ${short} = ${d.p75_ms.toFixed(0)} ms (${(d.share * 100).toFixed(0)}%)`);
          }
        }
        if (result.recommendations.length > 0) {
          console.log('\nRecommendations:');
          for (const r of result.recommendations) {
            console.log(`  - ${r}`);
          }
        }
      }
    });

  program.parse();
}
