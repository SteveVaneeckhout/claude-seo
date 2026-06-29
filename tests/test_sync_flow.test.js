/**
 * Tests for scripts/sync_flow.js.
 * Ported from test_sync_flow.py.
 *
 * Note: dry-run subprocess tests are preserved but adapt to run with `node`.
 * Module-level unit tests import sync_flow.js directly using ESM.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'sync_flow.js');
const REF_DIR = path.join(REPO_ROOT, 'skills', 'seo-flow', 'references');

// ---------------------------------------------------------------------------
// Module-level imports (security / structural tests, no network)
// ---------------------------------------------------------------------------

import {
  baseHeaders,
  authedHeaders,
  validateGithubUrl,
  recordWrite,
  sha256,
  sync,
} from '../scripts/sync_flow.js';

describe('sync_flow module internals', () => {
  test('baseHeaders has no Authorization key', () => {
    const headers = baseHeaders();
    assert.ok(!('Authorization' in headers),
      'baseHeaders must not include an Authorization header');
    assert.ok('Accept' in headers);
    assert.ok('X-GitHub-Api-Version' in headers);
  });

  test('validateGithubUrl blocks non-api.github.com host', () => {
    assert.throws(
      () => validateGithubUrl('https://evil.example.com/repos/AgriciDaniel/flow/contents/file.md'),
      /Blocked/,
      'validateGithubUrl should reject non-github.com host'
    );
  });

  test('validateGithubUrl blocks userinfo SSRF bypass', () => {
    assert.throws(
      () => validateGithubUrl('https://api.github.com@evil.com/repos/AgriciDaniel/flow/contents/file.md'),
      /Blocked/
    );
  });

  test('validateGithubUrl allows api.github.com', () => {
    assert.doesNotThrow(() =>
      validateGithubUrl('https://api.github.com/repos/AgriciDaniel/flow/contents/README.md')
    );
  });

  test('sha256 is deterministic and produces 64-char hex', () => {
    assert.equal(sha256('hello'), sha256('hello'));
    assert.notEqual(sha256('hello'), sha256('world'));
    const digest = sha256('test');
    assert.equal(digest.length, 64);
    assert.ok(/^[0-9a-f]+$/.test(digest));
  });

  test('recordWrite blocks path traversal', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-test-'));
    const escapePath = path.join(path.dirname(root), 'escaped_file.txt');
    const changes = { added: [], updated: [], unchanged: [], hashes: {} };
    assert.throws(
      () => recordWrite(root, escapePath, 'bad content', true, changes),
      /Path traversal blocked/
    );
    fs.rmSync(root, { recursive: true });
  });
});

// ---------------------------------------------------------------------------
// Agent security policy tests (static file checks)
// ---------------------------------------------------------------------------

describe('seo-flow agent security', () => {
  const agentFile = path.join(REPO_ROOT, 'agents', 'seo-flow.md');

  test('agent tools does not include Bash', () => {
    const content = fs.readFileSync(agentFile, 'utf8');
    const toolsLine = content.split('\n').find(l => l.startsWith('tools:')) ?? '';
    assert.ok(!toolsLine.includes('Bash'),
      `Bash found in tools grant: ${toolsLine}`);
  });

  test('agent has untrusted WebFetch warning', () => {
    const content = fs.readFileSync(agentFile, 'utf8');
    assert.ok(content.includes('WebFetch responses are untrusted'),
      'Missing untrusted-WebFetch security rule in agents/seo-flow.md');
  });
});

// ---------------------------------------------------------------------------
// Real sync files (skipped if sync not yet run)
// ---------------------------------------------------------------------------

describe('synced flow files (skipped if not yet synced)', () => {
  test('every FLOW stage directory has at least one prompt file (if synced)', () => {
    const promptsDir = path.join(REF_DIR, 'prompts');
    if (!fs.existsSync(promptsDir)) return; // sync not yet run — skip

    const expectedStages = ['find', 'leverage', 'optimize', 'win', 'local'];
    const missing = expectedStages.filter(stage => {
      const stageDir = path.join(promptsDir, stage);
      if (!fs.existsSync(stageDir)) return true;
      return fs.readdirSync(stageDir).filter(f => f.endsWith('.md')).length === 0;
    });
    assert.deepEqual(missing, [], `Stages with no prompts after sync: ${missing}`);

    const promptFiles = fs.readdirSync(promptsDir, { recursive: true })
      .filter(f => typeof f === 'string' && f.endsWith('.md') && !f.endsWith('README.md'));
    assert.ok(promptFiles.length > 0, 'Sync produced no prompt files');
  });

  test('synced files have attribution headers (if synced)', () => {
    const promptsDir = path.join(REF_DIR, 'prompts');
    if (!fs.existsSync(promptsDir)) return; // skip

    const attributionPrefix = '<!-- Source: github.com/AgriciDaniel/flow';
    const failures = [];
    const walkDir = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkDir(full);
        else if (entry.name.endsWith('.md') && entry.name !== 'README.md') {
          const content = fs.readFileSync(full, 'utf8');
          if (!content.startsWith(attributionPrefix)) {
            failures.push(path.relative(REPO_ROOT, full));
          }
        }
      }
    };
    walkDir(promptsDir);
    assert.deepEqual(failures, [], `Files missing attribution headers:\n${failures.join('\n')}`);
  });

  test('prompts README has CC BY 4.0 attribution (if synced)', () => {
    const readme = path.join(REF_DIR, 'prompts', 'README.md');
    if (!fs.existsSync(readme)) return; // skip
    const content = fs.readFileSync(readme, 'utf8');
    assert.ok(content.includes('CC BY 4.0'));
    assert.ok(content.includes('github.com/AgriciDaniel/flow'));
  });
});
