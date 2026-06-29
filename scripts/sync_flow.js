#!/usr/bin/env node
/**
 * Sync Flow operational references from GitHub into the seo-flow skill.
 *
 * Usage:
 *   node scripts/sync_flow.js              # sync all files
 *   node scripts/sync_flow.js --dry-run    # report changes without writing
 *   node scripts/sync_flow.js --ref <sha>  # pin to a specific Flow commit
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const API_ROOT = 'https://api.github.com/repos/AgriciDaniel/flow/contents';
const ALLOWED_HOST = 'api.github.com';
const SIZE_LIMIT = 5 * 1024 * 1024;

const PROMPT_STAGES = ['find', 'leverage', 'optimize', 'win', 'local'];
const STATIC_FILES = [
  ['docs/01-framework/flow-framework.md', 'flow-framework.md'],
  ['docs/10-references/bibliography.md', 'bibliography.md'],
];
const LOCK_REL = path.join('skills', 'seo-flow', 'references', 'flow-prompts.lock');

const FLOW_LINK_MAP = {
  '01-framework/flow-framework.md': 'flow-framework.md',
  '10-references/bibliography.md': 'bibliography.md',
  '00-START-HERE.md': '../SKILL.md',
  '06-win/dual-surface-scorecard.md': null,
  '06-win/bofu-and-conversion-content.md': null,
};
const FLOW_LINK_RE = /\[([^\]]+)\]\(([^)]+\.md)\)/g;

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

export function validateGithubUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.hostname !== ALLOWED_HOST) {
    throw new Error(`Blocked request to unexpected host: ${u.hostname} (scheme: ${u.protocol})`);
  }
}

function rewriteFlowLinks(text, targetPath, refsDir) {
  return text.replace(FLOW_LINK_RE, (match, label, href) => {
    for (const [tail, local] of Object.entries(FLOW_LINK_MAP)) {
      if (href.endsWith(tail)) {
        if (local === null) return label;
        const rel = path.relative(path.dirname(targetPath), path.join(refsDir, local));
        return `[${label}](${rel.replace(/\\/g, '/')})`;
      }
    }
    return match;
  });
}

export function baseHeaders() {
  return {
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

export function authedHeaders() {
  const result = spawnSync('gh', ['auth', 'token'], { encoding: 'utf8' });
  if (result.error || result.status !== 0 || !result.stdout.trim()) return baseHeaders();
  return { ...baseHeaders(), 'Authorization': `Bearer ${result.stdout.trim()}` };
}

function contentUrl(filePath, ref) {
  return `${API_ROOT}/${filePath}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
}

async function apiGet(filePath, ref, headers) {
  const url = contentUrl(filePath, ref);
  validateGithubUrl(url);

  const res = await fetch(url, { headers });
  if (res.status === 403 && !headers['Authorization']) {
    const ah = authedHeaders();
    if (ah['Authorization']) return apiGet(filePath, ref, ah);
  }
  if (!res.ok) throw new Error(`GitHub API ${res.status} for ${filePath}`);

  const buf = await res.arrayBuffer();
  if (buf.byteLength > SIZE_LIMIT) throw new Error(`Response for ${filePath} exceeds ${SIZE_LIMIT} bytes`);
  return JSON.parse(Buffer.from(buf).toString('utf8'));
}

async function fetchFile(filePath, ref, headers) {
  const data = await apiGet(filePath, ref, headers);
  return Buffer.from(data.content ?? '', 'base64').toString('utf8');
}

async function listMarkdownFiles(dirPath, ref, headers) {
  const data = await apiGet(dirPath, ref, headers);
  return data
    .filter(item => item.type === 'file' && item.name?.endsWith('.md'))
    .map(item => [item.path, item.name])
    .sort(([, a], [, b]) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

function attributionHeader(today) {
  return `<!-- Source: github.com/AgriciDaniel/flow | License: CC BY 4.0 | Synced: ${today} -->`;
}

function frontmatterValue(lines, key) {
  if (!lines.length || lines[0].trim() !== '---') return '';
  const needle = `${key}:`;
  for (let i = 1; i < lines.length; i++) {
    const stripped = lines[i].trim();
    if (stripped === '---') break;
    if (stripped.toLowerCase().startsWith(needle)) {
      return stripped.slice(needle.length).trim().replace(/^["']|["']$/g, '');
    }
  }
  return '';
}

function bodyAfterFrontmatter(lines) {
  if (!lines.length || lines[0].trim() !== '---') return lines;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return lines.slice(i + 1);
  }
  return lines;
}

function firstH1(lines) {
  for (const line of bodyAfterFrontmatter(lines)) {
    if (line.trim().startsWith('# ')) return line.trim().slice(2).trim();
  }
  return '';
}

function firstDescription(lines) {
  for (const line of bodyAfterFrontmatter(lines)) {
    const s = line.trim();
    if (s && !s.startsWith('#')) return s;
  }
  return '';
}

function promptMeta(stage, filename, raw) {
  const lines = raw.split('\n');
  return {
    stage,
    filename,
    title: frontmatterValue(lines, 'title') || firstH1(lines),
    description: frontmatterValue(lines, 'description') || firstDescription(lines),
  };
}

function escapeCell(v) {
  return String(v).replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
}

function promptReadme(rows) {
  const lines = ['# Flow Prompt Index', '', '| Stage | Filename | Title | Description |', '|---|---|---|---|'];
  for (const row of rows) {
    lines.push(`| ${escapeCell(row.stage)} | ${escapeCell(row.filename)} | ${escapeCell(row.title)} | ${escapeCell(row.description)} |`);
  }
  return lines.join('\n') + '\n';
}

export function sha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function atomicWrite(filePath, content) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function recordWrite(root, filePath, content, dryRun, changes) {
  const resolved = path.resolve(filePath);
  const rootResolved = path.resolve(root);
  if (!resolved.startsWith(rootResolved + path.sep)) {
    throw new Error(`Path traversal blocked: ${resolved} is outside ${rootResolved}`);
  }

  const rel = path.relative(root, filePath).replace(/\\/g, '/');
  changes.hashes[rel] = sha256(content);

  let bucket;
  if (fs.existsSync(filePath)) {
    const current = fs.readFileSync(filePath, 'utf8');
    bucket = current === content ? 'unchanged' : 'updated';
  } else {
    bucket = 'added';
  }
  changes[bucket].push(rel);
  process.stderr.write(`${bucket}: ${rel}\n`);

  if (!dryRun && bucket !== 'unchanged') {
    atomicWrite(filePath, content);
  }
}

export async function sync({ dryRun = false, ref = null } = {}) {
  const refs = path.join(REPO_ROOT, 'skills', 'seo-flow', 'references');
  const today = new Date().toISOString().slice(0, 10);
  const headers = baseHeaders();
  const changes = { added: [], updated: [], unchanged: [], hashes: {} };
  const promptRows = [];

  for (const [source, target] of STATIC_FILES) {
    process.stderr.write(`fetch: ${source}\n`);
    const raw = await fetchFile(source, ref, headers);
    const tpath = path.join(refs, target);
    const content = rewriteFlowLinks(`${attributionHeader(today)}\n${raw}`, tpath, refs);
    recordWrite(REPO_ROOT, tpath, content, dryRun, changes);
  }

  for (const stage of PROMPT_STAGES) {
    const sourceDir = `docs/09-prompts/${stage}`;
    process.stderr.write(`list: ${sourceDir}\n`);
    const files = await listMarkdownFiles(sourceDir, ref, headers);
    for (const [source, filename] of files) {
      process.stderr.write(`fetch: ${source}\n`);
      const raw = await fetchFile(source, ref, headers);
      promptRows.push(promptMeta(stage, filename, raw));
      const target = path.join(refs, 'prompts', stage, filename);
      const content = rewriteFlowLinks(`${attributionHeader(today)}\n${raw}`, target, refs);
      recordWrite(REPO_ROOT, target, content, dryRun, changes);
    }
  }

  recordWrite(REPO_ROOT, path.join(refs, 'prompts', 'README.md'), promptReadme(promptRows), dryRun, changes);

  // Generate SHA-256 lockfile
  const lockPath = path.join(REPO_ROOT, LOCK_REL);
  const lockLines = [
    '# flow-prompts.lock — SHA-256 baseline for synced FLOW prompts',
    `# Ref: ${ref ?? 'HEAD'} | format: <sha256hex>  <rel_path> (sha256sum-compatible)`,
    '',
    ...Object.keys(changes.hashes).sort().map(rel => `${changes.hashes[rel]}  ${rel}`),
  ];
  const lockContent = lockLines.join('\n') + '\n';

  if (fs.existsSync(lockPath)) {
    const oldHashes = {};
    for (const line of fs.readFileSync(lockPath, 'utf8').split('\n')) {
      if (line && !line.startsWith('#')) {
        const parts = line.split('  ', 2);
        if (parts.length === 2) oldHashes[parts[1]] = parts[0];
      }
    }
    const drift = [];
    for (const [rel, h] of Object.entries(changes.hashes).sort()) {
      const old = oldHashes[rel];
      if (!old) drift.push(`  ADDED   ${rel}`);
      else if (old !== h) drift.push(`  CHANGED ${rel}`);
    }
    for (const rel of Object.keys(oldHashes).sort()) {
      if (!changes.hashes[rel]) drift.push(`  REMOVED ${rel}`);
    }
    if (drift.length) {
      process.stderr.write('Lockfile drift detected:\n' + drift.join('\n') + '\n');
    } else {
      process.stderr.write('Lockfile: no drift (all hashes match baseline)\n');
    }
  }

  recordWrite(REPO_ROOT, lockPath, lockContent, dryRun, changes);
  const lockRel = LOCK_REL.replace(/\\/g, '/');
  delete changes.hashes[lockRel];
  for (const bucket of ['added', 'updated', 'unchanged']) {
    const idx = changes[bucket].indexOf(lockRel);
    if (idx !== -1) changes[bucket].splice(idx, 1);
  }

  return changes;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('sync_flow')
    .description('Sync Flow references into skills/seo-flow/references/')
    .option('--dry-run', 'Report changes without writing files')
    .option('--ref <sha>', 'Pin fetches to a Flow commit SHA');

  program.action(async (opts) => {
    try {
      const changes = await sync({ dryRun: opts.dryRun, ref: opts.ref });
      console.log(JSON.stringify(changes, null, 2));
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    }
  });

  program.parseAsync();
}
