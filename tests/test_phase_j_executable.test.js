/**
 * Tests for Phase J executable layer (Node.js port).
 * Ported from test_phase_j_executable.py.
 *
 *   scripts/ucp_check.js       — UCP profile discovery + validation
 *   scripts/iptc_ai_label.js   — IPTC DigitalSourceType audit + inject
 *   scripts/agent_ux_check.js  — agent-friendly page scorer
 *   scripts/render_page.js     — result-shape contract
 */
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  KNOWN_CAPABILITIES,
  discoveryUrlFor,
  parseProfile,
} from '../scripts/ucp_check.js';
import {
  IPTC_VOCAB,
  exiftoolAvailable,
  audit,
  inject,
} from '../scripts/iptc_ai_label.js';
import {
  analyzeHtml,
  analyzeAccessibilityTree,
  score,
} from '../scripts/agent_ux_check.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const RENDER_PAGE_SRC = path.join(REPO_ROOT, 'scripts', 'render_page.js');

// ---------------------------------------------------------------------------
// ucp_check
// ---------------------------------------------------------------------------

describe('ucp_check', () => {
  test('discoveryUrlFor normalizes to well-known', () => {
    assert.equal(
      discoveryUrlFor('https://store.example.com'),
      'https://store.example.com/.well-known/ucp',
    );
    assert.equal(
      discoveryUrlFor('store.example.com'),
      'https://store.example.com/.well-known/ucp',
    );
    assert.equal(
      discoveryUrlFor('https://store.example.com/path/here'),
      'https://store.example.com/.well-known/ucp',
    );
  });

  test('parseProfile rejects malformed JSON', () => {
    const report = parseProfile('{ not json');
    assert.equal(report.valid_json, false);
    assert.ok(report.issues.some(i => i.includes('invalid-json')));
  });

  test('parseProfile accepts valid minimal profile', () => {
    const payload = JSON.stringify({
      version: '1.0',
      merchant: { name: 'Example Co.', id: 'MC-42' },
      capabilities: [{
        id: 'dev.ucp.shopping.checkout',
        version: '1.0',
        endpoint: 'https://api.example.com/ucp/checkout',
      }],
    });
    const report = parseProfile(payload);
    assert.equal(report.valid_json, true);
    assert.equal(report.version, '1.0');
    assert.deepEqual(report.merchant, { name: 'Example Co.', id: 'MC-42' });
    assert.equal(report.capabilities.length, 1);
    assert.equal(report.capabilities[0].id, 'dev.ucp.shopping.checkout');
    assert.deepEqual(report.issues, []);
  });

  test('parseProfile flags missing fields and unknown capability', () => {
    const payload = JSON.stringify({
      capabilities: [
        { id: 'dev.ucp.unknown.thing' },
        { version: '1.0', endpoint: 'https://api.example.com/x' },
      ],
    });
    const report = parseProfile(payload);
    assert.ok(report.issues.includes('missing-version'));
    assert.ok(report.issues.includes('missing-merchant'));
    assert.ok(report.unknown_capabilities.includes('dev.ucp.unknown.thing'));
    assert.ok(report.capabilities[0].issues.includes('missing-version'));
    assert.ok(report.capabilities[0].issues.includes('missing-endpoint'));
    assert.ok(report.capabilities[1].issues.includes('missing-id'));
  });

  test('parseProfile rejects non-object root', () => {
    const report = parseProfile(JSON.stringify(['not', 'an', 'object']));
    assert.ok(report.issues.includes('profile-not-object'));
  });

  test('KNOWN_CAPABILITIES covers core commerce verbs', () => {
    for (const cap of [
      'dev.ucp.shopping.checkout',
      'dev.ucp.shopping.fulfillment',
      'dev.ucp.shopping.discount',
    ]) {
      assert.ok(cap in KNOWN_CAPABILITIES, `missing: ${cap}`);
    }
  });
});

// ---------------------------------------------------------------------------
// iptc_ai_label
// ---------------------------------------------------------------------------

describe('iptc_ai_label', () => {
  test('IPTC_VOCAB contains required Merchant Center value', () => {
    assert.ok('trainedAlgorithmicMedia' in IPTC_VOCAB);
    const uri = IPTC_VOCAB['trainedAlgorithmicMedia'];
    assert.ok(uri.startsWith('https://cv.iptc.org/'));
    assert.ok(uri.endsWith('/trainedAlgorithmicMedia'));
  });

  test('audit reports target-not-found', () => {
    const report = audit(path.join(os.tmpdir(), 'nope_does_not_exist.jpg'));
    assert.deepEqual(report.summary, { error: 'target-not-found' });
  });

  test('audit reports exiftool-not-installed (stub image)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iptc-test-'));
    const img = path.join(tmp, 'a.jpg');
    fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    try {
      // Only run if exiftool is actually missing
      if (!exiftoolAvailable()) {
        const report = audit(img);
        assert.deepEqual(report.summary, { error: 'exiftool-not-installed' });
      } else {
        // exiftool present — skip this specific check
      }
    } finally {
      fs.rmSync(tmp, { recursive: true });
    }
  });

  test('inject rejects unknown source_type', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iptc-test-'));
    const img = path.join(tmp, 'a.jpg');
    fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    try {
      const out = inject(img, 'totallyMadeUpType');
      assert.equal(out.ok, false);
      assert.ok(out.error.includes('unknown source_type'));
    } finally {
      fs.rmSync(tmp, { recursive: true });
    }
  });

  test('inject reports exiftool-not-installed when unavailable', () => {
    if (exiftoolAvailable()) return; // skip if exiftool is actually present
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iptc-test-'));
    const img = path.join(tmp, 'a.jpg');
    fs.writeFileSync(img, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    try {
      const out = inject(img, 'trainedAlgorithmicMedia');
      assert.equal(out.ok, false);
      assert.equal(out.error, 'exiftool-not-installed');
    } finally {
      fs.rmSync(tmp, { recursive: true });
    }
  });
});

// ---------------------------------------------------------------------------
// agent_ux_check
// ---------------------------------------------------------------------------

describe('agent_ux_check', () => {
  test('analyzeHtml counts semantic tags and widgets', () => {
    const html = `
    <html><body>
      <nav><a href="/x">x</a></nav>
      <main>
        <button>Click</button>
        <button>Other</button>
        <div onclick="doThing()">Fake button</div>
      </main>
    </body></html>`;
    const findings = analyzeHtml(html);
    assert.equal(findings.real_buttons, 2);
    assert.equal(findings.real_anchors, 1);
    assert.equal(findings.div_onclick_widgets, 1);
    assert.ok(findings.semantic_landmarks >= 2);
  });

  test('analyzeHtml detects unlabeled inputs', () => {
    const html = `
    <form>
      <label for="email">Email</label>
      <input id="email" type="email">
      <input id="phone" type="tel">
    </form>`;
    const findings = analyzeHtml(html);
    assert.equal(findings.inputs_without_label, 1);
    assert.ok(findings.inputs_without_aria >= 1);
  });

  test('analyzeAccessibilityTree handles null input', () => {
    const findings = analyzeAccessibilityTree(null);
    assert.equal(findings.tree_present, false);
    assert.equal(findings.total_nodes, 0);
  });

  test('analyzeAccessibilityTree counts roles and names', () => {
    const tree = {
      role: 'WebArea', name: 'Example',
      children: [
        { role: 'button', name: 'Submit' },
        { role: 'button', name: '' },
        { role: 'link', name: 'Home' },
        { role: 'generic', name: '', children: [{ role: 'generic', name: '' }] },
      ],
    };
    const findings = analyzeAccessibilityTree(tree);
    assert.equal(findings.tree_present, true);
    assert.equal(findings.role_button, 2);
    assert.equal(findings.role_link, 1);
    assert.equal(findings.role_generic, 2);
    assert.equal(findings.unnamed_interactive, 1);
    assert.equal(findings.total_nodes, 6);
  });

  test('score returns 100 on well-optimised page', () => {
    const htmlFindings = {
      real_buttons: 5, real_anchors: 10, div_onclick_widgets: 0,
      semantic_landmarks: 3, inputs_without_aria: 0, inputs_without_label: 0,
    };
    const a11yFindings = {
      tree_present: true, total_nodes: 50, interactive_nodes: 15,
      role_button: 5, role_link: 10, role_generic: 10, unnamed_interactive: 0,
    };
    const scored = score(htmlFindings, a11yFindings);
    assert.equal(scored.score, 100);
    assert.deepEqual(scored.issues, []);
  });

  test('score deducts for div onclick and unnamed interactives', () => {
    const htmlFindings = {
      real_buttons: 0, real_anchors: 0, div_onclick_widgets: 3,
      semantic_landmarks: 1, inputs_without_aria: 0, inputs_without_label: 0,
    };
    const a11yFindings = {
      tree_present: true, total_nodes: 20, interactive_nodes: 5,
      role_button: 0, role_link: 0, role_generic: 2, unnamed_interactive: 2,
    };
    const scored = score(htmlFindings, a11yFindings);
    assert.ok(scored.score < 100);
    assert.ok(scored.issues.some(i => i.toLowerCase().includes('div onclick')));
    assert.ok(scored.issues.some(i => i.toLowerCase().includes('accessible name')));
  });
});

// ---------------------------------------------------------------------------
// render_page source-level checks (replaces inspect.getsource)
// ---------------------------------------------------------------------------

describe('render_page CLI source', () => {
  test('source exposes --a11y-tree flag', () => {
    const src = fs.readFileSync(RENDER_PAGE_SRC, 'utf8');
    assert.ok(src.includes('--a11y-tree'), 'missing --a11y-tree in source');
    assert.ok(src.includes('extract_accessibility') || src.includes('extractAccessibility'),
      'missing extractAccessibility in source');
  });
});
