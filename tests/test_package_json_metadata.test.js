/**
 * Package metadata and configuration guards (Node.js port).
 * Replaces test_pyproject_metadata.py (pyproject.toml deleted in v3.0.0).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

describe('package.json metadata', () => {
  test('package.json exists and has required author and keywords', () => {
    const pkgPath = path.join(REPO_ROOT, 'package.json');
    assert.ok(fs.existsSync(pkgPath), 'package.json missing');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    assert.ok(pkg.author, 'package.json must have author field');
    const authorStr = typeof pkg.author === 'string'
      ? pkg.author
      : JSON.stringify(pkg.author);
    assert.ok(
      authorStr.includes('Daniel Agrici') || authorStr.includes('agricidaniel'),
      `expected author to include Daniel Agrici, got: ${authorStr}`,
    );
    for (const keyword of ['seo', 'claude-code', 'schema-markup', 'e-e-a-t', 'geo']) {
      assert.ok(
        (pkg.keywords || []).includes(keyword),
        `package.json must include keyword: ${keyword}`,
      );
    }
  });

  test('package.json has node >= 24.15.0 engine requirement', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.engines?.node, 'package.json must declare engines.node');
    assert.ok(
      pkg.engines.node.includes('24') || pkg.engines.node.includes('>=24'),
      `engines.node must require Node 24+, got: ${pkg.engines.node}`,
    );
  });

  test('package.json is ESM (type: module)', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.type, 'module', 'package.json must set "type": "module"');
  });

  test('package.json version is 3.0.0', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '3.0.0', `expected version 3.0.0, got ${pkg.version}`);
  });

  test('package.json version matches plugin.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const pluginPath = path.join(REPO_ROOT, '.claude-plugin', 'plugin.json');
    if (!fs.existsSync(pluginPath)) return;
    const plugin = JSON.parse(fs.readFileSync(pluginPath, 'utf8'));
    assert.equal(
      pkg.version,
      plugin.version,
      `package.json version (${pkg.version}) must match plugin.json version (${plugin.version})`,
    );
  });
});
