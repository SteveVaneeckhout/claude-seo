#!/usr/bin/env node
/**
 * DataForSEO API cost estimation, approval, and budget tracking.
 *
 * Provides cost-aware guardrails for DataForSEO API usage:
 * - Estimate costs before API calls
 * - Threshold-based approval workflow
 * - Session and daily budget tracking
 * - Spending history and summaries
 *
 * Config: ~/.config/claude-seo/dataforseo-costs.json
 * Ledger: ~/.config/claude-seo/dataforseo-ledger.json
 *
 * Usage:
 *   node dataforseo_costs.js estimate <endpoint> [--count N]
 *   node dataforseo_costs.js check <endpoint> [--count N]
 *   node dataforseo_costs.js log <endpoint> <cost> [--note TEXT]
 *   node dataforseo_costs.js summary [--days N]
 *   node dataforseo_costs.js today
 *   node dataforseo_costs.js config [--mode always|threshold|none] [--threshold AMOUNT] [--daily-limit AMOUNT]
 *   node dataforseo_costs.js reset
 *
 * Original concept: Matej Marjanovic (Pro Hub Challenge)
 * Security fixes: config path corrected to ~/.config/claude-seo/
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';

// ----- paths -----
const CONFIG_DIR = path.join(os.homedir(), '.config', 'claude-seo');
const CONFIG_FILE = path.join(CONFIG_DIR, 'dataforseo-costs.json');
const LEDGER_FILE = path.join(CONFIG_DIR, 'dataforseo-ledger.json');

// ----- cost table (USD per call, standard queue) -----
// Source: https://dataforseo.com/pricing
// Prices are approximate; actual costs may vary by parameters.
export const COST_TABLE = {
  // SERP
  serp_organic_live_advanced: 0.002,
  serp_organic_live_regular: 0.001,
  serp_google_images_live_advanced: 0.002,
  serp_google_images_live_regular: 0.001,
  serp_youtube_organic_live_advanced: 0.002,
  serp_youtube_video_info_live_advanced: 0.002,
  serp_youtube_video_comments_live_advanced: 0.002,
  serp_youtube_video_subtitles_live_advanced: 0.002,
  // Keywords Data
  kw_data_google_ads_search_volume: 0.05,
  kw_data_google_trends_explore: 0.01,
  // DataForSEO Labs
  dataforseo_labs_google_keyword_ideas: 0.05,
  dataforseo_labs_google_keyword_suggestions: 0.05,
  dataforseo_labs_google_related_keywords: 0.05,
  dataforseo_labs_bulk_keyword_difficulty: 0.01,
  dataforseo_labs_search_intent: 0.01,
  dataforseo_labs_google_competitors_domain: 0.05,
  dataforseo_labs_google_domain_rank_overview: 0.01,
  dataforseo_labs_bulk_traffic_estimation: 0.01,
  dataforseo_labs_google_ranked_keywords: 0.05,
  dataforseo_labs_google_relevant_pages: 0.05,
  dataforseo_labs_google_domain_intersection: 0.05,
  dataforseo_labs_google_subdomains: 0.05,
  dataforseo_labs_google_top_searches: 0.05,
  // On-Page
  on_page_instant_pages: 0.01,
  on_page_content_parsing: 0.01,
  on_page_lighthouse: 0.02,
  // Backlinks
  backlinks_summary: 0.02,
  backlinks_backlinks: 0.02,
  backlinks_anchors: 0.02,
  backlinks_referring_domains: 0.02,
  backlinks_bulk_spam_score: 0.01,
  backlinks_timeseries_summary: 0.02,
  backlinks_domain_intersection: 0.05,
  // Domain Analytics
  domain_analytics_technologies_domain_technologies: 0.01,
  domain_analytics_whois_overview: 0.005,
  // Content Analysis
  content_analysis_search: 0.02,
  content_analysis_summary: 0.02,
  content_analysis_phrase_trends: 0.02,
  // Business Data
  business_data_business_listings_search: 0.05,
  // AI / GEO
  ai_optimization_chat_gpt_scraper: 0.05,
  ai_opt_llm_ment_search: 0.05,
  ai_opt_llm_ment_top_domains: 0.05,
  ai_opt_llm_ment_top_pages: 0.05,
  ai_opt_llm_ment_agg_metrics: 0.05,
  ai_opt_llm_ment_cross_agg_metrics: 0.05,
  // Merchant (e-commerce)
  merchant_google_products_search: 0.02,
  merchant_amazon_products_search: 0.02,
  merchant_google_sellers_search: 0.02,
};

// Endpoints that always require confirmation regardless of mode
const WARN_ENDPOINTS = new Set([
  'backlinks_backlinks',
  'backlinks_domain_intersection',
  'ai_optimization_chat_gpt_scraper',
  'ai_opt_llm_ment_search',
  'merchant_amazon_products_search',
]);

const DEFAULT_CONFIG = {
  mode: 'threshold',
  threshold: 0.50,
  daily_limit: 10.00,
  warn_endpoints: [...WARN_ENDPOINTS],
};

// ----- file locking helper -----
async function withLock(filePath, fn) {
  // Ensure the file exists before locking (lockfile requires existing file)
  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ entries: [] }, null, 2));
  }
  let release;
  try {
    release = await lockfile.lock(filePath, { retries: { retries: 3, minTimeout: 100 } });
    return await fn();
  } finally {
    if (release) await release();
  }
}

// ----- config helpers -----
export function loadConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      // Merge defaults for missing keys
      for (const [k, v] of Object.entries(DEFAULT_CONFIG)) {
        if (!(k in cfg)) cfg[k] = v;
      }
      return cfg;
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }
  return { ...DEFAULT_CONFIG };
}

export function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// ----- ledger helpers -----
export async function loadLedger() {
  if (!fs.existsSync(LEDGER_FILE)) {
    return { entries: [] };
  }
  return withLock(LEDGER_FILE, () => {
    try {
      return JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
    } catch {
      return { entries: [] };
    }
  });
}

export async function saveLedger(ledger) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  await withLock(LEDGER_FILE, () => {
    fs.writeFileSync(LEDGER_FILE, JSON.stringify(ledger, null, 2));
  });
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function todaySpend(ledger) {
  const today = todayStr();
  return ledger.entries
    .filter(e => e.timestamp.startsWith(today))
    .reduce((sum, e) => sum + e.cost, 0);
}

// ----- commands -----
export function cmdEstimate({ endpoint, count = 1 }) {
  const unitCost = COST_TABLE[endpoint];
  if (unitCost == null) {
    const suggestions = Object.keys(COST_TABLE).filter(k => k.includes(endpoint));
    const result = suggestions.length > 0
      ? { status: 'unknown_endpoint', endpoint, suggestions,
          message: `Unknown endpoint '${endpoint}'. Did you mean: ${suggestions.join(', ')}?` }
      : { status: 'unknown_endpoint', endpoint,
          message: `Unknown endpoint '${endpoint}'. Cost not in database.` };
    return result;
  }
  const total = unitCost * count;
  return {
    status: 'estimated',
    endpoint,
    unit_cost_usd: unitCost,
    count,
    total_cost_usd: Math.round(total * 10000) / 10000,
  };
}

export async function cmdCheck({ endpoint, count = 1 }) {
  const cfg = loadConfig();
  const ledger = await loadLedger();
  const unitCost = COST_TABLE[endpoint];
  if (unitCost == null) {
    return {
      status: 'needs_approval',
      endpoint,
      approval_reason: 'unknown_endpoint',
      message: `Unknown endpoint '${endpoint}' — cost not in database. Requires explicit approval.`,
      estimated_cost_usd: 0.05,
    };
  }
  const total = unitCost * count;
  const todayTotal = todaySpend(ledger);
  const dailyLimit = cfg.daily_limit ?? 10.00;
  const mode = cfg.mode ?? 'threshold';
  const threshold = cfg.threshold ?? 0.50;

  if (todayTotal + total > dailyLimit) {
    return {
      status: 'blocked',
      reason: 'daily_limit_exceeded',
      today_spend_usd: Math.round(todayTotal * 10000) / 10000,
      this_call_usd: Math.round(total * 10000) / 10000,
      daily_limit_usd: dailyLimit,
      message: `Daily limit $${dailyLimit.toFixed(2)} would be exceeded. Today's spend: $${todayTotal.toFixed(2)}, this call: $${total.toFixed(2)}.`,
    };
  }

  const warnSet = new Set(cfg.warn_endpoints ?? [...WARN_ENDPOINTS]);
  let needsApproval = false;
  let approvalReason = null;

  if (warnSet.has(endpoint)) {
    needsApproval = true;
    approvalReason = 'warn_endpoint';
  } else if (mode === 'always') {
    needsApproval = true;
    approvalReason = 'mode_always';
  } else if (mode === 'threshold' && total >= threshold) {
    needsApproval = true;
    approvalReason = 'above_threshold';
  }

  const result = {
    status: needsApproval ? 'needs_approval' : 'approved',
    endpoint,
    unit_cost_usd: unitCost,
    count,
    total_cost_usd: Math.round(total * 10000) / 10000,
    today_spend_usd: Math.round(todayTotal * 10000) / 10000,
    daily_remaining_usd: Math.round((dailyLimit - todayTotal) * 10000) / 10000,
  };
  if (needsApproval) {
    result.approval_reason = approvalReason;
    result.message = (
      `This call costs ~$${total.toFixed(2)}. ` +
      `Today's spend: $${todayTotal.toFixed(2)}/$${dailyLimit.toFixed(2)}. ` +
      `Reason: ${approvalReason}. Proceed?`
    );
  }
  return result;
}

export async function cmdLog({ endpoint, cost, note }) {
  const ledger = await loadLedger();
  const entry = {
    timestamp: new Date().toISOString(),
    endpoint,
    cost,
  };
  if (note) entry.note = note;
  ledger.entries.push(entry);
  await saveLedger(ledger);
  return {
    status: 'logged',
    entry,
    today_total_usd: Math.round(todaySpend(ledger) * 10000) / 10000,
  };
}

export async function cmdSummary({ days = 7 } = {}) {
  const ledger = await loadLedger();
  const cutoff = new Date(Date.now() - days * 86400 * 1000).toISOString();
  const recent = ledger.entries.filter(e => e.timestamp >= cutoff);

  // Group by day
  const byDay = {};
  for (const e of recent) {
    const day = e.timestamp.slice(0, 10);
    if (!byDay[day]) byDay[day] = [];
    byDay[day].push(e);
  }

  const dailyTotals = {};
  for (const day of Object.keys(byDay).sort()) {
    const entries = byDay[day];
    dailyTotals[day] = {
      total_usd: Math.round(entries.reduce((s, e) => s + e.cost, 0) * 10000) / 10000,
      calls: entries.length,
    };
  }

  return {
    status: 'summary',
    period_days: days,
    daily_totals: dailyTotals,
    grand_total_usd: Math.round(recent.reduce((s, e) => s + e.cost, 0) * 10000) / 10000,
    total_calls: recent.length,
  };
}

export async function cmdToday() {
  const ledger = await loadLedger();
  const cfg = loadConfig();
  const today = todayStr();
  const todayEntries = ledger.entries.filter(e => e.timestamp.startsWith(today));

  const byEndpoint = {};
  for (const e of todayEntries) {
    if (!byEndpoint[e.endpoint]) byEndpoint[e.endpoint] = { cost: 0, calls: 0 };
    byEndpoint[e.endpoint].cost += e.cost;
    byEndpoint[e.endpoint].calls += 1;
  }

  const total = todayEntries.reduce((s, e) => s + e.cost, 0);
  const dailyLimit = cfg.daily_limit ?? 10.00;

  return {
    status: 'today',
    date: today,
    total_usd: Math.round(total * 10000) / 10000,
    daily_limit_usd: dailyLimit,
    remaining_usd: Math.round((dailyLimit - total) * 10000) / 10000,
    calls: todayEntries.length,
    by_endpoint: Object.fromEntries(
      Object.entries(byEndpoint).map(([k, v]) => [
        k, { cost_usd: Math.round(v.cost * 10000) / 10000, calls: v.calls }
      ])
    ),
  };
}

export function cmdConfig({ mode, threshold, dailyLimit } = {}) {
  const cfg = loadConfig();
  let changed = false;

  if (mode !== undefined) {
    if (!['always', 'threshold', 'none'].includes(mode)) {
      return { status: 'error', message: 'Mode must be: always, threshold, or none' };
    }
    cfg.mode = mode;
    changed = true;
  }
  if (threshold !== undefined) {
    cfg.threshold = threshold;
    changed = true;
  }
  if (dailyLimit !== undefined) {
    cfg.daily_limit = dailyLimit;
    changed = true;
  }

  if (changed) saveConfig(cfg);
  return { status: changed ? 'updated' : 'current', config: cfg };
}

export async function cmdReset({ confirm = false } = {}) {
  if (!confirm) {
    return {
      status: 'blocked',
      message: 'Reset requires --confirm flag. This clears today\'s cost entries.',
    };
  }

  const ledger = await loadLedger();
  const today = todayStr();
  const todayEntries = ledger.entries.filter(e => e.timestamp.startsWith(today));
  const removedTotal = todayEntries.reduce((s, e) => s + e.cost, 0);
  const removedCount = todayEntries.length;

  ledger.entries = ledger.entries.filter(e => !e.timestamp.startsWith(today));
  ledger.entries.push({
    timestamp: new Date().toISOString(),
    endpoint: '_audit_reset',
    cost: 0,
    note: `Reset cleared ${removedCount} entries totaling $${removedTotal.toFixed(4)}`,
  });

  await saveLedger(ledger);
  return {
    status: 'reset',
    date: today,
    entries_removed: removedCount,
    amount_cleared_usd: Math.round(removedTotal * 10000) / 10000,
  };
}

// ----- CLI -----
if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('dataforseo_costs')
    .description('DataForSEO API cost estimation and budget tracking');

  program
    .command('estimate <endpoint>')
    .description('Estimate cost for an API call')
    .option('--count <n>', 'Number of calls', v => parseInt(v, 10), 1)
    .action(async (endpoint, opts) => {
      const result = cmdEstimate({ endpoint, count: opts.count });
      process.stdout.write(JSON.stringify(result, null, 2));
    });

  program
    .command('check <endpoint>')
    .description('Check if call should proceed')
    .option('--count <n>', 'Number of calls', v => parseInt(v, 10), 1)
    .action(async (endpoint, opts) => {
      const result = await cmdCheck({ endpoint, count: opts.count });
      process.stdout.write(JSON.stringify(result, null, 2));
    });

  program
    .command('log <endpoint> <cost>')
    .description('Log a completed API call cost')
    .option('--note <text>', 'Optional note')
    .action(async (endpoint, costStr, opts) => {
      const cost = parseFloat(costStr);
      const result = await cmdLog({ endpoint, cost, note: opts.note });
      process.stdout.write(JSON.stringify(result, null, 2));
    });

  program
    .command('summary')
    .description('Show spending summary')
    .option('--days <n>', 'Number of days', v => parseInt(v, 10), 7)
    .action(async (opts) => {
      const result = await cmdSummary({ days: opts.days });
      process.stdout.write(JSON.stringify(result, null, 2));
    });

  program
    .command('today')
    .description("Show today's spending")
    .action(async () => {
      const result = await cmdToday();
      process.stdout.write(JSON.stringify(result, null, 2));
    });

  program
    .command('config')
    .description('View or update configuration')
    .option('--mode <mode>', 'Approval mode: always|threshold|none')
    .option('--threshold <amount>', 'Cost threshold in USD', v => parseFloat(v))
    .option('--daily-limit <amount>', 'Daily spend limit in USD', v => parseFloat(v))
    .action((opts) => {
      const result = cmdConfig({
        mode: opts.mode,
        threshold: opts.threshold,
        dailyLimit: opts.dailyLimit,
      });
      if (result.status === 'error') {
        process.stderr.write(result.message + '\n');
        process.exit(1);
      }
      process.stdout.write(JSON.stringify(result, null, 2));
    });

  program
    .command('reset')
    .description("Reset today's ledger entries")
    .option('--confirm', 'Confirm reset (required)')
    .action(async (opts) => {
      const result = await cmdReset({ confirm: opts.confirm });
      process.stdout.write(JSON.stringify(result, null, 2));
    });

  await program.parseAsync();
}
