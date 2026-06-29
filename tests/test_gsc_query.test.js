/**
 * GSC sitemap output regressions (Node.js port).
 * Ported from test_gsc_query.py.
 */
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { listSitemaps, _impl } from '../scripts/gsc_query.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// ---------------------------------------------------------------------------
// Fake service that returns a single sitemap entry
// ---------------------------------------------------------------------------

function makeFakeService() {
  return {
    sitemaps: {
      list: async () => ({
        data: {
          sitemap: [{
            path: 'https://example.com/sitemap.xml',
            lastSubmitted: '2026-01-01T00:00:00Z',
            isPending: false,
            isSitemapsIndex: false,
            type: 'sitemap',
            warnings: 0,
            errors: 0,
            contents: [
              { type: 'web', submitted: 10, indexed: 7 },
              { type: 'image', submitted: 4 },
            ],
          }],
        },
      }),
    },
  };
}

describe('gsc_query.listSitemaps', () => {
  test('strips deprecated indexed counts and points to URL Inspection API', async () => {
    const orig = _impl.buildGscService;
    _impl.buildGscService = async () => makeFakeService();
    try {
      const result = await listSitemaps('sc-domain:example.com');
      assert.equal(result.error, null);
      const sitemap = result.sitemaps[0];
      // 'indexed' must be stripped from all content items
      for (const item of sitemap.contents) {
        assert.ok(!('indexed' in item), `indexed must be removed: ${JSON.stringify(item)}`);
      }
      assert.deepEqual(sitemap.contents[0], { type: 'web', submitted: 10 });
      assert.ok(
        sitemap.indexation_note.includes('URL Inspection API'),
        `expected "URL Inspection API" in note: ${sitemap.indexation_note}`,
      );
    } finally {
      _impl.buildGscService = orig;
    }
  });
});

// ---------------------------------------------------------------------------
// SKILL.md identifies URL Inspection API as indexation truth
// ---------------------------------------------------------------------------

describe('seo-google SKILL.md', () => {
  test('sitemaps section identifies URL Inspection API as indexation truth', () => {
    const skillmd = path.join(REPO_ROOT, 'skills', 'seo-google', 'SKILL.md');
    const text = fs.readFileSync(skillmd, 'utf8');
    const idx = text.indexOf('### `/seo google sitemaps <property>`');
    assert.ok(idx !== -1, 'sitemaps section not found in seo-google/SKILL.md');
    const section = text.slice(idx);
    assert.ok(section.includes('URL Inspection API'), 'section must mention URL Inspection API');
    assert.ok(section.toLowerCase().includes('indexation truth'),
      'section must say "indexation truth"');
  });
});
