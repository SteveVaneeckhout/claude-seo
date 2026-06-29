/**
 * Tests for schema scripts (Node.js port).
 * Ported from test_schema_v2.py.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  reservation,
  orderAction,
  discussion,
  profile,
  stripNulls,
} from '../scripts/schema_generate.js';
import { validate } from '../scripts/schema_ecommerce_validate.js';

// ---------------------------------------------------------------------------
// schema_generate
// ---------------------------------------------------------------------------

describe('schema_generate', () => {
  test('reservation default is FoodEstablishmentReservation', () => {
    const r = reservation('Marea', '2026-06-04T19:30:00Z', { partySize: 4 });
    assert.equal(r['@type'], 'FoodEstablishmentReservation');
    assert.equal(r['@context'], 'https://schema.org');
    assert.equal(r.provider.name, 'Marea');
    assert.equal(r.partySize, 4);
    assert.equal(r.reservationFor['@type'], 'FoodEstablishment');
  });

  test('reservation kind override works', () => {
    const r = reservation('Hilton NYC', '2026-08-12T15:00:00Z', {
      kind: 'LodgingReservation',
    });
    assert.equal(r['@type'], 'LodgingReservation');
    assert.equal(r.reservationFor['@type'], 'Place');
  });

  test('reservation includes underName when customer provided', () => {
    const r = reservation('Marea', '2026-06-04T19:30:00Z', {
      customerName: 'Daniel A',
      customerEmail: 'da@example.com',
    });
    assert.equal(r.underName['@type'], 'Person');
    assert.equal(r.underName.name, 'Daniel A');
    assert.equal(r.underName.email, 'da@example.com');
  });

  test('orderAction includes required target', () => {
    const r = orderAction('Acme Pizza', { orderUrl: 'https://acme.example/order' });
    assert.equal(r['@type'], 'OrderAction');
    assert.equal(r.target['@type'], 'EntryPoint');
    assert.equal(r.target.urlTemplate, 'https://acme.example/order');
    assert.ok(r.target.actionPlatform[0].includes('DesktopWebPlatform'));
  });

  test('discussion includes interactionStatistic when likes set', () => {
    const r = discussion(
      'How do you score INP correctly?',
      'Sara Park',
      {
        url: 'https://forum.example.com/t/123',
        datePublished: '2026-05-12T14:00:00Z',
        interactionCount: { LikeAction: 47 },
      }
    );
    assert.equal(r['@type'], 'DiscussionForumPosting');
    const stats = r.interactionStatistic;
    assert.equal(stats[0].userInteractionCount, 47);
    assert.ok(stats[0].interactionType.includes('LikeAction'));
  });

  test('profile includes sameAs and knowsAbout', () => {
    const r = profile('Daniel Agrici', {
      url: 'https://agricidaniel.com/about',
      sameAs: ['https://github.com/AgriciDaniel', 'https://orcid.org/0000-0000-0000-0000'],
      knowsAbout: ['SEO', 'Schema markup', 'Core Web Vitals'],
    });
    assert.equal(r['@type'], 'ProfilePage');
    const person = r.mainEntity;
    assert.ok(person.sameAs[0].startsWith('https://github.com/'));
    assert.ok(person.knowsAbout.includes('SEO'));
  });

  test('stripNulls removes optional missing fields', () => {
    const r = profile('X', {
      url: 'https://x.example/',
      sameAs: null,
      knowsAbout: null,
    });
    const cleaned = stripNulls(r);
    assert.ok(!('sameAs' in cleaned.mainEntity));
    assert.ok(!('knowsAbout' in cleaned.mainEntity));
  });

  test('stripNulls recurses into lists', () => {
    const payload = { a: [{ b: null, c: 1 }, { b: 2 }] };
    const cleaned = stripNulls(payload);
    assert.deepEqual(cleaned, { a: [{ c: 1 }, { b: 2 }] });
  });
});

// ---------------------------------------------------------------------------
// schema_ecommerce_validate
// ---------------------------------------------------------------------------

function minimalProduct() {
  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: 'Example',
    image: 'https://example.com/i.jpg',
    description: 'An example product.',
    offers: [{
      '@type': 'Offer',
      price: 99.99,
      priceCurrency: 'USD',
      availability: 'https://schema.org/InStock',
    }],
  };
}

describe('schema_ecommerce_validate', () => {
  test('flags missing return policy and shipping', () => {
    const result = validate(minimalProduct());
    const rules = result.findings.map(f => f.rule);
    assert.ok(rules.includes('missing-return-policy'));
    assert.ok(rules.includes('missing-shipping-details'));
    assert.equal(result.ok, false);
  });

  test('passes when return policy and shipping present', () => {
    const product = minimalProduct();
    product.offers[0].hasMerchantReturnPolicy = {
      '@type': 'MerchantReturnPolicy',
      applicableCountry: 'US',
      returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow',
      merchantReturnDays: 30,
    };
    product.offers[0].shippingDetails = {
      '@type': 'OfferShippingDetails',
      shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'US' },
      deliveryTime: { '@type': 'ShippingDeliveryTime' },
    };
    product.hasMemberProgram = { '@type': 'MemberProgram', name: 'Acme Rewards' };
    const result = validate(product);
    const high = result.findings.filter(f => f.severity === 'High');
    assert.deepEqual(high, []);
    assert.equal(result.ok, true);
  });

  test('flags deprecated types (ClaimReview)', () => {
    const payload = {
      '@context': 'https://schema.org',
      '@type': 'ClaimReview',
      claimReviewed: 'x',
    };
    const result = validate(payload);
    const rules = result.findings.map(f => f.rule);
    assert.ok(rules.includes('deprecated-type'));
  });

  test('EU mode requires energy class', () => {
    const product = minimalProduct();
    product.offers[0].hasMerchantReturnPolicy = { '@type': 'MerchantReturnPolicy' };
    product.offers[0].shippingDetails = { '@type': 'OfferShippingDetails' };
    let result = validate(product, { requireEuEnergy: true });
    assert.ok(result.findings.some(f => f.rule === 'missing-eu-energy-class'));

    product.energyEfficiencyClass = 'A';
    result = validate(product, { requireEuEnergy: true });
    assert.ok(!result.findings.some(f => f.rule === 'missing-eu-energy-class'));
  });

  test('emits Info finding when no ProductGroup', () => {
    const result = validate(minimalProduct());
    const info = result.findings.filter(f => f.severity === 'Info');
    assert.ok(info.some(f => f.message.includes('ProductGroup')));
  });

  test('finds offers when offers is single dict (not array)', () => {
    const product = minimalProduct();
    product.offers = product.offers[0];
    const result = validate(product);
    const rules = result.findings.map(f => f.rule);
    assert.ok(!rules.includes('missing-product-offers'));
  });

  test('flags missing-product for non-Product type', () => {
    const result = validate({ '@type': 'Article', headline: 'x' });
    const rules = result.findings.map(f => f.rule);
    assert.ok(rules.includes('missing-product'));
  });

  test('summary counts match findings', () => {
    const result = validate(minimalProduct());
    const s = result.summary;
    assert.ok(s.high >= 2);
    assert.ok(s.critical >= 0);
    const total = Object.values(s).reduce((a, b) => a + b, 0);
    assert.equal(total, result.findings.length);
  });
});

// ---------------------------------------------------------------------------
// deprecated-types reference file
// ---------------------------------------------------------------------------

describe('deprecated-types reference file', () => {
  const refPath = path.join(
    import.meta.dirname, '..', 'skills', 'seo-schema', 'references',
    'deprecated-types-2024-2026.md'
  );

  test('file exists and lists retired types', () => {
    assert.ok(fs.existsSync(refPath), `reference file missing: ${refPath}`);
    const text = fs.readFileSync(refPath, 'utf8');
    for (const retired of [
      'Vehicle Listing', 'Claim Review', 'Estimated Salary',
      'Learning Video', 'Course Info', 'Special Announcement', 'HowTo', 'FAQ',
    ]) {
      assert.ok(text.includes(retired), `reference must mention ${retired}`);
    }
    assert.ok(text.includes('developers.google.com/search/blog/2025/06/simplifying-search-results'));
  });

  test('FAQ rich results retirement documented', () => {
    assert.ok(fs.existsSync(refPath));
    const deprecated = fs.readFileSync(refPath, 'utf8');
    const schemaTypesPath = path.join(
      import.meta.dirname, '..', 'skills', 'seo', 'references', 'schema-types.md'
    );
    const schemaTypes = fs.readFileSync(schemaTypesPath, 'utf8');
    assert.ok(deprecated.includes('May 7, 2026'), 'deprecated-types must date the FAQ retirement');
    assert.ok(schemaTypes.includes('May 7, 2026'), 'schema-types must date the FAQ retirement');
    assert.ok(deprecated.includes('QAPage') && schemaTypes.includes('QAPage'));
    assert.ok(deprecated.includes('structured-data/faqpage'));
  });
});
