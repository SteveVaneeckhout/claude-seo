/**
 * Functional tests for Google Cloud Natural Language routing (Node.js port).
 * Ported from test_nlp_analyze.py.
 *
 * Tests verify that entity extraction uses the v1 analyzeEntities endpoint
 * while other features (sentiment, classify) use the v2 annotateText endpoint.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeText, NLP_ENDPOINT, NLP_V1_ENTITIES_ENDPOINT } from '../scripts/nlp_analyze.js';

// ---------------------------------------------------------------------------
// Fetch mock helpers
// ---------------------------------------------------------------------------

function makeFakeResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

describe('nlp_analyze endpoint routing', () => {
  test('entity extraction uses v1 and other features use v2', async () => {
    const calls = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      calls.push(url);
      if (url === NLP_V1_ENTITIES_ENDPOINT) {
        return makeFakeResponse({
          entities: [{
            name: 'Kenya',
            type: 'LOCATION',
            salience: 0.9,
            metadata: {
              mid: '/m/019rg5',
              wikipedia_url: 'https://en.wikipedia.org/wiki/Kenya',
            },
            mentions: [{ text: { content: 'Kenya' } }],
          }],
        });
      }
      return makeFakeResponse({
        documentSentiment: { score: 0.4, magnitude: 1.2 },
        categories: [{ name: '/Sports', confidence: 0.7 }],
      });
    };

    try {
      const result = await analyzeText(
        'Kenya has marathon runners.',
        {
          features: ['entities', 'sentiment', 'classify'],
          apiKey: 'AIzaSyDUMMYSECRET',
        },
      );

      assert.deepEqual(calls, [NLP_V1_ENTITIES_ENDPOINT, NLP_ENDPOINT],
        `expected [v1, v2] calls, got: ${calls}`);
      assert.equal(result.entities[0].metadata.mid, '/m/019rg5');
      assert.equal(result.entities[0].salience, 0.9);
      assert.equal(result.sentiment.tone, 'positive');
      assert.equal(result.categories[0].name, '/Sports');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test('entities-only skips v2 annotateText call', async () => {
    const calls = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      calls.push(url);
      return makeFakeResponse({ entities: [] });
    };

    try {
      const result = await analyzeText(
        'Kenya has marathon runners.',
        {
          features: ['entities'],
          apiKey: 'AIzaSyDUMMYSECRET',
        },
      );

      assert.deepEqual(calls, [NLP_V1_ENTITIES_ENDPOINT],
        `expected only v1 call, got: ${calls}`);
      assert.equal(result.error, null);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
