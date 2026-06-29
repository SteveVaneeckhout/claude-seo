#!/usr/bin/env node
/**
 * Google SEO Report Generator — Professional PDF/HTML/Excel reports from API data.
 *
 * Translates google_report.py to Node.js using:
 *   - ChartJSNodeCanvas (replaces matplotlib)
 *   - Playwright page.pdf() (replaces WeasyPrint)
 *   - ExcelJS (replaces openpyxl)
 *
 * Usage:
 *   node scripts/google_report.js --type cwv-audit --data cwv.json --domain example.com
 *   node scripts/google_report.js --type gsc-performance --data gsc.json --domain example.com
 *   node scripts/google_report.js --type indexation --data inspect.json --domain example.com
 *   node scripts/google_report.js --type full --data full.json --domain example.com
 */

import fs from 'node:fs';
import path from 'node:path';

// ─── Brand Colors ─────────────────────────────────────────────────────────────

const BRAND = {
  primary: '#1e3a5f',
  secondary: '#4a5568',
  accent: '#b8860b',
  success: '#2d6a4f',
  warning: '#d4740e',
  danger: '#c53030',
  dark: '#1a1a2e',
  light_bg: '#faf9f7',
  grid: '#d6d3cc',
  muted: '#6b7280',
};

function scoreColor(score) {
  if (score >= 90) return BRAND.success;
  if (score >= 50) return BRAND.warning;
  return BRAND.danger;
}

function ratingColor(rating) {
  const r = String(rating).toLowerCase().replace(/-/g, '_').replace(/ /g, '_');
  if (['good', 'pass', 'fast'].includes(r)) return BRAND.success;
  if (['needs_improvement', 'average', 'warn'].includes(r)) return BRAND.warning;
  return BRAND.danger;
}

function scoreClass(score) {
  if (score >= 80) return 'score-good';
  if (score >= 50) return 'score-warn';
  return 'score-bad';
}

function ratingCssClass(rating) {
  const r = String(rating).toLowerCase();
  if (r.includes('good') || r.includes('pass')) return 'status-pass';
  if (r.includes('poor') || r.includes('fail')) return 'status-fail';
  return 'status-warn';
}

// ─── Chart Generation (ChartJSNodeCanvas) ─────────────────────────────────────

async function getCanvas(width, height) {
  const { ChartJSNodeCanvas } = await import('chartjs-node-canvas');
  return new ChartJSNodeCanvas({ width, height, backgroundColour: 'white' });
}

export async function chartLighthouseGauges(data, outputDir) {
  const scores = data?.lighthouse_scores ?? {};
  const categories = [
    ['performance', 'Performance'],
    ['accessibility', 'Accessibility'],
    ['best-practices', 'Best Practices'],
    ['seo', 'SEO'],
  ];
  const available = categories.filter(([k]) => scores[k] != null);
  if (!available.length) return '';

  const canvas = await getCanvas(800, 400);
  const datasets = available.map(([k, label]) => {
    const score = Number(scores[k] ?? 0);
    return { label, score };
  });

  // Render 4 doughnut gauges as a 2×2 grid — use individual canvas images
  const imgs = [];
  for (const { label, score } of datasets) {
    const c = await getCanvas(200, 200);
    const color = scoreColor(score);
    const buf = await c.renderToBuffer({
      type: 'doughnut',
      data: {
        datasets: [{
          data: [score, 100 - score],
          backgroundColor: [color, '#e2e8f0'],
          borderWidth: 0,
          circumference: 180,
          rotation: -90,
        }],
      },
      options: {
        plugins: {
          legend: { display: false },
          title: { display: true, text: label, font: { size: 11 }, color: BRAND.muted },
          annotation: {
            annotations: {
              scoreText: {
                type: 'label',
                xValue: 0.5,
                yValue: 0.3,
                content: [String(score)],
                font: { size: 28, weight: 'bold' },
                color: BRAND.dark,
              },
            },
          },
        },
        cutout: '70%',
        aspectRatio: 1,
      },
    });
    imgs.push(buf.toString('base64'));
  }

  // Write individual gauge images and return combined HTML-friendly data
  const imgPaths = [];
  for (let i = 0; i < imgs.length; i++) {
    const p = path.join(outputDir, `gauge_${i}.png`);
    fs.writeFileSync(p, Buffer.from(imgs[i], 'base64'));
    imgPaths.push(p);
  }
  return imgPaths;
}

export async function chartCwvDistributions(data, outputDir) {
  const crux = data?.crux ?? {};
  const metrics = crux?.metrics ?? {};
  if (!Object.keys(metrics).length) return '';

  const cwvOrder = [
    'largest_contentful_paint', 'interaction_to_next_paint',
    'cumulative_layout_shift', 'first_contentful_paint',
    'experimental_time_to_first_byte',
  ];

  const labels = [], goods = [], nis = [], poors = [];
  for (const name of cwvOrder) {
    const m = metrics[name];
    if (!m?.distribution) continue;
    const d = m.distribution;
    labels.push(m.label ?? name);
    goods.push(d.good ?? 0);
    nis.push(d.needs_improvement ?? 0);
    poors.push(d.poor ?? 0);
  }
  if (!labels.length) return '';

  const height = Math.max(250, labels.length * 70);
  const canvas = await getCanvas(800, height);
  const buf = await canvas.renderToBuffer({
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Good', data: goods, backgroundColor: BRAND.success },
        { label: 'Needs Improvement', data: nis, backgroundColor: BRAND.warning },
        { label: 'Poor', data: poors, backgroundColor: BRAND.danger },
      ],
    },
    options: {
      indexAxis: 'y',
      plugins: { legend: { position: 'bottom' } },
      scales: { x: { stacked: true, max: 100, title: { display: true, text: '% of page loads' } }, y: { stacked: true } },
      responsive: false,
    },
  });
  const p = path.join(outputDir, 'cwv_distributions.png');
  fs.writeFileSync(p, buf);
  return p;
}

export async function chartCwvTimeline(data, outputDir) {
  const metrics = data?.metrics ?? {};
  const periods = data?.collection_periods ?? [];
  if (!Object.keys(metrics).length || !periods.length) return '';

  const cwvMetrics = ['largest_contentful_paint', 'interaction_to_next_paint', 'cumulative_layout_shift'];
  const available = cwvMetrics.filter(m => m in metrics);
  if (!available.length) return '';

  const xLabels = periods.map(p => (p.last ?? '').slice(-5));
  const canvas = await getCanvas(1000, 300 * available.length);

  const datasets = available.map((metricName, i) => {
    const m = metrics[metricName];
    const p75s = m?.p75_values ?? [];
    return {
      label: m?.label ?? metricName,
      data: p75s.map((v, idx) => ({ x: idx, y: v })),
      borderColor: BRAND.primary,
      backgroundColor: BRAND.primary + '1a',
      fill: true,
      tension: 0.3,
      pointRadius: 3,
    };
  });

  const buf = await canvas.renderToBuffer({
    type: 'line',
    data: { labels: xLabels, datasets },
    options: {
      plugins: { legend: { position: 'bottom' } },
      scales: { x: { ticks: { maxTicksLimit: 8 } } },
      responsive: false,
    },
  });
  const p = path.join(outputDir, 'cwv_timeline.png');
  fs.writeFileSync(p, buf);
  return p;
}

export async function chartTopQueries(data, outputDir) {
  const rows = data?.rows ?? [];
  if (!rows.length) return '';

  const top = [...rows].sort((a, b) => (b.impressions ?? 0) - (a.impressions ?? 0)).slice(0, 12)
    .filter(r => (r.impressions ?? 0) > 0);
  if (!top.length) return '';

  const labels = top.map(r => (r.query ?? (r.keys?.[0] ?? '?')).slice(0, 35));
  const impressions = top.map(r => r.impressions ?? 0);
  const clicks = top.map(r => r.clicks ?? 0);

  if (!impressions.length || Math.max(...impressions) < 3) return '';

  const height = Math.max(200, labels.length * 30);
  const canvas = await getCanvas(700, height);
  const datasets = [{ label: 'Impressions', data: impressions, backgroundColor: BRAND.primary }];
  if (clicks.some(c => c > 0)) {
    datasets.push({ label: 'Clicks', data: clicks, backgroundColor: BRAND.success });
  }

  const buf = await canvas.renderToBuffer({
    type: 'bar',
    data: { labels, datasets },
    options: {
      indexAxis: 'y',
      plugins: { legend: { position: 'bottom' } },
      scales: { x: { title: { display: true, text: 'Count' } } },
      responsive: false,
    },
  });
  const p = path.join(outputDir, 'top_queries.png');
  fs.writeFileSync(p, buf);
  return p;
}

export async function chartIndexStatus(data, outputDir) {
  const summary = data?.summary ?? {};
  if (!Object.keys(summary).length) return '';

  const items = [
    ['pass', 'Indexed', BRAND.success],
    ['fail', 'Not Indexed', BRAND.danger],
    ['neutral', 'Neutral', BRAND.grid],
    ['error', 'Error', BRAND.muted],
  ].filter(([k]) => (summary[k] ?? 0) > 0);

  if (!items.length) return '';

  const canvas = await getCanvas(450, 350);
  const total = items.reduce((s, [k]) => s + (summary[k] ?? 0), 0);
  const buf = await canvas.renderToBuffer({
    type: 'doughnut',
    data: {
      labels: items.map(([k, label]) => `${label} (${summary[k]})`),
      datasets: [{
        data: items.map(([k]) => summary[k] ?? 0),
        backgroundColor: items.map(([,, color]) => color),
        borderWidth: 1,
      }],
    },
    options: {
      plugins: {
        legend: { position: 'right', labels: { font: { size: 9 } } },
        title: { display: true, text: `${total} URLs`, font: { size: 16, weight: 'bold' } },
      },
      cutout: '50%',
      responsive: false,
    },
  });
  const p = path.join(outputDir, 'index_status.png');
  fs.writeFileSync(p, buf);
  return p;
}

// ─── CSS ──────────────────────────────────────────────────────────────────────

function buildCss(domain) {
  return `
  @page {
    size: A4;
    margin: 22mm 18mm 25mm 18mm;
  }
  @page :first { margin: 0; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Times New Roman', Georgia, serif; font-size: 10pt; line-height: 1.55; color: #1e293b; background: white; }
  .title-page { width: 210mm; min-height: 297mm; background: #fff; display: flex; flex-direction: column; justify-content: center; align-items: center; text-align: center; padding: 50mm 30mm 40mm; border-top: 6mm solid #1e3a5f; page-break-after: always; }
  .title-page .badge { background: #f7f6f3; border: 1px solid #d6d3cc; border-radius: 20px; padding: 6px 18px; font-size: 9pt; letter-spacing: 2px; text-transform: uppercase; margin-bottom: 15mm; color: #1e3a5f; }
  .title-page h1 { font-size: 28pt; font-weight: bold; margin-bottom: 5mm; color: #1a1a2e; }
  .title-page .subtitle { font-size: 13pt; color: #6b7280; margin-bottom: 12mm; }
  .title-page .url { font-size: 12pt; color: #1e3a5f; margin-bottom: 15mm; padding: 4mm 8mm; border: 1px solid #d6d3cc; border-radius: 6px; background: #faf9f7; }
  .title-page .score-box { background: #faf9f7; border: 2px solid #d6d3cc; border-radius: 12px; padding: 6mm 12mm; margin-bottom: 15mm; }
  .title-page .score-number { font-size: 42pt; font-weight: bold; color: #1e3a5f; line-height: 1; }
  .title-page .score-label { font-size: 10pt; color: #6b7280; margin-top: 2mm; }
  .title-page .meta { font-size: 9pt; color: #6b7280; margin-top: 8mm; padding-top: 5mm; border-top: 1px solid #d6d3cc; }
  .title-page .meta span { margin: 0 8px; }
  .toc-page { page-break-before: always; }
  .toc-page h2 { font-size: 18pt; color: #1e3a5f; margin-bottom: 8mm; padding-bottom: 3mm; border-bottom: 2px solid #1e3a5f; }
  .toc-list { list-style: none; padding: 0; }
  .toc-list li { padding: 2mm 0; border-bottom: 1px solid #f1f5f9; overflow: hidden; }
  .toc-list li.toc-section { font-weight: bold; font-size: 11pt; padding-top: 4mm; color: #0f172a; }
  .toc-list li.toc-sub { padding-left: 8mm; font-size: 9.5pt; color: #475569; }
  .toc-score { display: inline-block; float: right; padding: 1px 8px; border-radius: 10px; font-size: 9pt; font-weight: bold; color: white; }
  .score-good { background: #2d6a4f; } .score-warn { background: #d4740e; } .score-bad { background: #c53030; }
  div.section { page-break-before: always; }
  .section-header { background: #faf9f7; border-left: 4px solid #1e3a5f; padding: 5mm 6mm; margin-bottom: 6mm; }
  .section-header h2 { font-size: 16pt; color: #0f172a; margin-bottom: 1mm; }
  .section-header .section-score { font-size: 12pt; font-weight: bold; float: right; margin-top: -6mm; }
  h3 { font-size: 12pt; color: #1e3a5f; margin-top: 6mm; margin-bottom: 3mm; padding-bottom: 1.5mm; border-bottom: 1px solid #d6d3cc; }
  h4 { font-size: 10.5pt; color: #334155; margin-top: 4mm; margin-bottom: 2mm; }
  p { margin-bottom: 3mm; color: #334155; }
  .highlight { background: #fef3c7; border-left: 3px solid #d4740e; padding: 3mm 4mm; margin: 4mm 0; font-size: 9.5pt; }
  .critical-box { background: #fef2f2; border-left: 3px solid #c53030; padding: 3mm 4mm; margin: 4mm 0; font-size: 9.5pt; }
  .success-box { background: #f0fdf4; border-left: 3px solid #2d6a4f; padding: 3mm 4mm; margin: 4mm 0; font-size: 9.5pt; }
  table { width: 100%; border-collapse: collapse; margin: 4mm 0 6mm 0; font-size: 9pt; }
  thead th { background: #f7f6f3; color: #0f172a; font-weight: bold; padding: 3mm 4mm; text-align: left; border-bottom: 2px solid #d6d3cc; }
  tbody td { padding: 2.5mm 3mm; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
  tbody tr:nth-child(even) { background: #fdfcfa; }
  .status-pass { color: #2d6a4f; font-weight: bold; } .status-fail { color: #c53030; font-weight: bold; } .status-warn { color: #d4740e; font-weight: bold; }
  .chart-container { text-align: center; margin: 4mm 0; }
  .chart-container img { max-width: 100%; max-height: 120mm; height: auto; }
  .chart-caption { font-size: 8.5pt; color: #6b7280; font-style: italic; margin-top: 2mm; text-align: center; }
  .two-col { display: table; width: 100%; table-layout: fixed; margin: 3mm 0; }
  .two-col .col { display: table-cell; vertical-align: top; padding: 0 2mm; }
  .metric-card { background: #faf9f7; border: 1px solid #d6d3cc; border-radius: 6px; padding: 2.5mm 3mm; text-align: center; margin: 2mm 0; }
  .metric-card .value { font-size: 14pt; font-weight: bold; line-height: 1.2; }
  .metric-card .label { font-size: 7.5pt; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px; margin-top: 1mm; }
  .action-item { background: #faf9f7; border-radius: 4px; padding: 3mm 4mm; margin: 3mm 0; border-left: 3px solid #cbd5e1; }
  .action-item.critical { border-left-color: #c53030; background: #fdf2f2; }
  .action-item.high { border-left-color: #d4740e; background: #fdf8ef; }
  .action-item.medium { border-left-color: #1e3a5f; background: #f0f4f8; }
  .priority-tag { display: inline-block; padding: 0.5mm 3mm; border-radius: 3px; font-size: 8pt; font-weight: bold; color: white; margin-right: 2mm; }
  .priority-critical { background: #c53030; } .priority-high { background: #d4740e; } .priority-medium { background: #1e3a5f; } .priority-low { background: #94a3b8; }
  ul { margin-left: 5mm; margin-bottom: 3mm; }
  li { margin-bottom: 1.5mm; }
  .data-freshness { font-size: 8pt; color: #6b7280; font-style: italic; margin-top: 4mm; padding-top: 2mm; border-top: 1px solid #d6d3cc; }
  .divider { border: none; border-top: 1px solid #d6d3cc; margin: 5mm 0; }
  `;
}

// ─── HTML Helpers ─────────────────────────────────────────────────────────────

function imgTag(filePath, alt = 'Chart') {
  if (!filePath || !fs.existsSync(filePath)) return '';
  const data = fs.readFileSync(filePath).toString('base64');
  return `<img src="data:image/png;base64,${data}" style="max-width:100%;" alt="${alt}">`;
}

function chartHtml(filePath, caption, figNum, alt = 'Chart') {
  if (!filePath) return '';
  return `<div class="chart-container">${imgTag(filePath, alt)}<div class="chart-caption">Figure ${figNum}: ${escHtml(caption)}</div></div>`;
}

function metricCard(value, label, color = null) {
  const style = color ? ` style="color:${color}"` : '';
  return `<div class="metric-card"><div class="value"${style}>${escHtml(String(value ?? 'N/A'))}</div><div class="label">${escHtml(label)}</div></div>`;
}

function escHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ─── Section Builders ─────────────────────────────────────────────────────────

function buildTitlePage(domain, reportTitle, subtitle, { score = null, scoreLabel = null, metaItems = [] } = {}) {
  const scoreHtml = score != null ? `
    <div class="score-box">
      <div class="score-number">${escHtml(String(score))}</div>
      ${scoreLabel ? `<div class="score-label">${escHtml(scoreLabel)}</div>` : ''}
    </div>` : '';
  const metaHtml = metaItems.length ? `<div class="meta">${metaItems.map(m => `<span>${escHtml(m)}</span>`).join('')}</div>` : '';
  return `<div class="title-page">
    <div class="badge">Google SEO Report</div>
    <h1>${escHtml(reportTitle)}</h1>
    <div class="subtitle">${escHtml(subtitle)}</div>
    <div class="url">${escHtml(domain)}</div>
    ${scoreHtml}
    ${metaHtml}
  </div>`;
}

function buildToc(sections) {
  const items = sections.map(s => {
    const scoreHtml = s.score != null ? `<span class="toc-score ${scoreClass(s.score)}">${s.score}</span>` : '';
    const subs = (s.subs ?? []).map(sub => `<li class="toc-sub">${escHtml(sub)}</li>`).join('');
    return `<li class="toc-section">${scoreHtml}${s.num}. ${escHtml(s.title)}</li>${subs}`;
  }).join('');
  return `<div class="toc-page"><h2>Table of Contents</h2><ul class="toc-list">${items}</ul></div>`;
}

function buildExecutiveSummary(domain, timestamp, data, reportType) {
  const lines = [];
  lines.push(`<div class="section"><div class="section-header"><h2>1. Executive Summary</h2></div>`);

  if (reportType === 'cwv-audit' || reportType === 'full') {
    const psi = data?.psi ?? data;
    const mobile = (psi?.psi?.mobile ?? psi) ?? {};
    const scores = mobile?.lighthouse_scores ?? {};
    const crux = data?.crux ?? {};
    const cwvMetrics = crux?.metrics ?? {};

    if (Object.keys(scores).length) {
      lines.push('<h3>Lighthouse Scores (Mobile)</h3><div class="two-col">');
      for (const [k, label] of [['performance', 'Performance'], ['accessibility', 'Accessibility'], ['best-practices', 'Best Practices'], ['seo', 'SEO']]) {
        const v = scores[k];
        if (v != null) lines.push(`<div class="col">${metricCard(v, label, scoreColor(v))}</div>`);
      }
      lines.push('</div>');
    }

    const fails = [];
    for (const audit of Object.values(mobile?.audits ?? {})) {
      if (audit.score != null && audit.score < 0.9 && audit.title) fails.push(audit.title);
    }
    if (fails.length) {
      lines.push(`<div class="critical-box"><strong>Failed Audits (${fails.length}):</strong> ${fails.slice(0, 5).map(escHtml).join(', ')}${fails.length > 5 ? ` + ${fails.length - 5} more` : ''}.</div>`);
    }
  }

  if (reportType === 'gsc-performance' || reportType === 'full') {
    const gsc = data?.gsc ?? data;
    const totals = gsc?.totals ?? {};
    if (Object.keys(totals).length) {
      lines.push('<h3>Search Console Overview (28 Days)</h3><div class="two-col">');
      lines.push(`<div class="col">${metricCard(Number(totals.clicks ?? 0).toLocaleString(), 'Total Clicks')}</div>`);
      lines.push(`<div class="col">${metricCard(Number(totals.impressions ?? 0).toLocaleString(), 'Total Impressions')}</div>`);
      lines.push('</div>');
    }
  }

  if (reportType === 'indexation' || reportType === 'full') {
    const inspect = data?.inspection ?? data;
    const summary = inspect?.summary ?? {};
    if (Object.keys(summary).length) {
      lines.push('<h3>Indexation Overview</h3><div class="two-col">');
      lines.push(`<div class="col">${metricCard(summary.pass ?? 0, 'Indexed', BRAND.success)}</div>`);
      lines.push(`<div class="col">${metricCard(summary.fail ?? 0, 'Not Indexed', BRAND.danger)}</div>`);
      lines.push('</div>');
    }
  }

  // Generic SEO audit summary (business_type, health_score, top_findings)
  const auditSummary = data?.summary ?? {};
  if (auditSummary.business_type || auditSummary.health_score != null) {
    if (auditSummary.business_type) {
      lines.push(`<p><strong>Business Type:</strong> ${escHtml(String(auditSummary.business_type))}</p>`);
    }
    if (auditSummary.health_score != null) {
      lines.push(`<p><strong>Health Score:</strong> ${escHtml(String(auditSummary.health_score))}/100</p>`);
    }
    const findings = auditSummary.top_findings ?? [];
    if (findings.length) {
      lines.push('<h3>Top Findings</h3><ul>');
      for (const f of findings) {
        const title = typeof f === 'string' ? f : (f.title ?? '');
        const sev = typeof f === 'object' && f.severity ? ` <em>(${escHtml(f.severity)})</em>` : '';
        if (title) lines.push(`<li>${escHtml(title)}${sev}</li>`);
      }
      lines.push('</ul>');
    }
    const wins = auditSummary.quick_wins ?? [];
    if (wins.length) {
      lines.push('<h3>Quick Wins</h3><ul>');
      for (const w of wins) lines.push(`<li>${escHtml(String(w))}</li>`);
      lines.push('</ul>');
    }
  }

  lines.push(`<p class="data-freshness">Report generated: ${escHtml(timestamp)} · Data from Google APIs</p>`);
  lines.push('</div>');
  return lines.join('\n');
}

function buildAuditCategories(categories, { sectionNum = 2 } = {}) {
  if (!Array.isArray(categories) || !categories.length) return '';
  const lines = [];
  let n = sectionNum;
  for (const cat of categories) {
    const name = cat.name ?? 'Category';
    const score = cat.score != null ? ` — Score: ${cat.score}/100` : '';
    lines.push(`<div class="section"><div class="section-header"><h2>${n++}. ${escHtml(name)}${escHtml(score)}</h2></div>`);
    if (Array.isArray(cat.what_works) && cat.what_works.length) {
      lines.push('<h3>What Works</h3><ul>');
      for (const w of cat.what_works) lines.push(`<li>${escHtml(String(w))}</li>`);
      lines.push('</ul>');
    }
    if (Array.isArray(cat.findings) && cat.findings.length) {
      lines.push('<h3>Findings</h3>');
      for (const f of cat.findings) {
        const sev = f.severity ?? 'info';
        lines.push(`<div class="action-item ${String(sev).toLowerCase()}">
          <h4><span class="priority-tag priority-${escHtml(String(sev).toLowerCase())}">${escHtml(String(sev).toUpperCase())}</span>${escHtml(f.title ?? '')}</h4>
          ${f.description ? `<p>${escHtml(f.description)}</p>` : ''}
          ${f.recommendation ? `<p><strong>Recommendation:</strong> ${escHtml(f.recommendation)}</p>` : ''}
        </div>`);
      }
    }
    lines.push('</div>');
  }
  return lines.join('\n');
}

function buildActionPlan(actionPlan, { sectionNum = 5 } = {}) {
  if (!actionPlan) return '';
  const phases = actionPlan.phases ?? [];
  if (!phases.length) return '';
  const lines = [];
  lines.push(`<div class="section"><div class="section-header"><h2>${sectionNum}. Action Plan</h2></div>`);
  for (const phase of phases) {
    lines.push(`<h3>${escHtml(phase.name ?? '')}${phase.timeframe ? ` <em>(${escHtml(phase.timeframe)})</em>` : ''}</h3>`);
    if (Array.isArray(phase.items) && phase.items.length) {
      lines.push('<ul>');
      for (const item of phase.items) lines.push(`<li>${escHtml(String(item))}</li>`);
      lines.push('</ul>');
    }
  }
  lines.push('</div>');
  return lines.join('\n');
}

function buildCwvSection(psiData, cruxData, chartPaths, historyData = null, { sectionNum = 2 } = {}) {
  const lines = [];
  let figNum = 1;

  lines.push(`<div class="section"><div class="section-header"><h2>${sectionNum}. Core Web Vitals &amp; Performance</h2></div>`);

  const mobile = (psiData?.psi?.mobile ?? psiData) ?? {};
  const scores = mobile?.lighthouse_scores ?? {};
  if (Object.keys(scores).length) {
    lines.push('<h3>Lighthouse Scores</h3>');
    if (chartPaths.gauges_paths?.length) {
      lines.push('<div class="two-col">');
      for (const gPath of chartPaths.gauges_paths) {
        lines.push(`<div class="col"><div class="chart-container">${imgTag(gPath)}</div></div>`);
      }
      lines.push('</div>');
    }
  }

  // Lab metrics table
  const labMetrics = mobile?.lab_metrics ?? {};
  if (Object.keys(labMetrics).length) {
    lines.push('<h3>Lab Metrics</h3><table><thead><tr><th>Metric</th><th>Value</th><th>Score</th></tr></thead><tbody>');
    for (const [name, m] of Object.entries(labMetrics)) {
      if (typeof m === 'object' && m !== null) {
        const cls = ratingCssClass(m.rating ?? '');
        lines.push(`<tr><td>${escHtml(m.label ?? name)}</td><td>${escHtml(String(m.displayValue ?? m.value ?? ''))}</td><td class="${cls}">${escHtml(String(m.rating ?? ''))}</td></tr>`);
      }
    }
    lines.push('</tbody></table>');
  }

  // CrUX field data
  const cwvMetrics = cruxData?.metrics ?? {};
  if (Object.keys(cwvMetrics).length) {
    lines.push('<h3>CrUX Field Data</h3>');
    if (chartPaths.distributions_path) {
      lines.push(chartHtml(chartPaths.distributions_path, 'CWV metric distributions (28-day Chrome field data)', figNum++));
    }
    lines.push('<table><thead><tr><th>Metric</th><th>p75</th><th>Rating</th></tr></thead><tbody>');
    for (const [name, m] of Object.entries(cwvMetrics)) {
      if (typeof m === 'object' && m !== null) {
        const p75 = m.percentile_p75 ?? m.p75 ?? '';
        const rating = m.category ?? '';
        const cls = ratingCssClass(rating);
        lines.push(`<tr><td>${escHtml(m.label ?? name)}</td><td>${escHtml(String(p75))}</td><td class="${cls}">${escHtml(rating)}</td></tr>`);
      }
    }
    lines.push('</tbody></table>');
  }

  // Timeline
  if (historyData && !historyData.error && chartPaths.timeline_path) {
    lines.push('<h3>25-Week CWV Trend</h3>');
    lines.push(chartHtml(chartPaths.timeline_path, 'Core Web Vitals p75 trend (25 weeks)', figNum++));
  }

  lines.push('</div>');
  return [lines.join('\n'), figNum];
}

function buildGscSection(gscData, chartPaths, { sectionNum = 3, figStart = 1 } = {}) {
  const lines = [];
  let figNum = figStart;

  lines.push(`<div class="section"><div class="section-header"><h2>${sectionNum}. Search Console Performance</h2></div>`);

  const totals = gscData?.totals ?? {};
  if (Object.keys(totals).length) {
    lines.push('<h3>Key Metrics</h3><div class="two-col">');
    lines.push(`<div class="col">${metricCard(Number(totals.clicks ?? 0).toLocaleString(), 'Clicks')}</div>`);
    lines.push(`<div class="col">${metricCard(Number(totals.impressions ?? 0).toLocaleString(), 'Impressions')}</div>`);
    lines.push('</div>');
  }

  if (chartPaths.top_queries_path) {
    lines.push('<h3>Top Queries by Impressions</h3>');
    lines.push(chartHtml(chartPaths.top_queries_path, 'Top 12 queries by impression volume', figNum++));
  }

  const rows = gscData?.rows ?? gscData?.queries ?? [];
  if (rows.length) {
    lines.push('<h3>Query Detail</h3><table><thead><tr><th>Query</th><th>Clicks</th><th>Impressions</th><th>CTR</th><th>Position</th></tr></thead><tbody>');
    for (const row of rows.slice(0, 25)) {
      const query = row.query ?? row.keys?.[0] ?? '';
      const ctr = typeof row.ctr === 'number' ? `${(row.ctr * 100).toFixed(1)}%` : String(row.ctr ?? '');
      const pos = typeof row.position === 'number' ? row.position.toFixed(1) : String(row.position ?? '');
      lines.push(`<tr><td>${escHtml(query)}</td><td>${row.clicks ?? 0}</td><td>${row.impressions ?? 0}</td><td>${ctr}</td><td>${pos}</td></tr>`);
    }
    lines.push('</tbody></table>');
  }

  lines.push('</div>');
  return [lines.join('\n'), figNum];
}

function buildIndexationSection(inspectData, chartPaths, { sectionNum = 4, figStart = 1 } = {}) {
  const lines = [];
  let figNum = figStart;

  lines.push(`<div class="section"><div class="section-header"><h2>${sectionNum}. Indexation Status</h2></div>`);

  if (chartPaths.index_status_path) {
    lines.push('<h3>Coverage Overview</h3>');
    lines.push(chartHtml(chartPaths.index_status_path, 'URL indexation coverage breakdown', figNum++));
  }

  const results = inspectData?.results ?? [];
  if (results.length) {
    lines.push('<h3>Per-URL Results</h3><table><thead><tr><th>URL</th><th>Verdict</th><th>Coverage State</th><th>Last Crawl</th></tr></thead><tbody>');
    for (const item of results.slice(0, 50)) {
      const r = item.inspectionResult ?? item;
      const idx = r.indexStatusResult ?? {};
      const url = item.url ?? r.inspectedUrl ?? '';
      const verdict = idx.verdict ?? '';
      const cls = ratingCssClass(verdict);
      lines.push(`<tr><td>${escHtml(url)}</td><td class="${cls}">${escHtml(verdict)}</td><td>${escHtml(idx.coverageState ?? '')}</td><td>${escHtml(idx.lastCrawlTime ?? '')}</td></tr>`);
    }
    lines.push('</tbody></table>');
  }

  lines.push('</div>');
  return [lines.join('\n'), figNum];
}

function buildRecommendations(data, { sectionNum = 5 } = {}) {
  const lines = [];
  lines.push(`<div class="section"><div class="section-header"><h2>${sectionNum}. Recommendations</h2></div>`);

  const recs = data?.recommendations ?? data?.action_plan ?? [];
  if (!Array.isArray(recs) || !recs.length) {
    lines.push('<p>See the detailed analysis sections above for specific recommendations.</p>');
    lines.push('</div>');
    return lines.join('\n');
  }

  for (const item of recs.slice(0, 20)) {
    const priority = String(item.priority ?? item.severity ?? 'medium').toLowerCase();
    const title = item.title ?? item.issue ?? '';
    const desc = item.description ?? item.recommendation ?? '';
    const effort = item.effort ?? '';
    lines.push(`<div class="action-item ${priority}">
      <h4><span class="priority-tag priority-${priority}">${escHtml(priority.toUpperCase())}</span>${escHtml(title)}${effort ? `<span class="effort">${escHtml(effort)}</span>` : ''}</h4>
      ${desc ? `<p>${escHtml(desc)}</p>` : ''}
    </div>`);
  }

  lines.push('</div>');
  return lines.join('\n');
}

function buildMethodologyFooter(domain, timestamp) {
  return `<div class="section"><div class="section-header"><h2>Data Sources &amp; Methodology</h2></div>
    <p>This report was generated by Claude SEO using official Google APIs:</p>
    <ul>
      <li><strong>PageSpeed Insights v5:</strong> Lighthouse lab data + CrUX field metrics (28-day p75 values)</li>
      <li><strong>CrUX History API:</strong> 25-week longitudinal Core Web Vitals trends</li>
      <li><strong>Google Search Console API:</strong> Search Analytics (clicks, impressions, CTR, position)</li>
      <li><strong>URL Inspection API:</strong> Real-time Google indexation status</li>
      <li><strong>GA4 Data API:</strong> Organic traffic and engagement metrics</li>
    </ul>
    <p class="data-freshness">Report generated: ${escHtml(timestamp)} · Domain: ${escHtml(domain)}</p>
  </div>`;
}

// ─── Review PDF ───────────────────────────────────────────────────────────────

function reviewPdf(pdfPath, htmlContent) {
  const review = { issues: [], page_count: null, file_size_kb: null, status: 'PASS' };

  try {
    const size = fs.statSync(pdfPath).size;
    review.file_size_kb = Math.round(size / 1024 * 10) / 10;
    if (size < 5000) review.issues.push('PDF file is suspiciously small (< 5KB)');
  } catch { /* ignore */ }

  const emptyImgs = (htmlContent.match(/<img[^>]*src=""[^>]*>/g) ?? []).length;
  if (emptyImgs) review.issues.push(`${emptyImgs} empty image tag(s) found`);

  const sections = htmlContent.split('div class="section"');
  for (let i = 1; i < sections.length; i++) {
    const text = sections[i].slice(0, 2000).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (text.length < 50) review.issues.push(`Section ${i} has very little text content (${text.length} chars)`);
  }

  if (review.issues.length) {
    review.status = `WARN (${review.issues.length} issues)`;
  }
  return review;
}

// ─── Excel Export ─────────────────────────────────────────────────────────────

async function generateXlsx(data, domain, reportType, outputDir) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();

  const navyFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
  const headerFont = { name: 'Calibri', bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
  const thinBorder = {
    top: { style: 'thin', color: { argb: 'FFD6D3CC' } },
    left: { style: 'thin', color: { argb: 'FFD6D3CC' } },
    bottom: { style: 'thin', color: { argb: 'FFD6D3CC' } },
    right: { style: 'thin', color: { argb: 'FFD6D3CC' } },
  };

  function styleHeader(ws) {
    const row = ws.getRow(ws.rowCount);
    row.eachCell(cell => {
      cell.font = headerFont;
      cell.fill = navyFill;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = thinBorder;
    });
  }

  function autoWidth(ws) {
    ws.columns.forEach(col => {
      let maxLen = 0;
      col.eachCell(cell => { if (cell.value) maxLen = Math.max(maxLen, String(cell.value).length); });
      col.width = Math.min(maxLen + 4, 60);
    });
  }

  // Summary sheet
  const ws = wb.addWorksheet('Summary');
  ws.addRow(['Google SEO Report']);
  ws.addRow(['Domain', domain]);
  ws.addRow(['Report Type', reportType]);
  ws.addRow(['Generated', new Date().toISOString().slice(0, 16).replace('T', ' ')]);
  ws.addRow([]);

  if (['cwv-audit', 'full'].includes(reportType)) {
    const psi = data?.psi ?? data;
    const mobile = psi?.psi?.mobile ?? psi ?? {};
    const scores = mobile?.lighthouse_scores ?? {};
    if (Object.keys(scores).length) {
      ws.addRow(['Lighthouse Scores', '']);
      ws.addRow(['Category', 'Score']);
      styleHeader(ws);
      for (const [cat, label] of [['performance', 'Performance'], ['accessibility', 'Accessibility'], ['best-practices', 'Best Practices'], ['seo', 'SEO']]) {
        const v = scores[cat];
        if (v != null) ws.addRow([label, typeof v === 'number' && v <= 1 ? Math.round(v * 100) : v]);
      }
      ws.addRow([]);
    }
  }

  autoWidth(ws);

  // Queries sheet
  const gsc = data?.gsc ?? {};
  const queries = gsc?.queries ?? gsc?.rows ?? [];
  if (queries.length) {
    const ws2 = wb.addWorksheet('Queries');
    ws2.addRow(['Query', 'Clicks', 'Impressions', 'CTR', 'Position']);
    styleHeader(ws2);
    for (const row of queries.slice(0, 500)) {
      const query = row.query ?? row.keys?.[0] ?? '';
      const ctr = typeof row.ctr === 'number' ? `${(row.ctr * 100).toFixed(2)}%` : String(row.ctr ?? '');
      const pos = typeof row.position === 'number' ? Math.round(row.position * 10) / 10 : row.position;
      ws2.addRow([query, row.clicks ?? 0, row.impressions ?? 0, ctr, pos]);
    }
    ws2.autoFilter = { from: 'A1', to: `E${ws2.rowCount}` };
    ws2.views = [{ state: 'frozen', ySplit: 1 }];
    autoWidth(ws2);
  }

  // Indexation sheet
  const inspection = data?.inspection ?? {};
  const results = inspection?.results ?? [];
  if (results.length) {
    const ws4 = wb.addWorksheet('Indexation');
    ws4.addRow(['URL', 'Verdict', 'Coverage State', 'Indexing State', 'Crawled As', 'Last Crawl']);
    styleHeader(ws4);
    for (const item of results.slice(0, 500)) {
      const r = item.inspectionResult ?? item;
      const idx = r.indexStatusResult ?? {};
      ws4.addRow([
        item.url ?? r.inspectedUrl ?? '',
        idx.verdict ?? '',
        idx.coverageState ?? '',
        idx.indexingState ?? '',
        idx.crawledAs ?? '',
        idx.lastCrawlTime ?? '',
      ]);
    }
    ws4.autoFilter = { from: 'A1', to: `F${ws4.rowCount}` };
    ws4.views = [{ state: 'frozen', ySplit: 1 }];
    autoWidth(ws4);
  }

  const timestamp = new Date().toISOString().slice(0, 16).replace(/[-T:]/g, '').slice(0, 12);
  const filename = `Google-SEO-Report-${domain.replace(/[:/]/g, '_')}-${timestamp}.xlsx`;
  const filepath = path.join(outputDir, filename);
  await wb.xlsx.writeFile(filepath);
  return filepath;
}

// ─── Main Report Generator ────────────────────────────────────────────────────

export async function generateReport(reportType, data, domain, outputDir, outputFormat = 'pdf') {
  fs.mkdirSync(outputDir, { recursive: true });
  const chartsDir = path.join(outputDir, 'charts');
  fs.mkdirSync(chartsDir, { recursive: true });

  const timestamp = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const result = { report_type: reportType, domain, files: [], error: null };

  // ── Generate Charts ────────────────────────────────────────────────────────
  const chartPaths = {};

  if (['cwv-audit', 'full'].includes(reportType)) {
    const psi = data?.psi ?? data;
    const mobile = (psi?.psi?.mobile ?? psi) ?? {};
    const gaugePaths = await chartLighthouseGauges(mobile, chartsDir).catch(() => []);
    if (Array.isArray(gaugePaths) && gaugePaths.length) chartPaths.gauges_paths = gaugePaths;

    const distPath = await chartCwvDistributions({ crux: data?.crux ?? {} }, chartsDir).catch(() => '');
    if (distPath) chartPaths.distributions_path = distPath;

    const history = data?.crux_history ?? {};
    if (history && !history.error) {
      const tlPath = await chartCwvTimeline(history, chartsDir).catch(() => '');
      if (tlPath) chartPaths.timeline_path = tlPath;
    }
  }

  if (['gsc-performance', 'full'].includes(reportType)) {
    const gsc = data?.gsc ?? data;
    const qPath = await chartTopQueries(gsc, chartsDir).catch(() => '');
    if (qPath) chartPaths.top_queries_path = qPath;
  }

  if (['indexation', 'full'].includes(reportType)) {
    const inspect = data?.inspection ?? data;
    const iPath = await chartIndexStatus(inspect, chartsDir).catch(() => '');
    if (iPath) chartPaths.index_status_path = iPath;
  }

  // ── Build HTML ─────────────────────────────────────────────────────────────
  const sections = [];

  if (reportType === 'cwv-audit') {
    const psi = data?.psi ?? data;
    const mobile = (psi?.psi?.mobile ?? psi) ?? {};
    const perfScore = mobile?.lighthouse_scores?.performance ?? null;
    sections.push(buildTitlePage(domain, 'Core Web Vitals Audit', 'Performance &amp; User Experience Analysis', {
      score: perfScore, scoreLabel: 'Lighthouse Performance Score', metaItems: [timestamp, 'PageSpeed Insights + CrUX'],
    }));
    sections.push(buildToc([
      { num: 1, title: 'Executive Summary', subs: ['Key Metrics & Critical Issues'] },
      { num: 2, title: 'Core Web Vitals & Performance', score: perfScore, subs: ['Lighthouse Scores', 'Lab Metrics', 'CrUX Field Data'] },
      { num: 3, title: 'Recommendations', subs: ['Prioritized Action Items'] },
      { num: 4, title: 'Data Sources & Methodology', subs: [] },
    ]));
    sections.push(buildExecutiveSummary(domain, timestamp, data, reportType));
    const [cwvHtml, fn] = buildCwvSection(data?.psi ?? data, data?.crux ?? {}, chartPaths, data?.crux_history, { sectionNum: 2 });
    sections.push(cwvHtml);
    sections.push(buildRecommendations(data, { sectionNum: 3 }));
    sections.push(buildMethodologyFooter(domain, timestamp));

  } else if (reportType === 'gsc-performance') {
    const gsc = data?.gsc ?? data;
    const clicks = gsc?.totals?.clicks ?? 0;
    sections.push(buildTitlePage(domain, 'Search Console Performance', 'Google Search Analytics Report', {
      score: Number(clicks).toLocaleString(), scoreLabel: 'Total Clicks', metaItems: [timestamp, 'Google Search Console API'],
    }));
    sections.push(buildToc([
      { num: 1, title: 'Executive Summary', subs: ['Key Metrics & Quick Wins'] },
      { num: 2, title: 'Search Console Performance', subs: ['Key Metrics', 'Top Queries', 'Query Detail'] },
      { num: 3, title: 'Recommendations', subs: ['Prioritized Action Items'] },
      { num: 4, title: 'Data Sources & Methodology', subs: [] },
    ]));
    sections.push(buildExecutiveSummary(domain, timestamp, data, reportType));
    const [gscHtml] = buildGscSection(gsc, chartPaths, { sectionNum: 2 });
    sections.push(gscHtml);
    sections.push(buildRecommendations(data, { sectionNum: 3 }));
    sections.push(buildMethodologyFooter(domain, timestamp));

  } else if (reportType === 'indexation') {
    const inspect = data?.inspection ?? data;
    sections.push(buildTitlePage(domain, 'Indexation Status Report', 'URL Index Coverage Analysis', {
      score: inspect?.total ?? 0, scoreLabel: 'URLs Inspected', metaItems: [timestamp, 'URL Inspection API'],
    }));
    sections.push(buildToc([
      { num: 1, title: 'Executive Summary', subs: ['Index Coverage Overview'] },
      { num: 2, title: 'Indexation Status', subs: ['Coverage Overview', 'Per-URL Results'] },
      { num: 3, title: 'Recommendations', subs: ['Prioritized Action Items'] },
      { num: 4, title: 'Data Sources & Methodology', subs: [] },
    ]));
    sections.push(buildExecutiveSummary(domain, timestamp, data, reportType));
    const [idxHtml] = buildIndexationSection(inspect, chartPaths, { sectionNum: 2 });
    sections.push(idxHtml);
    sections.push(buildRecommendations(data, { sectionNum: 3 }));
    sections.push(buildMethodologyFooter(domain, timestamp));

  } else if (reportType === 'full') {
    sections.push(buildTitlePage(domain, 'Full Google SEO Intelligence Report', 'Comprehensive Analysis', {
      metaItems: [timestamp, 'Full Audit'],
    }));
    let secNum = 2;
    const tocSections = [{ num: 1, title: 'Executive Summary', subs: ['Key Metrics & Critical Issues'] }];
    if (data?.psi || data?.crux) tocSections.push({ num: secNum++, title: 'Core Web Vitals & Performance', subs: ['Lighthouse Scores', 'CrUX Field Data', 'Trends'] });
    if (data?.gsc) tocSections.push({ num: secNum++, title: 'Search Console Performance', subs: ['Queries & Pages'] });
    if (data?.inspection) tocSections.push({ num: secNum++, title: 'Indexation Status', subs: ['Coverage & Per-URL Results'] });
    tocSections.push({ num: secNum++, title: 'Recommendations', subs: ['Prioritized Action Items'] });
    tocSections.push({ num: secNum, title: 'Data Sources & Methodology', subs: [] });
    sections.push(buildToc(tocSections));

    sections.push(buildExecutiveSummary(domain, timestamp, data, reportType));
    let curSec = 2; let figNum = 1;
    if (data?.psi || data?.crux) {
      const [cwvHtml, fn] = buildCwvSection(data?.psi ?? {}, data?.crux ?? {}, chartPaths, data?.crux_history, { sectionNum: curSec++ });
      sections.push(cwvHtml); figNum = fn;
    }
    if (data?.gsc) {
      const [gscHtml, fn] = buildGscSection(data.gsc, chartPaths, { sectionNum: curSec++, figStart: figNum });
      sections.push(gscHtml); figNum = fn;
    }
    if (data?.inspection) {
      const [idxHtml, fn] = buildIndexationSection(data.inspection, chartPaths, { sectionNum: curSec++, figStart: figNum });
      sections.push(idxHtml);
    }
    if (Array.isArray(data?.categories) && data.categories.length) {
      sections.push(buildAuditCategories(data.categories, { sectionNum: curSec }));
      curSec += data.categories.length;
    }
    if (data?.action_plan?.phases?.length) {
      sections.push(buildActionPlan(data.action_plan, { sectionNum: curSec++ }));
    }
    sections.push(buildRecommendations(data, { sectionNum: curSec++ }));
    sections.push(buildMethodologyFooter(domain, timestamp));
  }

  const css = buildCss(domain);
  const body = sections.join('\n');
  const htmlContent = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n<style>\n${css}\n</style>\n</head>\n<body>\n${body}\n</body>\n</html>\n`;

  const safeDomain = domain.replace(/[:/]/g, '_');
  const baseName = `Google-SEO-Report-${safeDomain}-${reportType}`;

  if (['html', 'both', 'all'].includes(outputFormat)) {
    const htmlPath = path.join(outputDir, `${baseName}.html`);
    fs.writeFileSync(htmlPath, htmlContent, 'utf8');
    result.files.push(htmlPath);
  }

  if (['pdf', 'both', 'all'].includes(outputFormat)) {
    const pdfPath = path.join(outputDir, `${baseName}.pdf`);
    try {
      const { chromium } = await import('playwright');
      const browser = await chromium.launch();
      const page = await browser.newPage();
      await page.setContent(htmlContent, { waitUntil: 'networkidle' });
      await page.pdf({ path: pdfPath, format: 'A4', printBackground: true, margin: { top: '22mm', bottom: '25mm', left: '18mm', right: '18mm' } });
      await browser.close();
      result.files.push(pdfPath);
      result.review = reviewPdf(pdfPath, htmlContent);
    } catch (err) {
      result.error = `PDF generation failed: ${err.message}`;
    }
  }

  if (['xlsx', 'all'].includes(outputFormat)) {
    try {
      const xlsxPath = await generateXlsx(data, domain, reportType, outputDir);
      if (xlsxPath) result.files.push(xlsxPath);
    } catch (err) {
      process.stderr.write(`Warning: Excel export failed: ${err.message}\n`);
    }
  }

  return result;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('google_report')
    .description('Google SEO Report Generator - Professional PDF/HTML reports')
    .requiredOption('--type <type>', 'Report type: cwv-audit, gsc-performance, indexation, full')
    .option('--data <path>', 'Path to JSON data file (or pipe via stdin)')
    .requiredOption('--domain <domain>', 'Domain name for the report header')
    .option('--output-dir <dir>', 'Output directory', '.')
    .option('--format <fmt>', 'pdf, html, xlsx, both, all', 'pdf')
    .option('--json', 'Output metadata as JSON');

  program.action(async (opts) => {
    let data;
    if (opts.data) {
      try { data = JSON.parse(fs.readFileSync(opts.data, 'utf8')); }
      catch (err) { process.stderr.write(`Error reading data file: ${err.message}\n`); process.exit(1); }
    } else if (!process.stdin.isTTY) {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch (err) { process.stderr.write(`Error parsing stdin JSON: ${err.message}\n`); process.exit(1); }
    } else {
      process.stderr.write('Error: Provide --data file or pipe JSON via stdin.\n');
      process.exit(1);
    }

    const result = await generateReport(opts.type, data, opts.domain, opts.outputDir, opts.format);

    if (result.error) process.stderr.write(`Error: ${result.error}\n`);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const f of result.files ?? []) console.log(`Generated: ${f}`);
    }

    process.exit(result.error ? 1 : 0);
  });

  program.parseAsync();
}
