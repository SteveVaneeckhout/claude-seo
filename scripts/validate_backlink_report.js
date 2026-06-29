#!/usr/bin/env node
/**
 * Backlink report validation for Claude SEO.
 *
 * Programmatically validates backlink analysis data before it is presented to
 * the user. Catches common false findings, inconsistencies, and misleading
 * claims that instruction-based checklists might miss.
 *
 * Usage:
 *   node validate_backlink_report.js --report report.json --json
 *   node validate_backlink_report.js --report report.json
 *
 * Input: JSON file with backlink analysis data containing keys:
 *   - cc_data: Common Crawl results
 *   - verify_data: Verification crawler results
 *   - parsed_data: Homepage parse_html results
 *   - moz_data: Moz API results (optional)
 *   - bing_data: Bing Webmaster results (optional)
 *   - scoring_factors: Health score factors (optional)
 */

import fs from 'node:fs';
import { URL } from 'node:url';

// ── Validators ────────────────────────────────────────────────────────────────

/**
 * Check schema findings for false positives.
 *
 * @param {object} parsedData
 * @returns {object[]} Array of issue objects
 */
export function validateSchemaClaims(parsedData) {
  const issues = [];
  const schemas = parsedData.schema ?? [];

  for (let i = 0; i < schemas.length; i++) {
    const s = schemas[i];
    if (typeof s !== 'object' || s === null || Array.isArray(s)) {
      issues.push({
        severity: 'warning',
        field: `schema[${i}]`,
        message: 'Schema block is not a dict — may be unparseable JSON-LD',
      });
      continue;
    }

    if (!('@type' in s)) {
      if ('@graph' in s) {
        issues.push({
          severity: 'error',
          field: `schema[${i}]`,
          message:
            'Schema uses @graph wrapper but was not flattened. ' +
            'This is valid JSON-LD, NOT malformed. ' +
            'parse_html.js should flatten @graph into individual @type entries.',
          fix: 'Update parse_html.js to flatten @graph schemas',
        });
      } else {
        const keys = Object.keys(s).slice(0, 5);
        issues.push({
          severity: 'warning',
          field: `schema[${i}]`,
          message: `Schema block missing @type. Keys present: ${keys.join(', ')}`,
        });
      }
    }

    const schemaType = s['@type'] ?? '';
    if (!Array.isArray(schemaType) && schemaType === 'HowTo') {
      issues.push({
        severity: 'error',
        field: `schema[${i}]`,
        message: 'HowTo schema detected — deprecated Sept 2023. Never recommend.',
      });
    }
  }

  return issues;
}

/**
 * Check verification findings for false negatives and inconsistencies.
 *
 * @param {object} verifyData
 * @returns {object[]}
 */
export function validateVerificationResults(verifyData) {
  const issues = [];

  if (!verifyData?.data) return issues;

  const results = verifyData.data.results ?? [];
  const summary = verifyData.data.summary ?? {};

  // Check summary matches actual results
  const counted = {};
  for (const r of results) {
    const status = r.status ?? 'unknown';
    counted[status] = (counted[status] ?? 0) + 1;
  }

  for (const [status, count] of Object.entries(counted)) {
    if ((summary[status] ?? 0) !== count) {
      issues.push({
        severity: 'error',
        field: 'verify_data.summary',
        message: `Summary says ${status}=${summary[status] ?? 0} but actual count is ${count}`,
      });
    }
  }

  // Check for social media pages reported as "link_removed" (should be "unverifiable_js")
  const socialDomains = [
    'instagram.com', 'facebook.com', 'twitter.com', 'x.com',
    'tiktok.com', 'linkedin.com', 'pinterest.com', 'youtube.com',
  ];

  for (const r of results) {
    const source = r.source_url ?? '';
    const status = r.status ?? '';
    let sourceDomain = '';
    try { sourceDomain = new URL(source).hostname.toLowerCase(); } catch { /* skip */ }

    if (
      status === 'link_removed' &&
      socialDomains.some(sd => sourceDomain.includes(sd))
    ) {
      const httpStatus = r.http_status ?? 0;
      if (httpStatus === 200) {
        issues.push({
          severity: 'error',
          field: `verify[${source}]`,
          message:
            `Social media page (${sourceDomain}) returned 200 but marked 'link_removed'. ` +
            "Most social platforms are JS-rendered — should be 'unverifiable_js'.",
        });
      }
    }
  }

  return issues;
}

/**
 * Check H1 findings for misleading data.
 *
 * @param {object} parsedData
 * @returns {object[]}
 */
export function validateH1Claims(parsedData) {
  const issues = [];
  const h1List = parsedData.h1 ?? [];
  const h1Suspicious = parsedData.h1_suspicious ?? [];

  if (!h1List.length) return issues;

  if (h1Suspicious.length > 0 && h1Suspicious.length === h1List.length) {
    issues.push({
      severity: 'warning',
      field: 'h1',
      message:
        'All H1 tags are suspicious (short/numeric). The page may have no real H1 heading. ' +
        "Report should say 'No semantic H1 found (only counter/stat elements)'.",
    });
  }

  return issues;
}

/**
 * Check Common Crawl findings for misleading interpretations.
 *
 * @param {object} ccData
 * @returns {object[]}
 */
export function validateCcClaims(ccData) {
  const issues = [];

  if (!ccData?.data) return issues;

  const { in_crawl: inCrawl, in_rankings: inRankings } = ccData.data;

  if (inCrawl === false && inRankings === false) {
    issues.push({
      severity: 'info',
      field: 'cc_data',
      message:
        "Domain not found in Common Crawl. Do NOT interpret as 'low authority' — " +
        'it means CC hasn\'t crawled it yet. Could be new, niche, or geo-specific (.ro, .jp, etc.).',
    });
  }

  if (inCrawl === true && inRankings === false) {
    issues.push({
      severity: 'info',
      field: 'cc_data',
      message:
        "Domain in CC crawl but not in rankings. Report as 'below ranking threshold' — " +
        "not 'domain has no authority'.",
    });
  }

  return issues;
}

/**
 * Detect reciprocal link patterns (A links to B and B links back).
 *
 * @param {object} parsedData
 * @param {object} verifyData
 * @returns {object[]}
 */
export function validateReciprocalLinks(parsedData, verifyData) {
  const issues = [];

  if (!verifyData?.data || !parsedData) return issues;

  // Outbound domains from homepage
  const outboundDomains = new Set();
  for (const link of (parsedData.links?.external ?? [])) {
    const href = link.href ?? '';
    if (!href) continue;
    try {
      const domain = new URL(href).hostname.toLowerCase().replace(/^www\./, '');
      if (domain) outboundDomains.add(domain);
    } catch { /* skip invalid */ }
  }

  // Verified inbound source domains
  const inboundDomains = new Set();
  for (const r of (verifyData.data.results ?? [])) {
    if (r.status === 'verified') {
      const source = r.source_url ?? '';
      try {
        const domain = new URL(source).hostname.toLowerCase().replace(/^www\./, '');
        if (domain) inboundDomains.add(domain);
      } catch { /* skip */ }
    }
  }

  // Intersection = reciprocal patterns
  const reciprocal = [...outboundDomains].filter(d => inboundDomains.has(d));
  if (reciprocal.length > 0) {
    issues.push({
      severity: 'warning',
      field: 'reciprocal_links',
      message:
        `Reciprocal link pattern detected with ${reciprocal.length} domain(s): ` +
        `${reciprocal.sort().join(', ')}. ` +
        'The site links TO these domains AND they link back. Flag in report.',
      domains: reciprocal.sort(),
    });
  }

  return issues;
}

/**
 * Validate health score data sufficiency.
 *
 * @param {object} scoringFactors
 * @returns {object[]}
 */
export function validateHealthScore(scoringFactors) {
  const issues = [];

  if (!scoringFactors) return issues;

  const totalFactors = scoringFactors.total_factors ?? 7;
  const factorsWithData = scoringFactors.factors_with_data ?? 0;
  const score = scoringFactors.score ?? null;

  if (factorsWithData < 4 && score !== null) {
    issues.push({
      severity: 'error',
      field: 'health_score',
      message:
        `Numeric score (${score}/100) produced with only ${factorsWithData}/${totalFactors} ` +
        'factors having data. This is misleading. Report INSUFFICIENT DATA instead.',
    });
  }

  return issues;
}

// ── Main validator ────────────────────────────────────────────────────────────

/**
 * Run all validations on a backlink report.
 *
 * @param {object} reportData - Keys: cc_data, verify_data, parsed_data,
 *                              moz_data (opt), bing_data (opt), scoring_factors (opt)
 * @returns {object} Validation result: { status, data, error, metadata }
 */
export function validateReport(reportData) {
  const allIssues = [];

  if (reportData.parsed_data) {
    allIssues.push(...validateSchemaClaims(reportData.parsed_data));
    allIssues.push(...validateH1Claims(reportData.parsed_data));
  }

  if (reportData.verify_data) {
    allIssues.push(...validateVerificationResults(reportData.verify_data));
  }

  if (reportData.cc_data) {
    allIssues.push(...validateCcClaims(reportData.cc_data));
  }

  if (reportData.parsed_data && reportData.verify_data) {
    allIssues.push(...validateReciprocalLinks(reportData.parsed_data, reportData.verify_data));
  }

  if (reportData.scoring_factors) {
    allIssues.push(...validateHealthScore(reportData.scoring_factors));
  }

  const errors = allIssues.filter(i => i.severity === 'error');
  const warnings = allIssues.filter(i => i.severity === 'warning');
  const infos = allIssues.filter(i => i.severity === 'info');

  const status = errors.length > 0 ? 'FAIL' : (warnings.length > 0 ? 'REVIEW' : 'PASS');

  return {
    status,
    data: {
      total_issues: allIssues.length,
      errors: errors.length,
      warnings: warnings.length,
      infos: infos.length,
      issues: allIssues,
    },
    error: null,
    metadata: {
      source: 'validate_backlink_report',
      checks_run: [
        'schema_claims', 'verification_results', 'h1_claims',
        'cc_claims', 'reciprocal_links', 'health_score',
      ],
    },
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('validate_backlink_report')
    .description('Validate backlink report data before presenting to user')
    .requiredOption('--report <file>', "JSON file with report data (or '-' for stdin)")
    .option('--json', 'Output as JSON');

  program.action(async (opts) => {
    let reportData;
    try {
      let raw;
      if (opts.report === '-') {
        raw = fs.readFileSync('/dev/stdin', 'utf8');
      } else {
        raw = fs.readFileSync(opts.report, 'utf8');
      }
      reportData = JSON.parse(raw);
    } catch (err) {
      process.stderr.write(`Error loading report: ${err.message}\n`);
      process.exit(1);
    }

    const result = validateReport(reportData);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Validation: ${result.status}`);
      console.log(`  Errors:   ${result.data.errors}`);
      console.log(`  Warnings: ${result.data.warnings}`);
      console.log(`  Info:     ${result.data.infos}`);
      for (const issue of result.data.issues) {
        const severity = issue.severity.toUpperCase();
        console.log(`\n  [${severity}] ${issue.field}: ${issue.message}`);
      }
    }
  });

  await program.parseAsync();
}
