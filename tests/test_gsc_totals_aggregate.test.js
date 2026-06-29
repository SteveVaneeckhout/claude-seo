/**
 * Regression for issue #130: GSC site totals must come from a dimensionless
 * aggregate query, not from summing per-query rows (which GSC anonymizes,
 * producing a false "0 clicks" site total).
 * Ported from test_gsc_totals_aggregate.py.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { querySearchAnalytics, _impl } from '../scripts/gsc_query.js';

// ---------------------------------------------------------------------------
// Fake service
// ---------------------------------------------------------------------------

function makeService({ aggregateFails = false } = {}) {
  return {
    searchanalytics: {
      query: async ({ requestBody }) => {
        // Dimensionless query (empty dimensions array) → real aggregate totals
        if (!requestBody.dimensions || requestBody.dimensions.length === 0) {
          if (aggregateFails) throw new Error('aggregate query failed');
          return {
            data: {
              rows: [{ clicks: 24, impressions: 2734, ctr: 0.0088, position: 12.3 }],
            },
          };
        }
        // Per-query rows: GSC anonymizes clicks to 0 for rare queries
        return {
          data: {
            rows: [
              { keys: ['kw a'], clicks: 0, impressions: 500, ctr: 0, position: 8 },
              { keys: ['kw b'], clicks: 0, impressions: 428, ctr: 0, position: 9 },
            ],
          },
        };
      },
    },
  };
}

describe('querySearchAnalytics totals', () => {
  test('totals use aggregate not query-row sum', async () => {
    const orig = _impl.buildGscService;
    _impl.buildGscService = async () => makeService();
    try {
      const result = await querySearchAnalytics('sc-domain:example.com', null, null, ['query']);
      // Summing the query rows would yield 0 clicks; aggregate is the truth.
      assert.equal(result.totals.clicks, 24, JSON.stringify(result.totals));
      assert.equal(result.totals.impressions, 2734, JSON.stringify(result.totals));
      assert.equal(result.row_count, 2);
    } finally {
      _impl.buildGscService = orig;
    }
  });

  test('totals fall back to row sum when aggregate fails', async () => {
    const orig = _impl.buildGscService;
    _impl.buildGscService = async () => makeService({ aggregateFails: true });
    try {
      const result = await querySearchAnalytics('sc-domain:example.com', null, null, ['query']);
      // Aggregate failed → sum the per-query rows (impressions still add up)
      assert.equal(result.totals.impressions, 928, JSON.stringify(result.totals));
    } finally {
      _impl.buildGscService = orig;
    }
  });
});
