#!/usr/bin/env node
/**
 * Analyze visual aspects of a web page using Playwright.
 *
 * Usage:
 *   node analyze_visual.js https://example.com
 *   node analyze_visual.js https://example.com --json
 */

import dns from 'node:dns/promises';
import net from 'node:net';
import { isSafeIp } from './url_safety.js';

/**
 * Normalize URL and return { url, parsed }.
 * @param {string} url
 * @returns {{ url: string, parsed: URL }}
 */
export function normalizeUrl(url) {
  if (!url.includes('://')) url = `https://${url}`;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid URL scheme: ${parsed.protocol}`);
  }
  if (!parsed.hostname) throw new Error('Invalid URL: missing hostname');
  return { url, parsed };
}

/**
 * Analyze visual aspects of a web page.
 *
 * @param {string} url - URL to analyze
 * @param {object} [opts]
 * @param {number} [opts.timeout] - Page load timeout in ms (default 30000)
 * @returns {Promise<object>}
 */
export async function analyzeVisual(url, { timeout = 30000 } = {}) {
  const result = {
    url,
    above_fold: {
      h1_visible: false,
      cta_visible: false,
      hero_image: null,
    },
    mobile: {
      viewport_meta: false,
      horizontal_scroll: false,
      touch_targets_ok: true,
    },
    layout: {
      overlapping_elements: [],
      text_overflow: [],
    },
    fonts: {
      base_size: null,
      readable: true,
    },
    error: null,
  };

  let normalized;
  try {
    normalized = normalizeUrl(url);
    url = normalized.url;
    result.url = url;
  } catch (err) {
    result.error = err.message;
    return result;
  }

  // SSRF prevention: block private/internal IPs
  const hostname = normalized.parsed.hostname;
  if (net.isIP(hostname)) {
    if (!isSafeIp(hostname)) {
      result.error = `Blocked: URL resolves to private/internal IP (${hostname})`;
      return result;
    }
  } else {
    try {
      const addrs = await dns.lookup(hostname, { all: true, family: 4 });
      for (const { address } of addrs) {
        if (!isSafeIp(address)) {
          result.error = `Blocked: URL resolves to private/internal IP (${address})`;
          return result;
        }
      }
    } catch {
      // DNS failure — allow through (Playwright will also fail gracefully)
    }
  }

  let browser = null;
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: true });

    // ── Desktop analysis ────────────────────────────────────────────────────
    const desktopCtx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    const desktopPage = await desktopCtx.newPage();
    await desktopPage.goto(url, { waitUntil: 'networkidle', timeout });

    // Check H1 visibility above fold
    const h1 = await desktopPage.$('h1');
    if (h1) {
      const box = await h1.boundingBox();
      if (box && box.y < 1080) result.above_fold.h1_visible = true;
    }

    // Check for CTA buttons above fold
    const ctaSelectors = [
      "a[href*='signup']",
      "a[href*='contact']",
      "a[href*='demo']",
      "button:has-text('Get Started')",
      "button:has-text('Sign Up')",
      "button:has-text('Contact')",
      '.cta',
      '[class*="cta"]',
    ];
    for (const selector of ctaSelectors) {
      try {
        const cta = await desktopPage.$(selector);
        if (cta) {
          const box = await cta.boundingBox();
          if (box && box.y < 1080) {
            result.above_fold.cta_visible = true;
            break;
          }
        }
      } catch { /* ignore selector errors */ }
    }

    // Check hero image
    const heroSelectors = [
      '.hero img',
      '[class*="hero"] img',
      'header img',
      'main img:first-of-type',
    ];
    for (const selector of heroSelectors) {
      try {
        const hero = await desktopPage.$(selector);
        if (hero) {
          const src = await hero.getAttribute('src');
          if (src) {
            result.above_fold.hero_image = src;
            break;
          }
        }
      } catch { /* ignore selector errors */ }
    }

    await desktopCtx.close();

    // ── Mobile analysis ─────────────────────────────────────────────────────
    const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mobilePage = await mobileCtx.newPage();
    await mobilePage.goto(url, { waitUntil: 'networkidle', timeout });

    // Check viewport meta
    const viewportMeta = await mobilePage.$('meta[name="viewport"]');
    result.mobile.viewport_meta = viewportMeta !== null;

    // Check for horizontal scroll
    const scrollWidth = await mobilePage.evaluate('document.documentElement.scrollWidth');
    const viewportWidth = await mobilePage.evaluate('window.innerWidth');
    result.mobile.horizontal_scroll = scrollWidth > viewportWidth;

    // Check font size
    const baseFontSize = await mobilePage.evaluate(() => {
      const body = document.body;
      const style = window.getComputedStyle(body);
      return parseFloat(style.fontSize);
    });
    result.fonts.base_size = baseFontSize;
    result.fonts.readable = baseFontSize >= 16;

    await mobileCtx.close();
  } catch (err) {
    if (err.message?.includes('Timeout') || err.constructor?.name === 'TimeoutError') {
      result.error = `Page load timed out after ${timeout}ms`;
    } else {
      result.error = err.message;
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
  }

  return result;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('analyze_visual')
    .description('Analyze visual aspects of a web page')
    .argument('<url>', 'URL to analyze')
    .option('--timeout, -t <ms>', 'Timeout in ms', (v) => parseInt(v, 10), 30000)
    .option('--json, -j', 'Output as JSON');

  program.action(async (url, opts) => {
    const result = await analyzeVisual(url, { timeout: opts.timeout });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    console.log('Visual Analysis Results');
    console.log('='.repeat(40));

    console.log('\nAbove the Fold:');
    console.log(`  H1 Visible: ${result.above_fold.h1_visible ? 'yes' : 'no'}`);
    console.log(`  CTA Visible: ${result.above_fold.cta_visible ? 'yes' : 'no'}`);
    console.log(`  Hero Image: ${result.above_fold.hero_image || 'None found'}`);

    console.log('\nMobile Responsiveness:');
    console.log(`  Viewport Meta: ${result.mobile.viewport_meta ? 'yes' : 'no'}`);
    console.log(`  Horizontal Scroll: ${result.mobile.horizontal_scroll ? 'yes (problem)' : 'no'}`);

    console.log('\nTypography:');
    console.log(`  Base Font Size: ${result.fonts.base_size}px`);
    console.log(`  Readable (>=16px): ${result.fonts.readable ? 'yes' : 'no'}`);

    if (result.error) {
      console.log(`\nError: ${result.error}`);
    }
  });

  await program.parseAsync();
}
