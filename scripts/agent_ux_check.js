#!/usr/bin/env node
/**
 * Agent-friendly page auditor.
 *
 * Scores a page against the checklist in
 * skills/seo-technical/references/agent-friendly-pages.md —
 * the web.dev-sourced criteria Google's AI optimization guide references for
 * agent UX. Findings cover the three channels agents use:
 *
 * 1. Accessibility-tree quality (the cleanest signal)
 * 2. Raw HTML semantics (real <button>/<a> vs <div onclick>)
 * 3. Layout / interactive-element sizing
 *
 * CLI:
 *   node agent_ux_check.js https://example.com
 *   node agent_ux_check.js https://example.com --json
 */

import { renderPage } from './render_page.js';

const ONCLICK_DIV_RE = /<div\b[^>]*\bonclick\s*=\s*["'][^"']+["']/gi;
const INPUT_WITHOUT_LABEL_RE = /<input\b(?![^>]*\baria-label\s*=)(?![^>]*\baria-labelledby\s*=)[^>]*>/gi;
const LABEL_FOR_RE = /<label\b[^>]*\bfor\s*=\s*["']([^"']+)["']/gi;
const INPUT_ID_RE = /<input\b[^>]*\bid\s*=\s*["']([^"']+)["']/gi;
const BUTTON_RE = /<button\b/gi;
const ANCHOR_HREF_RE = /<a\b[^>]*\bhref\s*=/gi;
const SEMANTIC_LANDMARK_RE = /<(?:nav|main|article|section|aside|header|footer)\b/gi;

/**
 * Yield every node in a Playwright accessibility snapshot.
 * @param {object|null} node
 * @returns {Generator<object>}
 */
function* walkTree(node) {
  if (!node) return;
  yield node;
  for (const child of node.children || []) {
    yield* walkTree(child);
  }
}

/**
 * Count regex matches in a string.
 * @param {RegExp} re - Must have global flag
 * @param {string} text
 * @returns {number}
 */
function countMatches(re, text) {
  const matches = text.match(re);
  return matches ? matches.length : 0;
}

/**
 * Extract all capture group 1 values from a global-flagged regex.
 * @param {RegExp} re
 * @param {string} text
 * @returns {string[]}
 */
function extractAll(re, text) {
  const results = [];
  let m;
  const fresh = new RegExp(re.source, re.flags);
  while ((m = fresh.exec(text)) !== null) {
    results.push(m[1]);
  }
  return results;
}

/**
 * Walk raw rendered HTML for the agent-UX checklist.
 * @param {string} html
 * @returns {object}
 */
export function analyzeHtml(html) {
  const findings = {
    real_buttons: countMatches(BUTTON_RE, html),
    real_anchors: countMatches(ANCHOR_HREF_RE, html),
    div_onclick_widgets: countMatches(ONCLICK_DIV_RE, html),
    semantic_landmarks: countMatches(SEMANTIC_LANDMARK_RE, html),
    inputs_without_aria: 0,
    inputs_without_label: 0,
  };

  // Inputs without ARIA labels
  findings.inputs_without_aria = countMatches(INPUT_WITHOUT_LABEL_RE, html);

  // Inputs without label[for] coverage
  const labelTargets = new Set(extractAll(LABEL_FOR_RE, html));
  const inputIds = extractAll(INPUT_ID_RE, html);
  const unlabeled = inputIds.filter(id => !labelTargets.has(id));
  findings.inputs_without_label = unlabeled.length;

  return findings;
}

/**
 * Walk a Playwright accessibility snapshot for the checklist items.
 * @param {object|null} tree
 * @returns {object}
 */
export function analyzeAccessibilityTree(tree) {
  const findings = {
    tree_present: tree !== null,
    total_nodes: 0,
    interactive_nodes: 0,
    role_button: 0,
    role_link: 0,
    role_generic: 0,
    unnamed_interactive: 0,
  };

  if (tree === null) return findings;

  const interactiveRoles = new Set([
    'button', 'link', 'textbox', 'checkbox', 'radio',
    'combobox', 'menuitem', 'tab',
  ]);

  for (const node of walkTree(tree)) {
    findings.total_nodes++;
    const role = (node.role || '').toLowerCase();
    const name = (node.name || '').trim();

    if (role === 'button') findings.role_button++;
    else if (role === 'link') findings.role_link++;
    else if (role === 'generic') findings.role_generic++;

    if (interactiveRoles.has(role)) {
      findings.interactive_nodes++;
      if (!name) findings.unnamed_interactive++;
    }
  }

  return findings;
}

/**
 * Combine HTML + a11y-tree findings into a 0-100 agent-UX score.
 * @param {object} htmlFindings
 * @param {object} a11yFindings
 * @returns {{ score: number, issues: string[] }}
 */
export function score(htmlFindings, a11yFindings) {
  let s = 100;
  const issues = [];

  if (htmlFindings.div_onclick_widgets > 0) {
    const deduction = Math.min(20, htmlFindings.div_onclick_widgets * 5);
    s -= deduction;
    issues.push(
      `${htmlFindings.div_onclick_widgets} div onclick widget(s) (-${deduction})`,
    );
  }
  if (htmlFindings.semantic_landmarks === 0) {
    s -= 10;
    issues.push('no semantic landmarks (nav/main/article/...) (-10)');
  }
  if (htmlFindings.inputs_without_label > 0) {
    const deduction = Math.min(20, htmlFindings.inputs_without_label * 4);
    s -= deduction;
    issues.push(
      `${htmlFindings.inputs_without_label} input(s) without label[for] (-${deduction})`,
    );
  }

  if (a11yFindings.tree_present) {
    if (a11yFindings.unnamed_interactive > 0) {
      const deduction = Math.min(20, a11yFindings.unnamed_interactive * 3);
      s -= deduction;
      issues.push(
        `${a11yFindings.unnamed_interactive} interactive node(s) without accessible name (-${deduction})`,
      );
    }
    const total = a11yFindings.total_nodes || 1;
    const genericRatio = a11yFindings.role_generic / total;
    if (genericRatio > 0.5) {
      s -= 10;
      issues.push(
        `role=generic dominates the a11y tree (${Math.round(genericRatio * 100)}%) (-10)`,
      );
    }
  }

  return { score: Math.max(0, s), issues };
}

/**
 * Audit a URL for agent-friendliness. Forces rendered mode.
 * @param {string} url
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<object>}
 */
export async function audit(url, { timeoutMs = 15000 } = {}) {
  const page = await renderPage(url, {
    mode: 'always',
    timeoutMs,
    extractContent: false,
    extractAccessibility: true,
  });

  const report = {
    url: page.url,
    status_code: page.status_code,
    render_error: page.error,
    html_findings: {},
    a11y_findings: {},
    score: null,
    issues: [],
  };

  if (page.error) return report;

  const html = page.content || '';
  const a11y = page.accessibility_tree || null;

  report.html_findings = analyzeHtml(html);
  report.a11y_findings = analyzeAccessibilityTree(a11y);

  const scored = score(report.html_findings, report.a11y_findings);
  report.score = scored.score;
  report.issues = scored.issues;

  return report;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('agent_ux_check')
    .description('Agent-friendly page auditor (semantic HTML + a11y tree)')
    .argument('<url>', 'URL to audit')
    .option('--timeout-ms <ms>', 'Navigation timeout in ms', (v) => parseInt(v, 10), 15000)
    .option('--json', 'Output as JSON');

  program.action(async (url, opts) => {
    const report = await audit(url, { timeoutMs: opts.timeoutMs });

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.score !== null ? 0 : 1);
    }

    if (report.render_error) {
      process.stderr.write(`Render error: ${report.render_error}\n`);
      process.exit(1);
    }

    console.log(`URL: ${report.url}`);
    console.log(`Status: ${report.status_code}`);
    console.log(`Agent-UX score: ${report.score}/100`);
    if (report.issues.length > 0) {
      console.log('Issues:');
      for (const issue of report.issues) {
        console.log(`  - ${issue}`);
      }
    }
    console.log('\nHTML findings:');
    for (const [k, v] of Object.entries(report.html_findings)) {
      console.log(`  ${k}: ${v}`);
    }
    console.log('\nA11y tree findings:');
    for (const [k, v] of Object.entries(report.a11y_findings)) {
      console.log(`  ${k}: ${v}`);
    }
  });

  await program.parseAsync();
}
