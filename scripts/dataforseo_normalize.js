#!/usr/bin/env node
/**
 * Normalize DataForSEO API responses for consistent consumption by claude-seo skills.
 *
 * Provides generic helpers (extractItems, truncateForContext, formatMarkdownTable) and
 * per-module normalizers (merchant, social, reviews, etc.).
 *
 * Usage:
 *   node dataforseo_normalize.js <input.json> [--module merchant|social|reviews]
 *
 * Can also be imported as a library:
 *   import { extractItems, normalizeMerchant, truncateForContext } from './dataforseo_normalize.js';
 *
 * Original concept: Matej Marjanovic (Pro Hub Challenge)
 */

import fs from 'node:fs';

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------

/**
 * Extract data items from a DataForSEO response envelope.
 *
 * DataForSEO responses follow a consistent structure:
 *   { "tasks": [ { "result": [ { "items": [...] } ] } ] }
 *
 * This function walks the envelope and collects all items into a flat list.
 */
export function extractItems(response) {
  const items = [];
  for (const task of response.tasks || []) {
    if (task.status_code !== 20000) continue;
    for (const result of task.result || []) {
      if (result.items && Array.isArray(result.items)) {
        items.push(...result.items);
      }
    }
  }
  return items;
}

/**
 * Truncate a list of result items to fit within an LLM context budget.
 *
 * Uses a simple character-based estimation (avg ~3.5 chars/token for JSON).
 * Items are kept in order; the list is sliced when the budget is exceeded.
 */
export function truncateForContext(data, maxTokens = 4000, charsPerToken = 3.5) {
  const maxChars = Math.floor(maxTokens * charsPerToken);
  let totalChars = 0;
  const truncated = [];

  for (const item of data) {
    const itemStr = JSON.stringify(item);
    if (totalChars + itemStr.length > maxChars) break;
    truncated.push(item);
    totalChars += itemStr.length;
  }

  return truncated;
}

/**
 * Format a list of dicts as a Markdown table.
 */
export function formatMarkdownTable(items, columns, headers = null, maxRows = 50) {
  if (!items || items.length === 0) return '_No data available._';

  const displayHeaders = headers || columns.map(c =>
    c.replace(/_/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase())
  );

  const lines = [
    '| ' + displayHeaders.join(' | ') + ' |',
    '| ' + columns.map(() => '---').join(' | ') + ' |',
  ];

  for (const item of items.slice(0, maxRows)) {
    const rowValues = columns.map(col => {
      const val = item[col];
      if (val == null) return '--';
      if (typeof val === 'number') {
        if (Number.isInteger(val)) return String(val);
        return val.toFixed(2);
      }
      return String(val);
    });
    lines.push('| ' + rowValues.join(' | ') + ' |');
  }

  if (items.length > maxRows) {
    lines.push(`\n_...and ${items.length - maxRows} more rows (truncated)._`);
  }

  return lines.join('\n');
}

/**
 * Compute basic descriptive statistics for a list of numeric values.
 */
export function computeStatistics(values) {
  if (!values || values.length === 0) {
    return { min: null, max: null, mean: null, median: null, p25: null, p75: null, std_dev: null, count: 0 };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((a, b) => a + b, 0) / n;

  function percentile(data, p) {
    const idx = (p / 100) * (data.length - 1);
    const lower = Math.floor(idx);
    const upper = Math.ceil(idx);
    if (lower === upper) return data[lower];
    const frac = idx - lower;
    return data[lower] * (1 - frac) + data[upper] * frac;
  }

  const variance = sorted.reduce((s, x) => s + (x - mean) ** 2, 0) / n;
  const stdDev = Math.sqrt(variance);

  return {
    min: Math.round(sorted[0] * 100) / 100,
    max: Math.round(sorted[n - 1] * 100) / 100,
    mean: Math.round(mean * 100) / 100,
    median: Math.round(percentile(sorted, 50) * 100) / 100,
    p25: Math.round(percentile(sorted, 25) * 100) / 100,
    p75: Math.round(percentile(sorted, 75) * 100) / 100,
    std_dev: Math.round(stdDev * 100) / 100,
    count: n,
  };
}

// ---------------------------------------------------------------------------
// Merchant normalizer
// ---------------------------------------------------------------------------

function normalizePrice(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number') return Math.round(raw * 100) / 100;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[$,\s]/g, '').trim();
    const val = parseFloat(cleaned);
    if (!isNaN(val)) return Math.round(val * 100) / 100;
  }
  return null;
}

function normalizeCurrency(raw) {
  if (!raw) return 'USD';
  const text = String(raw).toUpperCase().trim();
  const symbolMap = { '$': 'USD', 'EUR': 'EUR', 'GBP': 'GBP', 'JPY': 'JPY' };
  return symbolMap[text] || (text.length >= 3 ? text.slice(0, 3) : 'USD');
}

function normalizeAvailability(raw) {
  if (!raw) return 'unknown';
  const text = String(raw).toLowerCase().trim();
  if (text.includes('in_stock') || text.includes('in stock')) return 'in_stock';
  if (text.includes('out_of_stock') || text.includes('out of stock')) return 'out_of_stock';
  if (text.includes('preorder') || text.includes('pre-order') || text.includes('pre_order')) return 'preorder';
  return 'unknown';
}

function safeFloat(val, def = 0) {
  if (val == null) return def;
  const n = parseFloat(val);
  return isNaN(n) ? def : n;
}

function safeInt(val, def = 0) {
  if (val == null) return def;
  const n = parseInt(val, 10);
  return isNaN(n) ? def : n;
}

/**
 * Normalize Google Shopping and Amazon product data.
 *
 * Handles variations in DataForSEO response format:
 * - Price as string or number
 * - Rating as nested dict or flat float
 * - Availability as various string formats
 */
export function normalizeMerchant(items) {
  if (!items || items.length === 0) return [];
  return items.map(item => {
    const ratingRaw = item.rating;
    let ratingVal;
    if (ratingRaw && typeof ratingRaw === 'object') {
      ratingVal = safeFloat(ratingRaw.value ?? ratingRaw.rating_value);
    } else {
      ratingVal = safeFloat(ratingRaw);
    }

    const product = {
      title: String(item.title || ''),
      price: normalizePrice(item.price),
      currency: normalizeCurrency(item.currency),
      seller: String(item.seller || item.seller_name || ''),
      rating: Math.round(ratingVal * 10) / 10,
      reviews_count: safeInt(item.reviews_count),
      url: String(item.url || ''),
      image_url: String(item.image_url || item.marketplace_url || ''),
      availability: normalizeAvailability(item.availability),
    };

    // Amazon-specific fields
    if ('asin' in item) product.asin = item.asin;
    if ('is_prime' in item) product.is_prime = Boolean(item.is_prime);
    if ('is_best_seller' in item) product.is_best_seller = Boolean(item.is_best_seller);

    // Google-specific fields
    if ('product_id' in item) product.product_id = item.product_id;
    if ('delivery_info' in item) product.delivery_info = String(item.delivery_info);

    return product;
  });
}

/**
 * Normalize social signal data from DataForSEO.
 *
 * Placeholder for future seo-social skill integration.
 */
export function normalizeSocial(items) {
  if (!items || items.length === 0) return [];
  return items.map(item => ({
    url: String(item.url || ''),
    title: String(item.title || ''),
    platform: String(item.platform || item.source || 'unknown'),
    engagement_count: safeInt(item.engagement_count ?? item.social_count),
    likes: safeInt(item.likes),
    shares: safeInt(item.shares),
    comments: safeInt(item.comments),
    date: String(item.date || item.datetime || ''),
    sentiment: String(item.sentiment || 'neutral'),
  }));
}

/**
 * Normalize review data from DataForSEO.
 *
 * Handles business listing reviews, product reviews, and Google Maps reviews.
 */
export function normalizeReviews(items) {
  if (!items || items.length === 0) return [];
  return items.map(item => ({
    author: String(item.author || item.profile_name || 'Anonymous'),
    rating: Math.round(safeFloat(item.rating) * 10) / 10,
    text: String(item.text || item.review_text || ''),
    date: String(item.date || item.time_ago || ''),
    source: String(item.source || ''),
    verified: Boolean(item.is_verified),
    helpful_count: safeInt(item.helpful_count ?? item.likes),
  }));
}

function defaultColumns(module) {
  const defaults = {
    merchant: ['title', 'price', 'currency', 'seller', 'rating', 'reviews_count', 'availability'],
    social: ['platform', 'title', 'engagement_count', 'likes', 'shares', 'date'],
    reviews: ['author', 'rating', 'text', 'date', 'source', 'verified'],
  };
  return defaults[module] || ['title'];
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('dataforseo_normalize')
    .description('Normalize DataForSEO API responses for claude-seo skills')
    .argument('<input>', 'Input JSON file (use - for stdin)')
    .option('--module <name>', 'Normalizer module: merchant|social|reviews', 'merchant')
    .option('--max-tokens <n>', 'Truncate output to token budget (0=no truncation)', v => parseInt(v, 10), 0)
    .option('--table', 'Output as Markdown table instead of JSON')
    .option('--columns <cols>', 'Comma-separated column names for table output')
    .option('--stats', 'Include price/rating statistics in output')
    .action(async (input, opts) => {
      let rawText;
      if (input === '-') {
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        rawText = Buffer.concat(chunks).toString('utf8');
      } else {
        rawText = fs.readFileSync(input, 'utf8');
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch (err) {
        process.stderr.write(`Invalid JSON: ${err.message}\n`);
        process.exit(1);
      }

      // Extract items from response envelope
      let items = 'tasks' in data ? extractItems(data) : data;
      if (!Array.isArray(items)) items = [items];

      const normalizers = {
        merchant: normalizeMerchant,
        social: normalizeSocial,
        reviews: normalizeReviews,
      };
      let normalized = normalizers[opts.module](items);

      // Truncate if requested
      if (opts.maxTokens > 0) {
        normalized = truncateForContext(normalized, opts.maxTokens);
      }

      if (opts.table) {
        const columns = opts.columns
          ? opts.columns.split(',')
          : defaultColumns(opts.module);
        process.stdout.write(formatMarkdownTable(normalized, columns) + '\n');
      } else {
        const output = {
          module: opts.module,
          total_items: normalized.length,
          items: normalized,
        };

        if (opts.stats && opts.module === 'merchant') {
          const prices = normalized.filter(p => p.price != null).map(p => p.price);
          const ratings = normalized.filter(p => (p.rating || 0) > 0).map(p => p.rating);
          output.price_stats = computeStatistics(prices);
          output.rating_stats = computeStatistics(ratings);
        }

        process.stdout.write(JSON.stringify(output, null, 2) + '\n');
      }
    });

  await program.parseAsync();
}
