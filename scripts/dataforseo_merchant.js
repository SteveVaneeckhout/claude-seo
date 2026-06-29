#!/usr/bin/env node
/**
 * Fetch Google Shopping and Amazon marketplace data via DataForSEO API.
 *
 * Supports product search, seller analysis, and cross-marketplace comparison.
 * Uses task/poll pattern for standard queue (60-80% cost savings vs live).
 *
 * Usage:
 *   node dataforseo_merchant.js search <keyword> [--marketplace google|amazon] [--location 2840]
 *   node dataforseo_merchant.js sellers <keyword> [--location 2840]
 *   node dataforseo_merchant.js compare <keyword> [--location 2840]
 *
 * Environment: DATAFORSEO_USERNAME, DATAFORSEO_PASSWORD
 * Output: JSON with normalized product data.
 *
 * Original concept: Matej Marjanovic (Pro Hub Challenge)
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const API_BASE = 'https://api.dataforseo.com/v3';

const ENDPOINTS = {
  google_products: '/merchant/google/products/task_post',
  google_products_get: '/merchant/google/products/task_get/advanced',
  google_sellers: '/merchant/google/sellers/task_post',
  google_sellers_get: '/merchant/google/sellers/task_get/advanced',
  amazon_products: '/merchant/amazon/products/task_post',
  amazon_products_get: '/merchant/amazon/products/task_get/advanced',
};

// Default polling configuration
const POLL_INITIAL_DELAY = 2000;  // ms
const POLL_MAX_DELAY = 60000;     // ms
const POLL_MULTIPLIER = 2.0;
const POLL_MAX_ATTEMPTS = 15;

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

function getCredentials() {
  const username = process.env.DATAFORSEO_USERNAME || '';
  const password = process.env.DATAFORSEO_PASSWORD || '';
  if (!username || !password) {
    const result = {
      error: 'missing_credentials',
      message: 'DataForSEO credentials not found. Set DATAFORSEO_USERNAME and DATAFORSEO_PASSWORD environment variables.',
    };
    process.stdout.write(JSON.stringify(result, null, 2));
    process.exit(1);
  }
  return [username, password];
}

function authHeader(username, password) {
  const token = Buffer.from(`${username}:${password}`).toString('base64');
  return {
    Authorization: `Basic ${token}`,
    'Content-Type': 'application/json',
  };
}

// ---------------------------------------------------------------------------
// API helpers
// ---------------------------------------------------------------------------

async function postTask(endpointKey, payload, headers) {
  const url = `${API_BASE}${ENDPOINTS[endpointKey]}`;
  process.stderr.write(`Posting task to ${endpointKey}...\n`);

  const resp = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    return { error: 'http_error', status_code: resp.status, message: text };
  }
  const data = await resp.json();
  if (data.status_code !== 20000) {
    return {
      error: 'api_error',
      status_code: data.status_code,
      message: data.status_message || 'Unknown API error',
    };
  }
  return data;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function pollResults(endpointKey, taskId, headers) {
  const getKey = `${endpointKey}_get`;
  const url = `${API_BASE}${ENDPOINTS[getKey]}/${taskId}`;

  let delay = POLL_INITIAL_DELAY;
  for (let attempt = 1; attempt <= POLL_MAX_ATTEMPTS; attempt++) {
    process.stderr.write(`Polling attempt ${attempt}/${POLL_MAX_ATTEMPTS} (waiting ${(delay / 1000).toFixed(1)}s)...\n`);
    await sleep(delay);

    const resp = await fetch(url, { headers });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      return { error: 'http_error', status_code: resp.status, message: text };
    }
    const data = await resp.json();

    const status = data.status_code;
    if (status === 20000) {
      const tasks = data.tasks || [];
      if (tasks.length > 0 && tasks[0].status_code === 20000) {
        return data;
      }
      const taskStatus = tasks.length > 0 ? tasks[0].status_code : null;
      if (taskStatus && taskStatus !== 40601) {
        // 40601 = "Task In Queue" -- keep polling; other errors: return
        return data;
      }
    }

    delay = Math.min(delay * POLL_MULTIPLIER, POLL_MAX_DELAY);
  }

  return {
    error: 'poll_timeout',
    message: `Task ${taskId} did not complete after ${POLL_MAX_ATTEMPTS} attempts.`,
  };
}

function extractTaskId(response) {
  const tasks = response.tasks || [];
  if (tasks.length > 0 && 'id' in tasks[0]) return tasks[0].id;
  return null;
}

function extractItems(response) {
  const items = [];
  for (const task of response.tasks || []) {
    for (const result of task.result || []) {
      if (result.items && Array.isArray(result.items)) {
        items.push(...result.items);
      }
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function normalizePrice(rawPrice) {
  if (rawPrice == null) return null;
  if (typeof rawPrice === 'number') return Math.round(rawPrice * 100) / 100;
  if (typeof rawPrice === 'string') {
    const cleaned = rawPrice.replace(/[$,\s]/g, '').trim();
    const val = parseFloat(cleaned);
    if (!isNaN(val)) return Math.round(val * 100) / 100;
  }
  return null;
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

function normalizeProduct(item, marketplace) {
  const ratingRaw = item.rating;
  let ratingVal;
  if (ratingRaw && typeof ratingRaw === 'object') {
    ratingVal = safeFloat(ratingRaw.value ?? ratingRaw.rating_value);
  } else {
    ratingVal = safeFloat(ratingRaw);
  }
  return {
    marketplace,
    title: String(item.title || ''),
    price: normalizePrice(item.price),
    currency: String(item.currency || 'USD'),
    seller: String(item.seller || item.seller_name || ''),
    rating: Math.round(ratingVal * 10) / 10,
    reviews_count: safeInt(item.reviews_count),
    url: String(item.url || ''),
    image_url: String(item.image_url || item.marketplace_url || ''),
    availability: normalizeAvailability(item.availability),
  };
}

function normalizeSeller(item) {
  return {
    seller_name: String(item.seller_name || item.title || ''),
    seller_rating: Math.round(safeFloat(item.seller_rating) * 10) / 10,
    seller_reviews_count: safeInt(item.seller_reviews_count),
    price: normalizePrice(item.price),
    delivery_info: String(item.delivery_info || ''),
    url: String(item.url || ''),
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdSearch(opts) {
  const [username, password] = getCredentials();
  const headers = authHeader(username, password);
  const { marketplace = 'google', keyword, location = 2840, language = 'en',
          depth = 100, sortBy, priceMin, priceMax } = opts;

  const endpointKey = marketplace === 'google' ? 'google_products' : 'amazon_products';
  const payload = [{ keyword, location_code: location, language_code: language, depth }];
  if (sortBy) payload[0].sort_by = sortBy;
  if (priceMin != null) payload[0].price_min = priceMin;
  if (priceMax != null) payload[0].price_max = priceMax;

  const postResp = await postTask(endpointKey, payload, headers);
  if (postResp.error) return postResp;

  const taskId = extractTaskId(postResp);
  if (!taskId) return { error: 'no_task_id', message: 'No task ID in response.' };

  const resultResp = await pollResults(endpointKey, taskId, headers);
  if (resultResp.error) return resultResp;

  const items = extractItems(resultResp);
  const normalized = items.map(item => normalizeProduct(item, marketplace));

  const prices = normalized.filter(p => p.price != null).map(p => p.price);
  const ratings = normalized.filter(p => p.rating > 0).map(p => p.rating);
  const sortedPrices = [...prices].sort((a, b) => a - b);

  return {
    status: 'success',
    marketplace,
    keyword,
    location_code: location,
    total_results: normalized.length,
    summary: {
      price_min: prices.length > 0 ? Math.min(...prices) : null,
      price_max: prices.length > 0 ? Math.max(...prices) : null,
      price_median: sortedPrices.length > 0 ? sortedPrices[Math.floor(sortedPrices.length / 2)] : null,
      avg_rating: ratings.length > 0 ? Math.round(ratings.reduce((a, b) => a + b, 0) / ratings.length * 100) / 100 : null,
      avg_reviews: normalized.length > 0
        ? Math.round(normalized.reduce((s, p) => s + p.reviews_count, 0) / normalized.length * 10) / 10
        : null,
    },
    products: normalized,
  };
}

async function cmdSellers(opts) {
  const [username, password] = getCredentials();
  const headers = authHeader(username, password);
  const { keyword, location = 2840, language = 'en' } = opts;

  const payload = [{ keyword, location_code: location, language_code: language }];

  const postResp = await postTask('google_sellers', payload, headers);
  if (postResp.error) return postResp;

  const taskId = extractTaskId(postResp);
  if (!taskId) return { error: 'no_task_id', message: 'No task ID in response.' };

  const resultResp = await pollResults('google_sellers', taskId, headers);
  if (resultResp.error) return resultResp;

  const items = extractItems(resultResp);
  const normalized = items.map(normalizeSeller);

  const sellerCounts = {};
  for (const s of normalized) {
    sellerCounts[s.seller_name] = (sellerCounts[s.seller_name] || 0) + 1;
  }
  const topSellers = Object.entries(sellerCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, listings]) => ({ name, listings }));

  return {
    status: 'success',
    keyword,
    location_code: location,
    total_sellers: normalized.length,
    top_sellers: topSellers,
    sellers: normalized,
  };
}

async function cmdCompare(opts) {
  const [username, password] = getCredentials();
  const headers = authHeader(username, password);
  const { keyword, location = 2840, language = 'en', depth = 100 } = opts;

  const results = {};

  for (const [marketplace, endpointKey] of [['google', 'google_products'], ['amazon', 'amazon_products']]) {
    process.stderr.write(`Fetching ${marketplace} data...\n`);
    const payload = [{ keyword, location_code: location, language_code: language, depth }];

    const postResp = await postTask(endpointKey, payload, headers);
    if (postResp.error) {
      results[marketplace] = { error: postResp.message || 'API error' };
      continue;
    }

    const taskId = extractTaskId(postResp);
    if (!taskId) {
      results[marketplace] = { error: 'No task ID returned' };
      continue;
    }

    const resultResp = await pollResults(endpointKey, taskId, headers);
    if (resultResp.error) {
      results[marketplace] = { error: resultResp.message || 'Poll error' };
      continue;
    }

    const items = extractItems(resultResp);
    const normalized = items.map(item => normalizeProduct(item, marketplace));
    const prices = normalized.filter(p => p.price != null).map(p => p.price);
    const ratings = normalized.filter(p => p.rating > 0).map(p => p.rating);
    const sortedPrices = [...prices].sort((a, b) => a - b);

    results[marketplace] = {
      total_results: normalized.length,
      price_min: prices.length > 0 ? Math.min(...prices) : null,
      price_max: prices.length > 0 ? Math.max(...prices) : null,
      price_median: sortedPrices.length > 0 ? sortedPrices[Math.floor(sortedPrices.length / 2)] : null,
      avg_rating: ratings.length > 0 ? Math.round(ratings.reduce((a, b) => a + b, 0) / ratings.length * 100) / 100 : null,
      avg_reviews: normalized.length > 0
        ? Math.round(normalized.reduce((s, p) => s + p.reviews_count, 0) / normalized.length * 10) / 10
        : null,
      products: normalized.slice(0, 20),
    };
  }

  return {
    status: 'success',
    keyword,
    location_code: location,
    comparison: results,
  };
}

// Export for library use
export { cmdSearch, cmdSellers, cmdCompare, normalizeProduct, normalizeSeller, normalizePrice, normalizeAvailability };

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('dataforseo_merchant')
    .description('Fetch marketplace data via DataForSEO Merchant API');

  function addCommon(cmd) {
    cmd
      .option('--location <code>', 'Location code (default: 2840 = US)', v => parseInt(v, 10), 2840)
      .option('--language <code>', 'Language code (default: en)', 'en');
  }

  const searchCmd = program
    .command('search <keyword>')
    .description('Search products on a marketplace')
    .option('--marketplace <name>', 'Marketplace to search: google|amazon', 'google')
    .option('--depth <n>', 'Number of results', v => parseInt(v, 10), 100)
    .option('--sort-by <order>', 'Sort order')
    .option('--price-min <amount>', 'Minimum price filter', v => parseFloat(v))
    .option('--price-max <amount>', 'Maximum price filter', v => parseFloat(v));
  addCommon(searchCmd);
  searchCmd.action(async (keyword, opts) => {
    try {
      const result = await cmdSearch({
        keyword,
        marketplace: opts.marketplace,
        location: opts.location,
        language: opts.language,
        depth: opts.depth,
        sortBy: opts.sortBy,
        priceMin: opts.priceMin,
        priceMax: opts.priceMax,
      });
      process.stdout.write(JSON.stringify(result, null, 2));
    } catch (err) {
      process.stdout.write(JSON.stringify({ error: err.message }, null, 2));
      process.exit(1);
    }
  });

  const sellersCmd = program
    .command('sellers <keyword>')
    .description('Search sellers on Google Shopping');
  addCommon(sellersCmd);
  sellersCmd.action(async (keyword, opts) => {
    try {
      const result = await cmdSellers({ keyword, location: opts.location, language: opts.language });
      process.stdout.write(JSON.stringify(result, null, 2));
    } catch (err) {
      process.stdout.write(JSON.stringify({ error: err.message }, null, 2));
      process.exit(1);
    }
  });

  const compareCmd = program
    .command('compare <keyword>')
    .description('Cross-marketplace comparison (Google vs Amazon)')
    .option('--depth <n>', 'Number of results', v => parseInt(v, 10), 100);
  addCommon(compareCmd);
  compareCmd.action(async (keyword, opts) => {
    try {
      const result = await cmdCompare({
        keyword,
        location: opts.location,
        language: opts.language,
        depth: opts.depth,
      });
      process.stdout.write(JSON.stringify(result, null, 2));
    } catch (err) {
      process.stdout.write(JSON.stringify({ error: err.message }, null, 2));
      process.exit(1);
    }
  });

  await program.parseAsync();
}
