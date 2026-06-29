#!/usr/bin/env node
/**
 * Product schema validator focused on Google merchant-listing fields.
 *
 * The 2025 Google Search docs for Product structured data list four
 * property groups that strongly influence merchant listing eligibility:
 *
 *   - hasMerchantReturnPolicy         (REQUIRED for merchant listings)
 *   - shippingDetails                  (REQUIRED for merchant listings)
 *   - MemberProgram                    (loyalty pricing visibility)
 *   - energyEfficiencyClass            (REQUIRED in the EU for in-scope
 *                                       categories under EPREL)
 *   - ProductGroup for size/colour variants
 *
 * The Rich Results Test catches structural errors. This validator catches
 * the *policy* errors — fields that parse fine but disqualify the product
 * from a rich feature. It also flags the deprecated v1.x types
 * (Vehicle Listing, Claim Review, Estimated Salary, Learning Video,
 * Course Info, Special Announcement).
 *
 * Usage:
 *   cat product.json | node scripts/schema_ecommerce_validate.js
 *   node scripts/schema_ecommerce_validate.js product.json --eu
 *   node scripts/schema_ecommerce_validate.js product.json --json
 *
 * Exit code 0 on PASS, 1 on at least one Critical or High finding.
 */

import fs from 'node:fs';
import process from 'node:process';

// Types Google retired June 2025 (announced via developers.google.com/search/blog
// /2025/06/simplifying-search-results). Generating any of these in 2026 is a
// Critical finding because the rich result no longer renders.
const DEPRECATED_TYPES = {
  Vehicle: 'Vehicle Listing rich result retired June 2025.',
  VehicleListing: 'Vehicle Listing rich result retired June 2025.',
  ClaimReview: 'Claim Review rich result retired June 2025.',
  EstimatedSalary: 'Estimated Salary rich result retired June 2025.',
  LearningVideo: 'Learning Video rich result retired June 2025.',
  Course: (
    'The Course rich result is still live but the Course Info carousel ' +
    'variant was retired June 2025. Verify which use-case applies.'
  ),
  SpecialAnnouncement: 'Special Announcement rich result deprecated July 2025.',
};

const REQUIRED_PRODUCT_FIELDS = ['name', 'image', 'description', 'offers'];
const REQUIRED_OFFER_FIELDS = ['price', 'priceCurrency', 'availability'];
const REQUIRED_RETURN_POLICY_FIELDS = ['applicableCountry', 'returnPolicyCategory'];
const REQUIRED_SHIPPING_FIELDS = ['shippingDestination', 'deliveryTime'];

// ---------------------------------------------------------------------------
// Traversal helpers
// ---------------------------------------------------------------------------

/**
 * Yield every object in payload whose @type matches targetType.
 * @param {*} payload
 * @param {string} targetType
 * @returns {object[]}
 */
function* iterTyped(payload, targetType) {
  if (payload === null || payload === undefined) return;
  if (typeof payload === 'object' && !Array.isArray(payload)) {
    const kind = payload['@type'];
    if (kind === targetType || (Array.isArray(kind) && kind.includes(targetType))) {
      yield payload;
    }
    for (const v of Object.values(payload)) {
      yield* iterTyped(v, targetType);
    }
  } else if (Array.isArray(payload)) {
    for (const v of payload) {
      yield* iterTyped(v, targetType);
    }
  }
}

/**
 * Collect all @type strings from nested objects.
 * @param {*} payload
 * @returns {string[]}
 */
function allTypes(payload) {
  const types = [];
  if (payload === null || payload === undefined) return types;
  if (typeof payload === 'object' && !Array.isArray(payload)) {
    const kind = payload['@type'];
    if (typeof kind === 'string') types.push(kind);
    else if (Array.isArray(kind)) types.push(...kind.filter(t => typeof t === 'string'));
    for (const v of Object.values(payload)) {
      types.push(...allTypes(v));
    }
  } else if (Array.isArray(payload)) {
    for (const v of payload) {
      types.push(...allTypes(v));
    }
  }
  return types;
}

// ---------------------------------------------------------------------------
// Core validator
// ---------------------------------------------------------------------------

/**
 * Validate a JSON-LD payload against Google merchant Product rules.
 *
 * @param {object|Array} payload - Parsed JSON-LD object or array
 * @param {object} [opts]
 * @param {boolean} [opts.requireEuEnergy=false] - Require energyEfficiencyClass
 * @returns {{ ok: boolean, findings: object[], summary: object }}
 */
export function validate(payload, { requireEuEnergy = false } = {}) {
  const findings = [];

  // 1. Deprecated rich-result type generation.
  for (const kind of allTypes(payload)) {
    if (kind in DEPRECATED_TYPES) {
      findings.push({
        severity: 'Critical',
        rule: 'deprecated-type',
        message: `@type=${JSON.stringify(kind)}: ${DEPRECATED_TYPES[kind]}`,
      });
    }
  }

  const products = [...iterTyped(payload, 'Product')];
  if (products.length === 0) {
    findings.push({
      severity: 'High',
      rule: 'missing-product',
      message: 'No @type="Product" block found in the JSON-LD.',
    });
  }

  for (const prod of products) {
    // 2. Required base Product fields.
    for (const field of REQUIRED_PRODUCT_FIELDS) {
      const val = prod[field];
      if (val === undefined || val === null || val === '' || (Array.isArray(val) && val.length === 0)) {
        findings.push({
          severity: 'High',
          rule: `missing-product-${field}`,
          message: `Product is missing required ${JSON.stringify(field)}.`,
        });
      }
    }

    // 3. Offers must include price, currency, availability.
    let offersList = [];
    const rawOffers = prod.offers;
    if (rawOffers && typeof rawOffers === 'object' && !Array.isArray(rawOffers)) {
      offersList = [rawOffers];
    } else if (Array.isArray(rawOffers)) {
      offersList = rawOffers;
    }

    for (const offer of offersList) {
      if (!offer || typeof offer !== 'object') continue;
      for (const field of REQUIRED_OFFER_FIELDS) {
        const val = offer[field];
        if (val === undefined || val === null || val === '' || (Array.isArray(val) && val.length === 0)) {
          findings.push({
            severity: 'High',
            rule: `missing-offer-${field}`,
            message: `Offer is missing required ${JSON.stringify(field)}.`,
          });
        }
      }
    }

    // 4. hasMerchantReturnPolicy (required for merchant listings).
    const returnPolicy = prod.hasMerchantReturnPolicy ??
      (offersList.length > 0 && offersList[0] ? offersList[0].hasMerchantReturnPolicy : null) ?? null;

    if (!returnPolicy) {
      findings.push({
        severity: 'High',
        rule: 'missing-return-policy',
        message:
          'Product (or its Offer) is missing hasMerchantReturnPolicy — required for Google merchant listing eligibility.',
      });
    } else if (typeof returnPolicy === 'object' && !Array.isArray(returnPolicy)) {
      for (const field of REQUIRED_RETURN_POLICY_FIELDS) {
        if (!(field in returnPolicy)) {
          findings.push({
            severity: 'Medium',
            rule: `return-policy-${field}`,
            message: `MerchantReturnPolicy is missing ${JSON.stringify(field)}.`,
          });
        }
      }
    }

    // 5. shippingDetails (required for merchant listings).
    const shipping = prod.shippingDetails ??
      (offersList.length > 0 && offersList[0] ? offersList[0].shippingDetails : null) ?? null;

    if (!shipping) {
      findings.push({
        severity: 'High',
        rule: 'missing-shipping-details',
        message:
          'Product (or its Offer) is missing shippingDetails — required for Google merchant listing eligibility.',
      });
    } else if (typeof shipping === 'object' && !Array.isArray(shipping)) {
      for (const field of REQUIRED_SHIPPING_FIELDS) {
        if (!(field in shipping)) {
          findings.push({
            severity: 'Medium',
            rule: `shipping-${field}`,
            message: `OfferShippingDetails is missing ${JSON.stringify(field)}.`,
          });
        }
      }
    }

    // 6. Loyalty / MemberProgram visibility (Medium).
    const hasLoyaltyPricing = offersList.some(o => {
      if (!o || typeof o !== 'object') return false;
      const ps = o.priceSpecification;
      return (
        ps && typeof ps === 'object' &&
        ps['@type'] === 'UnitPriceSpecification' &&
        ps.validForMemberTier !== undefined
      );
    });

    if (!prod.hasMemberProgram && !hasLoyaltyPricing) {
      findings.push({
        severity: 'Medium',
        rule: 'missing-member-program',
        message:
          'No MemberProgram or loyalty-tier pricing declared. ' +
          'Add hasMemberProgram for visibility of loyalty pricing in Google Shopping.',
      });
    }

    // 7. EU energy label (only fires if --eu flag is set).
    if (requireEuEnergy && !('energyEfficiencyClass' in prod)) {
      findings.push({
        severity: 'High',
        rule: 'missing-eu-energy-class',
        message: 'EU mode: in-scope products require energyEfficiencyClass per EPREL regulation.',
      });
    }
  }

  // 8. ProductGroup variant guidance — emit as Info if a Product is found
  // without any variant declaration.
  const hasProductGroup = [...iterTyped(payload, 'ProductGroup')].length > 0;
  if (products.length > 0 && !hasProductGroup) {
    findings.push({
      severity: 'Info',
      rule: 'no-product-group',
      message:
        'Consider ProductGroup if the product has size/colour variants — ' +
        'Google increasingly enforces this for apparel.',
    });
  }

  const severities = findings.map(f => f.severity);
  return {
    ok: severities.every(s => s !== 'Critical' && s !== 'High'),
    findings,
    summary: {
      critical: severities.filter(s => s === 'Critical').length,
      high: severities.filter(s => s === 'High').length,
      medium: severities.filter(s => s === 'Medium').length,
      info: severities.filter(s => s === 'Info').length,
    },
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('schema_ecommerce_validate')
    .description('Validate Product JSON-LD against Google merchant rules.')
    .argument('[source]', "JSON-LD file path or '-' for stdin (default '-')", '-')
    .option('--eu', 'Require energyEfficiencyClass (EPREL scope).')
    .option('--json', 'Output as JSON.')
    .action(async (source, opts) => {
      let raw;

      if (source === '-') {
        const chunks = [];
        for await (const chunk of process.stdin) {
          chunks.push(chunk);
        }
        raw = Buffer.concat(chunks).toString('utf8');
      } else {
        try {
          raw = fs.readFileSync(source, 'utf8');
        } catch (err) {
          process.stderr.write(`Error: Cannot read file '${source}': ${err.message}\n`);
          process.exit(2);
        }
      }

      let payload;
      try {
        payload = JSON.parse(raw);
      } catch (err) {
        process.stderr.write(`Error: invalid JSON (${err.message})\n`);
        process.exit(2);
      }

      const result = validate(payload, { requireEuEnergy: opts.eu ?? false });

      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        const status = result.ok ? 'PASS' : 'FAIL';
        const s = result.summary;
        console.log(`Status: ${status}  (${s.critical} critical, ${s.high} high, ${s.medium} medium, ${s.info} info)`);
        for (const f of result.findings) {
          console.log(`  [${f.severity.padEnd(8)}] ${f.rule}: ${f.message}`);
        }
      }

      process.exit(result.ok ? 0 : 1);
    });

  await program.parseAsync();
}
