#!/usr/bin/env node
/**
 * Speculation Rules / bfcache / prerender2 / preload detector.
 *
 * Audits a page's HTML and response headers for the four preload mechanisms
 * Google rewards in 2025-2026:
 *   - <script type="speculationrules"> blocks  (Chrome 121+)
 *   - Speculation-Rules HTTP response header   (Chrome 122+)
 *   - <link rel="preload" as="…">              (legacy but still useful for LCP)
 *   - <link rel="prerender" href="…">          (deprecated; flag for migration)
 *   - bfcache hints: Cache-Control: no-store removed, no unload listeners, etc.
 *
 * Result JSON:
 * {
 *   "url": "<final URL>",
 *   "speculation_rules": { "inline_blocks": int, "header_present": bool, "actions": [...] },
 *   "preload_hints": int,
 *   "prerender_links": int,
 *   "bfcache_signals": { "cache_control_no_store": bool, "unload_listener": bool, "beforeunload_listener": bool },
 *   "lcp_resource_hints": { "preload_lcp_candidate": bool, "fetchpriority_high": int },
 *   "score": 0..100,
 *   "recommendations": [...]
 * }
 *
 * CLI:
 *   node preload_check.js https://example.com
 *   node preload_check.js https://example.com --json
 */

import { URLSafetyError, safeGet } from './url_safety.js';

const SPECULATION_BLOCK_RE =
  /<script\b[^>]*\btype\s*=\s*["']speculationrules["'][^>]*>([\s\S]*?)<\/script>/gi;
const PRELOAD_LINK_RE = /<link\b[^>]*\brel\s*=\s*["']preload["'][^>]*>/gi;
const PRERENDER_LINK_RE = /<link\b[^>]*\brel\s*=\s*["']prerender["'][^>]*>/gi;
const FETCHPRIORITY_HIGH_RE = /\bfetchpriority\s*=\s*["']high["']/gi;
const LCP_IMG_HINT_RE = /<(?:img|video|source)\b[^>]*\bfetchpriority\s*=\s*["']high["']/i;
const UNLOAD_LISTENER_RE = /\b(?:addEventListener|on)\s*\(\s*["']?unload["']?/i;
const BEFOREUNLOAD_LISTENER_RE = /\b(?:addEventListener|on)\s*\(\s*["']?beforeunload["']?/i;

/**
 * Pull unique 'action' field values out of a speculationrules JSON blob.
 * @param {string} body
 * @returns {string[]}
 */
function extractSpeculationActions(body) {
  const actions = new Set();
  try {
    const payload = JSON.parse(body.trim());
    for (const kind of ['prefetch', 'prerender']) {
      if (Array.isArray(payload[kind])) actions.add(kind);
    }
  } catch { /* ignore malformed JSON */ }
  return [...actions].sort();
}

/**
 * Count regex matches.
 * @param {RegExp} re - Must have global flag
 * @param {string} text
 * @returns {number}
 */
function countMatches(re, text) {
  const m = text.match(re);
  return m ? m.length : 0;
}

/**
 * Analyse HTML and response headers for preload/bfcache signals.
 * @param {string} html
 * @param {object} [headers]
 * @returns {object}
 */
export function analyse(html, headers = {}) {
  // Speculation Rules blocks
  const speculationBlocks = [];
  const actions = new Set();
  let m;
  const re = new RegExp(SPECULATION_BLOCK_RE.source, 'gi');
  while ((m = re.exec(html)) !== null) {
    speculationBlocks.push(m[0]);
    for (const a of extractSpeculationActions(m[1])) actions.add(a);
  }

  const headerKeys = new Set(Object.keys(headers).map(k => k.toLowerCase()));
  const speculationHeader = headerKeys.has('speculation-rules');

  const preloadCount = countMatches(PRELOAD_LINK_RE, html);
  const prerenderCount = countMatches(PRERENDER_LINK_RE, html);
  const fetchpriorityCount = countMatches(FETCHPRIORITY_HIGH_RE, html);
  const lcpImgHint = LCP_IMG_HINT_RE.test(html);

  // Cache-Control: no-store
  let ccValue = '';
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'cache-control') { ccValue = v || ''; break; }
  }
  const cacheControlNoStore = ccValue.toLowerCase().includes('no-store');

  const hasUnload = UNLOAD_LISTENER_RE.test(html);
  const hasBeforeUnload = BEFOREUNLOAD_LISTENER_RE.test(html);

  // Score: 25 pts each
  let score = 0;
  const recs = [];

  if (speculationBlocks.length > 0 || speculationHeader) {
    score += 25;
  } else {
    recs.push(
      'Add <script type="speculationrules"> for prefetch+prerender on ' +
      'top user-paths. Saves entire next-navigation paint cost.',
    );
  }

  if (lcpImgHint) {
    score += 25;
  } else {
    recs.push(
      'Mark the LCP hero image with fetchpriority="high" so the ' +
      'browser preloads it ahead of other resources.',
    );
  }

  if (!cacheControlNoStore && !hasUnload) {
    score += 25;
  } else {
    if (cacheControlNoStore) {
      recs.push(
        'Cache-Control: no-store disqualifies the page from bfcache. ' +
        'Remove it or scope it to authenticated routes only.',
      );
    }
    if (hasUnload) {
      recs.push(
        'An unload listener disqualifies the page from bfcache. ' +
        'Switch to pagehide or visibilitychange.',
      );
    }
  }

  if (prerenderCount === 0) {
    score += 25;
  } else {
    recs.push(
      `Found ${prerenderCount} <link rel="prerender"> (deprecated). ` +
      'Migrate to speculation rules (rel=prerender was sunset in Chrome 120).',
    );
  }

  return {
    speculation_rules: {
      inline_blocks: speculationBlocks.length,
      header_present: speculationHeader,
      actions: [...actions].sort(),
    },
    preload_hints: preloadCount,
    prerender_links: prerenderCount,
    bfcache_signals: {
      cache_control_no_store: cacheControlNoStore,
      unload_listener: hasUnload,
      beforeunload_listener: hasBeforeUnload,
    },
    lcp_resource_hints: {
      preload_lcp_candidate: lcpImgHint,
      fetchpriority_high: fetchpriorityCount,
    },
    score,
    recommendations: recs,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('preload_check')
    .description(
      'Audit Speculation Rules, bfcache, prerender, and LCP preload signals on a single URL.',
    )
    .argument('<url>', 'URL to audit')
    .option('--json', 'Output as JSON');

  program.action(async (url, opts) => {
    let resp;
    try {
      resp = await safeGet(url, { redirect: 'follow' });
    } catch (err) {
      if (err instanceof URLSafetyError) {
        process.stderr.write(`Error: url_safety: ${err.message}\n`);
        process.exit(2);
      }
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(2);
    }

    const html = await resp.text();
    const headers = {};
    for (const [k, v] of resp.headers.entries()) headers[k] = v;
    const finalUrl = resp.url || url;

    const result = { url: finalUrl, ...analyse(html, headers) };

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`URL: ${result.url}`);
      console.log(`Score: ${result.score}/100`);
      const sr = result.speculation_rules;
      console.log(
        `  Speculation Rules:    blocks=${sr.inline_blocks} ` +
        `header=${sr.header_present} actions=${JSON.stringify(sr.actions)}`,
      );
      console.log(`  Preload hints:        ${result.preload_hints}`);
      console.log(`  Deprecated prerender: ${result.prerender_links}`);
      const bf = result.bfcache_signals;
      console.log(
        `  bfcache killers:      no-store=${bf.cache_control_no_store} ` +
        `unload=${bf.unload_listener} beforeunload=${bf.beforeunload_listener}`,
      );
      const lr = result.lcp_resource_hints;
      console.log(
        `  LCP preload:          marked=${lr.preload_lcp_candidate} ` +
        `fetchpriority=high count=${lr.fetchpriority_high}`,
      );
      if (result.recommendations.length > 0) {
        console.log('Recommendations:');
        for (const r of result.recommendations) {
          console.log(`  - ${r}`);
        }
      }
    }

    process.exit(result.score >= 75 ? 0 : 1);
  });

  await program.parseAsync();
}
