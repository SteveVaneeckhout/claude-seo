#!/usr/bin/env node
/**
 * Capture screenshots of web pages using Playwright.
 *
 * In v2.0.0 the SSRF pre-flight check is delegated to url_safety, and a
 * Playwright route() handler aborts any subresource request whose hostname
 * resolves to a non-public IP (defence in depth against DNS rebinding).
 *
 * Usage:
 *   node capture_screenshot.js https://example.com
 *   node capture_screenshot.js https://example.com --viewport mobile
 *   node capture_screenshot.js https://example.com --output screenshots/
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URLSafetyError, makeSafePlaywrightRouteHandler, validateUrlStrict } from './url_safety.js';

export const VIEWPORTS = {
  desktop: { width: 1920, height: 1080 },
  laptop:  { width: 1366, height: 768 },
  tablet:  { width: 768,  height: 1024 },
  mobile:  { width: 375,  height: 812 },
};

/**
 * Normalize URL and return { url, parsed }.
 * Throws Error on invalid scheme or missing hostname.
 * @param {string} url
 * @returns {{ url: string, parsed: URL }}
 */
export function normalizeUrl(url) {
  if (!url.includes('://')) {
    url = `https://${url}`;
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid URL scheme: ${parsed.protocol}`);
  }
  if (!parsed.hostname) {
    throw new Error('Invalid URL: missing hostname');
  }
  return { url, parsed };
}

/**
 * Capture a screenshot of a web page.
 *
 * @param {string} url - URL to capture
 * @param {string} outputPath - Output file path
 * @param {object} [opts]
 * @param {string} [opts.viewport] - 'desktop'|'laptop'|'tablet'|'mobile'
 * @param {boolean} [opts.fullPage] - Whether to capture full page
 * @param {number} [opts.timeout] - Page load timeout in ms
 * @returns {Promise<object>}
 */
export async function captureScreenshot(url, outputPath, {
  viewport = 'desktop',
  fullPage = false,
  timeout = 30000,
} = {}) {
  const result = {
    url,
    output: outputPath,
    viewport,
    success: false,
    error: null,
  };

  if (!VIEWPORTS[viewport]) {
    result.error = `Invalid viewport: ${viewport}. Choose from: ${Object.keys(VIEWPORTS).join(', ')}`;
    return result;
  }

  let normalized;
  try {
    normalized = normalizeUrl(url);
    url = normalized.url;
    result.url = url;
  } catch (err) {
    result.error = err.message;
    return result;
  }

  // SSRF pre-flight
  try {
    const [safeUrl] = await validateUrlStrict(url);
    url = safeUrl;
    result.url = url;
  } catch (err) {
    result.error = `url_safety: ${err.message}`;
    return result;
  }

  const vp = VIEWPORTS[viewport];
  const routeHandler = makeSafePlaywrightRouteHandler();

  let browser = null;
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: viewport === 'mobile' ? 2 : 1,
    });
    const page = await context.newPage();

    // Defence in depth: abort any subresource that lands on a private IP
    await page.route('**/*', routeHandler);

    await page.goto(url, { waitUntil: 'networkidle', timeout });

    // Wait for lazy-loaded content
    await page.waitForTimeout(1000);

    await page.screenshot({ path: outputPath, fullPage });
    result.success = true;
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
    .name('capture_screenshot')
    .description('Capture web page screenshots')
    .argument('<url>', 'URL to capture')
    .option('--output, -o <dir>', 'Output directory', 'screenshots')
    .option('--viewport, -v <vp>', `Viewport preset: ${Object.keys(VIEWPORTS).join('|')}`, 'desktop')
    .option('--all, -a', 'Capture all viewports')
    .option('--full, -f', 'Capture full page')
    .option('--timeout, -t <ms>', 'Timeout in ms', (v) => parseInt(v, 10), 30000);

  program.action(async (url, opts) => {
    // Sanitize output path — prevent directory traversal
    const outputDir = fs.realpathSync(path.resolve(opts.output) || opts.output);
    const cwd = process.cwd();
    const home = os.homedir();
    if (!outputDir.startsWith(cwd) && !outputDir.startsWith(home)) {
      process.stderr.write('Error: Output path must be within current directory or home directory\n');
      process.exit(1);
    }

    // Create output directory
    fs.mkdirSync(opts.output, { recursive: true });

    let normalized;
    try {
      normalized = normalizeUrl(url);
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    }

    const normalizedUrl = normalized.url;
    const baseName = normalized.parsed.hostname.replace(/\./g, '_');
    const viewports = opts.all ? Object.keys(VIEWPORTS) : [opts.viewport];

    for (const vp of viewports) {
      const filename = `${baseName}_${vp}.png`;
      const outputPath = path.join(opts.output, filename);

      console.log(`Capturing ${vp} screenshot...`);
      const result = await captureScreenshot(normalizedUrl, outputPath, {
        viewport: vp,
        fullPage: Boolean(opts.full),
        timeout: opts.timeout,
      });

      if (result.success) {
        console.log(`  Saved to ${outputPath}`);
      } else {
        console.log(`  Failed: ${result.error}`);
      }
    }
  });

  await program.parseAsync();
}
