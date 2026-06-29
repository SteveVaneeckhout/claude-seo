#!/usr/bin/env node
/**
 * JSON-LD generators for the four high-leverage v2 Schema.org types:
 *
 *   - Reservation       (FoodEstablishmentReservation, etc.)
 *   - OrderAction       (an "Order this" potentialAction)
 *   - DiscussionForumPosting  (community/forum content — promoted to
 *                               first-class rich result in 2024)
 *   - ProfilePage       (author/entity pages with sameAs + knowsAbout
 *                        for AI citation entity graphs)
 *
 * Per the v2 gap analysis (May 2026):
 *   - AI Mode now executes restaurant reservations (Robby Stein, Google,
 *     2025-08-21). Reservation + potentialAction markup matters more
 *     than it did in 2024.
 *   - The "Discussions and forums" SERP feature is live; sites that mark
 *     up community content with DiscussionForumPosting are eligible.
 *   - ProfilePage with sameAs / knowsAbout is the cheapest entity-graph
 *     builder for AI citation correlation.
 *
 * Usage:
 *   node scripts/schema_generate.js reservation \
 *     --provider "Marea NYC" --start 2026-06-04T19:30:00-04:00 \
 *     --party-size 4 --reservation-id RX-12345
 *
 *   node scripts/schema_generate.js order \
 *     --merchant "Acme Pizza" --order-url https://acme.example/order
 *
 *   node scripts/schema_generate.js discussion \
 *     --headline "How do you score INP correctly?" \
 *     --author "Sara Park" \
 *     --url https://forum.example.com/t/123 \
 *     --date 2026-05-12T14:00:00Z
 *
 *   node scripts/schema_generate.js profile \
 *     --name "Daniel Agrici" \
 *     --url https://agricidaniel.com/about \
 *     --same-as https://github.com/AgriciDaniel https://twitter.com/agricidaniel \
 *     --knows-about "SEO" "Schema markup" "Core Web Vitals"
 *
 * All generators emit JSON-LD with `@context: https://schema.org` and
 * absolute URLs, the same conventions Google's Rich Results Test enforces.
 */

/**
 * Build a Reservation JSON-LD block. Defaults to FoodEstablishment.
 *
 * @param {string} provider
 * @param {string} start - ISO 8601 startTime
 * @param {object} [opts]
 * @param {string} [opts.end]
 * @param {number|null} [opts.partySize]
 * @param {string|null} [opts.reservationId]
 * @param {string|null} [opts.reservationForName]
 * @param {string|null} [opts.customerName]
 * @param {string|null} [opts.customerEmail]
 * @param {string} [opts.kind='FoodEstablishmentReservation']
 * @returns {object}
 */
export function reservation(provider, start, {
  end = null,
  partySize = null,
  reservationId = null,
  reservationForName = null,
  customerName = null,
  customerEmail = null,
  kind = 'FoodEstablishmentReservation',
} = {}) {
  const payload = {
    '@context': 'https://schema.org',
    '@type': kind,
    reservationStatus: 'https://schema.org/ReservationConfirmed',
    provider: { '@type': 'Organization', name: provider },
    reservationFor: {
      '@type': kind === 'FoodEstablishmentReservation' ? 'FoodEstablishment' : 'Place',
      name: reservationForName ?? provider,
    },
    startTime: start,
  };

  if (end) payload.endTime = end;
  if (partySize !== null) payload.partySize = parseInt(partySize, 10);
  if (reservationId) payload.reservationId = reservationId;
  if (customerName || customerEmail) {
    const person = { '@type': 'Person' };
    if (customerName) person.name = customerName;
    if (customerEmail) person.email = customerEmail;
    payload.underName = person;
  }

  return payload;
}

/**
 * Build an OrderAction potentialAction block.
 *
 * Attach the result to a Product or Service via:
 *   { "@type": "Product", "potentialAction": <this object> }
 *
 * @param {string} merchant
 * @param {object} opts
 * @param {string} opts.orderUrl
 * @param {string} [opts.name='Order online']
 * @param {string[]|null} [opts.acceptedPaymentMethod]
 * @param {string[]|null} [opts.deliveryMethod]
 * @returns {object}
 */
export function orderAction(merchant, {
  orderUrl,
  name = 'Order online',
  acceptedPaymentMethod = null,
  deliveryMethod = null,
} = {}) {
  const payload = {
    '@context': 'https://schema.org',
    '@type': 'OrderAction',
    name,
    target: {
      '@type': 'EntryPoint',
      urlTemplate: orderUrl,
      inLanguage: 'en-US',
      actionPlatform: [
        'https://schema.org/DesktopWebPlatform',
        'https://schema.org/MobileWebPlatform',
      ],
    },
    deliveryMethod: deliveryMethod ?? [
      'https://schema.org/OnSitePickup',
      'https://schema.org/ParcelService',
    ],
    priceSpecification: {
      '@type': 'PriceSpecification',
      eligibleTransactionVolume: {
        '@type': 'PriceSpecification',
        minPrice: 0,
        priceCurrency: 'USD',
      },
    },
    merchant: { '@type': 'Organization', name: merchant },
  };

  if (acceptedPaymentMethod) {
    payload.acceptedPaymentMethod = acceptedPaymentMethod.map(m => ({
      '@type': 'PaymentMethod',
      name: m,
    }));
  }

  return payload;
}

/**
 * Build a DiscussionForumPosting JSON-LD block.
 *
 * @param {string} headline
 * @param {string} author
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} opts.datePublished
 * @param {string|null} [opts.text]
 * @param {string|null} [opts.dateModified]
 * @param {object|null} [opts.interactionCount] - { LikeAction: 42, ... }
 * @param {number|null} [opts.commentCount]
 * @returns {object}
 */
export function discussion(headline, author, {
  url,
  datePublished,
  text = null,
  dateModified = null,
  interactionCount = null,
  commentCount = null,
} = {}) {
  const payload = {
    '@context': 'https://schema.org',
    '@type': 'DiscussionForumPosting',
    headline,
    author: { '@type': 'Person', name: author },
    datePublished,
    url,
    mainEntityOfPage: { '@type': 'WebPage', '@id': url },
  };

  if (text) payload.text = text;
  if (dateModified) payload.dateModified = dateModified;
  if (commentCount !== null) payload.commentCount = parseInt(commentCount, 10);
  if (interactionCount) {
    payload.interactionStatistic = Object.entries(interactionCount).map(([k, v]) => ({
      '@type': 'InteractionCounter',
      interactionType: `https://schema.org/${k}`,
      userInteractionCount: parseInt(v, 10),
    }));
  }

  return payload;
}

/**
 * Build a ProfilePage JSON-LD block.
 *
 * sameAs + knowsAbout is the entity-graph helper recommended by the
 * v2 gap analysis for AI citation correlation. Wikipedia, GitHub,
 * LinkedIn, and ORCID URLs in sameAs disambiguate the person across
 * knowledge graphs.
 *
 * @param {string} name
 * @param {object} opts
 * @param {string} opts.url
 * @param {string|null} [opts.description]
 * @param {string[]|null} [opts.sameAs]
 * @param {string[]|null} [opts.knowsAbout]
 * @param {string|null} [opts.worksFor]
 * @param {string|null} [opts.image]
 * @param {string|null} [opts.jobTitle]
 * @returns {object}
 */
export function profile(name, {
  url,
  description = null,
  sameAs = null,
  knowsAbout = null,
  worksFor = null,
  image = null,
  jobTitle = null,
} = {}) {
  const person = { '@type': 'Person', name, url };

  if (description) person.description = description;
  if (sameAs) person.sameAs = [...sameAs];
  if (knowsAbout) person.knowsAbout = [...knowsAbout];
  if (worksFor) person.worksFor = { '@type': 'Organization', name: worksFor };
  if (image) person.image = image;
  if (jobTitle) person.jobTitle = jobTitle;

  return {
    '@context': 'https://schema.org',
    '@type': 'ProfilePage',
    mainEntity: person,
    url,
  };
}

/**
 * Recursively remove keys with value null or undefined — keeps the JSON-LD
 * output tight without manual null guards above.
 */
export function stripNulls(payload) {
  if (Array.isArray(payload)) {
    return payload.map(stripNulls);
  }
  if (payload !== null && typeof payload === 'object') {
    return Object.fromEntries(
      Object.entries(payload)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => [k, stripNulls(v)])
    );
  }
  return payload;
}

function printPayload(payload, { indent = 2, scriptTag = false } = {}) {
  const cleaned = stripNulls(payload);
  const output = JSON.stringify(cleaned, null, indent);
  if (scriptTag) {
    console.log('<script type="application/ld+json">');
    console.log(output);
    console.log('</script>');
  } else {
    console.log(output);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('schema_generate')
    .description('Schema.org JSON-LD generators for v2 high-leverage types.')
    .option('--indent <n>', 'JSON indentation (default 2).', (v) => parseInt(v, 10), 2)
    .option('--script-tag', 'Wrap output in <script type=application/ld+json> for pasting.');

  // ── reservation ──────────────────────────────────────────────────────────
  const resCmd = program.command('reservation')
    .description('FoodEstablishmentReservation et al.')
    .requiredOption('--provider <name>')
    .requiredOption('--start <iso8601>', 'ISO 8601 startTime.')
    .option('--end <iso8601>')
    .option('--party-size <n>', 'Party size', (v) => parseInt(v, 10))
    .option('--reservation-id <id>')
    .option('--reservation-for-name <name>')
    .option('--customer-name <name>')
    .option('--customer-email <email>')
    .option('--reservation-kind <kind>',
      'Schema.org reservation type',
      'FoodEstablishmentReservation')
    .action((opts) => {
      const globalOpts = program.opts();
      const payload = reservation(opts.provider, opts.start, {
        end: opts.end ?? null,
        partySize: opts.partySize ?? null,
        reservationId: opts.reservationId ?? null,
        reservationForName: opts.reservationForName ?? null,
        customerName: opts.customerName ?? null,
        customerEmail: opts.customerEmail ?? null,
        kind: opts.reservationKind,
      });
      printPayload(payload, { indent: globalOpts.indent, scriptTag: globalOpts.scriptTag ?? false });
    });

  // ── order ─────────────────────────────────────────────────────────────────
  program.command('order')
    .description('OrderAction (potentialAction).')
    .requiredOption('--merchant <name>')
    .requiredOption('--order-url <url>')
    .option('--name <name>', 'Action name', 'Order online')
    .option('--accepted-payment-method <methods...>')
    .option('--delivery-method <methods...>')
    .action((opts) => {
      const globalOpts = program.opts();
      const payload = orderAction(opts.merchant, {
        orderUrl: opts.orderUrl,
        name: opts.name,
        acceptedPaymentMethod: opts.acceptedPaymentMethod ?? null,
        deliveryMethod: opts.deliveryMethod ?? null,
      });
      printPayload(payload, { indent: globalOpts.indent, scriptTag: globalOpts.scriptTag ?? false });
    });

  // ── discussion ────────────────────────────────────────────────────────────
  program.command('discussion')
    .description('DiscussionForumPosting.')
    .requiredOption('--headline <text>')
    .requiredOption('--author <name>')
    .requiredOption('--url <url>')
    .requiredOption('--date <iso8601>', 'datePublished (ISO 8601)')
    .option('--text <body>')
    .option('--date-modified <iso8601>')
    .option('--comment-count <n>', 'Comment count', (v) => parseInt(v, 10))
    .option('--likes <n>', 'LikeAction count (interactionStatistic)', (v) => parseInt(v, 10))
    .action((opts) => {
      const globalOpts = program.opts();
      const ic = opts.likes !== undefined ? { LikeAction: opts.likes } : null;
      const payload = discussion(opts.headline, opts.author, {
        url: opts.url,
        datePublished: opts.date,
        text: opts.text ?? null,
        dateModified: opts.dateModified ?? null,
        interactionCount: ic,
        commentCount: opts.commentCount ?? null,
      });
      printPayload(payload, { indent: globalOpts.indent, scriptTag: globalOpts.scriptTag ?? false });
    });

  // ── profile ───────────────────────────────────────────────────────────────
  program.command('profile')
    .description('ProfilePage with sameAs / knowsAbout.')
    .requiredOption('--name <name>')
    .requiredOption('--url <url>')
    .option('--description <text>')
    .option('--same-as <urls...>')
    .option('--knows-about <topics...>')
    .option('--works-for <org>')
    .option('--image <url>')
    .option('--job-title <title>')
    .action((opts) => {
      const globalOpts = program.opts();
      const payload = profile(opts.name, {
        url: opts.url,
        description: opts.description ?? null,
        sameAs: opts.sameAs ?? null,
        knowsAbout: opts.knowsAbout ?? null,
        worksFor: opts.worksFor ?? null,
        image: opts.image ?? null,
        jobTitle: opts.jobTitle ?? null,
      });
      printPayload(payload, { indent: globalOpts.indent, scriptTag: globalOpts.scriptTag ?? false });
    });

  await program.parseAsync();
}
