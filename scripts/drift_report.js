#!/usr/bin/env node
/**
 * Generate an HTML report for SEO drift comparison results.
 *
 * Uses the claude-seo color palette for severity-coded cards.
 *
 * Usage:
 *   node drift_report.js <comparison_json_file> [--output report.html]
 *   echo '{"status":"ok",...}' | node drift_report.js --stdin [--output report.html]
 *
 * Output: Self-contained HTML file with severity-coded diff cards.
 */

import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Claude-SEO color palette
// ---------------------------------------------------------------------------
const COLORS = {
  navy: '#1e3a5f',
  gold: '#b8860b',
  green: '#2d6a4f',
  amber: '#d4740e',
  red: '#c53030',
  cream: '#faf9f7',
  white: '#ffffff',
  light_gray: '#f3f4f6',
  mid_gray: '#6b7280',
  dark_gray: '#374151',
};

const SEVERITY_COLORS = {
  CRITICAL: COLORS.red,
  WARNING: COLORS.amber,
  INFO: COLORS.navy,
};

const SEVERITY_BG = {
  CRITICAL: '#fef2f2',
  WARNING: '#fffbeb',
  INFO: '#eff6ff',
};

// ---------------------------------------------------------------------------
// HTML generation helpers
// ---------------------------------------------------------------------------

/**
 * HTML-escape a value, handling null/undefined.
 */
function escape(text) {
  if (text === null || text === undefined) return '<em>none</em>';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Generate a self-contained HTML report from comparison data.
 *
 * @param {object} comparison - Comparison result object from drift_compare.js
 * @returns {string} HTML string
 */
export function generateHtml(comparison) {
  const url = comparison.url ?? 'Unknown URL';
  const baselineTs = comparison.baseline_timestamp ?? '';
  const compareTs = comparison.comparison_timestamp ?? '';
  const summary = comparison.summary ?? {};
  const triggered = comparison.triggered_findings ?? [];
  const untriggered = comparison.untriggered_findings ?? [];

  const critical = summary.critical ?? 0;
  const warning = summary.warning ?? 0;
  const info = summary.info ?? 0;
  const totalTriggered = summary.triggered ?? 0;

  // Overall status badge
  let statusText, statusColor;
  if (critical > 0) {
    statusText = 'DRIFT DETECTED';
    statusColor = COLORS.red;
  } else if (warning > 0) {
    statusText = 'CHANGES DETECTED';
    statusColor = COLORS.amber;
  } else if (info > 0) {
    statusText = 'MINOR CHANGES';
    statusColor = COLORS.navy;
  } else {
    statusText = 'NO DRIFT';
    statusColor = COLORS.green;
  }

  // Build finding cards
  let findingCards = '';
  for (const finding of triggered) {
    const sev = finding.severity ?? 'INFO';
    const color = SEVERITY_COLORS[sev] ?? COLORS.navy;
    const bg = SEVERITY_BG[sev] ?? COLORS.light_gray;
    findingCards += `
        <div class="finding-card" style="border-left: 4px solid ${color}; background: ${bg};">
            <div class="finding-header">
                <span class="severity-badge" style="background: ${color}; color: ${COLORS.white};">${sev}</span>
                <span class="rule-name">${escape(finding.rule ?? '')}</span>
            </div>
            <p class="finding-message">${escape(finding.message ?? '')}</p>
            <div class="finding-diff">
                <div class="diff-old">
                    <strong>Before:</strong> ${escape(finding.old_value)}
                </div>
                <div class="diff-new">
                    <strong>After:</strong> ${escape(finding.new_value)}
                </div>
            </div>
        </div>
        `;
  }

  // Passed rules summary
  let passedList = '';
  for (const finding of untriggered) {
    passedList += `<li>${escape(finding.rule ?? '')}: ${escape(finding.message ?? '')}</li>\n`;
  }

  const reportTime = new Date().toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');

  const findingsSection = totalTriggered > 0
    ? `<h2 class='section-title'>Findings (${totalTriggered} triggered)</h2>${findingCards}`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SEO Drift Report - ${escape(url)}</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: 'Times New Roman', Georgia, serif;
            background: ${COLORS.cream};
            color: ${COLORS.dark_gray};
            line-height: 1.6;
            padding: 2rem;
            max-width: 900px;
            margin: 0 auto;
        }
        .header {
            text-align: center;
            padding: 2rem;
            background: ${COLORS.navy};
            color: ${COLORS.white};
            border-radius: 8px;
            margin-bottom: 2rem;
        }
        .header h1 {
            font-size: 1.8rem;
            margin-bottom: 0.5rem;
        }
        .header .url {
            font-family: monospace;
            font-size: 0.95rem;
            opacity: 0.9;
            word-break: break-all;
        }
        .header .timestamps {
            font-size: 0.85rem;
            opacity: 0.7;
            margin-top: 0.5rem;
        }
        .status-banner {
            text-align: center;
            padding: 1rem;
            border-radius: 8px;
            font-size: 1.4rem;
            font-weight: bold;
            margin-bottom: 2rem;
            color: ${COLORS.white};
        }
        .summary-grid {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 1rem;
            margin-bottom: 2rem;
        }
        .summary-card {
            text-align: center;
            padding: 1rem;
            border-radius: 8px;
            background: ${COLORS.white};
            border: 1px solid #e5e7eb;
        }
        .summary-card .count {
            font-size: 2rem;
            font-weight: bold;
        }
        .summary-card .label {
            font-size: 0.85rem;
            color: ${COLORS.mid_gray};
        }
        .section-title {
            font-size: 1.3rem;
            color: ${COLORS.navy};
            border-bottom: 2px solid ${COLORS.gold};
            padding-bottom: 0.5rem;
            margin: 2rem 0 1rem;
        }
        .finding-card {
            padding: 1rem;
            border-radius: 6px;
            margin-bottom: 1rem;
        }
        .finding-header {
            display: flex;
            align-items: center;
            gap: 0.75rem;
            margin-bottom: 0.5rem;
        }
        .severity-badge {
            display: inline-block;
            padding: 0.15rem 0.6rem;
            border-radius: 4px;
            font-size: 0.75rem;
            font-weight: bold;
            font-family: sans-serif;
            letter-spacing: 0.05em;
        }
        .rule-name {
            font-family: monospace;
            font-size: 0.9rem;
            color: ${COLORS.mid_gray};
        }
        .finding-message {
            margin-bottom: 0.75rem;
        }
        .finding-diff {
            font-family: monospace;
            font-size: 0.85rem;
            background: ${COLORS.white};
            padding: 0.75rem;
            border-radius: 4px;
            border: 1px solid #e5e7eb;
        }
        .diff-old {
            color: ${COLORS.red};
            margin-bottom: 0.3rem;
        }
        .diff-new {
            color: ${COLORS.green};
        }
        .passed-section {
            background: ${COLORS.white};
            padding: 1rem;
            border-radius: 8px;
            border: 1px solid #e5e7eb;
        }
        .passed-section ul {
            list-style: none;
            padding: 0;
        }
        .passed-section li {
            padding: 0.3rem 0;
            font-size: 0.9rem;
            color: ${COLORS.mid_gray};
        }
        .passed-section li::before {
            content: "\\2713 ";
            color: ${COLORS.green};
            font-weight: bold;
        }
        .footer {
            text-align: center;
            margin-top: 2rem;
            padding: 1rem;
            font-size: 0.8rem;
            color: ${COLORS.mid_gray};
            border-top: 1px solid #e5e7eb;
        }
    </style>
</head>
<body>
    <div class="header">
        <h1>SEO Drift Report</h1>
        <div class="url">${escape(url)}</div>
        <div class="timestamps">
            Baseline: ${escape(baselineTs)} | Compared: ${escape(compareTs)}
        </div>
    </div>

    <div class="status-banner" style="background: ${statusColor};">
        ${statusText}
    </div>

    <div class="summary-grid">
        <div class="summary-card">
            <div class="count" style="color: ${COLORS.red};">${critical}</div>
            <div class="label">Critical</div>
        </div>
        <div class="summary-card">
            <div class="count" style="color: ${COLORS.amber};">${warning}</div>
            <div class="label">Warning</div>
        </div>
        <div class="summary-card">
            <div class="count" style="color: ${COLORS.navy};">${info}</div>
            <div class="label">Info</div>
        </div>
    </div>

    ${findingsSection}

    <h2 class="section-title">Passed Checks (${untriggered.length})</h2>
    <div class="passed-section">
        <ul>
            ${passedList}
        </ul>
    </div>

    <div class="footer">
        Generated by Claude SEO Drift Monitor | ${reportTime}
    </div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('drift_report')
    .description('Generate an HTML report from SEO drift comparison results')
    .argument('[file]', 'Path to comparison JSON file (or use --stdin)')
    .option('--stdin', 'Read comparison JSON from stdin')
    .option('-o, --output <path>', 'Output HTML file path (default: stdout)')
    .action(async (file, opts) => {
      let raw;

      if (opts.stdin) {
        // Read from stdin
        const chunks = [];
        for await (const chunk of process.stdin) {
          chunks.push(chunk);
        }
        raw = Buffer.concat(chunks).toString('utf8');
      } else if (file) {
        const realPath = path.resolve(file);
        if (!fs.existsSync(realPath) || !fs.statSync(realPath).isFile()) {
          process.stderr.write(`Error: File not found: ${file}\n`);
          process.exit(1);
        }
        raw = fs.readFileSync(realPath, 'utf8');
      } else {
        process.stderr.write('Error: Provide a JSON file path or use --stdin\n');
        process.exit(1);
      }

      let comparison;
      try {
        comparison = JSON.parse(raw);
      } catch (err) {
        process.stderr.write(`Error: Invalid JSON: ${err.message}\n`);
        process.exit(1);
      }

      if (comparison.error) {
        process.stderr.write(`Error: Comparison has error: ${comparison.error}\n`);
        process.exit(1);
      }

      const htmlContent = generateHtml(comparison);

      if (opts.output) {
        fs.writeFileSync(opts.output, htmlContent, 'utf8');
        process.stderr.write(`Report saved to ${opts.output}\n`);
      } else {
        process.stdout.write(htmlContent);
      }
    });

  await program.parseAsync();
}
