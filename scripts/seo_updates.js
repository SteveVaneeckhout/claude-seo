#!/usr/bin/env node
/**
 * Primary-source Google updates query tool.
 *
 * Reads data/google-updates.json and surfaces filtered views of the
 * confirmed Google ranking / spam / QRG / product / schema updates
 * since March 2024. Every entry cites a Google-owned URL.
 *
 * The companion file lists *unverified* third-party claims separately
 * (e.g. the gap-analysis-flagged "March 2026 core update"). Those entries
 * are explicitly NOT used to drive recommendations until they are
 * confirmed against status.search.google.com.
 *
 * Usage:
 *   node seo_updates.js                  # latest 10
 *   node seo_updates.js --since 2025-06  # ISO yyyy or yyyy-mm filter
 *   node seo_updates.js --kind core
 *   node seo_updates.js --json
 *   node seo_updates.js --unverified     # show 3rd-party claims awaiting check
 */

import fs from 'node:fs';
import path from 'node:path';

const DATA_FILE = path.join(import.meta.dirname, '..', 'data', 'google-updates.json');

function loadData() {
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

function parseFilterDate(since) {
  if (!since) return null;
  if (since.length === 4) {
    // yyyy
    return new Date(`${since}-01-01`);
  }
  if (since.length === 7) {
    // yyyy-mm
    return new Date(`${since}-01`);
  }
  // yyyy-mm-dd
  return new Date(since);
}

export function loadUpdates() {
  return loadData();
}

export function filterUpdates(updates, { since = null, kinds = null } = {}) {
  let out = [...updates];
  if (since) {
    const sinceDate = parseFilterDate(since);
    out = out.filter(u => new Date(u.date) >= sinceDate);
  }
  if (kinds && kinds.length > 0) {
    const kindsSet = new Set(kinds);
    out = out.filter(u => kindsSet.has(u.kind));
  }
  out.sort((a, b) => b.date.localeCompare(a.date));
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('seo_updates')
    .description('Query the primary-source Google updates changelog.')
    .option('--since <date>', 'ISO date (yyyy, yyyy-mm, or yyyy-mm-dd) to filter from.')
    .option('--kind <kind>', 'Filter to one or more kinds (repeatable). Choices: core, spam, core+spam, policy, qrg, product, schema, cwv', (val, prev) => [...(prev || []), val], [])
    .option('--limit <n>', 'Maximum number of entries to show', v => parseInt(v, 10), 10)
    .option('--unverified', 'Show only the unverified third-party claims awaiting confirmation against status.search.google.com.')
    .option('--json', 'JSON output')
    .action((opts) => {
      let data;
      try {
        data = loadData();
      } catch (err) {
        process.stderr.write(`Error loading data file: ${err.message}\n`);
        process.exit(1);
      }

      if (opts.unverified) {
        const result = {
          last_verified: data.last_verified,
          source_of_truth: data.source_of_truth,
          unverified: data.unverified || [],
        };
        if (opts.json) {
          process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        } else {
          process.stdout.write(`Source of truth: ${result.source_of_truth}\n`);
          process.stdout.write(`Last verified:   ${result.last_verified}\n\n`);
          if (result.unverified.length === 0) {
            process.stdout.write('(no unverified third-party claims tracked)\n');
          }
          for (const entry of result.unverified) {
            process.stdout.write(`  ${entry.date}: ${entry.claim}\n`);
            process.stdout.write(`    status: ${entry.status}\n`);
            for (const s of entry.third_party_sources || []) {
              process.stdout.write(`    third-party: ${s}\n`);
            }
            process.stdout.write(`    primary-check: ${entry.primary_source_check}\n\n`);
          }
        }
        process.exit(0);
      }

      const kinds = opts.kind.length > 0 ? opts.kind : null;
      const filtered = filterUpdates(data.updates || [], { since: opts.since, kinds }).slice(0, opts.limit);

      if (opts.json) {
        process.stdout.write(JSON.stringify({
          source_of_truth: data.source_of_truth,
          last_verified: data.last_verified,
          filter: { since: opts.since || null, kinds: kinds || [] },
          count: filtered.length,
          updates: filtered,
        }, null, 2) + '\n');
        process.exit(0);
      }

      process.stdout.write(`Source of truth: ${data.source_of_truth}\n`);
      process.stdout.write(`Last verified:   ${data.last_verified}\n`);
      const sinceLabel = opts.since ? ` since ${opts.since}` : '';
      const kindLabel = kinds ? ` kind=${kinds.join('/')}` : '';
      process.stdout.write(`Showing ${filtered.length} updates${sinceLabel}${kindLabel}\n\n`);

      for (const u of filtered) {
        process.stdout.write(`  ${u.date}  [${u.kind.padEnd(10)}]  ${u.name}\n`);
        process.stdout.write(`      source: ${u.source}\n`);
        process.stdout.write(`      notes:  ${u.notes}\n\n`);
      }

      process.exit(0);
    });

  await program.parseAsync();
}
