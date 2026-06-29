#!/usr/bin/env node
/**
 * Google Indexing API v3 - notify Google of URL updates and removals.
 *
 * Publishes URL_UPDATED or URL_DELETED notifications. Supports single URL
 * and batch mode (up to 200 URLs/day). Includes quota tracking.
 *
 * IMPORTANT: The Indexing API is officially restricted to pages with
 * JobPosting or BroadcastEvent/VideoObject structured data.
 *
 * Usage:
 *   node indexing_notify.js https://example.com/jobs/123
 *   node indexing_notify.js https://example.com/jobs/123 --action URL_DELETED
 *   node indexing_notify.js --batch urls.txt
 *   node indexing_notify.js --status https://example.com/jobs/123
 */

import { readFileSync } from 'fs';
import { google } from 'googleapis';
import { getOAuthCredentials } from './google_auth.js';

const INDEXING_SCOPES = ['https://www.googleapis.com/auth/indexing'];
const DAILY_QUOTA = 200;

const SCOPE_WARNING =
  'NOTE: The Indexing API is officially for JobPosting and ' +
  'BroadcastEvent/VideoObject pages only. Google may process other ' +
  'page types but provides no guarantees.';

/**
 * Build the Indexing API v3 service.
 * @returns {Promise<Object|null>}
 */
async function buildIndexingService() {
  const auth = await getOAuthCredentials(INDEXING_SCOPES);
  if (!auth) return null;
  try {
    return google.indexing({ version: 'v3', auth });
  } catch (e) {
    console.error(`Error building Indexing service: ${e.message}`);
    return null;
  }
}

/**
 * Publish a single URL notification to the Indexing API.
 * @param {string} url - The URL to notify about.
 * @param {string} action - 'URL_UPDATED' or 'URL_DELETED'.
 * @returns {Promise<Object>}
 */
export async function notifyUrl(url, action = 'URL_UPDATED') {
  const result = {
    url,
    action,
    notify_time: null,
    error: null,
  };

  const service = await buildIndexingService();
  if (!service) {
    result.error =
      "Could not build Indexing service. Ensure the service account has " +
      "'https://www.googleapis.com/auth/indexing' scope and is added as " +
      "Owner in Google Search Console for the target domain.";
    return result;
  }

  const body = { url, type: action };

  try {
    const response = await service.urlNotifications.publish({ requestBody: body });
    const metadata = response.data.urlNotificationMetadata || {};
    const latest = metadata.latestUpdate || metadata.latestRemove || {};
    result.notify_time = latest.notifyTime || null;
  } catch (e) {
    const errorStr = String(e.message || e);
    if (errorStr.includes('403')) {
      result.error =
        'Permission denied. The service account must be added as an ' +
        'Owner in Google Search Console for this domain. ' +
        'Also ensure the Indexing API is enabled in your GCP project.';
    } else if (errorStr.includes('429')) {
      result.error =
        `Quota exceeded. Daily limit: ${DAILY_QUOTA} publish requests. ` +
        'Apply for a quota increase at https://developers.google.com/search/apis/indexing-api/v3/quota-increase';
    } else if (errorStr.includes('400')) {
      result.error = `Invalid URL or request: ${e.message || e}`;
    } else {
      result.error = `Indexing API error: ${e.message || e}`;
    }
  }

  return result;
}

/**
 * Get the latest notification metadata for a URL.
 * @param {string} url - The URL to check.
 * @returns {Promise<Object>}
 */
export async function getNotificationMetadata(url) {
  const result = {
    url,
    latest_update: null,
    latest_remove: null,
    error: null,
  };

  const service = await buildIndexingService();
  if (!service) {
    result.error = 'Could not build Indexing service.';
    return result;
  }

  try {
    const response = await service.urlNotifications.getMetadata({ url });
    const update = response.data.latestUpdate || {};
    const remove = response.data.latestRemove || {};

    if (Object.keys(update).length > 0) {
      result.latest_update = {
        url: update.url || null,
        type: update.type || null,
        notify_time: update.notifyTime || null,
      };
    }
    if (Object.keys(remove).length > 0) {
      result.latest_remove = {
        url: remove.url || null,
        type: remove.type || null,
        notify_time: remove.notifyTime || null,
      };
    }
  } catch (e) {
    if (String(e.message || e).includes('404')) {
      result.error = 'No notification metadata found for this URL.';
    } else {
      result.error = `Error fetching metadata: ${e.message || e}`;
    }
  }

  return result;
}

/**
 * Batch notify multiple URLs with quota awareness.
 * @param {string[]} urls - List of URLs.
 * @param {string} action - 'URL_UPDATED' or 'URL_DELETED'.
 * @param {number} delay - Seconds between requests.
 * @returns {Promise<Object>}
 */
export async function batchNotify(urls, action = 'URL_UPDATED', delay = 0.5) {
  const result = {
    action,
    total: urls.length,
    results: [],
    summary: { success: 0, error: 0 },
    quota_warning: null,
    error: null,
  };

  let processUrls = urls;
  if (urls.length > DAILY_QUOTA) {
    result.quota_warning =
      `Batch size (${urls.length}) exceeds daily quota (${DAILY_QUOTA}). ` +
      `Only the first ${DAILY_QUOTA} URLs will be submitted.`;
    processUrls = urls.slice(0, DAILY_QUOTA);
  } else if (urls.length > 50) {
    result.quota_warning =
      `Submitting ${urls.length} URLs will use ${urls.length}/${DAILY_QUOTA} of your daily quota.`;
  }

  for (let i = 0; i < processUrls.length; i++) {
    const url = processUrls[i].trim();
    if (!url) continue;

    process.stderr.write(`Notifying [${i + 1}/${processUrls.length}]: ${url}\n`);

    const notification = await notifyUrl(url, action);
    result.results.push(notification);

    if (notification.error) {
      result.summary.error++;
      if (String(notification.error).includes('429')) {
        result.error = 'Stopped: daily quota exceeded.';
        break;
      }
    } else {
      result.summary.success++;
    }

    if (i < processUrls.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, delay * 1000));
    }
  }

  const remaining = DAILY_QUOTA - result.summary.success;
  result.estimated_remaining_quota = Math.max(0, remaining);

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('indexing_notify')
    .description('Google Indexing API v3 - URL notification helper')
    .argument('[url]', 'URL to notify')
    .option(
      '-a, --action <action>',
      'Notification type: URL_UPDATED or URL_DELETED (default: URL_UPDATED)',
      'URL_UPDATED',
    )
    .option('-b, --batch <file>', 'File with URLs (one per line)')
    .option('--status <url>', 'Check notification status for a URL')
    .option('--delay <delay>', 'Delay between batch requests in seconds (default: 0.5)', '0.5')
    .option('-j, --json', 'Output as JSON')
    .action(async (url, opts) => {
      let result;

      if (opts.status) {
        result = await getNotificationMetadata(opts.status);
      } else if (opts.batch) {
        console.error(SCOPE_WARNING);
        let urls;
        try {
          urls = readFileSync(opts.batch, 'utf-8')
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean);
        } catch (e) {
          console.error(`Error reading batch file: ${e.message}`);
          process.exit(1);
        }
        result = await batchNotify(urls, opts.action, parseFloat(opts.delay) || 0.5);
      } else if (url) {
        console.error(SCOPE_WARNING);
        result = await notifyUrl(url, opts.action);
      } else {
        program.help();
        process.exit(1);
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.error) {
          console.error(`Error: ${result.error}`);
        }

        if (opts.status) {
          console.log(`=== Notification Status: ${opts.status} ===`);
          const update = result.latest_update;
          const remove = result.latest_remove;
          if (update) {
            console.log(`  Latest Update: ${update.notify_time} (${update.type})`);
          }
          if (remove) {
            console.log(`  Latest Remove: ${remove.notify_time} (${remove.type})`);
          }
          if (!update && !remove && !result.error) {
            console.log('  No notifications found.');
          }
        } else if (opts.batch) {
          const summary = result.summary || {};
          console.log('=== Batch Indexing Notification ===');
          console.log(`Action: ${opts.action}`);
          console.log(
            `Total: ${result.total || 0} | Success: ${summary.success || 0} | Errors: ${summary.error || 0}`,
          );
          console.log(`Estimated remaining daily quota: ${result.estimated_remaining_quota ?? '?'}`);
          if (result.quota_warning) {
            console.log(`Warning: ${result.quota_warning}`);
          }
        } else {
          if (result.notify_time) {
            console.log(`Notified: ${result.url} (${result.action}) at ${result.notify_time}`);
          } else if (!result.error) {
            console.log(`Notification sent for: ${result.url} (${result.action})`);
          }
        }
      }
    });

  program.parse();
}
