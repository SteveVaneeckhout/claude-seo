#!/usr/bin/env node
/**
 * Google Cloud Natural Language API - Entity, sentiment, and content analysis.
 *
 * Enhances E-E-A-T scoring with NLP entity coverage, sentiment analysis,
 * and Google's own content classification taxonomy.
 *
 * Usage:
 *   node nlp_analyze.js --text "Your content here" --json
 *   node nlp_analyze.js --url https://example.com --json
 *   node nlp_analyze.js --text "Your content" --features entities,sentiment,classify
 */

import { load as cheerioLoad } from 'cheerio';
import { getApiKey, googleApiKeyHeaders, redactGoogleApiKey, validateUrl } from './google_auth.js';
import { URLSafetyError, safeGet } from './url_safety.js';

export const NLP_ENDPOINT = 'https://language.googleapis.com/v2/documents:annotateText';
export const NLP_V1_ENTITIES_ENDPOINT = 'https://language.googleapis.com/v1/documents:analyzeEntities';

// Free tier: 5,000 units/month per feature
// Paid: $0.001 per 1,000-character unit for entity/sentiment
const FEATURES = {
  entities: 'extractEntities',
  sentiment: 'extractDocumentSentiment',
  classify: 'classifyText',
  categories: 'classifyText',
  moderate: 'moderateText',
};

/**
 * Analyze text using Google Cloud Natural Language API.
 *
 * @param {string} text - Text content to analyze (max 1M characters)
 * @param {object} [opts]
 * @param {string[]} [opts.features] - Features: entities, sentiment, classify, moderate
 * @param {string} [opts.apiKey] - Google API key override
 * @param {string} [opts.language] - Language code (default 'en')
 * @returns {Promise<object>}
 */
export async function analyzeText(text, {
  features = ['entities', 'sentiment', 'classify'],
  apiKey = null,
  language = 'en',
} = {}) {
  const result = {
    text_length: text.length,
    language,
    entities: [],
    sentiment: null,
    categories: [],
    moderation: [],
    error: null,
  };

  const key = apiKey || getApiKey();
  if (!key) {
    result.error = "No API key. Set GOOGLE_API_KEY or add 'api_key' to config.";
    return result;
  }

  const document = {
    type: 'PLAIN_TEXT',
    content: text.slice(0, 100000), // API limit
    languageCode: language,
  };

  const wantsEntities = features.includes('entities');

  if (wantsEntities) {
    const body = {
      document,
      encodingType: 'UTF8',
    };

    let resp;
    try {
      resp = await fetch(NLP_V1_ENTITIES_ENDPOINT, {
        method: 'POST',
        headers: {
          ...googleApiKeyHeaders(key),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      result.error = `NLP API request failed: ${redactGoogleApiKey(err.message)}`;
      return result;
    }

    if (resp.status === 403) {
      result.error =
        'Cloud Natural Language API access denied. Enable it in ' +
        'GCP Console: APIs & Services > Library > Cloud Natural Language API. ' +
        'Billing must be enabled on the project.';
      return result;
    }
    if (resp.status === 429) {
      result.error = 'NLP API quota exceeded. Free tier: 5,000 units/month.';
      return result;
    }
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      result.error = `NLP API request failed: HTTP ${resp.status} ${errBody}`;
      return result;
    }

    const entityData = await resp.json();
    const entities = entityData.entities || [];
    result.entities = entities.map(entity => ({
      name: entity.name || '',
      type: entity.type || 'UNKNOWN',
      salience: Math.round((entity.salience || 0) * 10000) / 10000,
      sentiment_score: entity.sentiment?.score ?? null,
      sentiment_magnitude: entity.sentiment?.magnitude ?? null,
      mention_count: (entity.mentions || []).length,
      metadata: entity.metadata || {},
    }));
    result.entities.sort((a, b) => b.salience - a.salience);
  }

  // Build feature map for v2 annotateText (everything except entities)
  const featureMap = {};
  for (const f of features) {
    const apiFeature = FEATURES[f];
    if (apiFeature && apiFeature !== 'extractEntities') {
      featureMap[apiFeature] = true;
    }
  }

  if (Object.keys(featureMap).length === 0) return result;

  const body = {
    document,
    features: featureMap,
    encodingType: 'UTF8',
  };

  let resp;
  try {
    resp = await fetch(NLP_ENDPOINT, {
      method: 'POST',
      headers: {
        ...googleApiKeyHeaders(key),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    result.error = `NLP API request failed: ${redactGoogleApiKey(err.message)}`;
    return result;
  }

  if (resp.status === 403) {
    result.error =
      'Cloud Natural Language API access denied. Enable it in ' +
      'GCP Console: APIs & Services > Library > Cloud Natural Language API. ' +
      'Billing must be enabled on the project.';
    return result;
  }
  if (resp.status === 429) {
    result.error = 'NLP API quota exceeded. Free tier: 5,000 units/month.';
    return result;
  }
  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    result.error = `NLP API request failed: HTTP ${resp.status} ${errBody}`;
    return result;
  }

  const data = await resp.json();

  // Document sentiment
  const docSentiment = data.documentSentiment || {};
  if (docSentiment && (docSentiment.score !== undefined || docSentiment.magnitude !== undefined)) {
    const sentScore = docSentiment.score || 0;
    const magnitude = docSentiment.magnitude || 0;
    const tone = sentScore > 0.25 ? 'positive' : sentScore < -0.25 ? 'negative' : 'neutral';

    const sentimentLabel =
      sentScore > 0 ? 'Positive' : sentScore < 0 ? 'Negative' : 'Neutral';
    const magnitudeLabel =
      magnitude > 2 ? 'high' : magnitude > 0.5 ? 'moderate' : 'low';

    result.sentiment = {
      score: Math.round(sentScore * 1000) / 1000,
      magnitude: Math.round(magnitude * 1000) / 1000,
      tone,
      interpretation:
        `${sentimentLabel} (score: ${sentScore.toFixed(2)}) with ` +
        `${magnitudeLabel} emotional content (magnitude: ${magnitude.toFixed(2)})`,
    };

    // Sentence-level sentiment
    const sentences = data.sentences || [];
    if (sentences.length > 0) {
      const sentScores = sentences.map(s => s.sentiment?.score || 0);
      result.sentiment.sentence_count = sentences.length;
      result.sentiment.most_positive = Math.max(...sentScores);
      result.sentiment.most_negative = Math.min(...sentScores);
    }
  }

  // Categories (content classification)
  result.categories = (data.categories || []).map(cat => ({
    name: cat.name || '',
    confidence: Math.round((cat.confidence || 0) * 10000) / 10000,
  }));

  // Moderation categories (only those above 0.5 confidence)
  result.moderation = (data.moderationCategories || [])
    .filter(mod => (mod.confidence || 0) > 0.5)
    .map(mod => ({
      name: mod.name || '',
      confidence: Math.round((mod.confidence || 0) * 10000) / 10000,
    }));

  return result;
}

/**
 * Fetch a URL's text content and analyze it.
 *
 * @param {string} url - URL to fetch and analyze
 * @param {object} [opts]
 * @param {string[]} [opts.features] - NLP features to extract
 * @param {string} [opts.apiKey] - API key override
 * @returns {Promise<object>}
 */
export async function analyzeUrl(url, { features = null, apiKey = null } = {}) {
  if (!validateUrl(url)) {
    return { error: 'Invalid URL. Only http/https URLs to public hosts are accepted.' };
  }

  let html;
  try {
    const resp = await safeGet(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ClaudeSEO/1.7 NLP Analyzer)' },
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    html = await resp.text();
  } catch (err) {
    if (err instanceof URLSafetyError) {
      return { error: `URL blocked by SSRF protection: ${err.message}` };
    }
    return { error: `Could not fetch URL: ${redactGoogleApiKey(err.message)}` };
  }

  // Extract text from HTML using cheerio
  const $ = cheerioLoad(html);
  $('script, style, nav, footer, header').remove();
  const text = $.root().text().replace(/\s+/g, ' ').trim();

  if (!text || text.length < 50) {
    return { error: 'Extracted text too short for meaningful NLP analysis.' };
  }

  const result = await analyzeText(text, {
    features: features || ['entities', 'sentiment', 'classify'],
    apiKey,
  });
  result.source_url = url;
  result.extracted_text_length = text.length;
  return result;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('nlp_analyze')
    .description('Google Cloud Natural Language API - Entity/sentiment/classification for SEO')
    .option('--text, -t <text>', 'Text to analyze')
    .option('--url, -u <url>', 'URL to fetch and analyze')
    .option(
      '--features, -f <features>',
      'Comma-separated features: entities, sentiment, classify, moderate',
      'entities,sentiment,classify',
    )
    .option('--api-key <key>', 'API key override')
    .option('--json, -j', 'Output as JSON');

  program.action(async (opts) => {
    if (!opts.text && !opts.url) {
      process.stderr.write('Error: Provide --text or --url to analyze.\n');
      process.exit(1);
    }

    const features = opts.features.split(',').map(f => f.trim());

    let result;
    if (opts.url) {
      result = await analyzeUrl(opts.url, { features, apiKey: opts.apiKey || null });
    } else {
      result = await analyzeText(opts.text, { features, apiKey: opts.apiKey || null });
    }

    if (result.error) {
      process.stderr.write(`Error: ${result.error}\n`);
      if (!opts.json) process.exit(1);
    }

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (result.source_url) {
      console.log(`=== NLP Analysis: ${result.source_url} ===`);
      console.log(`Text extracted: ${(result.extracted_text_length || 0).toLocaleString()} chars`);
    } else {
      console.log(`=== NLP Analysis (${(result.text_length || 0).toLocaleString()} chars) ===`);
    }

    const sent = result.sentiment;
    if (sent) {
      console.log(`\nSentiment: ${sent.tone.toUpperCase()} (score: ${sent.score}, magnitude: ${sent.magnitude})`);
      console.log(`  ${sent.interpretation}`);
    }

    const entities = result.entities || [];
    if (entities.length > 0) {
      console.log(`\nTop Entities (${entities.length} total):`);
      for (const e of entities.slice(0, 15)) {
        console.log(`  [${e.type.padEnd(12)}] ${e.name} (salience: ${e.salience.toFixed(3)})`);
      }
    }

    const categories = result.categories || [];
    if (categories.length > 0) {
      console.log('\nContent Categories:');
      for (const c of categories) {
        console.log(`  ${c.name} (${(c.confidence * 100).toFixed(1)}%)`);
      }
    }

    const moderation = result.moderation || [];
    if (moderation.length > 0) {
      console.log('\nModeration Flags:');
      for (const mod of moderation) {
        console.log(`  ${mod.name} (${(mod.confidence * 100).toFixed(1)}%)`);
      }
    }
  });

  await program.parseAsync();
}
