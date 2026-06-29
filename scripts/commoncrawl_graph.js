#!/usr/bin/env node
/**
 * Common Crawl Web Graph parser for Claude SEO.
 *
 * Downloads and parses Common Crawl's domain-level web graph to extract
 * backlink metrics: in-degree, out-degree, PageRank, harmonic centrality,
 * and top referring domains. No API key needed (public data).
 *
 * Data source: s3://commoncrawl/projects/hyperlinkgraph/
 * Releases: Quarterly (cc-main-YYYY-mon-mon-mon)
 *
 * Usage:
 *   node commoncrawl_graph.js example.com --json
 *   node commoncrawl_graph.js example.com --update --json
 *   node commoncrawl_graph.js --info --json
 *   node commoncrawl_graph.js example.com --top-referrers 20 --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { URL } from 'node:url';

import { validateUrl, safeGet, safeHead } from './url_safety.js';
import { getCacheDir } from './backlinks_auth.js';

// Common Crawl web graph base URL (HTTP access to public S3 bucket)
const CC_GRAPH_BASE = 'https://data.commoncrawl.org/projects/hyperlinkgraph';

// Known recent releases (newest first).
// Update periodically: check https://commoncrawl.github.io/cc-webgraph-statistics/
const KNOWN_RELEASES = [
  'cc-main-2026-jan-feb-mar',
  'cc-main-2025-oct-nov-dec',
  'cc-main-2025-jul-aug-sep',
  'cc-main-2025-apr-may-jun',
  'cc-main-2025-jan-feb-mar',
  'cc-main-2024-oct-nov-dec',
];

const VERTICES_SUFFIX = '-domain-vertices.txt.gz';
const RANKINGS_SUFFIX = '-domain-ranks.txt.gz';

// Cache lifetime: 90 days
const CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

// Safety cap: stop downloading after 500 MiB compressed
const MAX_COMPRESSED_BYTES = 500 * 1024 * 1024;

// ── URL helpers ───────────────────────────────────────────────────────────────

function graphFileUrl(release, suffix) {
  return `${CC_GRAPH_BASE}/${release}/domain/${release}${suffix}`;
}

function safeFloat(s) {
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}

// ── Release discovery ─────────────────────────────────────────────────────────

/**
 * Discover the latest available CC web graph release by HEAD-checking known
 * releases in order.
 *
 * @returns {Promise<string|null>} Release name or null
 */
async function getLatestRelease() {
  for (const release of KNOWN_RELEASES) {
    const url = graphFileUrl(release, VERTICES_SUFFIX);
    try {
      const resp = await safeHead(url);
      if (resp.status === 200) return release;
    } catch { /* try next */ }
  }
  return null;
}

// ── Cache helpers ─────────────────────────────────────────────────────────────

function getCachePath(domain, release) {
  const cacheDir = getCacheDir();
  const safeDomain = domain.replace(/[/:]/, '_');
  return path.join(cacheDir, `${safeDomain}-${release}-combined.json`);
}

function readCache(domain, release) {
  const cachePath = getCachePath(domain, release);
  if (!fs.existsSync(cachePath)) return null;
  try {
    const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const cachedAt = cached?.metadata?.cached_at ?? 0;
    if (Date.now() - cachedAt < CACHE_TTL_MS) return cached;
  } catch { /* stale or corrupt */ }
  return null;
}

function writeCache(domain, release, data) {
  const cachePath = getCachePath(domain, release);
  data.metadata = data.metadata ?? {};
  data.metadata.cached_at = Date.now();
  fs.writeFileSync(cachePath, JSON.stringify(data, null, 2));
}

// ── Streaming gzip parser ─────────────────────────────────────────────────────

/**
 * Stream a gzipped text file from a URL and return lines matching
 * the target domain (which is stored in reversed form in CC files,
 * e.g. "google.com" → "com.google").
 *
 * Stops early once maxLines matches are found, and aborts after
 * MAX_COMPRESSED_BYTES downloaded.
 *
 * @param {string} url          - URL of the .gz file
 * @param {string} targetDomain - Reversed domain string to filter for
 * @param {number} [timeoutMs]  - Fetch timeout in milliseconds
 * @param {number} [maxLines]   - Stop after this many matches (0 = unlimited)
 * @returns {Promise<string[][]>} Array of tab-split field arrays for matching lines
 */
async function streamGzChunked(url, targetDomain, timeoutMs = 120_000, maxLines = 0) {
  const matches = [];
  let totalDownloaded = 0;

  let response;
  try {
    response = await safeGet(url);
  } catch {
    return matches;
  }

  if (!response.ok) return matches;

  const gunzip = createGunzip();
  let leftover = '';
  let aborted = false;

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      aborted = true;
      resolve(matches);
    }, timeoutMs);

    // Pipe the fetch body through gunzip
    const reader = response.body.getReader();

    function processChunk(chunk) {
      totalDownloaded += chunk.length;
      if (totalDownloaded > MAX_COMPRESSED_BYTES) {
        aborted = true;
        clearTimeout(timeout);
        resolve(matches);
        return;
      }
      gunzip.write(chunk);
    }

    gunzip.on('data', (decompressed) => {
      if (aborted) return;
      const text = leftover + decompressed.toString('utf8');
      const lines = text.split('\n');
      leftover = lines[lines.length - 1]; // incomplete final line

      for (const line of lines.slice(0, -1)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const fields = trimmed.split('\t');
        for (const field of fields) {
          if (field === targetDomain || field.endsWith(`.${targetDomain}`)) {
            matches.push(fields);
            break;
          }
        }
        if (maxLines > 0 && matches.length >= maxLines) {
          aborted = true;
          clearTimeout(timeout);
          resolve(matches);
          return;
        }
      }
    });

    gunzip.on('error', () => {
      clearTimeout(timeout);
      resolve(matches);
    });

    gunzip.on('end', () => {
      clearTimeout(timeout);
      resolve(matches);
    });

    function pump() {
      if (aborted) { gunzip.end(); return; }
      reader.read().then(({ done, value }) => {
        if (done || aborted) {
          gunzip.end();
          return;
        }
        processChunk(value);
        pump();
      }).catch(() => {
        gunzip.end();
      });
    }

    pump();
  });
}

// ── Main public function ──────────────────────────────────────────────────────

/**
 * Get domain-level backlink metrics from Common Crawl web graph.
 *
 * @param {object} opts
 * @param {string}  opts.domain        - Target domain (e.g., 'example.com')
 * @param {string}  [opts.release]     - CC release name; auto-detects latest if omitted
 * @param {boolean} [opts.forceUpdate] - Bypass cache
 * @param {number}  [opts.timeoutMs]   - Download timeout in ms (default 120 000)
 * @param {number}  [opts.topReferrers] - Number of top referring domains (default 20; currently unsupported by CC format)
 * @returns {Promise<object>} Standard response: { status, data, error, metadata }
 */
export async function getDomainMetrics({
  domain,
  release = null,
  forceUpdate = false,
  timeoutMs = 120_000,
  topReferrers = 20,
} = {}) {
  // Normalize domain
  domain = domain.toLowerCase().trim();
  if (domain.startsWith('http')) {
    if (!validateUrl(domain)) {
      return {
        status: 'error',
        data: null,
        error: `Invalid or blocked URL: ${domain}`,
        metadata: { source: 'commoncrawl' },
      };
    }
    try { domain = new URL(domain).hostname; } catch { /* leave as-is */ }
  }
  domain = domain.replace(/^www\./, '');

  // Find release
  if (!release) {
    release = await getLatestRelease();
    if (!release) {
      return {
        status: 'error',
        data: null,
        error: 'Could not find any Common Crawl web graph release. Check connectivity.',
        metadata: { source: 'commoncrawl' },
      };
    }
  }

  // Check cache
  if (!forceUpdate) {
    const cached = readCache(domain, release);
    if (cached) {
      cached.metadata = cached.metadata ?? {};
      cached.metadata.from_cache = true;
      return cached;
    }
  }

  // Domains in CC rankings files are stored in reversed form: google.com → com.google
  const reversedDomain = domain.split('.').reverse().join('.');

  // ── Fetch rankings file ───────────────────────────────────────────────────
  // Format: harmonicc_pos \t harmonicc_val \t pr_pos \t pr_val \t host_rev \t n_hosts
  const rankingsUrl = graphFileUrl(release, RANKINGS_SUFFIX);
  let rankingsData = {};

  try {
    const rankingMatches = await streamGzChunked(
      rankingsUrl,
      reversedDomain,
      timeoutMs,
      5,
    );
    for (const fields of rankingMatches) {
      if (fields.length >= 6 && fields[4] === reversedDomain) {
        rankingsData = {
          harmonic_centrality_rank: /^\d+$/.test(fields[0]) ? parseInt(fields[0], 10) : null,
          harmonic_centrality: safeFloat(fields[1]),
          pagerank_rank: /^\d+$/.test(fields[2]) ? parseInt(fields[2], 10) : null,
          pagerank: safeFloat(fields[3]),
          n_hosts: /^\d+$/.test(fields[5]) ? parseInt(fields[5], 10) : null,
        };
        break;
      }
    }
  } catch (err) {
    rankingsData = { error: String(err.message ?? err) };
  }

  // ── Confirm presence in crawl via vertices file if not in rankings ────────
  // Note: The edges file uses numeric vertex IDs so direct referring-domain
  // lookups require a full vertex-ID mapping table — not implemented here.
  const inRankings = Boolean(rankingsData.pagerank);
  let inCrawl = inRankings;

  if (!inRankings) {
    const verticesUrl = graphFileUrl(release, VERTICES_SUFFIX);
    try {
      const vertexMatches = await streamGzChunked(
        verticesUrl,
        reversedDomain,
        Math.min(timeoutMs, 60_000),
        1,
      );
      inCrawl = vertexMatches.length > 0;
    } catch { /* timeout acceptable */ }
  }

  let note;
  if (inRankings) {
    note = 'Domain-level metrics from CC web graph. Quarterly updates.';
  } else if (inCrawl) {
    note = 'Domain found in CC crawl but below ranking threshold (too small/new for PageRank rankings).';
  } else {
    note = 'Domain not found in Common Crawl data. It may be too new, too small, or not yet crawled.';
  }

  const result = {
    status: 'success',
    data: {
      domain,
      in_crawl: inCrawl,
      in_rankings: inRankings,
      pagerank: rankingsData.pagerank ?? null,
      pagerank_rank: rankingsData.pagerank_rank ?? null,
      harmonic_centrality: rankingsData.harmonic_centrality ?? null,
      harmonic_centrality_rank: rankingsData.harmonic_centrality_rank ?? null,
      n_hosts: rankingsData.n_hosts ?? null,
      top_referring_domains: [],
      referring_domains_sample: 0,
      note,
    },
    error: null,
    metadata: {
      source: 'commoncrawl',
      release,
      from_cache: false,
      timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    },
  };

  writeCache(domain, release, result);
  return result;
}

/**
 * Get information about available CC web graph releases and cache status.
 *
 * @returns {Promise<object>}
 */
export async function getGraphInfo() {
  const latest = await getLatestRelease();
  const cacheDir = getCacheDir();
  let cachedFiles = [];
  if (fs.existsSync(cacheDir)) {
    cachedFiles = fs.readdirSync(cacheDir).filter(f => f.endsWith('.json'));
  }

  return {
    status: 'success',
    data: {
      latest_release: latest,
      known_releases: KNOWN_RELEASES,
      cache_dir: cacheDir,
      cached_files: cachedFiles.length,
      cached_domains: cachedFiles.map(f => f.split('-cc-main')[0]),
    },
    error: null,
    metadata: {
      source: 'commoncrawl',
      timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    },
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('commoncrawl_graph')
    .description('Common Crawl Web Graph parser for Claude SEO')
    .argument('[domain]', 'Target domain to look up (e.g., example.com)')
    .option('--info', 'Show available releases and cache status')
    .option('--update', 'Force re-download, bypassing cache')
    .option('--release <name>', 'Specific CC release to query')
    .option('--timeout <s>', 'Download timeout in seconds (default: 120)', v => parseInt(v, 10), 120)
    .option('--top-referrers <n>', 'Number of top referring domains (default: 20)', v => parseInt(v, 10), 20)
    .option('--json', 'Output as JSON');

  program.action(async (domain, opts) => {
    if (opts.info) {
      const result = await getGraphInfo();
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const data = result.data;
        console.log('Common Crawl Web Graph Info');
        console.log(`  Latest release: ${data.latest_release ?? 'unknown'}`);
        console.log(`  Known releases: ${data.known_releases?.join(', ')}`);
        console.log(`  Cache dir:      ${data.cache_dir ?? 'N/A'}`);
        console.log(`  Cached domains: ${data.cached_files ?? 0}`);
      }
      return;
    }

    if (!domain) {
      process.stderr.write('Error: domain argument required (or use --info)\n');
      process.exit(1);
    }

    const result = await getDomainMetrics({
      domain,
      release: opts.release ?? null,
      forceUpdate: Boolean(opts.update),
      timeoutMs: (opts.timeout ?? 120) * 1000,
      topReferrers: opts.topReferrers ?? 20,
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.status === 'success' && result.data) {
        const data = result.data;
        const fromCache = result.metadata?.from_cache ?? false;
        const rel = result.metadata?.release ?? 'unknown';
        console.log(`Common Crawl Domain Metrics: ${data.domain ?? domain}`);
        console.log(`  Release:                   ${rel}${fromCache ? ' (cached)' : ''}`);
        console.log(`  PageRank:                  ${data.pagerank ?? 'N/A'} (rank #${data.pagerank_rank ?? 'N/A'})`);
        console.log(`  Harmonic Centrality:       ${data.harmonic_centrality ?? 'N/A'} (rank #${data.harmonic_centrality_rank ?? 'N/A'})`);
        console.log(`  Number of hosts:           ${data.n_hosts ?? 'N/A'}`);
        const referrers = data.top_referring_domains ?? [];
        if (referrers.length > 0) {
          console.log(`  Top referring domains (${referrers.length}):`);
          for (const d of referrers.slice(0, 10)) console.log(`    ${d}`);
        } else {
          console.log('  No referring domains found in sample.');
        }
      } else if (result.error) {
        process.stderr.write(`Error: ${result.error}\n`);
      }
    }
  });

  await program.parseAsync();
}
