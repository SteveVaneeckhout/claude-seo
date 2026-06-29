/**
 * Tests for portability_check.js and AGENTS.md multi-platform instructions.
 * Ported from test_portability.py; updated for Node.js module interface.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkOne, findSkillFiles } from '../scripts/portability_check.js';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

describe('portability_check module', () => {
  test('whole repo passes portability lint (0 errors)', () => {
    const paths = findSkillFiles();
    assert.ok(paths.length > 0, 'expected at least one SKILL.md in skills/');
    const errors = [];
    for (const p of paths) {
      for (const finding of checkOne(p)) {
        if (finding.severity === 'error') errors.push(finding);
      }
    }
    assert.deepEqual(errors, [],
      `${errors.length} portability errors:\n  ` +
      errors.map(e => `${e.path}: ${e.rule}: ${e.message}`).join('\n  '));
  });

  test('flags missing frontmatter', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pc-test-'));
    const bad = path.join(dir, 'SKILL.md');
    writeFileSync(bad, '# Skill without frontmatter\n\nBody.\n');
    const findings = checkOne(bad);
    const rules = findings.map(f => f.rule);
    assert.ok(rules.includes('no-frontmatter'));
    rmSync(dir, { recursive: true });
  });

  test('flags missing name', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pc-test-'));
    const bad = path.join(dir, 'SKILL.md');
    writeFileSync(bad, '---\ndescription: example\n---\n\nbody');
    const findings = checkOne(bad);
    assert.ok(findings.some(f => f.rule === 'missing-name'));
    rmSync(dir, { recursive: true });
  });

  test('flags camelCase name', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pc-test-'));
    const bad = path.join(dir, 'SKILL.md');
    writeFileSync(bad, '---\nname: badCamelCase\ndescription: example\n---\nbody');
    const findings = checkOne(bad);
    assert.ok(findings.some(f => f.rule === 'name-not-kebab-case'));
    rmSync(dir, { recursive: true });
  });

  test('flags missing description', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pc-test-'));
    const bad = path.join(dir, 'SKILL.md');
    writeFileSync(bad, '---\nname: seo-x\n---\nbody');
    const findings = checkOne(bad);
    assert.ok(findings.some(f => f.rule === 'missing-description'));
    rmSync(dir, { recursive: true });
  });

  test('warns on inline comment in tools', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pc-test-'));
    const bad = path.join(dir, 'SKILL.md');
    writeFileSync(bad,
      '---\nname: seo-x\ndescription: x\n' +
      'tools: Read, Bash  # bash needed for analyse\n---\nbody');
    const findings = checkOne(bad);
    assert.ok(findings.some(f => f.severity === 'warning' && f.rule === 'tools-has-inline-comment'));
    rmSync(dir, { recursive: true });
  });

  test('clean skill returns no findings', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pc-test-'));
    const ok = path.join(dir, 'SKILL.md');
    writeFileSync(ok,
      '---\nname: seo-clean\n' +
      'description: A clean skill with no portability issues.\n' +
      'metadata:\n  version: "1.9.9"\n' +
      '---\n\nBody.\n');
    const findings = checkOne(ok);
    assert.deepEqual(findings, []);
    rmSync(dir, { recursive: true });
  });
});

describe('AGENTS.md multi-platform coverage', () => {
  let text;
  test('setup: load AGENTS.md', () => {
    text = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    assert.ok(text.length > 0);
  });

  test('covers all target platforms', () => {
    const t = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    for (const harness of ['Cursor', 'Gemini CLI', 'Codex', 'Cline', 'Aider', 'Antigravity']) {
      assert.ok(t.includes(harness), `AGENTS.md must mention ${harness}`);
    }
  });

  test('documents portability_check.js', () => {
    const t = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    assert.ok(t.includes('portability_check.js'),
      'AGENTS.md must reference portability_check.js (not .py)');
  });

  test('tool mapping table includes Codex, Cline, Aider columns', () => {
    const t = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
    for (const tool of ['Read', 'Write', 'Edit', 'Bash', 'WebFetch']) {
      assert.ok(t.includes(tool), `AGENTS.md mapping table must include ${tool}`);
    }
    for (const col of ['Codex', 'Cline', 'Aider']) {
      assert.ok(t.includes(col), `AGENTS.md mapping table must include ${col} column`);
    }
  });
});
