/**
 * Tests for v2 content-quality scripts (Node.js port).
 * Ported from test_content_quality.py.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { analyse as analyseQuality } from '../scripts/content_quality.js';
import { humanize } from '../scripts/content_humanize.js';
import { verify } from '../scripts/content_verify.js';
import { loadUpdates, filterUpdates } from '../scripts/seo_updates.js';

// ---------------------------------------------------------------------------
// content_quality
// ---------------------------------------------------------------------------

describe('content_quality.analyse', () => {
  test('empty input flags empty-input and scores 0', () => {
    const result = analyseQuality('');
    assert.deepEqual(result.flags, ['empty-input']);
    assert.equal(result.overall_quality, 0);
  });

  test('filler-heavy text scores low (< 40)', () => {
    const text = (
      "In today's fast-paced world, when it comes to SEO, " +
      "it's important to note that delving into the ever-evolving " +
      "landscape requires us to leverage the power of cutting-edge " +
      "tools. In essence, this guide will dive into the rich tapestry " +
      "of optimization strategies. Needless to say, at the end of the " +
      "day, the bottom line is that we need to revolutionize the way " +
      "we approach search."
    );
    const result = analyseQuality(text);
    assert.ok(result.overall_quality < 40, `expected < 40, got ${result.overall_quality}`);
    assert.ok(result.flags.includes('filler'), `flags: ${result.flags}`);
    assert.ok(result.flags.includes('ai-patterns'), `flags: ${result.flags}`);
    assert.ok(result.filler_score >= 50);
    assert.ok(result.ai_pattern_score >= 40);
  });

  test('rich factual content scores >= 50', () => {
    const text = (
      "On 2025-08-21 Google extended AI Mode to 180 countries. " +
      "The Hreflang spec has not changed since RFC 1034 was clarified " +
      "in 1987 by Paul Mockapetris. Stanford's CRFM published a 312 " +
      "page report measuring 47 vendor models on 18 evaluation tasks. " +
      "John Mueller confirmed via Bluesky on 2025-04-12 that llms.txt " +
      "is not consumed by any Google system. SE Ranking analysed " +
      "300000 domains and found one llms.txt among the top 50 " +
      "most-cited domains, putting the adoption rate at 0.1 percent. " +
      "Robby Stein, Google VP of Search, demonstrated AI Mode " +
      "executing 4 restaurant reservations across Resy and OpenTable " +
      "in a single session. Forrester analysts updated their B2B " +
      "Marketing Wave on 2026-02-04, downgrading 3 vendors that " +
      "previously held Leader positions in the 2024 edition."
    ).repeat(2);
    const result = analyseQuality(text);
    assert.ok(result.overall_quality >= 50, `expected >= 50, got ${result.overall_quality}`);
    assert.ok(!result.flags.includes('filler'), 'should not flag filler');
    assert.ok(result.information_density > 0.2);
  });

  test('thin content gets thin-content flag', () => {
    const result = analyseQuality('Hello world. This is a short page.');
    assert.ok(result.flags.includes('thin-content'));
  });

  const aiPatterns = [
    'delve into',
    'ever-evolving landscape',
    'tapestry of',
    'leverage the power of',
    'leveraging the power of',
    'unlock the potential',
    'in essence,',
  ];
  for (const phrase of aiPatterns) {
    test(`detects AI pattern: "${phrase}"`, () => {
      const text = (phrase + ' example sentence. ').repeat(30);
      const result = analyseQuality(text);
      assert.ok(result.ai_pattern_score > 0);
      const lowMatches = (result.matches?.ai_patterns ?? []).map(m => m.toLowerCase());
      assert.ok(lowMatches.includes(phrase.toLowerCase()),
        `expected "${phrase}" in matches: ${result.matches?.ai_patterns}`);
    });
  }
});

// ---------------------------------------------------------------------------
// content_humanize
// ---------------------------------------------------------------------------

describe('content_humanize.humanize', () => {
  test('removes canonical AI patterns', () => {
    const text = (
      "Let's dive into the ever-evolving landscape of SEO. " +
      "When it comes to ranking, it's important to note that we should " +
      "leverage the power of cutting-edge tools to unlock the potential " +
      "of our content. In essence, this is a game-changer."
    );
    const result = humanize(text);
    assert.ok(result.change_count >= 5, `expected >= 5 changes, got ${result.change_count}`);
    const cleanedLower = result.cleaned.toLowerCase();
    for (const forbidden of [
      'delve into', 'ever-evolving', 'leverage the power of',
      'cutting-edge', 'unlock the potential', 'in essence,', 'game-changer',
    ]) {
      assert.ok(!cleanedLower.includes(forbidden),
        `"${forbidden}" should have been replaced; cleaned: ${result.cleaned}`);
    }
  });

  test('preserves capitalization at sentence start', () => {
    const result = humanize('Delve into our guide.');
    assert.ok(result.cleaned.startsWith('Explore') || result.cleaned.startsWith('Dig') ||
               result.cleaned.startsWith('Investigate') || result.cleaned.startsWith('Learn'),
      `Expected replacement starting with capital; got: ${result.cleaned}`);
  });

  test('idempotent on clean text (no changes)', () => {
    const text = (
      "Google released the December 2025 Core Update on 2025-12-11. " +
      "The rollout took 18 days and showed a measurable eCommerce skew " +
      "according to Amsive's analysis."
    );
    const result = humanize(text);
    assert.equal(result.change_count, 0);
    assert.equal(result.cleaned, text);
  });

  test('collapses extra spaces from deleted phrases', () => {
    const result = humanize('In essence, we ship features.');
    assert.ok(!result.cleaned.startsWith(' '));
    assert.ok(!result.cleaned.includes('  '));
  });
});

// ---------------------------------------------------------------------------
// content_verify
// ---------------------------------------------------------------------------

describe('content_verify.verify', () => {
  test('extracts basic claim kinds', () => {
    const text = (
      "47% of marketers report better results. " +
      "The market reached $3.2 billion by 2025. " +
      "Forrester said the trend will continue. " +
      "The product is 3x faster than alternatives. " +
      "In 2024, adoption doubled."
    );
    const result = verify(text);
    const kinds = new Set(result.claims.map(c => c.kind));
    for (const kind of ['statistic', 'quantity', 'authority', 'temporal', 'comparative']) {
      assert.ok(kinds.has(kind), `expected kind "${kind}" in ${[...kinds]}`);
    }
  });

  test('flags uncited claims (uncited_ratio == 1.0)', () => {
    const result = verify("47% of marketers do X. 60% report success. 80% see growth.");
    assert.equal(result.uncited_count, result.claim_count);
    assert.equal(result.uncited_ratio, 1.0);
  });

  test('accepts markdown link as citation', () => {
    const text =
      "According to a recent study, 47% of marketers do X " +
      "[Source](https://example.com/study).";
    const result = verify(text);
    assert.ok(result.claims.every(c => c.has_citation));
  });

  test('accepts footnote marker as citation', () => {
    const result = verify("Adoption hit 60% in 2025 [^1].");
    assert.ok(result.claims.every(c => c.has_citation));
  });

  test('empty text returns zero claims', () => {
    const result = verify('');
    assert.equal(result.claim_count, 0);
    assert.equal(result.uncited_ratio, 0.0);
  });
});

// ---------------------------------------------------------------------------
// seo_updates
// ---------------------------------------------------------------------------

describe('seo_updates', () => {
  test('data file is valid and has required fields', () => {
    const dataPath = path.join(import.meta.dirname, '..', 'data', 'google-updates.json');
    assert.ok(fs.existsSync(dataPath), `data/google-updates.json not found at ${dataPath}`);
    const data = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    assert.ok('updates' in data, "data file must have 'updates' key");
    assert.ok('source_of_truth' in data, "data file must have 'source_of_truth' key");
    assert.ok(data.source_of_truth.startsWith('https://status.search.google.com/'));
  });

  test('every update entry cites a Google-owned URL', () => {
    const data = loadUpdates();
    const googleHosts = [
      'developers.google.com', 'blog.google', 'status.search.google.com',
      'web.dev', 'services.google.com',
    ];
    const bad = data.updates.filter(entry => {
      const url = entry.source ?? '';
      return !googleHosts.some(h => url.includes(h));
    });
    assert.deepEqual(bad.map(e => e.name), [],
      `Non-Google sources found: ${bad.map(e => `${e.name}: ${e.source}`).join(', ')}`);
  });

  test('unverified entries have primary_source_check and status', () => {
    const data = loadUpdates();
    for (const entry of (data.unverified ?? [])) {
      assert.ok('primary_source_check' in entry, `unverified entry missing primary_source_check: ${entry.name}`);
      assert.ok('status' in entry, `unverified entry missing status: ${entry.name}`);
      assert.ok(entry.primary_source_check.startsWith('https://status.search.google.com/'));
    }
  });

  test('filterUpdates by kind works', () => {
    const data = loadUpdates();
    const cores = filterUpdates(data.updates, { kinds: ['core'] });
    assert.ok(cores.every(u => u.kind === 'core'), 'all filtered entries must be kind=core');
    assert.ok(cores.some(u => u.name.includes('December 2025 Core Update')));
  });

  test('filterUpdates by since year works', () => {
    const data = loadUpdates();
    const since2025 = filterUpdates(data.updates, { since: '2025' });
    assert.ok(since2025.every(u => u.date >= '2025-01-01'));
  });
});
