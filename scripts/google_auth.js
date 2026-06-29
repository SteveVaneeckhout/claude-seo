#!/usr/bin/env node
/**
 * Google API credential management for Claude SEO.
 *
 * Loads and validates credentials for Google Search Console, PageSpeed Insights,
 * CrUX, Indexing API, and GA4. Supports service accounts, OAuth web credentials
 * with token refresh, API keys, and environment variable fallbacks.
 *
 * Usage:
 *   node google_auth.js --check                  # Check all credentials
 *   node google_auth.js --check gsc              # Check specific service
 *   node google_auth.js --check --json            # JSON output
 *   node google_auth.js --setup                   # Show setup instructions
 *   node google_auth.js --tier                    # Show detected credential tier
 *   node google_auth.js --auth --creds /path/to/client_secret.json
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { URLSearchParams } from 'node:url';
import { validateUrl } from './url_safety.js';

export { validateUrl };

const CONFIG_PATH = path.join(os.homedir(), '.config/claude-seo/google-api.json');
const TOKEN_PATH = path.join(os.homedir(), '.config/claude-seo/oauth-token.json');

const SCOPES = {
  gsc_readonly: 'https://www.googleapis.com/auth/webmasters.readonly',
  gsc_write: 'https://www.googleapis.com/auth/webmasters',
  indexing: 'https://www.googleapis.com/auth/indexing',
  ga4: 'https://www.googleapis.com/auth/analytics.readonly',
};

const SERVICE_AUTH = {
  psi: 'api_key',
  crux: 'api_key',
  crux_history: 'api_key',
  gsc: 'oauth_or_sa',
  indexing: 'oauth_or_sa',
  ga4: 'oauth_or_sa',
};

const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/indexing',
  'https://www.googleapis.com/auth/webmasters',
  'https://www.googleapis.com/auth/analytics.readonly',
].join(' ');

const OAUTH_REDIRECT_URI = 'http://localhost:8085';

const SERVICE_NAMES = {
  psi: 'PageSpeed Insights v5',
  crux: 'Chrome UX Report (CrUX) API',
  crux_history: 'CrUX History API',
  gsc: 'Google Search Console API',
  indexing: 'Google Indexing API v3',
  ga4: 'GA4 Data API v1beta',
};

const _GOOGLE_API_KEY_PREFIX = 'AI' + 'za';
const _GOOGLE_API_KEY_RE = new RegExp(_GOOGLE_API_KEY_PREFIX + '[0-9A-Za-z_-]+', 'g');
const _GOOGLE_KEY_QUERY_RE = /([?&])key=[^&\s'"<>)]*/g;
const _GOOGLE_KEY_BARE_RE = /\bkey=[^&\s'"<>)]*/g;

export function googleApiKeyHeaders(apiKey) {
  if (!apiKey) return {};
  return { 'X-Goog-Api-Key': apiKey };
}

export function redactGoogleApiKey(value) {
  let text = String(value);
  text = text.replace(_GOOGLE_KEY_QUERY_RE, (match, separator) => separator);
  text = text.replace('?&', '?');
  text = text.replace(_GOOGLE_KEY_BARE_RE, 'google_api_key_redacted');
  return text.replace(_GOOGLE_API_KEY_RE, 'GOOGLE_API_KEY_REDACTED');
}

export function loadConfig() {
  const config = {
    service_account_path: null,
    api_key: null,
    default_property: null,
    ga4_property_id: null,
  };

  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const fileConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      for (const [k, v] of Object.entries(fileConfig)) {
        if (v) config[k] = v;
      }
    } catch (e) {
      process.stderr.write(`Warning: Could not read config file: ${e.message}\n`);
    }
  }

  config.service_account_path ??= process.env.GOOGLE_APPLICATION_CREDENTIALS ?? null;
  config.api_key ??= process.env.GOOGLE_API_KEY ?? null;
  config.ga4_property_id ??= process.env.GA4_PROPERTY_ID ?? null;
  config.default_property ??= process.env.GSC_PROPERTY ?? null;

  return config;
}

function chmodQuiet(filePath, mode) {
  try { fs.chmodSync(filePath, mode); } catch { /* FS may not support chmod */ }
}

function loadOAuthToken() {
  if (!fs.existsSync(TOKEN_PATH)) return null;
  chmodQuiet(TOKEN_PATH, 0o600);
  try {
    return JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function saveOAuthToken(tokenData) {
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  // Write to temp file then rename for atomicity
  const tmpPath = TOKEN_PATH + '.tmp.' + process.pid;
  fs.writeFileSync(tmpPath, JSON.stringify(tokenData, null, 2), { mode: 0o600 });
  chmodQuiet(tmpPath, 0o600);
  fs.renameSync(tmpPath, TOKEN_PATH);
  chmodQuiet(TOKEN_PATH, 0o600);
}

function loadOAuthClient(credsPath) {
  try {
    const data = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
    return data.web ?? data.installed ?? null;
  } catch (e) {
    process.stderr.write(`Error reading OAuth client file: ${e.message}\n`);
    return null;
  }
}

function persistOAuthClientPath(credsPath) {
  const absPath = path.resolve(credsPath);
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try { config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { config = {}; }
  }
  config.oauth_client_path = absPath;
  const tmpPath = CONFIG_PATH + '.tmp.' + process.pid;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2));
  fs.renameSync(tmpPath, CONFIG_PATH);
}

async function refreshOAuthToken(client, tokenData) {
  if (!tokenData.refresh_token) return null;
  const params = new URLSearchParams({
    client_id: client.client_id,
    client_secret: client.client_secret,
    refresh_token: tokenData.refresh_token,
    grant_type: 'refresh_token',
  });
  try {
    const res = await fetch(client.token_uri ?? 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const newData = await res.json();
    tokenData.access_token = newData.access_token;
    tokenData.expires_at = Date.now() / 1000 + (newData.expires_in ?? 3600);
    saveOAuthToken(tokenData);
    return tokenData;
  } catch (e) {
    process.stderr.write(`Error refreshing OAuth token: ${e.message}\n`);
    return null;
  }
}

export function getApiKey() {
  return loadConfig().api_key ?? null;
}

/**
 * Get OAuth or service account credentials as a google-auth-library object.
 * Returns a valid credential or null.
 */
export async function getOAuthCredentials(scopes = []) {
  const config = loadConfig();

  // Try OAuth token first
  let tokenData = loadOAuthToken();
  if (tokenData?.access_token) {
    if (Date.now() / 1000 > (tokenData.expires_at ?? 0) - 60) {
      const oauthCredsPath = config.oauth_client_path;
      if (oauthCredsPath) {
        const client = loadOAuthClient(path.resolve(oauthCredsPath));
        if (client) {
          tokenData = await refreshOAuthToken(client, tokenData);
          if (!tokenData) {
            process.stderr.write('OAuth token refresh failed. Re-run --auth.\n');
            return getServiceAccountCredentials(scopes);
          }
        }
      }
    }

    if (tokenData?.access_token) {
      try {
        const { OAuth2Client } = await import('google-auth-library');
        let clientSecret = null;
        const oauthPath = config.oauth_client_path;
        if (oauthPath) {
          const clientData = loadOAuthClient(path.resolve(oauthPath));
          if (clientData) clientSecret = clientData.client_secret;
        }
        const oauth2Client = new OAuth2Client({
          clientId: tokenData.client_id,
          clientSecret,
        });
        oauth2Client.setCredentials({
          access_token: tokenData.access_token,
          refresh_token: tokenData.refresh_token,
          expiry_date: (tokenData.expires_at ?? 0) * 1000,
          token_uri: 'https://oauth2.googleapis.com/token',
        });
        return oauth2Client;
      } catch (e) {
        process.stderr.write(`Error: google-auth-library required. Install: npm install\n`);
      }
    }
  }

  return getServiceAccountCredentials(scopes);
}

export async function getServiceAccountCredentials(scopes = []) {
  const config = loadConfig();
  const saPath = config.service_account_path
    ? path.resolve(config.service_account_path)
    : null;

  if (!saPath || !fs.existsSync(saPath)) return null;

  try {
    const { GoogleAuth } = await import('google-auth-library');
    const auth = new GoogleAuth({ keyFile: saPath, scopes });
    return auth.getClient();
  } catch (e) {
    process.stderr.write(`Error loading service account: ${e.message}\n`);
    return null;
  }
}

/**
 * Build a Google API discovery service client (googleapis style).
 */
export async function buildService(apiName, version, scopes = []) {
  try {
    const { google } = await import('googleapis');
    const auth = await getOAuthCredentials(scopes);
    if (!auth) return null;
    return google[apiName]({ version, auth });
  } catch (e) {
    process.stderr.write(`Error building ${apiName} service: ${e.message}\n`);
    return null;
  }
}

export function checkCredentials(service) {
  const result = {
    available: false,
    method: SERVICE_AUTH[service] ?? 'unknown',
    service: SERVICE_NAMES[service] ?? service,
    error: null,
  };

  const config = loadConfig();

  if (SERVICE_AUTH[service] === 'api_key') {
    const apiKey = config.api_key;
    if (apiKey) {
      result.available = true;
    } else {
      result.error = `No API key found. Set GOOGLE_API_KEY or add 'api_key' to ${CONFIG_PATH}`;
    }
  } else if (SERVICE_AUTH[service] === 'oauth_or_sa') {
    const tokenData = loadOAuthToken();
    if (tokenData?.access_token) {
      result.available = true;
      result.method = 'oauth_token';
      const expired = Date.now() / 1000 > (tokenData.expires_at ?? 0) - 60;
      if (expired && tokenData.refresh_token) {
        result.note = 'Token expired but refresh_token available (will auto-refresh)';
      } else if (expired) {
        result.available = false;
        result.error = 'OAuth token expired and no refresh_token. Re-run --auth.';
      }
    } else {
      const saPath = config.service_account_path;
      if (!saPath) {
        result.error = `No OAuth token or service account found. Either:\n` +
          `         1. Run: node scripts/google_auth.js --auth --creds /path/to/client_secret.json\n` +
          `         2. Or add 'service_account_path' to ${CONFIG_PATH}`;
      } else {
        const resolvedSa = path.resolve(saPath);
        if (!fs.existsSync(resolvedSa)) {
          result.error = `Service account file not found: ${resolvedSa}`;
        } else {
          try {
            const saData = JSON.parse(fs.readFileSync(resolvedSa, 'utf8'));
            if (!saData.client_email || !saData.private_key) {
              result.error = 'Service account JSON missing required fields (client_email, private_key)';
            } else {
              result.available = true;
              result.method = 'service_account';
              result.client_email = saData.client_email;
            }
          } catch (e) {
            result.error = `Invalid service account file: ${e.message}`;
          }
        }
      }
    }

    if (service === 'ga4' && result.available) {
      const ga4Id = config.ga4_property_id;
      if (!ga4Id) {
        result.available = false;
        result.error = `Credentials found but no GA4 property ID. Set GA4_PROPERTY_ID or add 'ga4_property_id' to ${CONFIG_PATH}`;
      }
    }
  } else {
    result.error = `Unknown service: ${service}`;
  }

  return result;
}

export function detectTier() {
  const config = loadConfig();
  const hasApiKey = Boolean(config.api_key);
  let hasAuthenticated = false;
  let authMethod = null;

  const tokenData = loadOAuthToken();
  if (tokenData?.access_token) {
    hasAuthenticated = true;
    authMethod = 'oauth_token';
  }

  if (!hasAuthenticated) {
    const saPath = config.service_account_path;
    if (saPath) {
      const resolved = path.resolve(saPath);
      if (fs.existsSync(resolved)) {
        try {
          const saData = JSON.parse(fs.readFileSync(resolved, 'utf8'));
          if (saData.client_email && saData.private_key) {
            hasAuthenticated = true;
            authMethod = 'service_account';
          }
        } catch { /* ignore */ }
      }
    }
  }

  const hasGa4 = hasAuthenticated && Boolean(config.ga4_property_id);

  if (hasGa4) {
    return {
      tier: 2,
      description: 'Full (API key + Service Account + GA4)',
      capabilities: [
        'PageSpeed Insights', 'CrUX', 'CrUX History',
        'Search Console', 'URL Inspection', 'Sitemaps',
        'Indexing API', 'GA4 Organic Traffic',
      ],
      missing: null,
    };
  } else if (hasAuthenticated) {
    return {
      tier: 1,
      description: 'Authenticated (API key + OAuth/Service Account)',
      capabilities: [
        'PageSpeed Insights', 'CrUX', 'CrUX History',
        'Search Console', 'URL Inspection', 'Sitemaps',
        'Indexing API',
      ],
      missing: "Add 'ga4_property_id' to unlock GA4 organic traffic reports",
    };
  } else if (hasApiKey) {
    return {
      tier: 0,
      description: 'API Key Only',
      capabilities: ['PageSpeed Insights', 'CrUX', 'CrUX History'],
      missing: 'Add a service account to unlock Search Console, URL Inspection, and Indexing API',
    };
  } else {
    return {
      tier: -1,
      description: 'No credentials configured',
      capabilities: [],
      missing: `Create config at ${CONFIG_PATH} with at minimum an 'api_key' field. Run with --setup for full instructions.`,
    };
  }
}

async function runOAuthFlow(credsPath) {
  const client = loadOAuthClient(credsPath);
  if (!client) {
    process.stderr.write('Error: Could not load OAuth client credentials.\n');
    process.exit(1);
  }

  const authUrl = new URL(client.auth_uri ?? 'https://accounts.google.com/o/oauth2/auth');
  authUrl.searchParams.set('client_id', client.client_id);
  authUrl.searchParams.set('redirect_uri', OAUTH_REDIRECT_URI);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', OAUTH_SCOPES);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, OAUTH_REDIRECT_URI);
      const code = reqUrl.searchParams.get('code');
      if (code) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<h1>Authentication successful!</h1><p>Close this tab.</p>');
        server.close();
        exchangeCode(client, code, credsPath).then(resolve).catch(reject);
      } else {
        res.writeHead(400);
        res.end('Missing code');
      }
    });

    server.listen(8085, 'localhost', () => {
      console.log(`\nOpen this URL in your browser:\n\n${authUrl.toString()}\n`);
      console.log('Waiting up to 5 minutes for authentication...');
      try {
        // Try to open browser (non-critical)
        const { spawnSync } = require('node:child_process');
        const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
        spawnSync(cmd, [authUrl.toString()], { stdio: 'ignore' });
      } catch { /* ignore */ }
    });

    server.setTimeout(300_000, () => {
      server.close();
      reject(new Error('Authentication timed out'));
    });
  });
}

async function exchangeCode(client, code, credsPath) {
  const params = new URLSearchParams({
    code,
    client_id: client.client_id,
    client_secret: client.client_secret,
    redirect_uri: OAUTH_REDIRECT_URI,
    grant_type: 'authorization_code',
  });

  const res = await fetch(client.token_uri ?? 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const tokenData = await res.json();
  tokenData.expires_at = Date.now() / 1000 + (tokenData.expires_in ?? 3600);
  tokenData.client_id = client.client_id;
  delete tokenData.client_secret; // SECURITY: never store in token file
  saveOAuthToken(tokenData);
  console.log('OAuth token saved successfully!');

  if (credsPath) {
    try {
      persistOAuthClientPath(credsPath);
      console.log(`OAuth client path persisted to ${CONFIG_PATH}`);
    } catch (e) {
      process.stderr.write(`Warning: Could not persist oauth_client_path: ${e.message}\n`);
    }
  }
  console.log(`\nToken saved to: ${TOKEN_PATH}`);
}

function printSetupInstructions() {
  console.log(`
Google SEO API Setup Instructions
=================================

1. CREATE A GOOGLE CLOUD PROJECT
   - Go to https://console.cloud.google.com
   - Create a new project (or select existing)

2. ENABLE APIs
   In API Library, enable:
   - Google Search Console API
   - PageSpeed Insights API
   - Chrome UX Report API
   - Web Search Indexing API
   - Google Analytics Data API

3. CREATE AN API KEY (for PSI, CrUX)
   - APIs & Services > Credentials > Create Credentials > API key

4. CREATE A SERVICE ACCOUNT (for GSC, Indexing API, GA4)
   - IAM & Admin > Service Accounts > Create Service Account
   - Download JSON key file

5. GRANT ACCESS
   - Search Console: Settings > Users and permissions > Add user (service account email)
   - GA4: Admin > Property Access Management > Add (Viewer role)

6. CREATE CONFIG FILE
   mkdir -p ~/.config/claude-seo
   Save to ~/.config/claude-seo/google-api.json:
   {
     "service_account_path": "/path/to/service_account.json",
     "api_key": "<GOOGLE_API_KEY>",
     "default_property": "sc-domain:example.com",
     "ga4_property_id": "properties/123456789"
   }

7. VERIFY
   node scripts/google_auth.js --check

ENVIRONMENT VARIABLE ALTERNATIVES:
   GOOGLE_API_KEY                  API key
   GOOGLE_APPLICATION_CREDENTIALS Path to service account JSON
   GA4_PROPERTY_ID                 GA4 property ID
   GSC_PROPERTY                    Default Search Console property
`);
}

// ── CLI ───────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  const { Command } = await import('commander');
  const program = new Command();

  program
    .name('google_auth')
    .description('Google API credential management for Claude SEO');

  program
    .option('--check [service]', 'Check credentials (optionally specify: psi, crux, gsc, indexing, ga4)')
    .option('--setup', 'Show setup instructions')
    .option('--tier', 'Show detected credential tier')
    .option('--json', 'Output as JSON')
    .option('--auth', 'Run OAuth browser-based authentication flow')
    .option('--exchange', 'Manually exchange an auth code for tokens')
    .option('--creds <path>', 'Path to OAuth client_secret JSON file')
    .option('--code <code>', 'Authorization code to exchange');

  program.action(async (opts) => {
    if (opts.auth) {
      if (!opts.creds) { process.stderr.write('Error: --creds is required with --auth\n'); process.exit(1); }
      await runOAuthFlow(opts.creds);
      return;
    }

    if (opts.exchange) {
      if (!opts.creds || !opts.code) { process.stderr.write('Error: --creds and --code are required with --exchange\n'); process.exit(1); }
      const client = loadOAuthClient(opts.creds);
      if (client) await exchangeCode(client, opts.code, opts.creds);
      return;
    }

    if (opts.setup) { printSetupInstructions(); return; }

    if (opts.tier) {
      const tierInfo = detectTier();
      if (opts.json) {
        console.log(JSON.stringify(tierInfo, null, 2));
      } else {
        console.log(`Credential Tier: ${tierInfo.tier} -- ${tierInfo.description}`);
        if (tierInfo.capabilities?.length) console.log(`Available APIs: ${tierInfo.capabilities.join(', ')}`);
        if (tierInfo.missing) console.log(`Next tier: ${tierInfo.missing}`);
      }
      return;
    }

    if (opts.check !== undefined) {
      const services = opts.check === true || opts.check === 'all'
        ? Object.keys(SERVICE_AUTH)
        : [opts.check];

      const results = {};
      for (const svc of services) {
        results[svc] = SERVICE_AUTH[svc]
          ? checkCredentials(svc)
          : { available: false, error: `Unknown service: ${svc}` };
      }

      if (opts.json) {
        console.log(JSON.stringify({ tier: detectTier(), services: results }, null, 2));
      } else {
        const tierInfo = detectTier();
        console.log(`Credential Tier: ${tierInfo.tier} -- ${tierInfo.description}\n`);
        for (const [svc, result] of Object.entries(results)) {
          const status = result.available ? 'OK' : 'MISSING';
          console.log(`  [${status}] ${result.service ?? svc}`);
          if (result.error) console.log(`         ${result.error}`);
          if (result.client_email) console.log(`         Service account: ${result.client_email}`);
        }
        if (tierInfo.missing) console.log(`\nTip: ${tierInfo.missing}`);
      }
      return;
    }

    // Default: show tier
    const tierInfo = detectTier();
    if (opts.json) {
      console.log(JSON.stringify(tierInfo, null, 2));
    } else {
      console.log(`Credential Tier: ${tierInfo.tier} -- ${tierInfo.description}`);
      if (tierInfo.missing) console.log('Run --setup for configuration instructions.');
    }
  });

  await program.parseAsync();
}
