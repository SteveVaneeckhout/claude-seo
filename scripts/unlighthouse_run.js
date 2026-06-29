#!/usr/bin/env node
/**
 * Thin wrapper around the Unlighthouse CLI (https://unlighthouse.dev).
 *
 * Validates the target URL, then invokes unlighthouse-ci with sensible
 * defaults (mobile, 200 routes max, JSON output). Returns the parsed
 * ci-result.json so agents can ingest the result without re-running.
 *
 * Usage:
 *   node scripts/unlighthouse_run.js https://example.com
 *   node scripts/unlighthouse_run.js https://example.com --json
 *   node scripts/unlighthouse_run.js https://example.com --device desktop
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateUrlStrict } from './url_safety.js';

const UNLIGHTHOUSE_PIN = 'unlighthouse@0.13.5';

function checkNode() {
  const result = spawnSync('npx', ['--version'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    return 'npx not found on PATH. Install Node.js 18+ (https://nodejs.org) and re-run.';
  }
  return null;
}

export async function run(target, {
  device = 'mobile',
  maxRoutes = 200,
  outputDir = null,
  timeout = 600_000,
} = {}) {
  let safeUrl;
  try {
    [safeUrl] = await validateUrlStrict(target);
  } catch (err) {
    return { ok: false, error: `url_safety: ${err.message}` };
  }

  const nodeErr = checkNode();
  if (nodeErr) return { ok: false, error: nodeErr };

  const outDir = outputDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'claude-seo-unlighthouse-'));
  fs.mkdirSync(outDir, { recursive: true });

  const cmd = [
    '--yes', '--package', UNLIGHTHOUSE_PIN, 'unlighthouse-ci',
    '--site', safeUrl,
    '--device', device,
    '--output-path', outDir,
    '--build-static-files',
    '--scanner', JSON.stringify({ maxRoutes }),
  ];

  const proc = spawnSync('npx', cmd, { encoding: 'utf8', timeout });

  if (proc.error) {
    return { ok: false, error: `npx invocation failed: ${proc.error.message}`, output_dir: outDir };
  }
  if (proc.signal === 'SIGTERM') {
    return { ok: false, error: `unlighthouse timed out after ${timeout / 1000}s`, output_dir: outDir };
  }

  const summaryPath = path.join(outDir, 'ci-result.json');
  let summary = {};
  if (fs.existsSync(summaryPath)) {
    try {
      summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    } catch (err) {
      return { ok: false, error: `ci-result.json invalid JSON: ${err.message}`, output_dir: outDir };
    }
  }

  return {
    ok: proc.status === 0,
    exit_code: proc.status,
    target: safeUrl,
    output_dir: outDir,
    summary,
    stdout_tail: (proc.stdout ?? '').slice(-2000),
    stderr_tail: (proc.stderr ?? '').slice(-2000),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('unlighthouse_run')
    .description('Run Unlighthouse (multi-page Lighthouse) on a site')
    .argument('<target>', 'Site URL to crawl (https://example.com)')
    .option('--device <device>', 'mobile or desktop', 'mobile')
    .option('--max-routes <n>', 'Cap the crawl at N URLs', '200')
    .option('--output-dir <path>', 'Directory for the HTML/JSON report (default temp)')
    .option('--timeout <s>', 'Subprocess timeout in seconds', '600')
    .option('--json', 'Output as JSON');

  program.action(async (target, opts) => {
    const result = await run(target, {
      device: opts.device,
      maxRoutes: parseInt(opts.maxRoutes, 10),
      outputDir: opts.outputDir,
      timeout: parseInt(opts.timeout, 10) * 1000,
    });

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const status = result.ok ? 'OK' : 'FAIL';
      console.log(`Unlighthouse: ${status}`);
      console.log(`  Target:     ${result.target ?? target}`);
      console.log(`  Output dir: ${result.output_dir}`);
      if (result.error) {
        console.log(`  Error:      ${result.error}`);
      } else if (result.summary) {
        const scores = result.summary.scores ?? result.summary.score ?? {};
        for (const [k, v] of Object.entries(scores)) {
          console.log(`  ${k.padEnd(14)} ${v}`);
        }
      }
    }

    process.exit(result.ok ? 0 : 1);
  });

  program.parseAsync();
}
