#!/usr/bin/env node
/**
 * Claim extractor + citation-gap detector.
 *
 * Surfaces verifiable claims in a body of text and reports which ones
 * lack a nearby citation marker. Designed for the v2 /seo content verify
 * workflow: a fact-check pass on drafts before publish.
 *
 * Output JSON:
 * {
 *   "claims": [
 *     {
 *       "text": "...",
 *       "kind": "statistic|quantity|authority|temporal|comparative",
 *       "position": <char offset>,
 *       "has_citation": bool,
 *       "nearby_citation": "..." or null
 *     }
 *   ],
 *   "claim_count": int,
 *   "uncited_count": int,
 *   "uncited_ratio": 0..1
 * }
 *
 * CLI:
 *   node content_verify.js draft.md
 *   cat draft.md | node content_verify.js --json
 */

import fs from 'node:fs';
import path from 'node:path';

// Claim patterns: each [regex, label]
// Order matters — first match wins for overlapping spans.
const CLAIM_PATTERNS = [
  [
    /\b\d+(?:\.\d+)?\s*%\s+of\s+[a-zA-Z]+(?:\s+[a-zA-Z]+){0,4}/gi,
    'statistic',
  ],
  [
    /\b\d+(?:\.\d+)?\s*%\b/g,
    'statistic',
  ],
  [
    /\$\s?\d+(?:\.\d+)?\s*(?:million|billion|trillion|k|M|B)\b/gi,
    'quantity',
  ],
  [
    /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\s+\w+/gi,
    'quantity',
  ],
  [
    /\b\d+(?:\.\d+)?\s*(?:million|billion|trillion)\b/gi,
    'quantity',
  ],
  [
    /\baccording\s+to\s+(?:a\s+)?(?:[A-Z][a-z]+\s+){1,4}(?:study|report|survey|analysis|paper)\b/g,
    'authority',
  ],
  [
    /\b(?:Forrester|Gartner|McKinsey|Pew|Nielsen|Statista|Deloitte|Edelman|MIT|Stanford|Harvard|Wharton)\s+(?:said|reports?|found|noted)/gi,
    'authority',
  ],
  [
    /\bin\s+(?:19|20)\d{2}\b/gi,
    'temporal',
  ],
  [
    /\bby\s+20\d{2}\b/gi,
    'temporal',
  ],
  [
    /\b\d+(?:\.\d+)?\s*(?:x|times)\s+(?:more|less|faster|slower|higher|lower|better|worse)\b/gi,
    'comparative',
  ],
  [
    /\b(?:twice|thrice|half)\s+as\s+\w+/gi,
    'comparative',
  ],
];

// Citation markers we look for in a +/-200 char window around each claim
const CITATION_PATTERNS = [
  /\[[^\]]+\]\(https?:\/\/[^)]+\)/,               // markdown link
  /<a\s+[^>]*href=["']https?:\/\/[^"']+["']/,      // HTML link
  /\[\^?\d+\]/,                                     // footnote [1] or [^1]
  /@type\s*:\s*["']Citation["']/,                   // schema.org Citation
  /\b(?:source\s*:|via\s*:|see\s+also\s*:|cited\s+(?:in|by)|according\s+to|per)\s+[A-Z]/i,
];

/**
 * Return the matched citation text if any citation pattern hits within
 * window chars of position, otherwise null.
 * @param {string} text
 * @param {number} position
 * @param {number} [window]
 * @returns {string|null}
 */
function hasCitationNear(text, position, window = 200) {
  const start = Math.max(0, position - window);
  const end = Math.min(text.length, position + window);
  const snippet = text.slice(start, end);
  for (const pattern of CITATION_PATTERNS) {
    const m = pattern.exec(snippet);
    if (m) return m[0].slice(0, 80);
  }
  return null;
}

/**
 * Find every claim-like span; mark whether each has a nearby citation.
 * @param {string} text
 * @returns {object[]}
 */
export function extractClaims(text) {
  const foundSpans = []; // [start, end, label]

  for (const [re, label] of CLAIM_PATTERNS) {
    // Reset lastIndex since we compile global regexes
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const mStart = m.index;
      const mEnd = m.index + m[0].length;
      // Skip if an earlier (more specific) pattern already covered this span
      const overlaps = foundSpans.some(
        ([s, e]) => (s <= mStart && mStart < e) || (s < mEnd && mEnd <= e),
      );
      if (overlaps) continue;
      foundSpans.push([mStart, mEnd, label]);
    }
  }

  // Sort by start position
  foundSpans.sort(([a], [b]) => a - b);

  return foundSpans.map(([start, end, label]) => {
    const cite = hasCitationNear(text, start);
    return {
      text: text.slice(start, end).trim(),
      kind: label,
      position: start,
      has_citation: cite !== null,
      nearby_citation: cite,
    };
  });
}

/**
 * Verify claims in text and return a summary.
 * @param {string} text
 * @returns {object}
 */
export function verify(text) {
  const claims = extractClaims(text);
  const uncited = claims.filter(c => !c.has_citation);
  return {
    claims,
    claim_count: claims.length,
    uncited_count: uncited.length,
    uncited_ratio: claims.length > 0 ? Math.round(uncited.length / claims.length * 1000) / 1000 : 0.0,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('content_verify')
    .description('Claim + citation-gap detector for content drafts.')
    .argument('[source]', "File path or '-' for stdin (default '-')", '-')
    .option('--json', 'Output as JSON')
    .option(
      '--threshold <n>',
      'Exit non-zero if uncited_ratio > threshold (default 0.4)',
      (v) => parseFloat(v),
      0.4,
    );

  program.action(async (source, opts) => {
    let text;
    if (source === '-') {
      const chunks = [];
      process.stdin.on('data', d => chunks.push(d));
      await new Promise(resolve => process.stdin.on('end', resolve));
      text = Buffer.concat(chunks.map(c => Buffer.isBuffer(c) ? c : Buffer.from(c))).toString('utf8');
    } else {
      text = fs.readFileSync(path.resolve(source), 'utf8');
    }

    const result = verify(text);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Claims:          ${result.claim_count}`);
      console.log(`Uncited:         ${result.uncited_count}`);
      console.log(`Uncited ratio:   ${result.uncited_ratio.toFixed(2)}`);
      for (const c of result.claims) {
        const mark = c.has_citation ? 'yes' : ' no';
        console.log(`  [${mark} ${c.kind.padEnd(11)}] ${JSON.stringify(c.text)}`);
      }
    }

    process.exit(result.uncited_ratio <= opts.threshold ? 0 : 1);
  });

  await program.parseAsync();
}
