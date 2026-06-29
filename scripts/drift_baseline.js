#!/usr/bin/env node
/**
 * Capture an SEO baseline snapshot of a page's critical elements.
 *
 * Stores title, meta tags, canonical, headings, schema/JSON-LD, OG tags,
 * and Core Web Vitals as a "known good" state in SQLite.
 *
 * Usage:
 *   node drift_baseline.js <url> [--skip-cwv]
 *
 * Output: JSON with baseline ID, timestamp, and captured elements.
 * Storage: ~/.cache/claude-seo/drift/baselines.db
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateUrl } from './google_auth.js';

const SCRIPTS_DIR = import.meta.dirname;

export const DB_DIR = path.join(os.homedir(), '.cache/claude-seo/drift');
export const DB_PATH = path.join(DB_DIR, 'baselines.db');

// ---------------------------------------------------------------------------
// URL normalization
// ---------------------------------------------------------------------------

/**
 * Normalize a URL for consistent baseline matching.
 *
 * - Lowercase scheme and host
 * - Strip default ports (80 for http, 443 for https)
 * - Sort query parameters
 * - Remove UTM parameters
 * - Strip trailing slash (except bare domain)
 */
export function normalizeUrl(url) {
  const parsed = new URL(url);

  const scheme = parsed.protocol.replace(':', '').toLowerCase();
  const hostname = (parsed.hostname || '').toLowerCase();

  // Strip default ports
  let port = parsed.port ? parseInt(parsed.port, 10) : null;
  if ((scheme === 'http' && port === 80) || (scheme === 'https' && port === 443)) {
    port = null;
  }

  const netloc = port ? `${hostname}:${port}` : hostname;

  // Sort query params and strip UTM
  const params = new URLSearchParams(parsed.search);
  const filtered = new URLSearchParams();
  const keys = [...params.keys()]
    .filter(k => !k.startsWith('utm_'))
    .sort();
  for (const k of keys) {
    for (const v of params.getAll(k)) {
      filtered.append(k, v);
    }
  }
  const query = filtered.toString();

  // Strip trailing slash (but keep "/" for bare domain)
  let pathname = parsed.pathname.replace(/\/+$/, '') || '/';

  const result = new URL(`${scheme}://${netloc}${pathname}${query ? '?' + query : ''}`);
  return result.toString().toLowerCase();
}

/**
 * SHA-256 hash of normalized URL (full 64-char hex).
 */
export function urlHash(url) {
  const normalized = normalizeUrl(url);
  return createHash('sha256').update(normalized).digest('hex');
}

// ---------------------------------------------------------------------------
// Database setup
// ---------------------------------------------------------------------------

/**
 * Initialize the SQLite database and return a DatabaseSync instance.
 */
export function initDb() {
  fs.mkdirSync(DB_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);

  db.exec('PRAGMA journal_mode=WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS baselines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL,
      url_hash TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      title TEXT,
      meta_description TEXT,
      canonical TEXT,
      robots TEXT,
      h1 TEXT,
      h2_json TEXT,
      h3_json TEXT,
      schema_json TEXT,
      og_json TEXT,
      cwv_json TEXT,
      html_hash TEXT,
      schema_hash TEXT,
      status_code INTEGER
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_url_hash ON baselines(url_hash)
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS comparisons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT NOT NULL,
      url_hash TEXT NOT NULL,
      baseline_id INTEGER NOT NULL,
      timestamp TEXT NOT NULL,
      results_json TEXT NOT NULL,
      critical_count INTEGER DEFAULT 0,
      warning_count INTEGER DEFAULT 0,
      info_count INTEGER DEFAULT 0,
      FOREIGN KEY (baseline_id) REFERENCES baselines(id)
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_comp_url_hash ON comparisons(url_hash)
  `);

  return db;
}

// ---------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------

/**
 * SHA-256 hash of content string.
 */
export function hashContent(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Page fetching via existing scripts (SSRF-protected)
// ---------------------------------------------------------------------------

/**
 * Fetch and parse a page using the project's existing JS modules.
 *
 * Returns object with keys: status_code, html, parsed, error
 */
export async function fetchPageData(url) {
  const result = { status_code: null, html: null, parsed: null, error: null };

  try {
    // Dynamically import fetch_page.js
    const fetchPageMod = await import('./fetch_page.js');
    const fetchPage = fetchPageMod.fetchPage ?? fetchPageMod.default;
    if (!fetchPage) {
      result.error = 'fetch_page.js does not export fetchPage';
      return result;
    }

    const fetchResult = await fetchPage(url);
    if (fetchResult.error) {
      result.error = `Fetch failed: ${fetchResult.error}`;
      return result;
    }

    result.status_code = fetchResult.status_code ?? 200;
    result.html = fetchResult.html ?? fetchResult.content ?? null;

    // Parse the HTML via parse_html.js
    const parseHtmlMod = await import('./parse_html.js');
    const parseHtml = parseHtmlMod.parseHtml ?? parseHtmlMod.default;
    if (!parseHtml) {
      result.error = 'parse_html.js does not export parseHtml';
      return result;
    }

    const parseResult = await parseHtml(url, result.html);
    if (parseResult.error) {
      result.error = `Parse failed: ${parseResult.error}`;
      return result;
    }

    result.parsed = parseResult;
  } catch (err) {
    result.error = `Page fetch or HTML parsing failed: ${err.message}`;
  }

  return result;
}

/**
 * Fetch Core Web Vitals via pagespeed_check.js.
 *
 * Returns CWV object or null on failure.
 */
export async function fetchCwvData(url) {
  try {
    const mod = await import('./pagespeed_check.js');
    const pagespeedCheck = mod.pagespeedCheck ?? mod.default;
    if (!pagespeedCheck) return null;

    const data = await pagespeedCheck(url, { psiOnly: true, strategy: 'mobile' });
    if (!data) return null;

    const psi = (data.psi ?? {}).mobile ?? {};
    if (psi.error) return null;

    return {
      performance_score: (psi.lighthouse_scores ?? {}).performance ?? null,
      lab_metrics: psi.lab_metrics ?? {},
      field_metrics: psi.field_metrics ?? {},
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main baseline capture
// ---------------------------------------------------------------------------

/**
 * Capture a full SEO baseline for a URL.
 *
 * @param {string} url - The URL to baseline.
 * @param {object} [opts]
 * @param {boolean} [opts.skipCwv=false] - If true, skip Core Web Vitals fetch.
 * @returns {Promise<object>} Baseline data or error object.
 */
export async function captureBaseline(url, { skipCwv = false } = {}) {
  // Validate URL (SSRF protection)
  if (!validateUrl(url)) {
    return { error: 'URL rejected: only public http/https URLs are accepted (SSRF protection)' };
  }

  // Fetch and parse the page
  const pageData = await fetchPageData(url);
  if (pageData.error) {
    return { error: pageData.error };
  }

  const parsed = pageData.parsed;
  if (!parsed) {
    return { error: 'No parsed data returned from HTML parser' };
  }

  // Fetch CWV (optional)
  let cwvData = null;
  if (!skipCwv) {
    cwvData = await fetchCwvData(url);
  }

  // Compute hashes
  const htmlContentHash = pageData.html ? hashContent(pageData.html) : null;
  const schemaContent = JSON.stringify(parsed.schema ?? [], Object.keys(parsed.schema ?? {}).sort());
  const schemaContentHash = (parsed.schema && parsed.schema.length > 0)
    ? hashContent(JSON.stringify(parsed.schema ?? []))
    : null;

  // Prepare baseline record
  const now = new Date().toISOString();
  const normUrl = normalizeUrl(url);
  const uhash = urlHash(url);

  const h1List = parsed.h1 ?? [];
  const h1Text = h1List.length > 0 ? h1List[0] : null;

  const baseline = {
    url: normUrl,
    url_hash: uhash,
    timestamp: now,
    title: parsed.title ?? null,
    meta_description: parsed.meta_description ?? null,
    canonical: parsed.canonical ?? null,
    robots: parsed.meta_robots ?? null,
    h1: h1Text,
    h2_json: JSON.stringify(parsed.h2 ?? []),
    h3_json: JSON.stringify(parsed.h3 ?? []),
    schema_json: JSON.stringify(parsed.schema ?? []),
    og_json: JSON.stringify(parsed.open_graph ?? {}),
    cwv_json: cwvData ? JSON.stringify(cwvData) : null,
    html_hash: htmlContentHash,
    schema_hash: schemaContentHash,
    status_code: pageData.status_code,
  };

  // Store in SQLite
  const db = initDb();
  let baselineId;
  try {
    const stmt = db.prepare(`
      INSERT INTO baselines (
        url, url_hash, timestamp, title, meta_description, canonical,
        robots, h1, h2_json, h3_json, schema_json, og_json, cwv_json,
        html_hash, schema_hash, status_code
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const runResult = stmt.run(
      baseline.url,
      baseline.url_hash,
      baseline.timestamp,
      baseline.title,
      baseline.meta_description,
      baseline.canonical,
      baseline.robots,
      baseline.h1,
      baseline.h2_json,
      baseline.h3_json,
      baseline.schema_json,
      baseline.og_json,
      baseline.cwv_json,
      baseline.html_hash,
      baseline.schema_hash,
      baseline.status_code,
    );
    baselineId = Number(runResult.lastInsertRowid);
  } finally {
    db.close();
  }

  // Build summary output
  const h2Count = (parsed.h2 ?? []).length;
  const h3Count = (parsed.h3 ?? []).length;
  const schemaCount = (parsed.schema ?? []).length;
  const ogCount = Object.keys(parsed.open_graph ?? {}).length;

  const metaDesc = baseline.meta_description;
  const metaDescSummary = metaDesc && metaDesc.length > 80
    ? metaDesc.slice(0, 80) + '...'
    : metaDesc;

  return {
    status: 'ok',
    baseline_id: baselineId,
    url: normUrl,
    timestamp: now,
    summary: {
      title: baseline.title,
      meta_description: metaDescSummary,
      canonical: baseline.canonical,
      robots: baseline.robots,
      h1: baseline.h1,
      h2_count: h2Count,
      h3_count: h3Count,
      schema_count: schemaCount,
      og_tag_count: ogCount,
      cwv_captured: cwvData !== null,
      status_code: baseline.status_code,
      html_hash: htmlContentHash ? htmlContentHash.slice(0, 12) + '...' : null,
    },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('drift_baseline')
    .description('Capture an SEO baseline snapshot for drift monitoring')
    .argument('<url>', 'URL to baseline')
    .option('--skip-cwv', 'Skip Core Web Vitals fetch (faster, uses less API quota)')
    .action(async (url, opts) => {
      const result = await captureBaseline(url, { skipCwv: opts.skipCwv ?? false });
      console.log(JSON.stringify(result, null, 2));
      if (result.error) process.exit(1);
    });

  await program.parseAsync();
}
