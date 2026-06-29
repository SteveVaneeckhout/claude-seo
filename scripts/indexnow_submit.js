#!/usr/bin/env node
/**
 * IndexNow submitter.
 *
 * POSTs a list of URLs to the IndexNow open API (Bing, Yandex, Seznam,
 * Naver consume the same endpoint). Google does NOT consume IndexNow as
 * of 2026 per Gary Illyes (multiple Search Off the Record episodes), so
 * this is specifically a non-Google indexing signal.
 *
 * Setup:
 *   1. Generate a 32+ character host key. Any random string works.
 *   2. Place the key in a file named <key>.txt at the root of your
 *      site, served at https://example.com/<key>.txt — the file body
 *      is the key itself.
 *   3. Pass the key + the key-location URL to this script (or set the
 *      INDEXNOW_KEY and INDEXNOW_KEY_LOCATION env vars).
 *
 * Usage:
 *   node indexnow_submit.js \
 *     --host example.com \
 *     --key abcd1234... \
 *     --key-location https://example.com/abcd1234.txt \
 *     --urls https://example.com/new-post https://example.com/updated-page
 *
 *   # Or read URLs from a file (one per line):
 *   node indexnow_submit.js \
 *     --host example.com --key abcd1234... --key-location https://... \
 *     --urls-file changed.txt
 *
 * Spec: https://www.indexnow.org/documentation
 */

import fs from 'node:fs';

import { URLSafetyError, safeGet, validateUrlStrict } from './url_safety.js';

const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';

export async function submit(host, key, keyLocation, urls, { timeout = 30 } = {}) {
  const urlList = Array.from(urls);
  if (urlList.length === 0) {
    return { ok: false, error: 'empty url list', submitted: 0 };
  }
  if (urlList.length > 10000) {
    return { ok: false, error: 'IndexNow spec caps batch at 10000 URLs', submitted: 0 };
  }
  if (key.length < 8 || key.length > 128) {
    return { ok: false, error: 'key must be 8-128 chars per IndexNow spec', submitted: 0 };
  }

  // Every submitted URL must belong to the declared host.
  const bad = urlList.filter(u => !u.includes(host));
  if (bad.length > 0) {
    return {
      ok: false,
      error: `${bad.length} URLs don't contain host ${JSON.stringify(host)}`,
      examples: bad.slice(0, 3),
      submitted: 0,
    };
  }

  // Validate every submitted URL through url_safety.
  for (const u of urlList) {
    try {
      await validateUrlStrict(u);
    } catch (err) {
      return { ok: false, error: `url_safety refused ${JSON.stringify(u)}: ${err.message}`, submitted: 0 };
    }
  }

  const payload = {
    host,
    key,
    keyLocation,
    urlList,
  };

  let resp;
  try {
    resp = await fetch(INDEXNOW_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout * 1000),
    });
  } catch (err) {
    return { ok: false, error: `HTTP error: ${err.message}`, submitted: 0 };
  }

  const responseText = await resp.text().catch(() => '');

  return {
    ok: resp.status === 200 || resp.status === 202,
    status_code: resp.status,
    submitted: urlList.length,
    endpoint: INDEXNOW_ENDPOINT,
    engines: ['Bing', 'Yandex', 'Seznam', 'Naver'],
    response_body_preview: responseText.slice(0, 200),
  };
}

export async function verifyKeyPublished(host, key, keyLocation) {
  let resp;
  try {
    resp = await safeGet(keyLocation, { signal: AbortSignal.timeout(15000) });
  } catch (err) {
    if (err instanceof URLSafetyError) {
      return { ok: false, error: `url_safety: ${err.message}` };
    }
    return { ok: false, error: `fetch failed: ${err.message}` };
  }

  if (resp.status !== 200) {
    return { ok: false, status_code: resp.status, error: 'keyLocation returned non-200' };
  }

  const body = (await resp.text()).trim();
  if (body !== key) {
    return {
      ok: false,
      status_code: 200,
      error: 'keyLocation contents do not match key',
      expected_length: key.length,
      actual_length: body.length,
    };
  }
  if (!keyLocation.includes(host)) {
    return { ok: false, error: 'keyLocation host does not match declared host' };
  }
  return { ok: true, status_code: 200 };
}

function loadUrls(argUrls, urlsFile) {
  const items = [...(argUrls || [])];
  if (urlsFile) {
    const lines = fs.readFileSync(urlsFile, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) items.push(trimmed);
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('indexnow_submit')
    .description('Submit URLs to IndexNow.')
    .requiredOption('--host <host>', 'Site host (without scheme), e.g. example.com')
    .option('--key <key>', 'IndexNow host key (or set INDEXNOW_KEY).', process.env.INDEXNOW_KEY)
    .option('--key-location <url>', 'Public URL that serves the key file (or set INDEXNOW_KEY_LOCATION).', process.env.INDEXNOW_KEY_LOCATION)
    .option('--urls <urls...>', 'URLs to submit (space-separated).', [])
    .option('--urls-file <path>', 'File path with one URL per line (lines starting with # ignored).')
    .option('--verify-only', 'Check that the key file is published correctly; do not submit.')
    .option('--json', 'JSON output')
    .action(async (opts) => {
      if (!opts.key || !opts.keyLocation) {
        process.stderr.write('Error: --key and --key-location required (or set env vars).\n');
        process.exit(2);
      }

      if (opts.verifyOnly) {
        const result = await verifyKeyPublished(opts.host, opts.key, opts.keyLocation);
        if (opts.json) {
          process.stdout.write(JSON.stringify(result, null, 2) + '\n');
        } else {
          const status = result.ok ? 'OK' : 'FAIL';
          process.stdout.write(`Key verification: ${status}\n`);
          if (result.error) process.stdout.write(`  ${result.error}\n`);
        }
        process.exit(result.ok ? 0 : 1);
      }

      const urls = loadUrls(opts.urls, opts.urlsFile);
      if (urls.length === 0) {
        process.stderr.write('Error: pass at least one URL via --urls or --urls-file.\n');
        process.exit(2);
      }

      // Pre-flight: verify key publication before sending the batch.
      const verify = await verifyKeyPublished(opts.host, opts.key, opts.keyLocation);
      if (!verify.ok) {
        process.stderr.write(`Pre-flight failed: ${verify.error || 'unknown'}\n`);
        if (opts.json) {
          process.stdout.write(JSON.stringify({ ok: false, verify }, null, 2) + '\n');
        }
        process.exit(1);
      }

      const result = await submit(opts.host, opts.key, opts.keyLocation, urls);
      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        const status = result.ok ? 'OK' : 'FAIL';
        process.stdout.write(`IndexNow: ${status} (status=${result.status_code})\n`);
        process.stdout.write(`  Submitted: ${result.submitted} URLs to ${result.endpoint}\n`);
        if (result.engines) {
          process.stdout.write(`  Engines:   ${result.engines.join(', ')}\n`);
        }
        if (!result.ok) {
          process.stdout.write(`  Error: ${result.error || 'see response_body_preview'}\n`);
        }
      }

      process.exit(result.ok ? 0 : 1);
    });

  await program.parseAsync();
}
