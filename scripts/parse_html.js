#!/usr/bin/env node
/**
 * Parse HTML and extract SEO-relevant elements.
 *
 * Usage:
 *   node parse_html.js page.html
 *   node parse_html.js --url https://example.com
 *   cat page.html | node parse_html.js --json
 */

import fs from 'node:fs';
import { load as cheerioLoad } from 'cheerio';

// Lazy-loader detection constants
const PERFMATTERS_ATTRS = ['data-perfmatters-src', 'data-perfmatters-srcset'];
const EWWW_ATTRS = ['data-ewww-src', 'data-eio'];
const GENERIC_LAZY_ATTRS = ['data-src', 'data-lazy-src', 'data-original', 'data-srcset'];
const PERFMATTERS_CLASSES = new Set(['perfmatters-lazy', 'perfmatters-lazy-loaded']);
const EWWW_CLASSES = new Set(['lazyload-eio', 'lazyloaded-eio']);
const GENERIC_LAZY_CLASSES = new Set(['lazyload', 'lazyloaded', 'lazy', 'lazy-loaded']);

/**
 * Return a coarse classification of the image's lazy-loading mechanism.
 * Order: native -> perfmatters -> ewww -> js-generic -> none.
 *
 * @param {object} img - Cheerio element
 * @param {import('cheerio').CheerioAPI} $ - Cheerio root
 * @returns {string}
 */
export function detectLazyMethod(img, $) {
  const el = $(img);
  if ((el.attr('loading') || '').toLowerCase() === 'lazy') return 'native';

  const classList = new Set((el.attr('class') || '').split(/\s+/).filter(Boolean));

  if (PERFMATTERS_ATTRS.some(a => el.attr(a)) ||
      [...classList].some(c => PERFMATTERS_CLASSES.has(c))) return 'perfmatters';

  if (EWWW_ATTRS.some(a => el.attr(a)) ||
      [...classList].some(c => EWWW_CLASSES.has(c))) return 'ewww';

  if (GENERIC_LAZY_ATTRS.some(a => el.attr(a)) ||
      [...classList].some(c => GENERIC_LAZY_CLASSES.has(c))) return 'js-generic';

  return 'none';
}

/**
 * Resolve a possibly-relative URL against a base URL.
 * @param {string} href
 * @param {string} base
 * @returns {string}
 */
function resolveUrl(href, base) {
  try {
    return new URL(href, base).href;
  } catch {
    return href;
  }
}

/**
 * Parse HTML and extract SEO-relevant elements.
 *
 * @param {string} html - HTML content to parse
 * @param {string|null} [baseUrl] - Base URL for resolving relative links
 * @returns {object}
 */
export function parseHtml(html, baseUrl = null) {
  const $ = cheerioLoad(html);

  const result = {
    title: null,
    meta_description: null,
    meta_robots: null,
    canonical: null,
    h1: [],
    h2: [],
    h3: [],
    images: [],
    links: { internal: [], external: [] },
    schema: [],
    open_graph: {},
    twitter_card: {},
    word_count: 0,
    hreflang: [],
  };

  // Title
  const titleEl = $('title').first();
  if (titleEl.length) {
    result.title = titleEl.text().trim() || null;
  }

  // Meta tags
  $('meta').each((_, el) => {
    const name = ($(el).attr('name') || '').toLowerCase();
    const property = ($(el).attr('property') || '').toLowerCase();
    const content = $(el).attr('content') || '';

    if (name === 'description') result.meta_description = content;
    if (name === 'robots') result.meta_robots = content;

    if (property.startsWith('og:')) result.open_graph[property] = content;
    if (name.startsWith('twitter:')) result.twitter_card[name] = content;
  });

  // Canonical
  const canonical = $('link[rel="canonical"]').first();
  if (canonical.length) result.canonical = canonical.attr('href') || null;

  // Hreflang
  $('link[rel="alternate"]').each((_, el) => {
    const hreflang = $(el).attr('hreflang');
    if (hreflang) {
      result.hreflang.push({ lang: hreflang, href: $(el).attr('href') || null });
    }
  });

  // Headings
  for (const tag of ['h1', 'h2', 'h3']) {
    $(tag).each((_, el) => {
      const text = $(el).text().trim();
      if (!text) return;
      result[tag].push(text);

      // Flag suspiciously short or purely numeric headings
      const stripped = text.trim();
      const normalized = stripped
        .replace(/[,.\+\-% ]/g, '');
      const isSuspicious =
        stripped.length <= 3 ||
        /^\d+$/.test(normalized);
      if (isSuspicious) {
        const key = `${tag}_suspicious`;
        if (!result[key]) result[key] = [];
        result[key].push(text);
      }
    });
  }

  // Images
  $('img').each((_, el) => {
    let src = $(el).attr('src') || '';
    if (baseUrl && src) {
      src = resolveUrl(src, baseUrl);
    }
    result.images.push({
      src,
      alt: $(el).attr('alt') ?? null,
      width: $(el).attr('width') ?? null,
      height: $(el).attr('height') ?? null,
      loading: $(el).attr('loading') ?? null,
      lazy_method: detectLazyMethod(el, $),
    });
  });

  // Links
  if (baseUrl) {
    let baseDomain;
    try {
      baseDomain = new URL(baseUrl).hostname;
    } catch {
      baseDomain = '';
    }

    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;

      const fullUrl = resolveUrl(href, baseUrl);
      let linkHostname = '';
      try {
        linkHostname = new URL(fullUrl).hostname;
      } catch {
        return;
      }

      const linkData = {
        href: fullUrl,
        text: $(el).text().trim().slice(0, 100),
        rel: ($(el).attr('rel') || '').split(/\s+/).filter(Boolean),
      };

      if (linkHostname === baseDomain) {
        result.links.internal.push(linkData);
      } else {
        result.links.external.push(linkData);
      }
    });
  }

  // Schema (JSON-LD)
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const raw = $(el).html() || '';
      const data = JSON.parse(raw);

      if (data && typeof data === 'object' && '@graph' in data) {
        for (const item of data['@graph']) {
          if (item && typeof item === 'object') result.schema.push(item);
        }
      } else if (Array.isArray(data)) {
        for (const item of data) {
          if (item && typeof item === 'object') result.schema.push(item);
        }
      } else if (data && typeof data === 'object') {
        result.schema.push(data);
      }
    } catch { /* ignore malformed JSON-LD */ }
  });

  // Word count (visible text only — remove scripts/styles/nav/footer/header)
  $('script, style, nav, footer, header').remove();
  const text = $.root().text().replace(/\s+/g, ' ').trim();
  const words = text.match(/\b\w+\b/g) || [];
  result.word_count = words.length;

  return result;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const path = await import('node:path');
  const program = new Command();

  program
    .name('parse_html')
    .description('Parse HTML for SEO analysis')
    .argument('[file]', 'HTML file to parse (reads stdin if omitted)')
    .option('--url, -u <url>', 'Base URL for resolving links')
    .option('--json, -j', 'Output as JSON');

  program.action(async (file, opts) => {
    let html;
    if (file) {
      const realPath = fs.realpathSync(path.default.resolve(file));
      if (!fs.existsSync(realPath)) {
        process.stderr.write(`Error: File not found: ${file}\n`);
        process.exit(1);
      }
      html = fs.readFileSync(realPath, 'utf8');
    } else {
      const chunks = [];
      process.stdin.on('data', d => chunks.push(d));
      await new Promise(resolve => process.stdin.on('end', resolve));
      html = Buffer.concat(chunks.map(c => Buffer.isBuffer(c) ? c : Buffer.from(c))).toString('utf8');
    }

    const result = parseHtml(html, opts.url || null);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Title: ${result.title}`);
      console.log(`Meta Description: ${result.meta_description}`);
      console.log(`Canonical: ${result.canonical}`);
      console.log(`H1 Tags: ${result.h1.length}`);
      console.log(`H2 Tags: ${result.h2.length}`);
      console.log(`Images: ${result.images.length}`);
      console.log(`Internal Links: ${result.links.internal.length}`);
      console.log(`External Links: ${result.links.external.length}`);
      console.log(`Schema Blocks: ${result.schema.length}`);
      console.log(`Word Count: ${result.word_count}`);
    }
  });

  await program.parseAsync();
}
