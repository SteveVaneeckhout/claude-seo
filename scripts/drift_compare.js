#!/usr/bin/env node
/**
 * Compare current page state to stored baseline and detect SEO drift.
 *
 * Applies 17 comparison rules across 3 severity levels (CRITICAL, WARNING, INFO).
 * Fetches current page state and compares against the most recent baseline.
 *
 * Usage:
 *   node drift_compare.js <url> [--skip-cwv] [--baseline-id ID]
 *
 * Output: JSON with diffs, severity levels, and recommended actions.
 */

import { validateUrl } from './google_auth.js';
import {
  DB_PATH,
  fetchCwvData,
  fetchPageData,
  hashContent,
  initDb,
  normalizeUrl,
  urlHash,
} from './drift_baseline.js';

// ---------------------------------------------------------------------------
// Baseline loading
// ---------------------------------------------------------------------------

/**
 * Load the most recent baseline for a URL hash, or a specific baseline by ID.
 */
function loadBaseline(db, uhash, baselineId = null) {
  let row;
  if (baselineId !== null) {
    row = db.prepare(
      'SELECT * FROM baselines WHERE id = ? AND url_hash = ?'
    ).get(baselineId, uhash);
  } else {
    row = db.prepare(
      'SELECT * FROM baselines WHERE url_hash = ? ORDER BY id DESC LIMIT 1'
    ).get(uhash);
  }
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Similarity ratio (replaces Python's difflib.SequenceMatcher)
// ---------------------------------------------------------------------------

/**
 * Compute a simple similarity ratio between two strings.
 * Uses longest common subsequence length estimation via character bigrams.
 * Returns a value in [0, 1] — 1.0 means identical.
 */
function similarityRatio(a, b) {
  if (a === b) return 1.0;
  if (!a || !b) return 0.0;

  // Build bigram multisets
  function bigrams(s) {
    const bg = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const bg2 = s.slice(i, i + 2);
      bg.set(bg2, (bg.get(bg2) ?? 0) + 1);
    }
    return bg;
  }

  const aGrams = bigrams(a);
  const bGrams = bigrams(b);
  let matches = 0;

  for (const [gram, countA] of aGrams) {
    const countB = bGrams.get(gram) ?? 0;
    matches += Math.min(countA, countB);
  }

  const total = (a.length - 1) + (b.length - 1);
  if (total === 0) return 1.0;
  return (2 * matches) / total;
}

// ---------------------------------------------------------------------------
// Comparison rules
// ---------------------------------------------------------------------------

function makeFinding(rule, severity, triggered, oldValue, newValue, message) {
  return { rule, severity, triggered, old_value: oldValue, new_value: newValue, message };
}

function rule01SchemaRemoved(baseline, current) {
  const oldSchema = JSON.parse(baseline.schema_json ?? '[]');
  const newSchema = current.schema ?? [];
  const triggered = oldSchema.length > 0 && newSchema.length === 0;
  return makeFinding(
    'schema_removed', 'CRITICAL', triggered,
    `${oldSchema.length} schema block(s)`,
    '0 schema blocks',
    triggered
      ? 'All structured data (JSON-LD) has been removed. Rich results will be lost. Restore immediately.'
      : 'Schema presence unchanged.',
  );
}

function rule02CanonicalChanged(baseline, current) {
  const oldVal = baseline.canonical ?? null;
  const newVal = current.canonical ?? null;
  const triggered = oldVal !== null && newVal !== null && oldVal !== newVal;
  return makeFinding(
    'canonical_changed', 'CRITICAL', triggered,
    oldVal, newVal,
    triggered
      ? `Canonical URL changed from '${oldVal}' to '${newVal}'. Verify this is intentional.`
      : 'Canonical URL unchanged.',
  );
}

function rule03CanonicalRemoved(baseline, current) {
  const oldVal = baseline.canonical ?? null;
  const newVal = current.canonical ?? null;
  const triggered = oldVal !== null && (newVal === null || newVal === '');
  return makeFinding(
    'canonical_removed', 'CRITICAL', triggered,
    oldVal, null,
    triggered
      ? 'Canonical tag has been removed. Google will guess the canonical, often incorrectly.'
      : 'Canonical tag presence unchanged.',
  );
}

function rule04NoindexAdded(baseline, current) {
  const oldRobots = (baseline.robots ?? '').toLowerCase();
  const newRobots = (current.meta_robots ?? '').toLowerCase();
  const triggered = !oldRobots.includes('noindex') && newRobots.includes('noindex');
  return makeFinding(
    'noindex_added', 'CRITICAL', triggered,
    baseline.robots ?? null,
    current.meta_robots ?? null,
    triggered
      ? "A 'noindex' directive has been added. The page will be dropped from search results within days."
      : 'Robots directives unchanged regarding noindex.',
  );
}

function rule05H1Removed(baseline, current) {
  const oldH1 = baseline.h1 ?? null;
  const newH1List = current.h1 ?? [];
  const triggered = oldH1 !== null && oldH1 !== '' && newH1List.length === 0;
  return makeFinding(
    'h1_removed', 'CRITICAL', triggered,
    oldH1, null,
    triggered
      ? 'H1 heading has been removed. Primary topic signal for search engines is gone.'
      : 'H1 presence unchanged.',
  );
}

function rule06H1ChangedSignificantly(baseline, current) {
  const oldH1 = baseline.h1 ?? '';
  const newH1List = current.h1 ?? [];
  const newH1 = newH1List.length > 0 ? newH1List[0] : '';

  if (!oldH1 || !newH1) {
    return makeFinding('h1_changed', 'CRITICAL', false, oldH1, newH1, 'H1 comparison skipped (one side empty).');
  }

  const ratio = similarityRatio(oldH1, newH1);
  const triggered = ratio < 0.5;
  const pct = Math.round(ratio * 100);
  return makeFinding(
    'h1_changed', 'CRITICAL', triggered,
    oldH1, newH1,
    triggered
      ? `H1 changed significantly (similarity: ${pct}%). Verify keyword targeting is preserved.`
      : `H1 text is similar enough (similarity: ${pct}%).`,
  );
}

function rule07TitleRemoved(baseline, current) {
  const oldVal = baseline.title ?? null;
  const newVal = current.title ?? null;
  const triggered = oldVal !== null && oldVal !== '' && (newVal === null || newVal === '');
  return makeFinding(
    'title_removed', 'CRITICAL', triggered,
    oldVal, null,
    triggered
      ? 'Title tag has been removed. Google will auto-generate one, often poorly.'
      : 'Title tag presence unchanged.',
  );
}

function rule08StatusCodeError(baseline, currentStatus) {
  const oldVal = baseline.status_code ?? null;
  const newVal = currentStatus ?? null;
  const oldOk = oldVal !== null && oldVal >= 200 && oldVal < 400;
  const newError = newVal !== null && newVal >= 400;
  const triggered = oldOk && newError;
  return makeFinding(
    'status_code_error', 'CRITICAL', triggered,
    oldVal, newVal,
    triggered
      ? `Page now returns HTTP ${newVal} (was ${oldVal}). Rankings will drop within days.`
      : `Status code: ${oldVal} -> ${newVal}.`,
  );
}

function rule09TitleChanged(baseline, current) {
  const oldVal = (baseline.title ?? '').trim();
  const newVal = (current.title ?? '').trim();
  const triggered = oldVal !== '' && newVal !== '' && oldVal !== newVal;
  return makeFinding(
    'title_changed', 'WARNING', triggered,
    oldVal, newVal,
    triggered
      ? 'Title tag text has changed. Monitor CTR in Search Console over 2 weeks.'
      : 'Title text unchanged.',
  );
}

function rule10MetaDescriptionChanged(baseline, current) {
  const oldVal = (baseline.meta_description ?? '').trim();
  const newVal = (current.meta_description ?? '').trim();
  const triggered = oldVal !== '' && newVal !== '' && oldVal !== newVal;
  const truncate = (s) => s.length > 120 ? s.slice(0, 120) + '...' : s;
  return makeFinding(
    'meta_description_changed', 'WARNING', triggered,
    truncate(oldVal), truncate(newVal),
    triggered
      ? 'Meta description has changed. Verify it includes target keywords and CTA.'
      : 'Meta description unchanged.',
  );
}

function rule11CwvRegressed(baseline, currentCwv) {
  const oldCwv = JSON.parse(baseline.cwv_json ?? 'null');
  if (!oldCwv || !currentCwv) {
    return makeFinding('cwv_regressed', 'WARNING', false, null, null, 'CWV comparison skipped (data unavailable).');
  }

  const regressions = [];
  const oldLab = oldCwv.lab_metrics ?? {};
  const newLab = currentCwv.lab_metrics ?? {};

  for (const metricId of ['largest-contentful-paint', 'cumulative-layout-shift', 'total-blocking-time']) {
    const oldMetric = oldLab[metricId] ?? {};
    const newMetric = newLab[metricId] ?? {};
    const oldMetricVal = oldMetric.value ?? null;
    const newMetricVal = newMetric.value ?? null;
    if (oldMetricVal !== null && newMetricVal !== null && oldMetricVal > 0) {
      const pctChange = (newMetricVal - oldMetricVal) / oldMetricVal;
      if (pctChange > 0.20) {
        regressions.push(`${metricId}: ${Math.round(oldMetricVal)} -> ${Math.round(newMetricVal)} (+${Math.round(pctChange * 100)}%)`);
      }
    }
  }

  const triggered = regressions.length > 0;
  const oldLabSummary = Object.fromEntries(Object.entries(oldLab).map(([k, v]) => [k, v?.value ?? null]));
  const newLabSummary = Object.fromEntries(Object.entries(newLab).map(([k, v]) => [k, v?.value ?? null]));

  return makeFinding(
    'cwv_regressed', 'WARNING', triggered,
    Object.keys(oldLab).length > 0 ? oldLabSummary : null,
    Object.keys(newLab).length > 0 ? newLabSummary : null,
    triggered
      ? `CWV regressions detected: ${regressions.join('; ')}`
      : 'No significant CWV regressions.',
  );
}

function rule12PerformanceScoreDropped(baseline, currentCwv) {
  const oldCwv = JSON.parse(baseline.cwv_json ?? 'null');
  if (!oldCwv || !currentCwv) {
    return makeFinding('perf_score_dropped', 'WARNING', false, null, null, 'Performance score comparison skipped.');
  }

  const oldScore = oldCwv.performance_score ?? null;
  const newScore = currentCwv.performance_score ?? null;
  if (oldScore === null || newScore === null) {
    return makeFinding('perf_score_dropped', 'WARNING', false, oldScore, newScore, 'Performance score unavailable.');
  }

  const drop = oldScore - newScore;
  const triggered = drop >= 10;
  return makeFinding(
    'perf_score_dropped', 'WARNING', triggered,
    oldScore, newScore,
    triggered
      ? `Performance score dropped ${drop} points (${oldScore} -> ${newScore}). Run full PageSpeed analysis.`
      : `Performance score: ${oldScore} -> ${newScore} (change: ${drop > 0 ? '-' : '+'}${Math.abs(drop)}).`,
  );
}

function rule13OgTagsRemoved(baseline, current) {
  const oldOg = JSON.parse(baseline.og_json ?? '{}');
  const newOg = current.open_graph ?? {};
  const triggered = Object.keys(oldOg).length > 0 && Object.keys(newOg).length === 0;
  return makeFinding(
    'og_tags_removed', 'WARNING', triggered,
    Object.keys(oldOg),
    [],
    triggered
      ? 'All Open Graph tags have been removed. Social sharing will show generic previews.'
      : 'OG tags presence unchanged.',
  );
}

function rule14SchemaModified(baseline, current) {
  const oldHash = baseline.schema_hash ?? null;
  const newSchema = current.schema ?? [];
  const newSchemaStr = JSON.stringify(newSchema);
  const newHash = newSchema.length > 0 ? hashContent(newSchemaStr) : null;

  const triggered = oldHash !== null && newHash !== null && oldHash !== newHash;
  return makeFinding(
    'schema_modified', 'WARNING', triggered,
    oldHash ? oldHash.slice(0, 12) + '...' : null,
    newHash ? newHash.slice(0, 12) + '...' : null,
    triggered
      ? 'Schema/JSON-LD content has been modified. Validate with /seo schema.'
      : 'Schema content hash unchanged.',
  );
}

function rule15SchemaAdded(baseline, current) {
  const oldSchema = JSON.parse(baseline.schema_json ?? '[]');
  const newSchema = current.schema ?? [];
  const triggered = oldSchema.length === 0 && newSchema.length > 0;
  return makeFinding(
    'schema_added', 'INFO', triggered,
    '0 schema blocks',
    `${newSchema.length} schema block(s)`,
    triggered
      ? 'New structured data added. Validate with /seo schema.'
      : 'No new schema added.',
  );
}

function rule16H2StructureChanged(baseline, current) {
  const oldH2 = JSON.parse(baseline.h2_json ?? '[]');
  const newH2 = current.h2 ?? [];
  const triggered = JSON.stringify(oldH2) !== JSON.stringify(newH2);
  return makeFinding(
    'h2_structure_changed', 'INFO', triggered,
    `${oldH2.length} H2s`,
    `${newH2.length} H2s`,
    triggered
      ? `H2 heading structure changed (${oldH2.length} -> ${newH2.length} headings).`
      : 'H2 structure unchanged.',
  );
}

function rule17ContentHashChanged(baseline, currentHtmlHash) {
  const oldHash = baseline.html_hash ?? null;
  const triggered = oldHash !== null && currentHtmlHash !== null && oldHash !== currentHtmlHash;
  return makeFinding(
    'content_hash_changed', 'INFO', triggered,
    oldHash ? oldHash.slice(0, 12) + '...' : null,
    currentHtmlHash ? currentHtmlHash.slice(0, 12) + '...' : null,
    triggered
      ? 'Page content has changed (HTML body hash differs from baseline).'
      : 'Page content hash unchanged.',
  );
}

// ---------------------------------------------------------------------------
// Main comparison
// ---------------------------------------------------------------------------

/**
 * Compare current page state to stored baseline.
 *
 * @param {string} url - The URL to compare.
 * @param {object} [opts]
 * @param {boolean} [opts.skipCwv=false] - Skip Core Web Vitals fetch.
 * @param {number|null} [opts.baselineId=null] - Specific baseline ID to compare against.
 * @returns {Promise<object>} Comparison results or error object.
 */
export async function runComparison(url, { skipCwv = false, baselineId = null } = {}) {
  // Validate URL (SSRF protection)
  if (!validateUrl(url)) {
    return { error: 'URL rejected: only public http/https URLs are accepted (SSRF protection)' };
  }

  const uhash = urlHash(url);
  const normUrl = normalizeUrl(url);

  // Load baseline
  const db = initDb();
  let baseline;
  try {
    baseline = loadBaseline(db, uhash, baselineId);
  } catch (err) {
    db.close();
    return { error: `Database error: ${err.message}` };
  }

  if (!baseline) {
    db.close();
    let msg = `No baseline found for ${normUrl}.`;
    if (baselineId !== null) msg += ` (baseline_id=${baselineId})`;
    msg += ' Run `drift baseline` first.';
    return { error: msg };
  }

  // Fetch current page state
  const pageData = await fetchPageData(url);
  if (pageData.error) {
    db.close();
    return { error: pageData.error };
  }

  const parsed = pageData.parsed;
  if (!parsed) {
    db.close();
    return { error: 'No parsed data returned from HTML parser' };
  }

  // Fetch current CWV (optional)
  let currentCwv = null;
  if (!skipCwv) {
    currentCwv = await fetchCwvData(url);
  }

  // Compute current hashes
  const currentHtmlHash = pageData.html ? hashContent(pageData.html) : null;

  // Run all 17 comparison rules
  const findings = [
    // CRITICAL (Rules 1-8)
    rule01SchemaRemoved(baseline, parsed),
    rule02CanonicalChanged(baseline, parsed),
    rule03CanonicalRemoved(baseline, parsed),
    rule04NoindexAdded(baseline, parsed),
    rule05H1Removed(baseline, parsed),
    rule06H1ChangedSignificantly(baseline, parsed),
    rule07TitleRemoved(baseline, parsed),
    rule08StatusCodeError(baseline, pageData.status_code),
    // WARNING (Rules 9-14)
    rule09TitleChanged(baseline, parsed),
    rule10MetaDescriptionChanged(baseline, parsed),
    rule11CwvRegressed(baseline, currentCwv),
    rule12PerformanceScoreDropped(baseline, currentCwv),
    rule13OgTagsRemoved(baseline, parsed),
    rule14SchemaModified(baseline, parsed),
    // INFO (Rules 15-17)
    rule15SchemaAdded(baseline, parsed),
    rule16H2StructureChanged(baseline, parsed),
    rule17ContentHashChanged(baseline, currentHtmlHash),
  ];

  const triggered = findings.filter(f => f.triggered);
  const untriggered = findings.filter(f => !f.triggered);

  const criticalCount = triggered.filter(f => f.severity === 'CRITICAL').length;
  const warningCount = triggered.filter(f => f.severity === 'WARNING').length;
  const infoCount = triggered.filter(f => f.severity === 'INFO').length;

  const now = new Date().toISOString();

  const result = {
    status: 'ok',
    url: normUrl,
    baseline_id: baseline.id,
    baseline_timestamp: baseline.timestamp,
    comparison_timestamp: now,
    summary: {
      total_rules: findings.length,
      triggered: triggered.length,
      critical: criticalCount,
      warning: warningCount,
      info: infoCount,
    },
    triggered_findings: triggered,
    untriggered_findings: untriggered,
    current_status_code: pageData.status_code,
    cwv_compared: currentCwv !== null,
  };

  // Store comparison in database
  try {
    db.prepare(`
      INSERT INTO comparisons (
        url, url_hash, baseline_id, timestamp, results_json,
        critical_count, warning_count, info_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      normUrl,
      uhash,
      baseline.id,
      now,
      JSON.stringify(result),
      criticalCount,
      warningCount,
      infoCount,
    );
  } catch (err) {
    // Non-fatal: comparison still succeeds even if we can't persist it
    result.db_warning = `Could not save comparison: ${err.message}`;
  } finally {
    db.close();
  }

  return result;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('drift_compare')
    .description('Compare current page state to stored SEO baseline')
    .argument('<url>', 'URL to compare against its baseline')
    .option('--skip-cwv', 'Skip Core Web Vitals comparison (faster, uses less API quota)')
    .option('--baseline-id <id>', 'Compare against a specific baseline ID (default: most recent)', (v) => parseInt(v, 10))
    .action(async (url, opts) => {
      const result = await runComparison(url, {
        skipCwv: opts.skipCwv ?? false,
        baselineId: opts.baselineId ?? null,
      });

      console.log(JSON.stringify(result, null, 2));

      if (result.error) {
        process.exit(1);
      }

      // Human-readable summary to stderr
      const summary = result.summary ?? {};
      const critical = summary.critical ?? 0;
      const warning = summary.warning ?? 0;
      const info = summary.info ?? 0;

      if (critical > 0) process.stderr.write(`\n*** ${critical} CRITICAL finding(s) ***\n`);
      if (warning > 0) process.stderr.write(`    ${warning} WARNING finding(s)\n`);
      if (info > 0) process.stderr.write(`    ${info} INFO finding(s)\n`);
      if (critical === 0 && warning === 0 && info === 0) {
        process.stderr.write('\n    No drift detected. Page matches baseline.\n');
      }
    });

  await program.parseAsync();
}
