#!/usr/bin/env node
/**
 * GBP feature-deprecation linter.
 *
 * Google sunset two long-running Google Business Profile features:
 *
 *   - GBP chat + call history: fully wound down 2024-07-31. Any page
 *     that still surfaces a "Message us via Google" CTA or wires up a
 *     GBP-chat widget is broken.
 *   - *.business.site GBP websites: shut down March 2024; redirects
 *     expired 2024-06-10. References to these URLs in citations or
 *     internal navigation are dead links.
 *
 * This script scans HTML for both patterns and emits a structured report
 * so the seo-local audit can include "remove deprecated GBP references"
 * as a Critical finding.
 *
 * Usage:
 *   node gbp_deprecation_lint.js https://example.com
 *   node gbp_deprecation_lint.js page.html --file
 *   node gbp_deprecation_lint.js https://example.com --json
 *
 * Exit code 0 if no deprecated patterns found, 1 otherwise.
 */

import fs from 'node:fs';
import { URLSafetyError, safeGet } from './url_safety.js';

// Patterns for retired GBP chat. Only flag when they appear with
// Google-business-related signal (near "Google" in the same CTA).
const GBP_CHAT_CTAS = /\bmessage\s+us\s+(?:on|via|through)\s+google\b|\bchat\s+(?:on|via|with)\s+google\s+(?:business|maps)\b|\bgoogle\s+business\s+chat\b|\bgoogle[-\s]?business[-\s]?messages?\b/gi;

// Deprecated GBP-hosted websites: business.site, .business.google.com.
const BUSINESS_SITE_URL = /https?:\/\/[^/\s"']+\.business\.site(?:\/[^\s"']*)?\b/gi;

// GBP Q&A deprecated December 2025; replaced by "Ask Maps Gemini AI".
const GBP_QA_EMBED = /\b(?:google[-\s]?business[-\s]?(?:q&?a|questions)|maps[-\s]?q&?a)\b/gi;

function uniqueMatches(re, text) {
  re.lastIndex = 0;
  const all = text.match(re) || [];
  return [...new Set(all)].sort();
}

export function scan(html) {
  const chatMatches = uniqueMatches(GBP_CHAT_CTAS, html);
  const businessSiteMatches = uniqueMatches(BUSINESS_SITE_URL, html);
  const qaMatches = uniqueMatches(GBP_QA_EMBED, html);

  const findings = [];

  for (const hit of chatMatches) {
    findings.push({
      severity: 'Critical',
      feature: 'gbp-chat',
      match: hit.slice(0, 200),
      message: 'GBP chat / call-history features were fully sunset 2024-07-31. The CTA does nothing and breaks user trust. Remove or replace with a working channel (phone, web form, SMS, etc.).',
    });
  }
  for (const url of businessSiteMatches) {
    findings.push({
      severity: 'High',
      feature: 'business-site-url',
      match: url,
      message: '*.business.site URLs were shut down March 2024 and redirects expired 2024-06-10. This link is now dead. Update to your actual site URL.',
    });
  }
  for (const hit of qaMatches) {
    findings.push({
      severity: 'Medium',
      feature: 'gbp-qa-embed',
      match: hit.slice(0, 200),
      message: 'Embedded Google Business Q&A was retired December 2025 in favour of \'Ask Maps Gemini AI\'. The embed may render empty. Replace with an on-page FAQ (but note FAQPage rich result is government/healthcare only since Aug 2023).',
    });
  }

  return {
    ok: findings.length === 0,
    findings,
    summary: {
      critical: findings.filter(f => f.severity === 'Critical').length,
      high: findings.filter(f => f.severity === 'High').length,
      medium: findings.filter(f => f.severity === 'Medium').length,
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
    .name('gbp_deprecation_lint')
    .description('GBP deprecation linter (chat + business.site + Q&A).')
    .argument('<source>', 'URL, or file path with --file.')
    .option('--file', 'Treat source as a local file path, not a URL.')
    .option('--json', 'JSON output')
    .action(async (source, opts) => {
      let html;

      if (opts.file) {
        html = fs.readFileSync(source, 'utf8');
      } else {
        try {
          const resp = await safeGet(source, { signal: AbortSignal.timeout(20000) });
          html = await resp.text();
        } catch (err) {
          if (err instanceof URLSafetyError) {
            process.stderr.write(`Error: url_safety: ${err.message}\n`);
          } else {
            process.stderr.write(`Error: ${err.message}\n`);
          }
          process.exit(2);
        }
      }

      const result = scan(html);

      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        const status = result.ok ? 'PASS' : 'FAIL';
        const s = result.summary;
        process.stdout.write(
          `GBP deprecation lint: ${status} (${s.critical} critical, ${s.high} high, ${s.medium} medium)\n`
        );
        for (const f of result.findings) {
          process.stdout.write(`  [${f.severity.padEnd(8)}] ${f.feature}: ${JSON.stringify(f.match)}\n`);
          process.stdout.write(`           ${f.message}\n`);
        }
      }

      process.exit(result.ok ? 0 : 1);
    });

  await program.parseAsync();
}
