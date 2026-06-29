#!/usr/bin/env node
/**
 * Query drift history for a URL from the SQLite database.
 *
 * Usage:
 *   node drift_history.js <url> [--limit N]
 *
 * Output: JSON array of baselines and comparisons for the URL.
 */

import fs from 'node:fs';
import { DB_PATH, initDb, normalizeUrl, urlHash } from './drift_baseline.js';

/**
 * Retrieve baselines and comparisons for a URL.
 *
 * @param {string} url - The URL to query history for.
 * @param {object} [opts]
 * @param {number} [opts.limit=20] - Maximum number of baselines to return.
 * @returns {object} History object with baselines and comparisons arrays.
 */
export function getHistory(url, { limit = 20 } = {}) {
  const normUrl = normalizeUrl(url);
  const uhash = urlHash(url);

  if (!fs.existsSync(DB_PATH)) {
    return {
      url: normUrl,
      baselines: [],
      comparisons: [],
      note: 'No database found. Run `drift baseline` first.',
    };
  }

  const db = initDb();
  let baselines = [];
  let comparisons = [];

  try {
    // Fetch baselines (all queries parameterized)
    const baselineRows = db.prepare(`
      SELECT id, url, timestamp, title, canonical, robots, h1,
             status_code, html_hash, schema_hash,
             CASE WHEN cwv_json IS NOT NULL THEN 1 ELSE 0 END as has_cwv
      FROM baselines
      WHERE url_hash = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(uhash, limit);

    baselines = baselineRows.map(row => ({
      id: row.id,
      url: row.url,
      timestamp: row.timestamp,
      title: row.title,
      canonical: row.canonical,
      robots: row.robots,
      h1: row.h1,
      status_code: row.status_code,
      html_hash: row.html_hash ? row.html_hash.slice(0, 12) + '...' : null,
      schema_hash: row.schema_hash ? row.schema_hash.slice(0, 12) + '...' : null,
      has_cwv: Boolean(row.has_cwv),
    }));

    // Fetch comparisons
    const compRows = db.prepare(`
      SELECT id, baseline_id, timestamp, critical_count, warning_count, info_count
      FROM comparisons
      WHERE url_hash = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(uhash, limit);

    comparisons = compRows.map(row => ({
      id: row.id,
      baseline_id: row.baseline_id,
      timestamp: row.timestamp,
      critical: row.critical_count,
      warning: row.warning_count,
      info: row.info_count,
    }));
  } finally {
    db.close();
  }

  return {
    url: normUrl,
    baselines,
    comparisons,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('drift_history')
    .description('Query SEO drift history for a URL')
    .argument('<url>', 'URL to query history for')
    .option('-n, --limit <n>', 'Maximum number of entries to return (default: 20)', (v) => parseInt(v, 10), 20)
    .action((url, opts) => {
      const result = getHistory(url, { limit: opts.limit });
      console.log(JSON.stringify(result, null, 2));

      if (!result.baselines || result.baselines.length === 0) {
        process.stderr.write(`\nNo baselines found for ${result.url}.\n`);
        process.stderr.write('Run `node scripts/drift_baseline.js <url>` to capture the first baseline.\n');
      }
    });

  await program.parseAsync();
}
