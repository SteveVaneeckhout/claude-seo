/**
 * Tests for v2 Checkpoint 5 deliverables (Node.js port).
 * Ported from test_parasite_risk_and_extensions.py.
 *
 *   scripts/parasite_risk.js
 *   extensions/<name>/  (structure check for 5 extensions)
 *   skills/seo-geo/references/llmstxt-evidence.md
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { subfolder, classify, auditPage } from '../scripts/parasite_risk.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function row(url, { third = 0, commerce = 0, affiliate = 0 } = {}) {
  return { url, third_party_hits: third, commerce_hits: commerce, affiliate_link_hits: affiliate };
}

// ---------------------------------------------------------------------------
// parasite_risk
// ---------------------------------------------------------------------------

describe('parasite_risk.subfolder', () => {
  test('extracts first path segment', () => {
    assert.equal(subfolder('https://news.example.com/reviews/x'), '/reviews/');
    assert.equal(subfolder('https://news.example.com/'), '/');
    assert.equal(subfolder('https://news.example.com'), '/');
  });
});

describe('parasite_risk.classify', () => {
  test('flags high-risk review section', () => {
    const rows = [
      row('https://news.example.com/reviews/a', { commerce: 5, affiliate: 12 }),
      row('https://news.example.com/reviews/b', { commerce: 6, affiliate: 14 }),
      row('https://news.example.com/world/u', { commerce: 0, affiliate: 0 }),
    ];
    const report = classify(rows);
    assert.equal(report['/reviews/'].risk, 'high');
    assert.ok(report['/reviews/'].flags.includes('commercial-intent-skew'));
    assert.ok(report['/reviews/'].flags.includes('affiliate-density'));
    assert.equal(report['/world/'].risk, 'low');
  });

  test('flags high on third-party authorship', () => {
    const rows = [
      row('https://example.com/partner/a', { third: 2 }),
      row('https://example.com/partner/b', { third: 3 }),
    ];
    const report = classify(rows);
    assert.equal(report['/partner/'].risk, 'high');
    assert.ok(report['/partner/'].flags.includes('third-party-authorship-density'));
  });

  test('detects drift (commerce rate > 2x site mean)', () => {
    const rows = [
      row('https://example.com/news/a', { commerce: 0 }),
      row('https://example.com/news/b', { commerce: 0 }),
      row('https://example.com/about/x', { commerce: 0 }),
      row('https://example.com/contact/y', { commerce: 0 }),
      row('https://example.com/deals/p', { commerce: 1 }),
    ];
    const report = classify(rows);
    assert.ok(report['/deals/'].flags.includes('commercial-intent-drift'));
    assert.ok(['medium', 'high'].includes(report['/deals/'].risk));
  });
});

describe('parasite_risk.auditPage', () => {
  test('counts pattern hits', () => {
    const html = (
      "<p>Partner Content from Acme</p>" +
      "<a href='https://amzn.to/3xyz?tag=aff123'>Buy Now</a>" +
      "<a href='https://example.com/x?utm_source=affil'>compare prices</a>"
    );
    const row_result = auditPage('https://x.example/', html);
    assert.ok(row_result.third_party_hits >= 1);
    assert.ok(row_result.commerce_hits >= 1);
    assert.ok(row_result.affiliate_link_hits >= 1);
  });
});

// ---------------------------------------------------------------------------
// Extension structural integrity
// ---------------------------------------------------------------------------

const EXTENSIONS = [
  ['ahrefs', 'seo-ahrefs'],
  ['seranking', 'seo-seranking'],
  ['profound', 'seo-profound'],
  ['bing-webmaster', 'seo-bing'],
  ['unlighthouse', 'seo-unlighthouse'],
];

describe('extension structure', () => {
  for (const [name, skillDir] of EXTENSIONS) {
    const base = path.join(REPO_ROOT, 'extensions', name);

    test(`${name} has install, skill, and docs`, () => {
      if (!fs.existsSync(base)) return; // extension not present — skip
      assert.ok(fs.existsSync(path.join(base, 'install.sh')), `${name}/install.sh missing`);
      assert.ok(fs.existsSync(path.join(base, 'install.ps1')), `${name}/install.ps1 missing`);
      assert.ok(
        fs.existsSync(path.join(base, 'skills', skillDir, 'SKILL.md')),
        `${name}/skills/${skillDir}/SKILL.md missing`,
      );
      assert.ok(fs.existsSync(path.join(base, 'uninstall.sh')), `${name}/uninstall.sh missing`);
      const docsDir = path.join(base, 'docs');
      assert.ok(fs.existsSync(docsDir), `${name}/docs/ missing`);
      assert.ok(
        fs.readdirSync(docsDir).some(f => f.endsWith('.md')),
        `${name}/docs/ has no Markdown file`,
      );
    });

    test(`${name} install.sh is executable`, () => {
      const install = path.join(base, 'install.sh');
      if (!fs.existsSync(install)) return;
      const mode = fs.statSync(install).mode;
      assert.ok(mode & 0o100, `${name}/install.sh must be user-executable`);
    });

    test(`${name} SKILL.md has required frontmatter`, () => {
      const skillmd = path.join(base, 'skills', skillDir, 'SKILL.md');
      if (!fs.existsSync(skillmd)) return;
      const text = fs.readFileSync(skillmd, 'utf8');
      const head = text.startsWith('---') ? text.split('---')[1] : '';
      assert.ok(head.includes(`name: ${skillDir}`), `${name}: frontmatter name must be ${skillDir}`);
      assert.ok(head.includes('description:'), `${name}: missing description`);
      assert.ok(head.includes('metadata:'), `${name}: missing metadata block`);
    });
  }

  test('all extension install.sh and uninstall.sh are executable', () => {
    const extRoot = path.join(REPO_ROOT, 'extensions');
    if (!fs.existsSync(extRoot)) return;
    const failures = [];
    for (const entry of fs.readdirSync(extRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const scriptName of ['install.sh', 'uninstall.sh']) {
        const script = path.join(extRoot, entry.name, scriptName);
        if (!fs.existsSync(script)) continue;
        const mode = fs.statSync(script).mode;
        if (!(mode & 0o100)) failures.push(`${entry.name}/${scriptName}`);
      }
    }
    assert.deepEqual(failures, [],
      `Extension scripts missing user-exec bit:\n  ${failures.join('\n  ')}`);
  });
});

// ---------------------------------------------------------------------------
// llms.txt evidence reference
// ---------------------------------------------------------------------------

describe('llmstxt evidence', () => {
  test('evidence file exists and cites primary sources', () => {
    const p = path.join(REPO_ROOT, 'skills', 'seo-geo', 'references', 'llmstxt-evidence.md');
    assert.ok(fs.existsSync(p), `missing: ${p}`);
    const text = fs.readFileSync(p, 'utf8');
    for (const source of ['John Mueller', 'Gary Illyes', 'SE Ranking', 'OtterlyAI']) {
      assert.ok(text.includes(source), `evidence file must cite ${source}`);
    }
    assert.ok(
      text.toLowerCase().includes('not currently consumed') ||
      text.toLowerCase().includes('no ai system'),
      'evidence must explicitly state non-consumption',
    );
  });
});
