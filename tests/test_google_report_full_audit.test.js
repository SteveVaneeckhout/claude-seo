/**
 * Full audit report generation from non-Google audit data (Node.js port).
 * Ported from test_google_report_full_audit.py.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateReport } from '../scripts/google_report.js';

const AUDIT_DATA = {
  summary: {
    health_score: 82,
    business_type: 'SaaS',
    top_findings: [
      { title: 'Canonical mismatch', severity: 'Critical' },
      'Thin service pages',
    ],
    quick_wins: ['Add missing meta descriptions'],
  },
  categories: [
    {
      name: 'Technical SEO',
      score: 74,
      what_works: ['HTTPS is enabled', 'Robots.txt is reachable'],
      findings: [{
        title: 'Canonical mismatch',
        severity: 'Critical',
        description: 'Homepage canonical points to a staging URL.',
        recommendation: 'Set canonical to the production HTTPS URL.',
      }],
    },
    {
      name: 'Content Quality',
      score: 68,
      what_works: ['Clear product positioning'],
      findings: [{
        title: 'Thin comparison pages',
        severity: 'High',
        description: 'Several pages have fewer than 300 words.',
      }],
    },
  ],
  action_plan: {
    phases: [
      {
        name: 'Phase 1: Indexing Fixes',
        timeframe: 'Week 1',
        items: ['Fix canonical mismatch', 'Resubmit sitemap'],
      },
      {
        name: 'Phase 2: Content Expansion',
        timeframe: 'Weeks 2-3',
        items: ['Expand comparison page copy'],
      },
    ],
  },
};

describe('google_report.generateReport (full audit, HTML output)', () => {
  test('HTML includes summary categories and roadmap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-test-'));
    try {
      const result = await generateReport('full', AUDIT_DATA, 'example.com', tmpDir, 'html');
      assert.equal(result.error, null, `generateReport failed: ${result.error}`);
      assert.ok(result.files && result.files.length > 0, 'expected at least one output file');

      const htmlPath = result.files[0];
      const html = fs.readFileSync(htmlPath, 'utf8');

      assert.ok(html.includes('Executive Summary'), 'missing Executive Summary');
      assert.ok(html.includes('SaaS'), 'missing business_type SaaS');
      assert.ok(html.includes('Technical SEO'), 'missing Technical SEO category');
      assert.ok(html.includes('What Works') || html.includes('what_works') || html.includes('HTTPS'), 'missing What Works section');
      assert.ok(html.includes('Canonical mismatch'), 'missing finding: Canonical mismatch');
      assert.ok(html.includes('Action Plan') || html.includes('action_plan') || html.includes('Phase 1'), 'missing Action Plan');
      assert.ok(html.includes('Phase 1: Indexing Fixes'), 'missing Phase 1: Indexing Fixes');
      assert.ok(html.includes('Content Quality'), 'missing Content Quality category');
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });
});
