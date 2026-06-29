#!/usr/bin/env node
/**
 * Parasite-SEO risk scanner.
 *
 * Per Google's 2024-11-19 policy clarification, "no amount of first-party
 * involvement alters the third-party nature" of a section. Section-level
 * manual actions hit Forbes Advisor, CNN Underscored, and WSJ Buy Side
 * within hours of the clarification. The risk pattern is now a Critical
 * finding to surface in any audit of an established editorial domain.
 *
 * This scanner crawls a small set of representative URLs on a site,
 * classifies each into a content "topic", and flags subfolders where
 * the topic diverges from the site's primary corpus. Three signals:
 *
 *   1. Third-party authorship density — bylines containing words like
 *      "Partner Content", "Sponsored", "Advertising", "Brand Studio".
 *   2. Commercial-intent skew vs. site primary corpus — affiliate
 *      code in outbound links, "Buy now" CTAs, price comparison tables,
 *      coupons.
 *   3. Topical drift between subfolders — root corpus is editorial
 *      but a single subfolder reads as pure commerce.
 *
 * The output is advisory: the scanner cannot determine the actual
 * contractual relationship between the site and the content producer.
 * But it identifies the patterns Google's policy targets so the
 * audit user can investigate.
 */

import { URL } from 'node:url';
import fs from 'node:fs';

import { URLSafetyError, safeGet } from './url_safety.js';

// Indicators of third-party authored content. Each adds 1 hit per page.
const THIRD_PARTY_RE = new RegExp([
  '\\bPartner\\s+Content\\b',
  '\\bSponsored\\s+Content\\b',
  '\\bSponsored\\s+by\\b',
  '\\bBrand\\s+Studio\\b',
  '\\bIn\\s+Partnership\\s+With\\b',
  '\\bAdvertisement\\b',
  '\\bAdvertorial\\b',
  '\\bPaid\\s+Post\\b',
  '\\bPromoted\\b',
  '\\bPaid\\s+Content\\b',
].join('|'), 'gi');

// Commercial-intent signals.
const COMMERCE_RE = new RegExp([
  '\\bBuy\\s+Now\\b',
  '\\bShop\\s+Now\\b',
  '\\bAdd\\s+to\\s+Cart\\b',
  '\\bCompare\\s+Prices\\b',
  '\\bBest\\s+\\w+\\s+Deals?\\b',
  '\\bPromo\\s+Code\\b',
  '\\bCoupon\\b',
  '\\bDiscount\\s+Code\\b',
  '\\bAffiliate\\s+Disclosure\\b',
].join('|'), 'gi');

// Outbound affiliate-link signatures.
const AFFILIATE_LINK_RE = /\b(?:tag=|aff_id=|affid=|partnerid=|ref_=|utm_source=|utm_campaign=)/gi;

function countMatches(text, re) {
  // Reset lastIndex to avoid stateful issues with global regexes
  re.lastIndex = 0;
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

export function subfolder(url) {
  try {
    const parsed = new URL(url);
    const pathParts = (parsed.pathname || '/').split('/').filter(Boolean);
    return pathParts.length > 0 ? `/${pathParts[0]}/` : '/';
  } catch {
    return '/';
  }
}

export function auditPage(url, html) {
  return {
    url,
    third_party_hits: countMatches(html, THIRD_PARTY_RE),
    commerce_hits: countMatches(html, COMMERCE_RE),
    affiliate_link_hits: countMatches(html, AFFILIATE_LINK_RE),
  };
}

export function classify(rows) {
  const bySection = {};
  for (const row of rows) {
    const section = subfolder(row.url);
    if (!bySection[section]) bySection[section] = [];
    bySection[section].push(row);
  }

  const report = {};
  for (const [section, pages] of Object.entries(bySection)) {
    const n = pages.length;
    const thirdPartyRate = pages.reduce((s, p) => s + p.third_party_hits, 0) / n;
    const commerceRate = pages.reduce((s, p) => s + p.commerce_hits, 0) / n;
    const affiliateRate = pages.reduce((s, p) => s + p.affiliate_link_hits, 0) / n;

    const flags = [];
    let risk = 'low';

    if (thirdPartyRate >= 1.0) flags.push('third-party-authorship-density');
    if (commerceRate >= 2.0) flags.push('commercial-intent-skew');
    if (affiliateRate >= 3.0) flags.push('affiliate-density');

    if (flags.includes('third-party-authorship-density')) {
      risk = 'high';
    } else if (flags.includes('commercial-intent-skew') && flags.includes('affiliate-density')) {
      risk = 'high';
    } else if (flags.length > 0) {
      risk = 'medium';
    }

    report[section] = {
      page_count: n,
      third_party_hits_per_page: Math.round(thirdPartyRate * 100) / 100,
      commerce_hits_per_page: Math.round(commerceRate * 100) / 100,
      affiliate_link_hits_per_page: Math.round(affiliateRate * 100) / 100,
      flags,
      risk,
      sample_urls: pages.slice(0, 3).map(p => p.url),
    };
  }

  // Cross-section drift: if one section has > 2x the mean commerce rate of the site,
  // flag it as drift even when its own absolute threshold is below.
  const rates = Object.values(report)
    .filter(v => v.page_count > 0)
    .map(v => v.commerce_hits_per_page);
  if (rates.length > 0) {
    const meanRate = rates.reduce((a, b) => a + b, 0) / rates.length;
    for (const [, row] of Object.entries(report)) {
      if (meanRate > 0 && row.commerce_hits_per_page > 2 * meanRate) {
        if (!row.flags.includes('commercial-intent-drift')) {
          row.flags.push('commercial-intent-drift');
        }
        if (row.risk === 'low') row.risk = 'medium';
      }
    }
  }

  return report;
}

export async function scan(urls, { timeout = 20 } = {}) {
  const rows = [];
  const errors = [];

  for (const url of urls) {
    try {
      const resp = await safeGet(url, { signal: AbortSignal.timeout(timeout * 1000) });
      const html = await resp.text();
      rows.push(auditPage(resp.url || url, html));
    } catch (err) {
      if (err instanceof URLSafetyError) {
        errors.push({ url, error: `url_safety: ${err.message}` });
      } else {
        errors.push({ url, error: String(err.message || err) });
      }
    }
  }

  const sections = classify(rows);
  const severities = { high: 0, medium: 0, low: 0 };
  for (const v of Object.values(sections)) {
    severities[v.risk] = (severities[v.risk] || 0) + 1;
  }
  const overallRisk = severities.high > 0 ? 'high'
    : severities.medium > 0 ? 'medium'
    : 'low';

  return {
    pages_audited: rows.length,
    errors,
    by_section: sections,
    summary: severities,
    overall_risk: overallRisk,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('parasite_risk')
    .description('Parasite-SEO risk scanner (Google site-reputation policy).')
    .argument('[urls...]', 'URLs to audit. Mix freely with --urls-file.')
    .option('--urls-file <path>', 'Path to a file with one URL per line.')
    .option('--json', 'JSON output')
    .action(async (urlArgs, opts) => {
      const targets = [...urlArgs];
      if (opts.urlsFile) {
        const lines = fs.readFileSync(opts.urlsFile, 'utf8').split('\n');
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed && !trimmed.startsWith('#')) targets.push(trimmed);
        }
      }

      if (targets.length === 0) {
        process.stderr.write('Error: pass URLs via positional args or --urls-file.\n');
        process.exit(2);
      }

      const result = await scan(targets);

      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        process.stdout.write(`Overall risk: ${result.overall_risk}\n`);
        process.stdout.write(`Pages audited: ${result.pages_audited}\n`);
        if (result.errors.length > 0) {
          process.stdout.write(`Errors:        ${result.errors.length}\n`);
        }
        process.stdout.write('\n');
        for (const [section, row] of Object.entries(result.by_section)) {
          process.stdout.write(`  Section ${section}  (${row.page_count} pages)  risk=${row.risk}\n`);
          process.stdout.write(`    third-party/page: ${row.third_party_hits_per_page}\n`);
          process.stdout.write(`    commerce/page:    ${row.commerce_hits_per_page}\n`);
          process.stdout.write(`    affiliate/page:   ${row.affiliate_link_hits_per_page}\n`);
          if (row.flags.length > 0) {
            process.stdout.write(`    flags:            ${row.flags.join(', ')}\n`);
          }
        }
      }

      process.exit(result.overall_risk !== 'high' ? 0 : 1);
    });

  await program.parseAsync();
}
