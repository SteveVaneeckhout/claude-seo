#!/usr/bin/env node
/**
 * Cross-platform portability lint for SKILL.md files.
 *
 * claude-seo skills run under Claude Code, but also Cursor / Cursor Cloud
 * Agents / Google Antigravity / Gemini CLI / OpenAI Codex CLI / Cline /
 * Aider. Walks every SKILL.md under skills/ and extensions/ and reports
 * portability findings.
 *
 * Severity:
 *   error   - a harness will outright reject the file
 *   warning - the file works but loses information in a non-Claude harness
 *   info    - noteworthy but harmless
 *
 * Exit code 0 if no errors; 1 otherwise.
 *
 * Usage:
 *   node scripts/portability_check.js
 *   node scripts/portability_check.js --json
 *   node scripts/portability_check.js --strict   # warnings also fail
 */

import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const NAME_RE = /^[a-z][a-z0-9-]{1,62}[a-z0-9]$/;
const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---/;

/**
 * Find every SKILL.md under skills/ and extensions/.
 * @returns {string[]} Sorted list of absolute paths.
 */
export function findSkillFiles() {
  const paths = [];
  for (const root of ['skills', 'extensions']) {
    const base = path.join(REPO_ROOT, root);
    if (!fs.existsSync(base)) continue;
    collectSkillMds(base, paths);
  }
  return paths.sort();
}

/**
 * Recursively collect SKILL.md files under a directory.
 * @param {string} dir
 * @param {string[]} out
 */
function collectSkillMds(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch { return; }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSkillMds(fullPath, out);
    } else if (entry.isFile() && entry.name === 'SKILL.md') {
      out.push(fullPath);
    }
  }
}

/**
 * Light YAML-ish frontmatter parser. Does not require any YAML library.
 * Handles scalar string values and an opaque 'metadata:' indented block.
 *
 * @param {string} text - Full file content
 * @returns {object|null} Parsed fields, or null if no frontmatter found.
 */
function parseFrontmatter(text) {
  const m = FRONTMATTER_RE.exec(text);
  if (!m) return null;

  const body = m[1];
  const fields = {};
  let inMetadata = false;
  const metadataBuf = [];

  for (const line of body.split('\n')) {
    if (!line.trim()) continue;

    if (line.startsWith(' ') || line.startsWith('\t')) {
      if (inMetadata) metadataBuf.push(line);
      continue;
    }

    if (!line.includes(':')) continue;

    const colonIdx = line.indexOf(':');
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();

    if (key === 'metadata') {
      inMetadata = true;
      metadataBuf.length = 0;
      fields['metadata'] = ''; // placeholder
    } else {
      inMetadata = false;
      fields[key] = value.replace(/^['"]|['"]$/g, '');
    }
  }

  if (metadataBuf.length > 0) {
    fields['metadata'] = metadataBuf.join('\n').trim();
  }

  return fields;
}

/**
 * Check one SKILL.md file for portability issues.
 * @param {string} filePath
 * @returns {object[]} Array of finding objects.
 */
export function checkOne(filePath) {
  const findings = [];
  let relpath;
  try {
    relpath = path.relative(REPO_ROOT, filePath);
  } catch {
    relpath = filePath;
  }

  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    findings.push({
      severity: 'error',
      path: relpath,
      rule: 'io-error',
      message: `cannot read: ${err.message}`,
    });
    return findings;
  }

  const frontmatter = parseFrontmatter(text);
  if (frontmatter === null) {
    findings.push({
      severity: 'error',
      path: relpath,
      rule: 'no-frontmatter',
      message: 'SKILL.md must open with a YAML --- block',
    });
    return findings;
  }

  // name
  const name = (frontmatter.name || '').trim();
  if (!name) {
    findings.push({
      severity: 'error',
      path: relpath,
      rule: 'missing-name',
      message: "frontmatter must declare a 'name'",
    });
  } else if (!NAME_RE.test(name)) {
    findings.push({
      severity: 'error',
      path: relpath,
      rule: 'name-not-kebab-case',
      message:
        `name ${JSON.stringify(name)} must be kebab-case ` +
        '(lowercase, hyphens, no leading/trailing dash)',
    });
  }

  // description
  const description = (frontmatter.description || '').trim();
  if (!description) {
    findings.push({
      severity: 'error',
      path: relpath,
      rule: 'missing-description',
      message: "frontmatter must declare a 'description'",
    });
  } else if (description.length > 1024) {
    findings.push({
      severity: 'warning',
      path: relpath,
      rule: 'long-description',
      message:
        `description is ${description.length} chars ` +
        '(Codex truncates above 1024; Cursor truncates above 2048)',
    });
  }

  // tools
  const tools = frontmatter.tools || '';
  if (tools && tools.includes('#')) {
    findings.push({
      severity: 'warning',
      path: relpath,
      rule: 'tools-has-inline-comment',
      message:
        'Cline + Codex may include the comment in the tool name. ' +
        'Move comments below the frontmatter.',
    });
  }

  // metadata.version
  if (frontmatter.metadata) {
    if (!frontmatter.metadata.includes('version')) {
      findings.push({
        severity: 'info',
        path: relpath,
        rule: 'metadata-without-version',
        message:
          "metadata block present but no version field; claude-seo's manifest test expects " +
          'metadata.version on every skill',
      });
    }
  }

  return findings;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('portability_check')
    .description('Cross-platform portability lint for claude-seo SKILL.md files.')
    .option('--json', 'Output as JSON')
    .option('--strict', 'Treat warnings as errors (exit 1).');

  program.action((opts) => {
    const paths = findSkillFiles();
    const allFindings = [];
    for (const p of paths) {
      allFindings.push(...checkOne(p));
    }

    const errorCount = allFindings.filter(f => f.severity === 'error').length;
    const warningCount = allFindings.filter(f => f.severity === 'warning').length;
    const infoCount = allFindings.filter(f => f.severity === 'info').length;

    if (opts.json) {
      console.log(JSON.stringify({
        skills_checked: paths.length,
        errors: errorCount,
        warnings: warningCount,
        info: infoCount,
        findings: allFindings,
      }, null, 2));
    } else {
      console.log(`Portability lint: ${paths.length} SKILL.md files checked`);
      console.log(`  errors:   ${errorCount}`);
      console.log(`  warnings: ${warningCount}`);
      console.log(`  info:     ${infoCount}`);
      for (const f of allFindings) {
        console.log(`  [${f.severity.padEnd(8)}] ${f.path} :: ${f.rule}`);
        console.log(`           ${f.message}`);
      }
    }

    const fail = errorCount > 0 || (opts.strict && warningCount > 0);
    process.exit(fail ? 1 : 0);
  });

  await program.parseAsync();
}
