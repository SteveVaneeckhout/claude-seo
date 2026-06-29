/**
 * Static instruction guards for full audit persistence and SPA wiring.
 * Ported from test_audit_instructions.py; updated .py references to .js.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

describe('seo-audit SKILL.md', () => {
  let text;
  test('loads seo-audit SKILL.md', () => {
    text = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'seo-audit', 'SKILL.md'), 'utf8');
    assert.ok(text.length > 0);
  });

  test('starts audit Process with render_page.js --mode auto', () => {
    const t = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'seo-audit', 'SKILL.md'), 'utf8');
    const process = t.slice(t.indexOf('## Process'), t.indexOf('## Crawl Configuration'));
    assert.ok(process.includes('scripts/render_page.js'),
      'seo-audit Process must reference scripts/render_page.js');
    assert.ok(process.includes('--mode auto'),
      'seo-audit Process must include --mode auto');
    assert.ok(!process.includes('scripts/fetch_page.js` to retrieve HTML'),
      'seo-audit Process must not fallback to fetch_page.js for HTML retrieval');
  });

  test('requires persistent artifacts', () => {
    const t = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'seo-audit', 'SKILL.md'), 'utf8');
    for (const artifact of ['FULL-AUDIT-REPORT.md', 'ACTION-PLAN.md', 'audit-data.json', 'findings/', 'screenshots/']) {
      assert.ok(t.includes(artifact), `seo-audit SKILL.md must mention ${artifact}`);
    }
    assert.ok(t.includes('{domain}-audit'), 'seo-audit SKILL.md must mention {domain}-audit');
  });

  test('report command keeps outputs in audit dir', () => {
    const t = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'seo-audit', 'SKILL.md'), 'utf8');
    assert.ok(t.includes('--output-dir {domain}-audit/'),
      'seo-audit SKILL.md must mention --output-dir {domain}-audit/');
  });
});

describe('agent script references (updated to .js)', () => {
  test('audit agents reference renderer or capture script (.js)', () => {
    const expectations = {
      'seo-performance.md': 'render_page.js',
      'seo-visual.md': 'capture_screenshot.js',
      'seo-technical.md': 'render_page.js',
      'seo-content.md': 'render_page.js',
      'seo-schema.md': 'render_page.js',
    };
    const errors = [];
    for (const [filename, marker] of Object.entries(expectations)) {
      const t = fs.readFileSync(path.join(REPO_ROOT, 'agents', filename), 'utf8');
      if (!t.includes(marker)) {
        errors.push(`${filename} must mention ${marker}`);
      }
    }
    assert.deepEqual(errors, []);
  });

  test('audit agents document output_dir and findings/ contract', () => {
    const filenames = [
      'seo-performance.md', 'seo-visual.md', 'seo-technical.md',
      'seo-content.md', 'seo-schema.md', 'seo-sitemap.md',
      'seo-geo.md', 'seo-local.md', 'seo-maps.md', 'seo-google.md',
      'seo-backlinks.md', 'seo-cluster.md', 'seo-sxo.md',
      'seo-drift.md', 'seo-ecommerce.md',
    ];
    const errors = [];
    for (const filename of filenames) {
      const t = fs.readFileSync(path.join(REPO_ROOT, 'agents', filename), 'utf8');
      if (!t.includes('output_dir')) errors.push(`${filename} missing output_dir`);
      if (!t.includes('findings/')) errors.push(`${filename} missing findings/`);
    }
    assert.deepEqual(errors, []);
  });
});
