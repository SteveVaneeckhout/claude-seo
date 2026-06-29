#!/usr/bin/env node
/**
 * UCP (Universal Commerce Protocol) profile auditor.
 *
 * Fetches a site's /.well-known/ucp document, validates its structure
 * against the early UCP spec (Google + Shopify + Etsy + Walmart + payment
 * partners), enumerates declared capabilities, and probes each declared
 * endpoint for reachability. Output is JSON.
 *
 * Audit posture:
 *   Per skills/seo-ecommerce/references/ucp-universal-commerce-protocol.md,
 *   UCP adoption is early. Missing profiles are reported as
 *   opportunities, not failures.
 *
 * SSRF:
 *   Both the discovery fetch and every endpoint probe go through
 *   url_safety.safeGet / url_safety.validateUrlStrict.
 *   Capability endpoints declared as private-IP, loopback, or metadata-IP
 *   URLs are rejected at validation time and reported as ssrf-blocked.
 *
 * CLI:
 *   node ucp_check.js https://store.example.com
 *   node ucp_check.js https://store.example.com --json
 *   node ucp_check.js https://store.example.com --probe-endpoints
 */

import { URL } from 'node:url';
import { URLSafetyError, safeGet, validateUrlStrict } from './url_safety.js';

export const KNOWN_CAPABILITIES = {
  'dev.ucp.shopping.checkout': 'Initiate checkout, return totals + payment intent',
  'dev.ucp.shopping.fulfillment': 'Quote shipping options + delivery windows',
  'dev.ucp.shopping.discount': 'Apply promo codes / loyalty discounts',
  'dev.ucp.shopping.cart': 'Add / remove / update items in agent-managed carts',
  'dev.ucp.shopping.catalog': 'Search / list products via agent queries',
  'dev.ucp.shopping.order': 'Order status, lookup, history',
  'dev.ucp.shopping.returns': 'Return initiation + status',
};

export function discoveryUrlFor(site) {
  let s = site;
  if (!s.startsWith('http://') && !s.startsWith('https://')) {
    s = 'https://' + s;
  }
  const parsed = new URL(s);
  const base = `${parsed.protocol}//${parsed.host}/`;
  return new URL('.well-known/ucp', base).href;
}

export function parseProfile(payload) {
  const report = {
    valid_json: false,
    version: null,
    capabilities: [],
    merchant: null,
    issues: [],
    unknown_capabilities: [],
  };

  let data;
  try {
    data = JSON.parse(payload);
  } catch (err) {
    report.issues.push(`invalid-json: ${err.message}`);
    return report;
  }

  if (typeof data !== 'object' || Array.isArray(data) || data === null) {
    report.issues.push('profile-not-object');
    return report;
  }
  report.valid_json = true;

  const version = data.version;
  if (version === undefined || version === null) {
    report.issues.push('missing-version');
  } else if (typeof version !== 'string') {
    report.issues.push('version-not-string');
  } else {
    report.version = version;
  }

  const merchant = data.merchant;
  if (merchant === undefined || merchant === null) {
    report.issues.push('missing-merchant');
  } else if (typeof merchant === 'object' && !Array.isArray(merchant)) {
    report.merchant = {
      name: merchant.name || null,
      id: merchant.id || null,
    };
    if (!merchant.name) report.issues.push('merchant-name-empty');
  } else {
    report.issues.push('merchant-not-object');
  }

  const caps = data.capabilities;
  if (caps === undefined || caps === null) {
    report.issues.push('missing-capabilities');
  } else if (!Array.isArray(caps)) {
    report.issues.push('capabilities-not-array');
  } else {
    caps.forEach((cap, idx) => {
      if (typeof cap !== 'object' || Array.isArray(cap) || cap === null) {
        report.issues.push(`capability-${idx}-not-object`);
        return;
      }
      const capId = cap.id;
      const capVersion = cap.version;
      const capEndpoint = cap.endpoint;
      const entry = {
        id: capId || null,
        version: capVersion || null,
        endpoint: capEndpoint || null,
        issues: [],
      };
      if (!capId) {
        entry.issues.push('missing-id');
      } else if (!(capId in KNOWN_CAPABILITIES)) {
        report.unknown_capabilities.push(capId);
      }
      if (!capVersion) entry.issues.push('missing-version');
      if (!capEndpoint) entry.issues.push('missing-endpoint');
      report.capabilities.push(entry);
    });
  }

  return report;
}

export async function probeEndpoint(url, { timeout = 10 } = {}) {
  const out = { url, reachable: false, status_code: null, error: null };
  try {
    await validateUrlStrict(url);
  } catch (err) {
    out.error = `ssrf-blocked: ${err.message}`;
    return out;
  }
  try {
    const resp = await safeGet(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(timeout * 1000),
      redirect: 'follow',
    });
    out.status_code = resp.status;
    out.reachable = resp.status >= 200 && resp.status < 500;
  } catch (err) {
    out.error = err.message;
  }
  return out;
}

export async function auditSite(site, { probeEndpoints = false, timeout = 10 } = {}) {
  const discovery = discoveryUrlFor(site);
  const report = {
    site,
    discovery_url: discovery,
    profile_present: false,
    status_code: null,
    parse: null,
    endpoint_probes: [],
    summary: '',
  };

  try {
    await validateUrlStrict(discovery);
  } catch (err) {
    report.summary = `discovery-url-blocked-by-url-safety: ${err.message}`;
    return report;
  }

  let resp;
  try {
    resp = await safeGet(discovery, {
      signal: AbortSignal.timeout(timeout * 1000),
      redirect: 'follow',
    });
  } catch (err) {
    report.summary = `fetch-failed: ${err.message}`;
    return report;
  }

  report.status_code = resp.status;
  if (resp.status === 404) {
    report.summary = 'no-ucp-profile (forward-looking opportunity)';
    return report;
  }
  if (resp.status >= 400) {
    report.summary = `http-${resp.status} on discovery`;
    return report;
  }

  report.profile_present = true;
  const text = await resp.text();
  const parsed = parseProfile(text);
  report.parse = parsed;

  if (probeEndpoints && parsed.capabilities && parsed.capabilities.length > 0) {
    for (const cap of parsed.capabilities) {
      if (cap.endpoint) {
        report.endpoint_probes.push(await probeEndpoint(cap.endpoint, { timeout }));
      }
    }
  }

  const nCaps = (parsed.capabilities || []).length;
  const nIssues = (parsed.issues || []).length;
  report.summary = `profile-found: ${nCaps} capabilities, ${nIssues} structural issues`;
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('ucp_check')
    .description('UCP profile auditor')
    .argument('<site>', 'Site root URL (e.g. https://store.example.com)')
    .option('--probe-endpoints', 'HEAD-probe each declared capability endpoint')
    .option('--timeout <n>', 'Per-request timeout (seconds)', v => parseInt(v, 10), 10)
    .option('--json', 'JSON output')
    .action(async (site, opts) => {
      const report = await auditSite(site, {
        probeEndpoints: opts.probeEndpoints,
        timeout: opts.timeout,
      });

      if (opts.json) {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
        process.exit(0);
      }

      process.stdout.write(`Site: ${report.site}\n`);
      process.stdout.write(`Discovery: ${report.discovery_url}\n`);
      process.stdout.write(`Status: ${report.status_code}\n`);
      process.stdout.write(`Summary: ${report.summary}\n`);
      if (report.parse) {
        const parsed = report.parse;
        process.stdout.write(`Version: ${parsed.version}\n`);
        const caps = parsed.capabilities || [];
        process.stdout.write(`Capabilities (${caps.length}):\n`);
        for (const cap of caps) {
          process.stdout.write(`  - ${cap.id} (v${cap.version}) -> ${cap.endpoint}\n`);
        }
        if (parsed.issues && parsed.issues.length > 0) {
          process.stdout.write(`Structural issues: ${parsed.issues.join(', ')}\n`);
        }
      }

      process.exit(0);
    });

  await program.parseAsync();
}
