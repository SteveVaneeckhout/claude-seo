#!/usr/bin/env node
/**
 * Shared headless renderer for claude-seo.
 *
 * Every subagent that fetches HTML for analysis (technical, content, schema,
 * geo, local, ecommerce, hreflang, images) calls this module instead of
 * fetch_page.js whenever JS execution might change what an audit can see.
 * Built on Playwright Chromium with @mozilla/readability for boilerplate-free
 * content extraction and meta-tag parsing for publication-date detection.
 *
 * Modes
 * =====
 * - 'auto'   : raw fetch first; render only when an SPA shell is detected.
 * - 'always' : always render with Playwright, even for static HTML.
 * - 'never'  : raw HTML only. Equivalent to legacy fetch_page.js.
 *
 * Result shape
 * ============
 * {
 *   url               - final URL after redirects
 *   status_code       - HTTP status of the main document
 *   content           - HTML after JS execution (post-render DOM)
 *   raw_content       - HTML before JS execution (server response)
 *   is_spa            - true iff raw_content looks like a hydration shell
 *   extracted_text    - Readability main-content text (or null)
 *   publication_date  - ISO 8601 string (or null)
 *   accessibility_tree - Playwright accessibility snapshot (or null)
 *   headers           - response headers from the main document
 *   redirect_chain    - list of {url, status_code}
 *   console_errors    - list of browser console error strings
 *   render_engine     - 'playwright-chromium' or null
 *   render_ms         - elapsed wall-clock for the render step
 *   mode_used         - 'rendered' or 'raw'
 *   error             - string or null
 * }
 *
 * CLI
 * ===
 *   node render_page.js https://nuxt.com --mode always
 *   node render_page.js https://example.com --mode auto --json
 */

import { load as cheerioLoad } from 'cheerio';
import { URLSafetyError, makeSafePlaywrightRouteHandler, safeGet, validateUrlStrict } from './url_safety.js';

export const VIEWPORTS = {
  desktop: { width: 1920, height: 1080, deviceScaleFactor: 1 },
  laptop:  { width: 1366, height: 768,  deviceScaleFactor: 1 },
  tablet:  { width: 768,  height: 1024, deviceScaleFactor: 1 },
  mobile:  { width: 375,  height: 812,  deviceScaleFactor: 2 },
};

export const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 ClaudeSEO/2.0';

// Hydration-shell signatures. Any single match flips is_spa to true.
const SPA_SHELL_PATTERNS = [
  '<div id="root"></div>',
  '<div id="__next">',
  '<div id="app"></div>',
  '<div id="__nuxt">',
  'data-svelte-h=',
  '<astro-island ',
  'you need to enable javascript',
  'please enable javascript',
];

const TAG_STRIP_RE = /<[^>]+>/g;
const WHITESPACE_RE = /\s+/g;

/**
 * Heuristic SPA detector.
 * @param {string|null} rawHtml
 * @returns {boolean}
 */
export function isSpa(rawHtml) {
  if (!rawHtml) return true;
  const lc = rawHtml.toLowerCase();
  if (SPA_SHELL_PATTERNS.some(p => lc.includes(p))) return true;

  // Very thin <body> suggests JS-rendered content
  const bodyStart = lc.indexOf('<body');
  const bodyEnd = lc.lastIndexOf('</body>');
  if (bodyStart !== -1 && bodyEnd > bodyStart) {
    const body = lc.slice(bodyStart, bodyEnd);
    const text = body.replace(TAG_STRIP_RE, '').replace(WHITESPACE_RE, ' ').trim();
    if (text.length < 100) return true;
  }
  return false;
}

/**
 * Extract the article text using @mozilla/readability + jsdom.
 * @param {string} html
 * @param {string} url
 * @returns {string|null}
 */
async function extractText(html, url) {
  try {
    const { JSDOM } = await import('jsdom');
    const { Readability } = await import('@mozilla/readability');
    const dom = new JSDOM(html, { url });
    const reader = new Readability(dom.window.document);
    const article = reader.parse();
    return article?.textContent ?? null;
  } catch {
    return null;
  }
}

/**
 * Detect publication date from HTML meta tags and JSON-LD.
 * Checks in order:
 *   1. <meta property="article:published_time">
 *   2. JSON-LD datePublished
 *   3. <time datetime="...">
 *   4. <meta name="date">
 * @param {string} html
 * @returns {string|null}
 */
function extractPublicationDate(html) {
  const $ = cheerioLoad(html);

  // 1. Open Graph article:published_time
  const ogDate = $('meta[property="article:published_time"]').attr('content');
  if (ogDate) return ogDate;

  // 2. JSON-LD datePublished
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const data = JSON.parse($(el).html() || '');
      const objs = Array.isArray(data) ? data : [data];
      for (const obj of objs) {
        if (obj?.datePublished) return obj.datePublished;
        if (obj?.['@graph']) {
          for (const item of obj['@graph']) {
            if (item?.datePublished) return item.datePublished;
          }
        }
      }
    } catch { /* ignore */ }
  });

  // 3. <time datetime="...">
  const timeDatetime = $('time[datetime]').first().attr('datetime');
  if (timeDatetime) return timeDatetime;

  // 4. <meta name="date">
  const metaDate = $('meta[name="date"]').attr('content');
  if (metaDate) return metaDate;

  return null;
}

/**
 * Render or fetch a URL per the chosen mode.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {string} [opts.mode] - 'auto'|'always'|'never' (default 'auto')
 * @param {string} [opts.viewport] - 'desktop'|'laptop'|'tablet'|'mobile'
 * @param {number} [opts.timeoutMs] - Playwright navigation timeout (default 15000)
 * @param {string[]} [opts.blockResources] - Playwright resource types to block
 * @param {boolean} [opts.extractContent] - Whether to extract text (default true)
 * @param {boolean} [opts.extractAccessibility] - Capture a11y tree (default false)
 * @param {string} [opts.userAgent] - Override User-Agent
 * @returns {Promise<object>}
 */
export async function renderPage(url, {
  mode = 'auto',
  viewport = 'desktop',
  timeoutMs = 15000,
  blockResources = null,
  extractContent = true,
  extractAccessibility = false,
  userAgent = null,
} = {}) {
  const result = {
    url,
    status_code: null,
    content: null,
    raw_content: null,
    is_spa: null,
    extracted_text: null,
    publication_date: null,
    accessibility_tree: null,
    headers: {},
    redirect_chain: [],
    console_errors: [],
    render_engine: null,
    render_ms: null,
    mode_used: null,
    error: null,
  };

  if (!['auto', 'always', 'never'].includes(mode)) {
    result.error = `Invalid mode: ${JSON.stringify(mode)}`;
    return result;
  }
  if (!VIEWPORTS[viewport]) {
    result.error = `Invalid viewport: ${JSON.stringify(viewport)}`;
    return result;
  }

  // Pre-flight SSRF check
  try {
    const [normUrl] = await validateUrlStrict(url);
    result.url = normUrl;
    url = normUrl;
  } catch (err) {
    result.error = `url_safety: ${err.message}`;
    return result;
  }

  // Step 1 — raw fetch (always; needed for SPA detection)
  let rawStatus, rawHeaders, finalRawUrl;
  try {
    const resp = await safeGet(url, { redirect: 'follow' });
    result.raw_content = await resp.text();

    // Collect redirect chain from response URL vs requested URL
    if (resp.url && resp.url !== url) {
      result.redirect_chain = [{ url, status_code: 302 }];
    }

    rawStatus = resp.status;
    rawHeaders = {};
    for (const [k, v] of resp.headers.entries()) rawHeaders[k] = v;
    finalRawUrl = resp.url || url;
  } catch (err) {
    result.error = `raw fetch failed: ${err.message}`;
    return result;
  }

  result.is_spa = isSpa(result.raw_content);
  const shouldRender = mode === 'always' || (mode === 'auto' && result.is_spa);

  if (!shouldRender) {
    result.mode_used = 'raw';
    result.url = finalRawUrl;
    result.status_code = rawStatus;
    result.headers = rawHeaders;
    result.content = result.raw_content;
  } else {
    result.mode_used = 'rendered';

    let chromium;
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      result.error =
        'playwright is required for rendered mode. Install: npm install && npx playwright install chromium';
      return result;
    }

    const vp = VIEWPORTS[viewport];
    const blocked = new Set(blockResources || []);
    const routeHandler = makeSafePlaywrightRouteHandler(blocked);
    const start = Date.now();

    let browser = null;
    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: vp.deviceScaleFactor,
        userAgent: userAgent || USER_AGENT,
      });
      const page = await context.newPage();

      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          result.console_errors.push(msg.text());
        }
      });

      await page.route('**/*', routeHandler);

      let response;
      try {
        response = await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
      } catch (err) {
        if (err.message?.includes('Timeout') || err.constructor?.name === 'TimeoutError') {
          result.error = `playwright navigation timed out after ${timeoutMs}ms`;
          return result;
        }
        throw err;
      }

      // Allow late hydration
      await page.waitForTimeout(500);

      result.url = page.url();
      result.content = await page.content();
      result.status_code = response?.status() ?? rawStatus;
      const allHeaders = response ? await response.allHeaders() : rawHeaders;
      result.headers = allHeaders;
      result.render_engine = 'playwright-chromium';

      if (extractAccessibility) {
        try {
          result.accessibility_tree = await page.accessibility.snapshot({ interestingOnly: false });
        } catch {
          result.accessibility_tree = null;
        }
      }
    } catch (err) {
      if (err.message?.includes('Timeout') || err.constructor?.name === 'TimeoutError') {
        result.error = `playwright navigation timed out after ${timeoutMs}ms`;
      } else {
        result.error = `playwright error: ${err.message}`;
      }
      return result;
    } finally {
      if (browser) await browser.close().catch(() => {});
      result.render_ms = Date.now() - start;
    }
  }

  // Step 2 — content extraction
  if (extractContent && result.content) {
    result.extracted_text = await extractText(result.content, result.url);
    result.publication_date = extractPublicationDate(result.content);
  }

  return result;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const { writeFileSync } = await import('node:fs');
  const program = new Command();

  program
    .name('render_page')
    .description('claude-seo shared headless renderer (Playwright + Readability)')
    .argument('<url>', 'URL to render')
    .option(
      '--mode <mode>',
      'auto: render only when SPA detected; always: always render; never: raw HTML only',
      'auto',
    )
    .option('--viewport <vp>', `Viewport preset: ${Object.keys(VIEWPORTS).join('|')}`, 'desktop')
    .option('--timeout-ms <ms>', 'Playwright navigation timeout in ms', (v) => parseInt(v, 10), 15000)
    .option(
      '--block <type>',
      'Resource types to block during render (can repeat): image|media|font|stylesheet',
      (v, prev) => (prev || []).concat(v),
    )
    .option('--no-extract', 'Skip Readability and date post-processing')
    .option('--a11y-tree', 'Capture Playwright accessibility-tree snapshot (forces render)')
    .option('--json', 'Emit a JSON summary (truncates content fields)')
    .option('--output, -o <path>', 'Write HTML content to file');

  program.action(async (url, opts) => {
    const effectiveMode = opts.a11yTree ? 'always' : opts.mode;
    const res = await renderPage(url, {
      mode: effectiveMode,
      viewport: opts.viewport,
      timeoutMs: opts.timeoutMs,
      blockResources: opts.block || null,
      extractContent: opts.extract !== false,
      extractAccessibility: Boolean(opts.a11yTree),
    });

    if (opts.json) {
      const summary = { ...res };
      // JSON-safe truncation
      for (const [field, limit] of [['content', 500], ['raw_content', 200], ['extracted_text', 500]]) {
        if (summary[field] && summary[field].length > limit) {
          summary[field] = summary[field].slice(0, limit) + '...';
        }
      }
      console.log(JSON.stringify(summary, null, 2));
      process.exit(res.error ? 1 : 0);
    }

    if (res.error) {
      process.stderr.write(`Error: ${res.error}\n`);
      process.exit(1);
    }

    if (opts.output) {
      writeFileSync(opts.output, res.content || '', 'utf8');
      process.stderr.write(`saved to ${opts.output}\n`);
    } else {
      process.stdout.write(res.content || '');
    }

    process.stderr.write(
      `\nFinal URL: ${res.url}\nStatus: ${res.status_code} | mode=${res.mode_used} | is_spa=${res.is_spa}\n`,
    );
    if (res.render_ms != null) {
      process.stderr.write(`Render: ${res.render_ms.toFixed(0)}ms via ${res.render_engine}\n`);
    }
    if (res.publication_date) {
      process.stderr.write(`Publication date: ${res.publication_date}\n`);
    }
    if (res.console_errors.length > 0) {
      process.stderr.write(`Console errors (${res.console_errors.length}):\n`);
      for (const err of res.console_errors.slice(0, 5)) {
        process.stderr.write(`  - ${err}\n`);
      }
    }
  });

  await program.parseAsync();
}
