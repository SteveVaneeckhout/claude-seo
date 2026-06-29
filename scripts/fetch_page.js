#!/usr/bin/env node
/**
 * Fetch a web page with proper headers and error handling.
 *
 * In v2.0.0 the raw-HTTP path delegates to url_safety.safeGet for
 * DNS-rebinding protection, and a --render flag delegates to render_page for
 * SPA-aware fetching.
 *
 * Usage:
 *   node fetch_page.js https://example.com
 *   node fetch_page.js https://example.com --output page.html
 *   node fetch_page.js https://example.com --render auto    # SPA-aware
 *   node fetch_page.js https://example.com --render always  # force render
 */

import fs from 'node:fs';
import { URLSafetyError, safeGet, validateUrlStrict } from './url_safety.js';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 ClaudeSEO/2.0';

// Googlebot UA for prerender/dynamic rendering detection.
export const GOOGLEBOT_USER_AGENT =
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

const DEFAULT_HEADERS = {
  'User-Agent': DEFAULT_USER_AGENT,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
  'Accept-Encoding': 'gzip, deflate',
  'Connection': 'keep-alive',
};

const CONTENT_TYPE_CHARSET_RE = /charset\s*=\s*['"]?([^;,'">\s]+)/i;
const META_CHARSET_RE = /<meta[^>]+charset\s*=\s*['"]?([^;,'"\/>\s]+)/i;

/**
 * Attempt to detect the charset from a Content-Type header value.
 * @param {string} contentType
 * @returns {string|null}
 */
function extractCharsetFromContentType(contentType) {
  const m = CONTENT_TYPE_CHARSET_RE.exec(contentType || '');
  return m ? m[1].trim() : null;
}

/**
 * Detect charset from a meta tag in the first 4096 bytes.
 * @param {Buffer} raw
 * @returns {string|null}
 */
function extractMetaCharset(raw) {
  const head = raw.slice(0, 4096).toString('ascii');
  const m = META_CHARSET_RE.exec(head);
  return m ? m[1].trim() : null;
}

/**
 * Decode a Buffer to a string using the most appropriate charset.
 * @param {Buffer} raw
 * @param {string} [contentType]
 * @returns {string}
 */
export function decodeResponseContent(raw, contentType) {
  // Check BOM
  if (raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
    return raw.slice(3).toString('utf8');
  }
  if (raw[0] === 0xFF && raw[1] === 0xFE) {
    return raw.slice(2).toString('utf16le');
  }
  if (raw[0] === 0xFE && raw[1] === 0xFF) {
    return raw.slice(2).swap16().toString('utf16le');
  }

  let charset = extractCharsetFromContentType(contentType || '');
  if (!charset) charset = extractMetaCharset(raw);

  try {
    if (charset) {
      const decoder = new TextDecoder(charset, { fatal: false });
      return decoder.decode(raw);
    }
  } catch {
    // fall through to utf-8
  }

  return raw.toString('utf8');
}

/**
 * Fetch a web page and return response details.
 *
 * SSRF protection is delegated to url_safety.validateUrlStrict +
 * safeGet, which resolves DNS once, validates every A record against
 * private/loopback/reserved ranges, and pins the connection.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {number} [opts.timeout] - Request timeout in ms (default 30000)
 * @param {boolean} [opts.followRedirects] - Whether to follow redirects (default true)
 * @param {number} [opts.maxRedirects] - Maximum redirects (default 5)
 * @param {string} [opts.userAgent] - Override User-Agent
 * @returns {Promise<object>}
 */
export async function fetchPage(url, {
  timeout = 30000,
  followRedirects = true,
  maxRedirects = 5,
  userAgent = null,
} = {}) {
  const result = {
    url,
    status_code: null,
    content: null,
    headers: {},
    redirect_chain: [],
    redirect_details: [],
    error: null,
  };

  // Normalize scheme-less inputs
  if (!url.includes('://')) {
    url = `https://${url}`;
  }

  try {
    const [normUrl] = await validateUrlStrict(url);
    result.url = normUrl;
    url = normUrl;
  } catch (err) {
    if (err instanceof URLSafetyError) {
      result.error = `url_safety: ${err.message}`;
      return result;
    }
    result.error = `url_safety: ${err.message}`;
    return result;
  }

  const headers = { ...DEFAULT_HEADERS };
  if (userAgent) headers['User-Agent'] = userAgent;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    let finalResponse;
    let redirectChain = [];
    let redirectDetails = [];
    let currentUrl = url;
    let redirectCount = 0;

    // Manual redirect following so we can track the chain
    while (true) {
      const resp = await safeGet(currentUrl, {
        headers,
        signal: controller.signal,
        redirect: 'manual',
      });

      const status = resp.status;

      if ([301, 302, 303, 307, 308].includes(status) && followRedirects) {
        if (redirectCount >= maxRedirects) {
          clearTimeout(timer);
          result.error = `Too many redirects (max ${maxRedirects})`;
          return result;
        }
        const location = resp.headers.get('location');
        if (!location) break;
        redirectChain.push(currentUrl);
        redirectDetails.push({ url: currentUrl, status_code: status });
        // Resolve relative redirects
        try {
          currentUrl = new URL(location, currentUrl).href;
        } catch {
          currentUrl = location;
        }
        redirectCount++;
        continue;
      }

      finalResponse = resp;
      break;
    }

    clearTimeout(timer);

    if (!finalResponse) {
      result.error = 'No response received';
      return result;
    }

    result.url = currentUrl;
    result.status_code = finalResponse.status;
    result.redirect_chain = redirectChain;
    result.redirect_details = redirectDetails;

    // Collect headers
    const respHeaders = {};
    for (const [k, v] of finalResponse.headers.entries()) {
      respHeaders[k] = v;
    }
    result.headers = respHeaders;

    const contentType = finalResponse.headers.get('content-type') || '';
    const rawBuf = Buffer.from(await finalResponse.arrayBuffer());
    result.content = decodeResponseContent(rawBuf, contentType);
  } catch (err) {
    if (err.name === 'AbortError') {
      result.error = `Request timed out after ${timeout}ms`;
    } else if (err instanceof URLSafetyError) {
      result.error = `url_safety: ${err.message}`;
    } else if (err.code === 'ECONNREFUSED') {
      result.error = `Connection refused: ${err.message}`;
    } else if (err.message?.includes('SSL') || err.message?.includes('TLS') || err.code?.includes('SSL')) {
      result.error = `SSL error: ${err.message}`;
    } else {
      result.error = `Request failed: ${err.message}`;
    }
  }

  return result;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('fetch_page')
    .description('Fetch a web page for SEO analysis')
    .argument('<url>', 'URL to fetch')
    .option('--output, -o <path>', 'Output file path')
    .option('--timeout, -t <seconds>', 'Timeout in seconds', (v) => parseInt(v, 10), 30)
    .option('--no-redirects', "Don't follow redirects")
    .option('--user-agent <ua>', 'Custom User-Agent string')
    .option('--googlebot', 'Use Googlebot UA to detect dynamic rendering / prerender services')
    .option(
      '--render <mode>',
      'Delegate to render_page.js for SPA-aware fetching: auto|always|never (default: never)',
      'never',
    );

  program.action(async (url, opts) => {
    let ua = opts.userAgent || null;
    if (opts.googlebot) ua = GOOGLEBOT_USER_AGENT;

    if (opts.render !== 'never') {
      const { renderPage } = await import('./render_page.js');
      const rendered = await renderPage(url, {
        mode: opts.render,
        timeoutMs: opts.timeout * 1000,
        userAgent: ua,
      });

      if (rendered.error) {
        process.stderr.write(`Error: ${rendered.error}\n`);
        process.exit(1);
      }

      if (opts.output) {
        fs.writeFileSync(opts.output, rendered.content || '', 'utf8');
        console.log(`Saved to ${opts.output}`);
      } else {
        process.stdout.write(rendered.content || '');
      }

      process.stderr.write(
        `\nURL: ${rendered.url}\nStatus: ${rendered.status_code} | ` +
        `render=${rendered.mode_used} | is_spa=${rendered.is_spa}\n`,
      );
      return;
    }

    const result = await fetchPage(url, {
      timeout: opts.timeout * 1000,
      followRedirects: opts.redirects !== false,
      userAgent: ua,
    });

    if (result.error) {
      process.stderr.write(`Error: ${result.error}\n`);
      process.exit(1);
    }

    if (opts.output) {
      fs.writeFileSync(opts.output, result.content || '', 'utf8');
      console.log(`Saved to ${opts.output}`);
    } else {
      process.stdout.write(result.content || '');
    }

    process.stderr.write(`\nURL: ${result.url}\n`);
    process.stderr.write(`Status: ${result.status_code}\n`);
    if (result.redirect_details.length > 0) {
      for (const rd of result.redirect_details) {
        process.stderr.write(`  ${rd.status_code} -> ${rd.url}\n`);
      }
      process.stderr.write(`  ${result.status_code} -> ${result.url} (final)\n`);
    } else if (result.redirect_chain.length > 0) {
      process.stderr.write(`Redirects: ${result.redirect_chain.join(' -> ')}\n`);
    }
  });

  await program.parseAsync();
}
