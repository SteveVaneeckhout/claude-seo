#!/usr/bin/env node
/**
 * IPTC DigitalSourceType audit + injection for AI-generated images.
 *
 * Google Merchant Center requires AI-generated product images to carry
 * the IPTC DigitalSourceType: TrainedAlgorithmicMedia label. This
 * script wraps exiftool to (a) audit a file or directory for the
 * label, and (b) inject the label where missing.
 *
 * IPTC vocabulary:
 *   trainedAlgorithmicMedia  - fully AI-generated (diffusion-model product imagery)
 *   compositeSynthetic       - captured + AI-generated mix
 *   digitalCapture           - fully captured photo, no AI element
 *
 * CLI:
 *   node iptc_ai_label.js audit ./images/
 *   node iptc_ai_label.js audit ./hero.webp
 *   node iptc_ai_label.js inject ./ai-hero.webp --source-type trainedAlgorithmicMedia
 *   node iptc_ai_label.js audit ./images/ --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const IPTC_VOCAB = {
  trainedAlgorithmicMedia: 'https://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
  compositeSynthetic: 'https://cv.iptc.org/newscodes/digitalsourcetype/compositeSynthetic',
  digitalCapture: 'https://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture',
  negativeFilm: 'https://cv.iptc.org/newscodes/digitalsourcetype/negativeFilm',
  positiveFilm: 'https://cv.iptc.org/newscodes/digitalsourcetype/positiveFilm',
};

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff']);

export function exiftoolAvailable() {
  const result = spawnSync('exiftool', ['-ver'], { encoding: 'utf8' });
  return result.status === 0 && !result.error;
}

function* iterImages(targetPath) {
  const stat = fs.statSync(targetPath, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile()) {
    if (IMAGE_EXTENSIONS.has(path.extname(targetPath).toLowerCase())) {
      yield targetPath;
    }
    return;
  }
  if (stat.isDirectory()) {
    // Recursive directory walk
    function* walkDir(dir) {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          yield* walkDir(fullPath);
        } else if (entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
          yield fullPath;
        }
      }
    }
    yield* walkDir(targetPath);
  }
}

function readSourceType(imagePath) {
  if (!exiftoolAvailable()) {
    throw new Error('exiftool not installed; install via apt/brew');
  }
  const result = spawnSync(
    'exiftool',
    ['-XMP-iptcExt:DigitalSourceType', '-s3', imagePath],
    { encoding: 'utf8', timeout: 15000 }
  );
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') return null;
    throw result.error;
  }
  const value = (result.stdout || '').trim();
  return value || null;
}

export function audit(targetPath) {
  const report = {
    target: targetPath,
    exiftool_available: exiftoolAvailable(),
    images: [],
    summary: {},
  };

  if (!fs.existsSync(targetPath)) {
    report.summary = { error: 'target-not-found' };
    return report;
  }
  if (!report.exiftool_available) {
    report.summary = { error: 'exiftool-not-installed' };
    return report;
  }

  const counts = { missing: 0, trainedAlgorithmicMedia: 0, compositeSynthetic: 0, digitalCapture: 0, other: 0 };

  for (const imagePath of iterImages(targetPath)) {
    let value, label;
    try {
      value = readSourceType(imagePath);
    } catch {
      value = null;
    }
    if (value == null) {
      label = 'missing';
    } else {
      // Vocabulary values returned as bare names or full IPTC URI; normalize to bare name
      const short = value.split('/').pop();
      if (short in counts) {
        label = short;
      } else {
        label = 'other';
      }
    }
    counts[label] += 1;
    report.images.push({ path: imagePath, source_type: value, label });
  }

  report.summary = { ...counts, total: Object.values(counts).reduce((a, b) => a + b, 0) };
  return report;
}

export function inject(imagePath, sourceType) {
  const out = { image: imagePath, source_type: sourceType, ok: false, error: null };

  if (!(sourceType in IPTC_VOCAB)) {
    out.error = `unknown source_type ${JSON.stringify(sourceType)}; valid: ${Object.keys(IPTC_VOCAB).sort().join(', ')}`;
    return out;
  }
  if (!exiftoolAvailable()) {
    out.error = 'exiftool-not-installed';
    return out;
  }
  if (!fs.existsSync(imagePath)) {
    out.error = 'image-not-found';
    return out;
  }

  const uri = IPTC_VOCAB[sourceType];
  const result = spawnSync(
    'exiftool',
    [`-XMP-iptcExt:DigitalSourceType=${uri}`, '-overwrite_original', imagePath],
    { encoding: 'utf8', timeout: 30000 }
  );

  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') {
      out.error = 'exiftool-timeout';
    } else {
      out.error = result.error.message;
    }
    return out;
  }
  if (result.status !== 0) {
    out.error = (result.stderr || '').trim() || 'exiftool-failed';
    return out;
  }

  out.ok = true;
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('iptc_ai_label')
    .description('IPTC DigitalSourceType audit + inject (Merchant Center policy)');

  program
    .command('audit <target>')
    .description('Audit file or directory for the IPTC label')
    .option('--json', 'JSON output')
    .action((target, opts) => {
      const report = audit(target);
      if (opts.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        process.exit('error' in report.summary ? 2 : 0);
      }
      process.stdout.write(`Target: ${report.target}\n`);
      if ('error' in report.summary) {
        process.stderr.write(`Error: ${report.summary.error}\n`);
        process.exit(2);
      }
      process.stdout.write(`Total images: ${report.summary.total}\n`);
      for (const label of ['missing', 'trainedAlgorithmicMedia', 'compositeSynthetic', 'digitalCapture', 'other']) {
        process.stdout.write(`  ${label}: ${report.summary[label] || 0}\n`);
      }
      process.exit(0);
    });

  program
    .command('inject <image>')
    .description('Inject DigitalSourceType into an image')
    .option('--source-type <type>', 'IPTC source type', 'trainedAlgorithmicMedia')
    .option('--json', 'JSON output')
    .action((image, opts) => {
      const validTypes = Object.keys(IPTC_VOCAB).sort();
      if (!validTypes.includes(opts.sourceType)) {
        process.stderr.write(`Error: --source-type must be one of: ${validTypes.join(', ')}\n`);
        process.exit(2);
      }
      const out = inject(image, opts.sourceType);
      if (opts.json) {
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
        process.exit(out.ok ? 0 : 2);
      }
      if (out.ok) {
        process.stdout.write(`Injected ${opts.sourceType} into ${image}\n`);
        process.exit(0);
      }
      process.stderr.write(`Error: ${out.error}\n`);
      process.exit(2);
    });

  await program.parseAsync();
}
