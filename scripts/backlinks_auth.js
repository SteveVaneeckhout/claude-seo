#!/usr/bin/env node
/**
 * Backlink API credential management for Claude SEO.
 *
 * Loads and validates credentials for Moz Link Explorer API,
 * Bing Webmaster Tools API, and Common Crawl web graphs.
 *
 * Usage:
 *   node backlinks_auth.js --check                  # Check all credentials
 *   node backlinks_auth.js --check moz              # Check specific service
 *   node backlinks_auth.js --check --json            # JSON output
 *   node backlinks_auth.js --setup                   # Show setup instructions
 *   node backlinks_auth.js --tier                    # Show detected credential tier
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateUrl } from './url_safety.js';

export { validateUrl };

const SCRIPTS_DIR = import.meta.dirname;
const CONFIG_PATH = path.join(os.homedir(), '.config/claude-seo/backlinks-api.json');
const CACHE_DIR = path.join(os.homedir(), '.cache/claude-seo/commoncrawl');

const SERVICE_AUTH = {
  moz: 'api_key',
  bing: 'api_key',
  commoncrawl: 'none',
  verify: 'none',
};

const SERVICE_NAMES = {
  moz: 'Moz Link Explorer API',
  bing: 'Bing Webmaster Tools API',
  commoncrawl: 'Common Crawl Web Graph',
  verify: 'Backlink Verification Crawler',
};

export function loadConfig() {
  const config = {
    moz_api_key: null,
    bing_api_key: null,
    bing_verified_sites: [],
    commoncrawl_cache_dir: CACHE_DIR,
  };

  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const fileConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      for (const [k, v] of Object.entries(fileConfig)) {
        if (v !== null && v !== '') config[k] = v;
      }
    } catch (e) {
      process.stderr.write(`Warning: Could not read config file: ${e.message}\n`);
    }
  }

  config.moz_api_key ??= process.env.MOZ_API_KEY ?? null;
  config.bing_api_key ??= process.env.BING_WEBMASTER_API_KEY ?? null;
  config.commoncrawl_cache_dir = path.resolve(config.commoncrawl_cache_dir ?? CACHE_DIR);

  return config;
}

export function checkCredentials(service) {
  const result = {
    available: false,
    method: SERVICE_AUTH[service] ?? 'unknown',
    service: SERVICE_NAMES[service] ?? service,
    error: null,
  };

  const config = loadConfig();

  if (service === 'moz') {
    const apiKey = config.moz_api_key;
    if (apiKey) {
      result.available = true;
      result.method = 'api_key_configured';
      result.verified = false;
      result.note = 'Moz credentials are configured but not live-verified by --check. ' +
        'Run `node scripts/moz_api.js metrics example.com --json` to test quota and permissions.';
    } else {
      result.error = `No Moz API key found. Set MOZ_API_KEY or add 'moz_api_key' to ${CONFIG_PATH}\n` +
        '         Sign up free at https://moz.com/products/api';
    }
  } else if (service === 'bing') {
    const apiKey = config.bing_api_key;
    if (apiKey) {
      result.available = true;
      result.method = 'api_key_configured';
      result.verified = false;
      const sites = config.bing_verified_sites ?? [];
      if (sites.length) {
        result.verified_sites = sites;
        result.note = 'Bing credentials and site list are configured but not live-verified.';
      } else {
        result.note = 'Bing API key configured. Add bing_verified_sites to config for site-specific queries.';
      }
    } else {
      result.error = `No Bing Webmaster API key found. Set BING_WEBMASTER_API_KEY or add 'bing_api_key' to ${CONFIG_PATH}\n` +
        '         Get free key at https://www.bing.com/webmasters';
    }
  } else if (service === 'commoncrawl') {
    result.available = true;
    result.method = 'none (public data)';
    const cacheDir = config.commoncrawl_cache_dir ?? CACHE_DIR;
    result.cache_dir = cacheDir;
    if (fs.existsSync(cacheDir)) {
      result.cached_domains = fs.readdirSync(cacheDir).filter(f => f.endsWith('.json')).length;
    } else {
      result.cached_domains = 0;
    }
  } else if (service === 'verify') {
    result.available = true;
    result.method = 'none (local crawler)';
    const fetchScript = path.join(SCRIPTS_DIR, 'fetch_page.js');
    const parseScript = path.join(SCRIPTS_DIR, 'parse_html.js');
    if (!fs.existsSync(fetchScript)) {
      result.available = false;
      result.error = `Required script not found: ${fetchScript}`;
    } else if (!fs.existsSync(parseScript)) {
      result.available = false;
      result.error = `Required script not found: ${parseScript}`;
    }
  } else {
    result.error = `Unknown service: ${service}`;
  }

  return result;
}

export function detectTier() {
  const config = loadConfig();
  const hasMoz = Boolean(config.moz_api_key);
  const hasBing = Boolean(config.bing_api_key);

  if (hasMoz && hasBing) {
    return {
      tier: 2,
      description: 'Full Free (Moz + Bing + Common Crawl + Verify)',
      capabilities: [
        'Moz DA/PA/Spam Score (any domain)',
        'Moz referring domains and anchors',
        'Bing inbound links (verified sites)',
        'Bing competitor comparison',
        'Common Crawl domain-level graph',
        'Backlink verification crawler',
      ],
      missing: 'Add DataForSEO extension for premium backlink data (paid)',
    };
  } else if (hasMoz) {
    return {
      tier: 1,
      description: 'Moz Only (Moz + Common Crawl + Verify)',
      capabilities: [
        'Moz DA/PA/Spam Score (any domain)',
        'Moz referring domains and anchors',
        'Common Crawl domain-level graph',
        'Backlink verification crawler',
      ],
      missing: 'Add Bing Webmaster API key for competitor comparison. Free at https://www.bing.com/webmasters',
    };
  } else {
    return {
      tier: 0,
      description: 'Basic (Common Crawl + Verify only)',
      capabilities: [
        'Common Crawl domain-level graph (PageRank, in-degree)',
        'Backlink verification crawler',
      ],
      missing: 'Add Moz API key for DA/PA and spam scoring. Free at https://moz.com/products/api',
    };
  }
}

export function getMozApiKey() { return loadConfig().moz_api_key ?? null; }
export function getBingApiKey() { return loadConfig().bing_api_key ?? null; }
export function getBingVerifiedSites() { return loadConfig().bing_verified_sites ?? []; }

export function getCacheDir() {
  const config = loadConfig();
  const cacheDir = config.commoncrawl_cache_dir ?? CACHE_DIR;
  fs.mkdirSync(cacheDir, { recursive: true });
  return cacheDir;
}

function printSetupInstructions() {
  console.log(`
Backlink API Setup Instructions
================================

Free backlink data sources for Claude SEO. No payment required.

TIER 0: ALWAYS AVAILABLE (no setup needed)
  Common Crawl Web Graph: Public domain-level link data with PageRank.
  Backlink Verification:  Crawls pages to verify if backlinks still exist.

TIER 1: MOZ API (free signup, 2,500 rows/month)
  1. Go to https://moz.com/products/api
  2. Get free access
  3. Copy your API credentials

  Configure:
    export MOZ_API_KEY="mozscape-xxxxxxxx"
  Or save to ${CONFIG_PATH}:
    { "moz_api_key": "mozscape-xxxxxxxx" }

TIER 2: + BING WEBMASTER TOOLS API (free, verified sites)
  1. Go to https://www.bing.com/webmasters
  2. Add and verify your site(s)
  3. Settings > API access > API key

  Add to ${CONFIG_PATH}:
    {
      "moz_api_key": "mozscape-xxxxxxxx",
      "bing_api_key": "your-bing-api-key",
      "bing_verified_sites": ["example.com"]
    }

PREMIUM: DATAFORSEO EXTENSION (paid)
  ./extensions/dataforseo/install.sh

VERIFY CONFIGURATION:
  node scripts/backlinks_auth.js --check
  node scripts/backlinks_auth.js --tier
`);
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('backlinks_auth')
    .description('Backlink API credential management for Claude SEO')
    .option('--check [service]', 'Check credentials (optionally specify: moz, bing, commoncrawl, verify)')
    .option('--setup', 'Show setup instructions')
    .option('--tier', 'Show detected credential tier')
    .option('--json', 'Output as JSON');

  program.action((opts) => {
    if (opts.setup) { printSetupInstructions(); return; }

    if (opts.tier) {
      const tierInfo = detectTier();
      if (opts.json) {
        console.log(JSON.stringify(tierInfo, null, 2));
      } else {
        console.log(`Backlink Tier: ${tierInfo.tier} -- ${tierInfo.description}`);
        if (tierInfo.capabilities?.length) console.log(`Capabilities: ${tierInfo.capabilities.join(', ')}`);
        if (tierInfo.missing) console.log(`Next tier: ${tierInfo.missing}`);
      }
      return;
    }

    if (opts.check !== undefined) {
      const services = opts.check === true || opts.check === 'all'
        ? Object.keys(SERVICE_AUTH)
        : [opts.check];

      const results = {};
      for (const svc of services) {
        results[svc] = SERVICE_AUTH[svc] !== undefined
          ? checkCredentials(svc)
          : { available: false, error: `Unknown service: ${svc}` };
      }

      if (opts.json) {
        const tierInfo = detectTier();
        console.log(JSON.stringify({ status: 'success', tier: tierInfo, services: results }, null, 2));
      } else {
        const tierInfo = detectTier();
        console.log(`Backlink Tier: ${tierInfo.tier} -- ${tierInfo.description}\n`);
        for (const [svc, result] of Object.entries(results)) {
          const status = result.available ? 'OK' : 'MISSING';
          console.log(`  [${status}] ${result.service ?? svc}`);
          if (result.error) console.log(`         ${result.error}`);
          if (result.verified_sites) console.log(`         Verified sites: ${result.verified_sites.join(', ')}`);
          if (result.note) console.log(`         Note: ${result.note}`);
          if (result.cached_domains != null) console.log(`         Cached domains: ${result.cached_domains}`);
        }
        if (tierInfo.missing) console.log(`\nTip: ${tierInfo.missing}`);
      }
      return;
    }

    const tierInfo = detectTier();
    if (opts.json) {
      console.log(JSON.stringify({ status: 'success', tier: tierInfo }, null, 2));
    } else {
      console.log(`Backlink Tier: ${tierInfo.tier} -- ${tierInfo.description}`);
      if (tierInfo.missing) console.log('Run --setup for configuration instructions.');
    }
  });

  program.parse();
}
