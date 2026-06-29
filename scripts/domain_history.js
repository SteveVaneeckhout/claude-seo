#!/usr/bin/env node
/**
 * Expired-domain heritage check.
 *
 * Compares a domain's registration age against the topical fingerprint
 * of its current content. A site that was registered 18 years ago for
 * veterinary services and now reads as a high-volume crypto signal hub
 * is the canonical "expired-domain abuse" pattern under Jan 2025 QRG §4.6.7.
 *
 * Approach
 * ========
 * 1. WHOIS lookup via the `whois` npm package (no system binary dependency).
 *    Falls back to a raw socket query against the IANA referral chain.
 * 2. Parse the creation date from the WHOIS response.
 * 3. Compute heritage signals:
 *      - years_registered
 *      - last_significant_renewal (best-effort: last "updated:" date)
 * 4. Optional --topic flag accepts the current detected topic. If the topic
 *    differs from what was registered for (heuristic), flag as potential
 *    expired-domain abuse risk.
 *
 * CLI:
 *   node domain_history.js example.com
 *   node domain_history.js example.com --json
 *   node domain_history.js example.com --topic crypto-signals --baseline-topic veterinary
 *
 * Output (JSON):
 * {
 *   "domain": "example.com",
 *   "whois_source": "whois-npm|fallback",
 *   "created":           "ISO-8601 date or null",
 *   "updated":           "ISO-8601 date or null",
 *   "expires":           "ISO-8601 date or null",
 *   "registrar":         "string or null",
 *   "years_registered":  float or null,
 *   "topical_shift":     true|false|null,
 *   "current_topic":     "string or null",
 *   "baseline_topic":    "string or null",
 *   "risk":              "low|medium|high|unknown",
 *   "notes":             ["…"]
 * }
 */

import net from 'node:net';
import { promisify } from 'node:util';

// ── WHOIS date labels (same as Python version) ────────────────────────────────

const DATE_LABELS = {
  created: new Set([
    'creation date', 'created on', 'registered on', 'registered',
    'domain registration date', 'registry creation date',
  ]),
  updated: new Set([
    'updated date', 'last updated', 'last modified',
    'domain last updated', 'registry updated',
  ]),
  expires: new Set([
    'expiration date', 'registry expiry date', 'expires on',
    'registrar registration expiration date',
  ]),
};

const REGISTRAR_LABELS = new Set(['registrar', 'registrant organization']);

// ── WHOIS lookup ──────────────────────────────────────────────────────────────

/**
 * Perform a WHOIS lookup using the `whois` npm package.
 * Falls back to null if the package is unavailable.
 *
 * @param {string} domain
 * @returns {Promise<string|null>} Raw WHOIS text or null
 */
async function npmWhois(domain) {
  try {
    const { default: whois } = await import('whois');
    const lookupAsync = promisify(whois.lookup.bind(whois));
    const raw = await lookupAsync(domain);
    return typeof raw === 'string' && raw ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Fallback: query IANA for the authoritative WHOIS server, then query that
 * server directly via a raw TCP socket. Pure Node stdlib, no extra deps.
 *
 * @param {string} domain
 * @returns {Promise<string|null>}
 */
async function socketWhois(domain) {
  async function rawQuery(host, query) {
    return new Promise((resolve, reject) => {
      const socket = new net.Socket();
      let buf = '';
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 10_000);
      socket.connect(43, host, () => { socket.write(`${query}\r\n`); });
      socket.on('data', d => { buf += d.toString('utf8'); });
      socket.on('end', () => { clearTimeout(timer); resolve(buf); });
      socket.on('error', err => { clearTimeout(timer); reject(err); });
    });
  }

  try {
    const ianaResp = await rawQuery('whois.iana.org', domain);
    const referMatch = ianaResp.match(/^\s*refer:\s*(\S+)\s*$/im);
    if (!referMatch) return ianaResp || null; // IANA returned a direct answer

    const referral = referMatch[1].trim();
    const result = await rawQuery(referral, domain);
    return result || null;
  } catch {
    return null;
  }
}

// ── Date parsing ──────────────────────────────────────────────────────────────

const DATE_FORMATS = [
  // ISO 8601
  { re: /^(\d{4}-\d{2}-\d{2})(?:T[\d:Z.+\-]*)?$/, parse: s => s.slice(0, 10) },
  // "2023-01-15 12:34:56"
  { re: /^(\d{4}-\d{2}-\d{2}) \d{2}:\d{2}:\d{2}/, parse: s => s.slice(0, 10) },
  // "15-Jan-2023"
  {
    re: /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/,
    parse: s => {
      const months = { jan:'01',feb:'02',mar:'03',apr:'04',may:'05',jun:'06',
                       jul:'07',aug:'08',sep:'09',oct:'10',nov:'11',dec:'12' };
      const [, d, m, y] = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
      return `${y}-${months[m.toLowerCase()]}-${d.padStart(2, '0')}`;
    },
  },
  // "15.01.2023"
  {
    re: /^(\d{2})\.(\d{2})\.(\d{4})$/,
    parse: s => { const [, d, m, y] = s.match(/^(\d{2})\.(\d{2})\.(\d{4})$/); return `${y}-${m}-${d}`; },
  },
];

/**
 * Best-effort ISO-8601 normalisation for a raw WHOIS date string.
 * @param {string} value
 * @returns {string|null} "YYYY-MM-DD" or null
 */
function parseDate(value) {
  const v = value.trim();
  for (const { re, parse } of DATE_FORMATS) {
    if (re.test(v)) {
      try { return parse(v); } catch { /* try next */ }
    }
  }
  return null;
}

/**
 * Extract the first value for the given set of field labels from WHOIS text.
 * @param {Set<string>} labelSet
 * @param {string} text
 * @returns {string|null}
 */
function extractField(labelSet, text) {
  for (const line of text.split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    if (labelSet.has(key)) {
      const value = line.slice(colonIdx + 1).trim();
      if (value) return value;
    }
  }
  return null;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Perform a WHOIS lookup and extract structured registration dates.
 *
 * @param {string} domain - Domain name to look up (bare domain, not URL)
 * @returns {Promise<object>} Structured registration record
 */
export async function lookup(domain) {
  let raw = await npmWhois(domain);
  let source = 'whois-npm';

  if (!raw) {
    raw = await socketWhois(domain);
    source = 'fallback';
  }

  if (!raw) {
    return {
      domain,
      whois_source: null,
      created: null,
      updated: null,
      expires: null,
      registrar: null,
      years_registered: null,
      notes: [
        "whois unavailable — install the 'whois' npm package or check egress on TCP/43",
      ],
    };
  }

  const createdRaw = extractField(DATE_LABELS.created, raw);
  const updatedRaw = extractField(DATE_LABELS.updated, raw);
  const expiresRaw = extractField(DATE_LABELS.expires, raw);

  const created = createdRaw ? parseDate(createdRaw) : null;
  const updated = updatedRaw ? parseDate(updatedRaw) : null;
  const expires = expiresRaw ? parseDate(expiresRaw) : null;
  const registrar = extractField(REGISTRAR_LABELS, raw) ?? null;

  let years = null;
  if (created) {
    const createdDate = new Date(created);
    const now = new Date();
    const deltaDays = (now - createdDate) / (1000 * 60 * 60 * 24);
    years = Math.round((deltaDays / 365.25) * 100) / 100;
  }

  return {
    domain,
    whois_source: source,
    created,
    updated,
    expires,
    registrar,
    years_registered: years,
    notes: [],
  };
}

/**
 * Combine WHOIS heritage with optional topical signals to produce a
 * high/medium/low/unknown risk label aligned to QRG §4.6.7.
 *
 * @param {object} record         - Output of lookup()
 * @param {string|null} currentTopic   - Current detected topic (free text)
 * @param {string|null} baselineTopic  - Topic at first archive (free text)
 * @returns {object} Extended record with risk assessment fields
 */
export function assessRisk(record, currentTopic = null, baselineTopic = null) {
  const result = { ...record };
  result.current_topic = currentTopic;
  result.baseline_topic = baselineTopic;
  result.topical_shift = null;
  result.risk = 'unknown';

  const notes = [...(record.notes ?? [])];

  if (currentTopic && baselineTopic) {
    result.topical_shift = currentTopic.trim().toLowerCase() !== baselineTopic.trim().toLowerCase();
  }

  const years = record.years_registered;
  const shift = result.topical_shift;

  if (years === null) {
    result.risk = 'unknown';
    notes.push('no creation date in whois response');
  } else if (years < 2 && shift === true) {
    result.risk = 'high';
    notes.push('fresh registration with declared topical shift');
  } else if (years >= 5 && shift === true) {
    result.risk = 'high';
    notes.push('old registration + topical drift = classic expired-domain abuse pattern');
  } else if (shift === true) {
    result.risk = 'medium';
    notes.push('topical drift detected at moderate registration age');
  } else if (years >= 1 && shift === false) {
    result.risk = 'low';
  } else if (years !== null && shift === null) {
    result.risk = 'unknown';
    notes.push('supply --baseline-topic to enable shift detection');
  }

  result.notes = notes;
  return result;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('domain_history')
    .description('Expired-domain heritage check (Jan 2025 QRG §4.6.7)')
    .argument('<domain>', 'Domain name to look up')
    .option('--topic <text>', 'Current detected topic (free text)')
    .option('--baseline-topic <text>', 'Topic at first archive (free text)')
    .option('--json', 'Output as JSON');

  program.action(async (domain, opts) => {
    const record = await lookup(domain);
    const result = assessRisk(record, opts.topic ?? null, opts.baselineTopic ?? null);

    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Domain:           ${result.domain}`);
      console.log(`WHOIS source:     ${result.whois_source}`);
      console.log(`Created:          ${result.created}`);
      console.log(`Updated:          ${result.updated}`);
      console.log(`Expires:          ${result.expires}`);
      console.log(`Registrar:        ${result.registrar}`);
      console.log(`Years registered: ${result.years_registered}`);
      console.log(`Topic now:        ${result.current_topic}`);
      console.log(`Topic baseline:   ${result.baseline_topic}`);
      console.log(`Topical shift:    ${result.topical_shift}`);
      console.log(`Risk:             ${result.risk}`);
      if (result.notes?.length) {
        console.log('Notes:');
        for (const note of result.notes) console.log(`  - ${note}`);
      }
    }

    const lowRisk = result.risk === 'low' || result.risk === 'unknown';
    process.exit(lowRisk ? 0 : 1);
  });

  await program.parseAsync();
}
