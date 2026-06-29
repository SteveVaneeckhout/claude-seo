#!/usr/bin/env node
/**
 * QRG-aligned content quality detector.
 *
 * Scores a block of text against the three lowest-rating triggers from
 * Google's January 23, 2025 Quality Rater Guidelines update:
 *
 *   - §4.6.5 Scaled content abuse
 *   - §4.6.6 Lowest rating triggered when all/most MC is AI-generated
 *   - §4.6 Filler content: padding phrases, generic transitions
 *
 * Output JSON:
 * {
 *   "filler_score":        0..100 (higher = more filler-like)
 *   "ai_pattern_score":    0..100 (higher = more AI-pattern hits)
 *   "information_density": 0.0..1.0 (entities + numbers per token)
 *   "repetition_score":    0..100 (higher = more repetition)
 *   "overall_quality":     0..100 (composite, higher is better)
 *   "flags":               [...],
 *   "matches":             { "filler": [...], "ai_patterns": [...] },
 *   "tokens":              int,
 *   "unique_tokens":       int
 * }
 *
 * CLI:
 *   node content_quality.js draft.md
 *   cat text.txt | node content_quality.js --json
 */

import fs from 'node:fs';
import path from 'node:path';

// Padding / filler phrases that QRG §4.6 flags as "little-to-no value"
const FILLER_PHRASES = [
  "it's important to note that",
  'in this article, we\'ll explore',
  'in this article we will explore',
  "in today's fast-paced world",
  "in today's digital age",
  "in today's competitive landscape",
  'needless to say',
  'at the end of the day',
  'when it comes to',
  'when all is said and done',
  'in the realm of',
  'in the world of',
  'the bottom line is',
  'without further ado',
  'first and foremost',
  'last but not least',
  "for what it's worth",
  'it goes without saying',
  'as we all know',
  'the truth is that',
  'the fact of the matter is',
  'more often than not',
  "let's dive in",
  "let's dive into",
  "let's take a closer look",
  "let's take a deeper look",
];

// LLM-typical phrasings (Wikipedia AI Cleanup catalogue, CC BY-SA 4.0;
// also used by ivankuznetsov/claude-seo, MIT).
const AI_PATTERNS = [
  'delve into',
  'delve deeper into',
  'in the ever-evolving',
  'ever-evolving landscape',
  'ever-changing landscape',
  'in the dynamic landscape',
  'navigating the',
  'navigate the complexities',
  'tapestry of',
  'rich tapestry',
  'intricate tapestry',
  'embark on a journey',
  'embarking on this',
  'a testament to',
  'a beacon of',
  'the cornerstone of',
  'a cornerstone of',
  'at the heart of',
  'at its core',
  'in essence,',
  'in conclusion,',
  'ultimately,',
  'moreover,',
  'furthermore,',
  "however, it's worth noting",
  "it's worth noting that",
  'by leveraging',
  'leverage the power of',
  'leveraging the power of',
  'harness the power of',
  'unlock the potential',
  'unlock the full potential',
  'the realm of possibilities',
  'open up a world of',
  'a world of possibilities',
  'elevate your',
  'transform your',
  'revolutionize the way',
  'game-changer',
  'game-changing',
  'cutting-edge',
  'state-of-the-art',
  'in summary,',
  'to summarize,',
  'to put it simply,',
  'in a nutshell,',
];

const TOKEN_RE = /[A-Za-z][A-Za-z'-]*/g;
const NUMBER_RE = /\b\d+(?:[.,]\d+)?(?:%|st|nd|rd|th)?\b/g;
// Capitalised multi-word names: rough proper-noun heuristic
const ENTITY_RE = /\b(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+)\b/g;

/**
 * Return all patterns that appear at least once in text (case-insensitive).
 * @param {string} text
 * @param {string[]} patterns
 * @returns {string[]}
 */
function countPhraseHits(text, patterns) {
  const lowered = text.toLowerCase();
  return patterns.filter(p => lowered.includes(p));
}

/**
 * Bigram repetition: fraction of bigrams that recur more than once.
 * @param {string[]} tokens - lowercase tokens
 * @returns {number} 0.0..1.0
 */
function repetitionScore(tokens) {
  if (tokens.length < 4) return 0.0;
  const bigramMap = new Map();
  for (let i = 0; i < tokens.length - 1; i++) {
    const bg = `${tokens[i]} ${tokens[i + 1]}`;
    bigramMap.set(bg, (bigramMap.get(bg) || 0) + 1);
  }
  const repeated = [...bigramMap.values()].filter(v => v > 1).length;
  return repeated / Math.max(1, bigramMap.size);
}

/**
 * Score a body of text against the QRG quality heuristics.
 * @param {string} text
 * @returns {object}
 */
export function analyse(text) {
  if (!text || !text.trim()) {
    return {
      filler_score: 0,
      ai_pattern_score: 0,
      information_density: 0.0,
      repetition_score: 0,
      overall_quality: 0,
      flags: ['empty-input'],
      matches: { filler: [], ai_patterns: [] },
      tokens: 0,
      unique_tokens: 0,
    };
  }

  const rawTokens = text.match(TOKEN_RE) || [];
  const tokens = rawTokens.map(t => t.toLowerCase());
  const nTokens = tokens.length;
  const unique = new Set(tokens).size;

  const fillerHits = countPhraseHits(text, FILLER_PHRASES);
  const aiHits = countPhraseHits(text, AI_PATTERNS);

  // Density: entities + numbers per 100 tokens
  const entities = (text.match(ENTITY_RE) || []).length;
  const numbers = (text.match(NUMBER_RE) || []).length;
  const densityPer100 = (entities + numbers) * 100.0 / Math.max(1, nTokens);
  const informationDensity = Math.min(1.0, densityPer100 / 10.0);

  const repFraction = repetitionScore(tokens);
  const repScore = Math.round(repFraction * 100);

  // Scale to per-1000 tokens
  const scale = Math.max(1.0, nTokens / 1000.0);
  const fillerPerKt = fillerHits.length / scale;
  const aiPerKt = aiHits.length / scale;

  const fillerScore = Math.min(100, Math.round(fillerPerKt * 25));
  const aiPatternScore = Math.min(100, Math.round(aiPerKt * 15));

  const flags = [];
  if (fillerScore >= 50) flags.push('filler');
  if (aiPatternScore >= 40) flags.push('ai-patterns');
  if (informationDensity < 0.20) flags.push('low-density');
  if (repScore >= 30) flags.push('repetitive');
  if (nTokens < 300) flags.push('thin-content');

  // Composite: invert penalty signals
  const overall = (
    (100 - fillerScore) * 0.25 +
    (100 - aiPatternScore) * 0.25 +
    informationDensity * 100 * 0.25 +
    (100 - repScore) * 0.15 +
    Math.min(100, nTokens / 10.0) * 0.10
  );

  return {
    filler_score: fillerScore,
    ai_pattern_score: aiPatternScore,
    information_density: Math.round(informationDensity * 1000) / 1000,
    repetition_score: repScore,
    overall_quality: Math.round(overall),
    flags,
    matches: { filler: fillerHits, ai_patterns: aiHits },
    tokens: nTokens,
    unique_tokens: unique,
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('content_quality')
    .description('QRG-aligned content quality scorer.')
    .argument('[source]', "Path to a text/HTML file, or '-' to read stdin (default '-')", '-')
    .option('--json', 'Emit JSON to stdout.')
    .option(
      '--threshold <n>',
      'Exit non-zero if overall_quality is below this (default 60)',
      (v) => parseInt(v, 10),
      60,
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

    const result = analyse(text);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Overall quality:       ${result.overall_quality}/100`);
      console.log(`  Filler score:        ${result.filler_score}/100 (higher = worse)`);
      console.log(`  AI-pattern score:    ${result.ai_pattern_score}/100 (higher = worse)`);
      console.log(`  Information density: ${result.information_density.toFixed(2)}`);
      console.log(`  Repetition:          ${result.repetition_score}/100 (higher = worse)`);
      console.log(`  Tokens:              ${result.tokens} (${result.unique_tokens} unique)`);
      if (result.flags.length > 0) {
        console.log(`  Flags:               ${result.flags.join(', ')}`);
      }
      if (result.matches.filler.length > 0) {
        const extra = result.matches.filler.length > 5 ? ' ...' : '';
        console.log(`  Filler hits:         ${result.matches.filler.slice(0, 5).join(', ')}${extra}`);
      }
      if (result.matches.ai_patterns.length > 0) {
        const extra = result.matches.ai_patterns.length > 5 ? ' ...' : '';
        console.log(`  AI-pattern hits:     ${result.matches.ai_patterns.slice(0, 5).join(', ')}${extra}`);
      }
    }

    process.exit(result.overall_quality >= opts.threshold ? 0 : 1);
  });

  await program.parseAsync();
}
