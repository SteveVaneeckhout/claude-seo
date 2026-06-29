/**
 * Cross-platform hook configuration regression tests.
 * Ported from test_cross_platform_hooks.py; updated for Node.js hook architecture.
 *
 * Key changes from Python version:
 *   - hooks.json now calls `node hooks/validate-schema.js` directly (no run-python-hook.js)
 *   - validate-schema.py no longer exists; validate-schema.js replaced it
 *   - run-python-hook.js has been deleted
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const HOOKS_JSON = path.join(REPO_ROOT, 'hooks', 'hooks.json');
const HOOK_SCRIPT = path.join(REPO_ROOT, 'hooks', 'validate-schema.js');
const INSTALL_PS1 = path.join(REPO_ROOT, 'install.ps1');

function postToolHandler() {
  const config = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
  return config.hooks.PostToolUse[0].hooks[0];
}

describe('hooks.json configuration', () => {
  test('schema hook uses node command (not python3 or sh)', () => {
    const handler = postToolHandler();
    assert.equal(handler.type, 'command');
    assert.equal(handler.command, 'node',
      `hooks.json command must be 'node', got '${handler.command}'`);
    assert.ok(!handler.command.includes('$'), 'command must not contain shell variable expansion');
    assert.notEqual(handler.command, 'sh');
    assert.notEqual(handler.command, 'python3');
    assert.notEqual(handler.command, 'python');
  });

  test('schema hook args point to validate-schema.js (not .py or run-python-hook.js)', () => {
    const handler = postToolHandler();
    assert.ok(Array.isArray(handler.args), 'handler.args must be an array');
    const firstArg = handler.args[0];
    assert.ok(firstArg.endsWith('validate-schema.js'),
      `args[0] must end with validate-schema.js, got ${firstArg}`);
    assert.ok(!firstArg.includes('run-python-hook'),
      'args[0] must not reference run-python-hook.js');
    assert.ok(!firstArg.endsWith('.py'),
      'args[0] must not reference a Python file');
  });

  test('schema hook passes file_path placeholder as last arg', () => {
    const handler = postToolHandler();
    const lastArg = handler.args[handler.args.length - 1];
    assert.equal(lastArg, '${tool_input.file_path}',
      `Last arg must be \${tool_input.file_path}, got ${lastArg}`);
    const serialized = JSON.stringify(handler);
    assert.ok(!serialized.includes('$FILE_PATH'),
      'handler must not use $FILE_PATH (use ${tool_input.file_path} instead)');
  });

  test('schema hook uses exec-form (matcher covers Edit and Write)', () => {
    const config = JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8'));
    const matcher = config.hooks.PostToolUse[0].matcher;
    assert.ok(matcher.includes('Edit'), `matcher must include 'Edit', got ${matcher}`);
    assert.ok(matcher.includes('Write'), `matcher must include 'Write', got ${matcher}`);
  });
});

describe('obsolete Python hook files absent', () => {
  test('run-python-hook.js is deleted', () => {
    const launcher = path.join(REPO_ROOT, 'hooks', 'run-python-hook.js');
    assert.ok(!fs.existsSync(launcher),
      'hooks/run-python-hook.js should have been deleted during migration');
  });

  test('validate-schema.py is deleted', () => {
    const pyHook = path.join(REPO_ROOT, 'hooks', 'validate-schema.py');
    assert.ok(!fs.existsSync(pyHook),
      'hooks/validate-schema.py should have been deleted during migration');
  });
});

describe('validate-schema.js hook', () => {
  test('hook exits 0 for a clean HTML file', (t, done) => {
    const node = process.execPath;
    const tmpFile = path.join(REPO_ROOT, 'tests', '_tmp_clean_hook_test.html');
    fs.writeFileSync(tmpFile, '<html><head></head><body>Clean page.</body></html>');
    const proc = spawnSync(node, [HOOK_SCRIPT, tmpFile], { encoding: 'utf8', timeout: 10000 });
    fs.unlinkSync(tmpFile);
    assert.equal(proc.status, 0,
      `validate-schema.js should exit 0 for clean HTML, got ${proc.status}. stderr: ${proc.stderr}`);
    done();
  });

  test('hook exits 2 for a deprecated schema type', (t, done) => {
    const node = process.execPath;
    const tmpFile = path.join(REPO_ROOT, 'tests', '_tmp_schema_hook_test.html');
    fs.writeFileSync(tmpFile,
      '<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"ClaimReview"}</script></head></html>');
    const proc = spawnSync(node, [HOOK_SCRIPT, tmpFile], { encoding: 'utf8', timeout: 10000 });
    fs.unlinkSync(tmpFile);
    assert.equal(proc.status, 2,
      `validate-schema.js should exit 2 for deprecated type, got ${proc.status}`);
    done();
  });
});

describe('install.ps1 Node.js references', () => {
  test('install.ps1 references Node.js (not Python) for core runtime', () => {
    if (!fs.existsSync(INSTALL_PS1)) {
      // Skip if install.ps1 doesn't exist yet
      return;
    }
    const text = fs.readFileSync(INSTALL_PS1, 'utf8');
    assert.ok(text.includes('node') || text.includes('Node') || text.includes('npm'),
      'install.ps1 should reference Node.js/npm for the core runtime');
  });
});
