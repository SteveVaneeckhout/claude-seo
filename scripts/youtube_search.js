#!/usr/bin/env node
/**
 * YouTube Data API v3 - Search, video details, and channel data for SEO.
 *
 * YouTube mentions have the strongest AI visibility correlation (0.737).
 * This script provides authoritative YouTube data directly from Google.
 *
 * Usage:
 *   node youtube_search.js search "claude code seo"
 *   node youtube_search.js video dQw4w9WgXcQ --json
 *   node youtube_search.js channel UCxxxxxx --json
 */

import { google } from 'googleapis';
import { getApiKey } from './google_auth.js';

// YouTube Data API v3 quota costs:
// search.list = 100 units, videos.list = 1 unit, channels.list = 1 unit
// Default quota: 10,000 units/day = ~100 searches or ~10,000 video lookups
const YOUTUBE_API_SERVICE = 'youtube';
const YOUTUBE_API_VERSION = 'v3';

/**
 * Build the YouTube Data API v3 service.
 * @param {string|null} apiKey
 * @returns {Object|null}
 */
function buildYoutubeService(apiKey = null) {
  const key = apiKey || getApiKey();
  if (!key) return null;
  try {
    return google.youtube({ version: YOUTUBE_API_VERSION, auth: key });
  } catch (e) {
    console.error(`Error building YouTube service: ${e.message}`);
    return null;
  }
}

/**
 * Search YouTube for videos matching a query.
 * @param {string} query - Search query string.
 * @param {number} maxResults - Max results (1-50).
 * @param {string} order - Sort order.
 * @param {string|null} apiKey - Optional API key override.
 * @returns {Promise<Object>}
 */
export async function searchVideos(query, maxResults = 10, order = 'relevance', apiKey = null) {
  const result = { query, videos: [], total_results: 0, error: null };

  const service = buildYoutubeService(apiKey);
  if (!service) {
    result.error = "No API key. Set GOOGLE_API_KEY or add 'api_key' to config.";
    return result;
  }

  try {
    const searchResponse = await service.search.list({
      q: query,
      part: ['snippet'],
      type: ['video'],
      maxResults: Math.min(maxResults, 50),
      order,
    });

    result.total_results = (searchResponse.data.pageInfo || {}).totalResults || 0;

    const videoIds = [];
    const snippets = {};
    for (const item of searchResponse.data.items || []) {
      const vid = (item.id || {}).videoId;
      if (vid) {
        videoIds.push(vid);
        snippets[vid] = item.snippet || {};
      }
    }

    // Fetch statistics for all videos in one call (1 unit)
    if (videoIds.length > 0) {
      const statsResponse = await service.videos.list({
        id: videoIds,
        part: ['statistics', 'contentDetails'],
      });

      const statsMap = {};
      for (const item of statsResponse.data.items || []) {
        statsMap[item.id] = {
          views: parseInt((item.statistics || {}).viewCount || 0, 10),
          likes: parseInt((item.statistics || {}).likeCount || 0, 10),
          comments: parseInt((item.statistics || {}).commentCount || 0, 10),
          duration: (item.contentDetails || {}).duration || '',
        };
      }

      for (const vid of videoIds) {
        const snip = snippets[vid] || {};
        const stats = statsMap[vid] || {};
        result.videos.push({
          video_id: vid,
          title: snip.title || '',
          channel: snip.channelTitle || '',
          channel_id: snip.channelId || '',
          published: snip.publishedAt || '',
          description: (snip.description || '').substring(0, 300),
          thumbnail: ((snip.thumbnails || {}).high || {}).url || '',
          views: stats.views || 0,
          likes: stats.likes || 0,
          comments: stats.comments || 0,
          duration: stats.duration || '',
          url: `https://www.youtube.com/watch?v=${vid}`,
        });
      }
    }
  } catch (e) {
    const errorStr = String(e.message || e);
    if (errorStr.includes('403')) {
      result.error =
        'YouTube Data API access denied. Ensure the API is enabled ' +
        'in your GCP project (APIs & Services > Library > YouTube Data API v3).';
    } else if (errorStr.includes('429')) {
      result.error = 'YouTube API quota exceeded (10,000 units/day). Search costs 100 units.';
    } else {
      result.error = `YouTube API error: ${e.message || e}`;
    }
  }

  return result;
}

/**
 * Get detailed information about a specific YouTube video.
 * @param {string} videoId - YouTube video ID.
 * @param {string|null} apiKey - Optional API key override.
 * @returns {Promise<Object>}
 */
export async function getVideoDetails(videoId, apiKey = null) {
  const result = { video_id: videoId, details: null, comments: [], error: null };

  const service = buildYoutubeService(apiKey);
  if (!service) {
    result.error = 'No API key configured.';
    return result;
  }

  try {
    // Video details (1 unit)
    const response = await service.videos.list({
      id: [videoId],
      part: ['snippet', 'statistics', 'contentDetails', 'topicDetails'],
    });

    const items = response.data.items || [];
    if (items.length === 0) {
      result.error = `Video not found: ${videoId}`;
      return result;
    }

    const item = items[0];
    const snip = item.snippet || {};
    const stats = item.statistics || {};
    const content = item.contentDetails || {};
    const topics = item.topicDetails || {};

    result.details = {
      title: snip.title || '',
      channel: snip.channelTitle || '',
      channel_id: snip.channelId || '',
      published: snip.publishedAt || '',
      description: snip.description || '',
      tags: snip.tags || [],
      category_id: snip.categoryId || '',
      duration: content.duration || '',
      definition: content.definition || '',
      caption: content.caption || 'false',
      views: parseInt(stats.viewCount || 0, 10),
      likes: parseInt(stats.likeCount || 0, 10),
      comments_count: parseInt(stats.commentCount || 0, 10),
      favorites: parseInt(stats.favoriteCount || 0, 10),
      topic_categories: topics.topicCategories || [],
      url: `https://www.youtube.com/watch?v=${videoId}`,
    };

    // Top comments (1 unit)
    try {
      const commentsResponse = await service.commentThreads.list({
        videoId,
        part: ['snippet'],
        maxResults: 10,
        order: 'relevance',
        textFormat: 'plainText',
      });

      for (const thread of commentsResponse.data.items || []) {
        const comment = ((thread.snippet || {}).topLevelComment || {}).snippet || {};
        result.comments.push({
          author: comment.authorDisplayName || '',
          text: (comment.textDisplay || '').substring(0, 500),
          likes: comment.likeCount || 0,
          published: comment.publishedAt || '',
        });
      }
    } catch {
      // Comments may be disabled - non-fatal
    }
  } catch (e) {
    result.error = `YouTube API error: ${e.message || e}`;
  }

  return result;
}

/**
 * Get channel information.
 * @param {string} channelId - YouTube channel ID.
 * @param {string|null} apiKey - Optional API key override.
 * @returns {Promise<Object>}
 */
export async function getChannelInfo(channelId, apiKey = null) {
  const result = { channel_id: channelId, channel: null, error: null };

  const service = buildYoutubeService(apiKey);
  if (!service) {
    result.error = 'No API key configured.';
    return result;
  }

  try {
    const response = await service.channels.list({
      id: [channelId],
      part: ['snippet', 'statistics', 'brandingSettings'],
    });

    const items = response.data.items || [];
    if (items.length === 0) {
      result.error = `Channel not found: ${channelId}`;
      return result;
    }

    const item = items[0];
    const snip = item.snippet || {};
    const stats = item.statistics || {};

    result.channel = {
      title: snip.title || '',
      description: (snip.description || '').substring(0, 500),
      custom_url: snip.customUrl || '',
      published: snip.publishedAt || '',
      country: snip.country || '',
      subscribers: parseInt(stats.subscriberCount || 0, 10),
      videos: parseInt(stats.videoCount || 0, 10),
      views: parseInt(stats.viewCount || 0, 10),
      thumbnail: ((snip.thumbnails || {}).high || {}).url || '',
    };
  } catch (e) {
    result.error = `YouTube API error: ${e.message || e}`;
  }

  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { program } = await import('commander');

  program
    .name('youtube_search')
    .description('YouTube Data API v3 - Search and video analysis for SEO')
    .argument('<command>', 'Command: search, video (details), channel (info)')
    .argument('<query>', 'Search query, video ID, or channel ID')
    .option('--limit <limit>', 'Max results for search (default: 10)', '10')
    .option(
      '--order <order>',
      'Sort order for search: relevance, date, rating, viewCount, title (default: relevance)',
      'relevance',
    )
    .option('--api-key <key>', 'API key override')
    .option('-j, --json', 'Output as JSON')
    .action(async (command, query, opts) => {
      let result;
      if (command === 'search') {
        result = await searchVideos(query, parseInt(opts.limit, 10) || 10, opts.order, opts.apiKey);
      } else if (command === 'video') {
        result = await getVideoDetails(query, opts.apiKey);
      } else if (command === 'channel') {
        result = await getChannelInfo(query, opts.apiKey);
      } else {
        console.error(`Unknown command: ${command}. Use search, video, or channel.`);
        process.exit(1);
      }

      if (result.error) {
        console.error(`Error: ${result.error}`);
        if (!opts.json) process.exit(1);
      }

      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (command === 'search') {
          console.log(`=== YouTube Search: ${query} ===`);
          console.log(`Results: ${(result.total_results || 0).toLocaleString()}`);
          for (let i = 0; i < (result.videos || []).length; i++) {
            const v = result.videos[i];
            console.log(`\n  ${i + 1}. ${v.title}`);
            console.log(`     ${v.channel} | ${v.views.toLocaleString()} views | ${v.likes.toLocaleString()} likes | ${v.duration}`);
            console.log(`     ${v.url}`);
          }
        } else if (command === 'video') {
          const d = result.details || {};
          if (d.title) {
            console.log(`=== ${d.title} ===`);
            console.log(`Channel: ${d.channel}`);
            console.log(
              `Views: ${(d.views || 0).toLocaleString()} | Likes: ${(d.likes || 0).toLocaleString()} | Comments: ${(d.comments_count || 0).toLocaleString()}`,
            );
            console.log(`Published: ${(d.published || '').substring(0, 10)} | Duration: ${d.duration}`);
            const tags = d.tags || [];
            if (tags.length > 0) {
              console.log(`Tags: ${tags.slice(0, 10).join(', ')}`);
            }
            const comments = result.comments || [];
            if (comments.length > 0) {
              console.log(`\nTop Comments (${comments.length}):`);
              for (const c of comments.slice(0, 5)) {
                console.log(`  [${c.likes} likes] ${c.author}: ${c.text.substring(0, 100)}`);
              }
            }
          }
        } else if (command === 'channel') {
          const ch = result.channel || {};
          if (ch.title) {
            console.log(`=== ${ch.title} ===`);
            console.log(
              `Subscribers: ${(ch.subscribers || 0).toLocaleString()} | Videos: ${(ch.videos || 0).toLocaleString()} | Views: ${(ch.views || 0).toLocaleString()}`,
            );
          }
        }
      }
    });

  program.parse();
}
