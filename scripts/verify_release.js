#!/usr/bin/env node
/**
 * Verify the integrity of a claude-seo checkout against a release manifest.
 *
 * Usage:
 *   node scripts/verify_release.js path/to/release-manifest.json
 *   node scripts/verify_release.js path/to/release-manifest.json --json
 *
 * Exit 0 = all files match; exit 1 = mismatch or missing files.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

export function verify(manifestPath, root = REPO_ROOT) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expected = manifest.files ?? {};

  const mismatched = [];
  const missing = [];

  for (const [rel, expectedSha] of Object.entries(expected).sort()) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      missing.push(rel);
      continue;
    }
    const actualSha = sha256File(abs);
    if (actualSha !== expectedSha) {
      mismatched.push({ path: rel, expected: expectedSha, actual: actualSha });
    }
  }

  return {
    ok: mismatched.length === 0 && missing.length === 0,
    manifest: {
      version: manifest.version ?? null,
      tag: manifest.tag ?? null,
      commit: manifest.commit ?? null,
      generated_at: manifest.generated_at ?? null,
      tree_sha256: manifest.tree_sha256 ?? null,
    },
    checked: Object.keys(expected).length,
    mismatched,
    missing,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('verify_release')
    .description('Verify a claude-seo checkout against a release manifest')
    .argument('<manifest>', 'Path to release-manifest.json')
    .option('--root <path>', 'Repository root to verify', REPO_ROOT)
    .option('--json', 'Emit a JSON report instead of human-readable text');

  program.action((manifestArg, opts) => {
    if (!fs.existsSync(manifestArg)) {
      process.stderr.write(`Error: manifest not found: ${manifestArg}\n`);
      process.exit(2);
    }

    const result = verify(manifestArg, opts.root);

    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      const m = result.manifest;
      const status = result.ok ? 'OK' : 'FAIL';
      console.log(`Verification: ${status}`);
      console.log(`  Manifest version: ${m.version}  tag: ${m.tag}`);
      console.log(`  Manifest commit:  ${m.commit}`);
      console.log(`  Generated at:     ${m.generated_at}`);
      console.log(`  Tree SHA-256:     ${m.tree_sha256}`);
      console.log(`  Files checked:    ${result.checked}`);
      if (result.mismatched.length) {
        console.log(`\n  Mismatched (${result.mismatched.length}):`);
        for (const row of result.mismatched) {
          console.log(`    - ${row.path}`);
          console.log(`        expected: ${row.expected}`);
          console.log(`        actual:   ${row.actual}`);
        }
      }
      if (result.missing.length) {
        console.log(`\n  Missing (${result.missing.length}):`);
        for (const p of result.missing) console.log(`    - ${p}`);
      }
    }

    process.exit(result.ok ? 0 : 1);
  });

  program.parseAsync();
}
