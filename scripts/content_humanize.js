#!/usr/bin/env node
/**
 * AI-pattern remover. Rewrites filler / AI-typical phrasings into
 * direct prose. Conservative by design: only replaces phrases listed in
 * REPLACEMENTS. Unknown idiom? Leave it alone.
 *
 * Attribution: Replacement table aligns with Wikipedia "AI Cleanup" catalogue
 * (CC BY-SA 4.0) and ivankuznetsov/claude-seo's 24-pattern list (MIT).
 *
 * CLI:
 *   node scripts/content_humanize.js draft.md -o cleaned.md
 *   cat draft.md | node scripts/content_humanize.js --json
 */

import fs from 'node:fs';
import path from 'node:path';

// Each entry: [pattern (string), replacement (string), label (string)]
// Patterns are compiled with re.IGNORECASE.
const REPLACEMENTS = [
  [String.raw`\bdelve\s+deeper\s+into\b`, 'explore', 'delve-deeper-into'],
  [String.raw`\bdelve\s+into\b`, 'explore', 'delve-into'],
  [String.raw`\bin\s+the\s+ever-evolving\s+landscape\s+of\b`, 'in', 'ever-evolving-landscape'],
  [String.raw`\bin\s+the\s+ever-evolving\s+world\s+of\b`, 'in', 'ever-evolving-world'],
  [String.raw`\bever-evolving\b`, 'changing', 'ever-evolving'],
  [String.raw`\bever-changing\b`, 'changing', 'ever-changing'],
  [String.raw`\bnavigating\s+the\s+complexities\s+of\b`, 'handling', 'navigating-complexities'],
  [String.raw`\btapestry\s+of\b`, 'range of', 'tapestry-of'],
  [String.raw`\b(rich|intricate|complex)\s+tapestry\b`, 'range', 'rich-tapestry'],
  [String.raw`\bembark\s+on\s+a\s+journey\b`, 'begin', 'embark-journey'],
  [String.raw`\ba\s+testament\s+to\b`, 'evidence of', 'testament-to'],
  [String.raw`\ba\s+beacon\s+of\b`, 'a leader in', 'beacon-of'],
  [String.raw`\b(the\s+|a\s+)?cornerstone\s+of\b`, 'central to', 'cornerstone-of'],
  [String.raw`\bat\s+the\s+heart\s+of\b`, 'central to', 'at-the-heart-of'],
  [String.raw`\bin\s+essence,\s*`, '', 'in-essence'],
  [String.raw`\bin\s+conclusion,\s*`, '', 'in-conclusion'],
  [String.raw`\bultimately,\s*`, '', 'ultimately-comma'],
  [String.raw`\bmoreover,\s*`, '', 'moreover-comma'],
  [String.raw`\bfurthermore,\s*`, '', 'furthermore-comma'],
  [String.raw`\bhowever,\s+it'?s\s+worth\s+noting\s+that\b`, 'however,', 'worth-noting-clause'],
  [String.raw`\bit'?s\s+worth\s+noting\s+that\b`, 'note:', 'worth-noting'],
  [String.raw`\bby\s+leveraging\b`, 'by using', 'by-leveraging'],
  [String.raw`\bleverage\s+the\s+power\s+of\b`, 'use', 'leverage-power'],
  [String.raw`\bleveraging\s+the\s+power\s+of\b`, 'using', 'leveraging-power'],
  [String.raw`\bharness\s+the\s+power\s+of\b`, 'use', 'harness-power'],
  [String.raw`\bunlock\s+(?:the\s+(?:full\s+)?)?potential\b`, 'use', 'unlock-potential'],
  [String.raw`\bopen\s+up\s+a\s+world\s+of\b`, 'enable', 'open-world'],
  [String.raw`\ba\s+world\s+of\s+possibilities\b`, 'options', 'world-possibilities'],
  [String.raw`\belevate\s+your\b`, 'improve your', 'elevate-your'],
  [String.raw`\btransform\s+your\b`, 'improve your', 'transform-your'],
  [String.raw`\brevolutionize\s+the\s+way\b`, 'change how', 'revolutionize-the-way'],
  [String.raw`\bgame-?changer\b`, 'important', 'game-changer'],
  [String.raw`\bcutting-?edge\b`, 'modern', 'cutting-edge'],
  [String.raw`\bstate-of-the-art\b`, 'modern', 'state-of-the-art'],
  [String.raw`\bin\s+summary,\s*`, '', 'in-summary'],
  [String.raw`\bto\s+summarize,\s*`, '', 'to-summarize'],
  [String.raw`\bto\s+put\s+it\s+simply,\s*`, '', 'to-put-simply'],
  [String.raw`\bin\s+a\s+nutshell,\s*`, '', 'in-nutshell'],
  [String.raw`\bit'?s\s+important\s+to\s+note\s+that\b`, 'note:', 'important-note'],
  [
    String.raw`\bin\s+today'?s\s+(fast-paced|digital|competitive)\s+(world|age|landscape)\b`,
    'today',
    'today-cliche',
  ],
  [String.raw`\bneedless\s+to\s+say,?\s*`, '', 'needless-to-say'],
  [String.raw`\bat\s+the\s+end\s+of\s+the\s+day\b`, 'ultimately', 'end-of-the-day'],
  [String.raw`\bwhen\s+it\s+comes\s+to\b`, 'for', 'when-it-comes-to'],
  [String.raw`\bfirst\s+and\s+foremost,?\s*`, 'first,', 'first-and-foremost'],
  [String.raw`\blast\s+but\s+not\s+least,?\s*`, 'finally,', 'last-but-not-least'],
  [String.raw`\blet'?s\s+dive\s+(in|into)\b`, 'starting with', 'let-us-dive'],
  [String.raw`\blet'?s\s+take\s+a\s+(closer|deeper)\s+look\b`, 'look at', 'let-us-take-look'],
];

// Pre-compile patterns
const COMPILED_PATTERNS = REPLACEMENTS.map(([p, repl, label]) => [
  new RegExp(p, 'gi'),
  repl,
  label,
]);

/**
 * If the original starts with an uppercase letter, capitalise the replacement.
 * @param {string} matchText
 * @param {string} replacement
 * @returns {string}
 */
function preserveCase(matchText, replacement) {
  if (!replacement) return '';
  if (matchText && matchText[0] === matchText[0].toUpperCase() &&
      matchText[0] !== matchText[0].toLowerCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

/**
 * Apply every replacement; return the cleaned text plus a change log.
 * @param {string} text
 * @returns {{ cleaned: string, changes: object[], change_count: number }}
 */
export function humanize(text) {
  const changes = [];
  let cleaned = text;

  for (const [pattern, replacement, label] of COMPILED_PATTERNS) {
    cleaned = cleaned.replace(pattern, (match) => {
      const newText = preserveCase(match, replacement);
      changes.push({ label, from: match, to: newText });
      return newText;
    });
  }

  // Collapse double spaces introduced by deleted phrases, but leave
  // newlines and intentional spacing alone
  cleaned = cleaned.replace(/  +/g, ' ');
  cleaned = cleaned.replace(/ ([,.;:!?])/g, '$1');

  return { cleaned, changes, change_count: changes.length };
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('content_humanize')
    .description('AI-pattern remover for drafts.')
    .argument('[source]', "Path to a text/markdown file, or '-' for stdin (default '-')", '-')
    .option('--output, -o <path>', 'Write cleaned text to this path.')
    .option('--json', 'Emit JSON with cleaned text + change log.');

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

    const result = humanize(text);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    }

    if (opts.output) {
      fs.writeFileSync(path.resolve(opts.output), result.cleaned, 'utf8');
      process.stderr.write(`Wrote ${opts.output} (${result.change_count} replacements)\n`);
    } else {
      process.stdout.write(result.cleaned);
    }

    if (result.change_count > 0) {
      process.stderr.write(`\n--- ${result.change_count} replacements ---\n`);
      const seen = new Set();
      for (const change of result.changes) {
        if (seen.has(change.label)) continue;
        seen.add(change.label);
        process.stderr.write(`  ${JSON.stringify(change.from)} -> ${JSON.stringify(change.to)}\n`);
      }
    }

    process.exit(0);
  });

  await program.parseAsync();
}
