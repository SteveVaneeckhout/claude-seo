#!/usr/bin/env node
/**
 * Generate a SHA-256 manifest of every git-tracked file in the repository.
 *
 * The manifest is published alongside each release tag so users and install
 * scripts can verify a checkout against the maintainer's signed record.
 *
 * Usage:
 *   node scripts/release_sign.js > release-manifest.json
 *   node scripts/release_sign.js --compare old.json new.json
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function git(...args) {
  const result = spawnSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function gitOrNull(...args) {
  try { return git(...args); } catch { return null; }
}

function trackedFiles() {
  return git('ls-files').split('\n').filter(Boolean).sort();
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  h.update(buf);
  return h.digest('hex');
}

function readPluginVersion() {
  try {
    const p = path.join(REPO_ROOT, '.claude-plugin', 'plugin.json');
    return JSON.parse(fs.readFileSync(p, 'utf8')).version ?? 'unknown';
  } catch { return 'unknown'; }
}

export function buildManifest(files = null) {
  if (!files) files = trackedFiles();

  const hashes = {};
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    hashes[rel] = sha256File(abs);
  }

  const treeInput = Object.entries(hashes).sort(([a], [b]) => a.localeCompare(b))
    .map(([p, sha]) => `${sha}  ${p}\n`).join('');
  const treeSha = crypto.createHash('sha256').update(treeInput, 'utf8').digest('hex');

  return {
    version: readPluginVersion(),
    tag: gitOrNull('describe', '--tags', '--exact-match') ?? '(uncommitted)',
    commit: gitOrNull('rev-parse', 'HEAD') ?? '(uncommitted)',
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    files: hashes,
    tree_sha256: treeSha,
  };
}

export function compare(oldManifest, newManifest) {
  const oldFiles = oldManifest.files ?? {};
  const newFiles = newManifest.files ?? {};
  const oldKeys = new Set(Object.keys(oldFiles));
  const newKeys = new Set(Object.keys(newFiles));
  return {
    added: [...newKeys].filter(k => !oldKeys.has(k)).sort(),
    removed: [...oldKeys].filter(k => !newKeys.has(k)).sort(),
    changed: [...newKeys].filter(k => oldKeys.has(k) && oldFiles[k] !== newFiles[k]).sort(),
    tree_sha256_old: oldManifest.tree_sha256 ?? null,
    tree_sha256_new: newManifest.tree_sha256 ?? null,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('release_sign')
    .description('Generate or compare claude-seo release SHA-256 manifests')
    .option('--compare <old> <new>', 'Diff two manifests instead of generating')
    .option('--indent <n>', 'JSON indentation', '2');

  program.argument('[old]', 'Old manifest path (with --compare)');
  program.argument('[new]', 'New manifest path (with --compare)');

  program.action(async (_a, _b, opts) => {
    const indent = parseInt(opts.indent ?? '2', 10);
    const args = program.args;

    if (args.length === 2) {
      const oldM = JSON.parse(fs.readFileSync(args[0], 'utf8'));
      const newM = JSON.parse(fs.readFileSync(args[1], 'utf8'));
      process.stdout.write(JSON.stringify(compare(oldM, newM), null, indent) + '\n');
      return;
    }

    const manifest = buildManifest();
    process.stdout.write(JSON.stringify(manifest, null, indent) + '\n');
  });

  program.parseAsync();
}
