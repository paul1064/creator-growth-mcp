#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { buildIntentUrl, postThread, postTweet, verifyCredentials } from './x-client.mjs';
import { scoreXPost } from './seo-scorer.mjs';
import { analyzeCsvText, renderShopReport } from './shop-analyze.mjs';
import { DEFAULT_FEE_MODEL, computeNet, unitsToTarget } from './launchpad.mjs';

/**
 * MCP server (stdio JSON-RPC 2.0, newline-delimited) - zero dependencies.
 * Tool names and JSON keys are deterministically sorted (prompt-cache hygiene).
 * Tools with a UI point at the self-contained MCP App resource (SEP-1865 / ext-apps).
 */

const PROTOCOL_DEFAULT = '2024-11-05';
export const APP_URI = 'ui://creator-growth/app.html';
export const APP_MIME = 'text/html;profile=mcp-app';
const APP_PATH = fileURLToPath(new URL('../app/creator-app.html', import.meta.url));
const UI_META = { ui: { resourceUri: APP_URI } };

const DRY_RUN_DESC = 'Defaults to true. Set false only after explicit user confirmation to publish live.';
const OVER_280_DESC = 'Set true only for X Premium accounts allowed > 280 weighted chars.';

export const X_TOOLS = [
  {
    _meta: UI_META,
    description:
      'Audits an ordered list of posts/threads (each scored 0-100) and returns 1-click X Web Intent URLs, so a campaign can be reviewed before anything is published.',
    inputSchema: {
      additionalProperties: false,
      properties: {
        posts: {
          description: 'Ordered posts. Each item: { text, mode?, keywords? }. The first post of a thread is scored as thread_hook, the rest as thread_body.',
          items: {
            additionalProperties: false,
            properties: {
              keywords: { items: { type: 'string' }, type: 'array' },
              mode: { enum: ['quote', 'reply', 'standalone', 'thread_body', 'thread_hook'], type: 'string' },
              text: { type: 'string' }
            },
            required: ['text'],
            type: 'object'
          },
          type: 'array'
        },
        thread: { description: 'Treat posts as one self-thread (default false: independent posts).', type: 'boolean' }
      },
      required: ['posts'],
      type: 'object'
    },
    name: 'x_campaign_bundle'
  },
  {
    _meta: UI_META,
    description:
      'Builds a zero-API-cost X Web Intent URL (standalone /intent/post or reply /intent/tweet?in_reply_to=<ID>) plus an automatic Heavy-Ranker audit. Use this instead of the API for replies to third-party posts.',
    inputSchema: {
      additionalProperties: false,
      properties: {
        in_reply_to: { description: 'Optional numeric X post ID to reply under in the browser.', type: 'string' },
        text: { description: 'Exact post text.', type: 'string' }
      },
      required: ['text'],
      type: 'object'
    },
    name: 'x_intent_url'
  },
  {
    description:
      'Posts a standalone tweet, quote-post, or reply via X API v2 (POST /2/tweets, OAuth 1.0a). Defaults to dry_run=true. Self-serve X API tiers block cold replies to unmentioned third-party posts (HTTP 403): use quote_tweet_id via API or x_intent_url in the browser.',
    inputSchema: {
      additionalProperties: false,
      properties: {
        allow_over_280: { description: OVER_280_DESC, type: 'boolean' },
        dry_run: { description: DRY_RUN_DESC, type: 'boolean' },
        in_reply_to_tweet_id: { description: 'Optional parent tweet ID (self-threads or tweets that mentioned you).', type: 'string' },
        quote_tweet_id: { description: 'Optional tweet ID to quote-post via API.', type: 'string' },
        text: { description: 'Exact tweet body.', type: 'string' }
      },
      required: ['text'],
      type: 'object'
    },
    name: 'x_post'
  },
  {
    _meta: UI_META,
    description:
      'Scores any X post (0-100) against twitter-text v3 280-weighted-char rules (incl. bare domains), Heavy-Ranker reply weights, leading-@ traps, hashtag hygiene and optional target keywords.',
    inputSchema: {
      additionalProperties: false,
      properties: {
        keywords: { description: 'Optional target keywords/entities that should appear in the post.', items: { type: 'string' }, type: 'array' },
        mode: { enum: ['quote', 'reply', 'standalone', 'thread_body', 'thread_hook'], type: 'string' },
        text: { description: 'Candidate X post text to audit.', type: 'string' }
      },
      required: ['text'],
      type: 'object'
    },
    name: 'x_seo_audit'
  },
  {
    description: 'Atomically pre-validates and posts a multi-post self-thread via X API v2. Defaults to dry_run=true.',
    inputSchema: {
      additionalProperties: false,
      properties: {
        allow_over_280: { description: OVER_280_DESC, type: 'boolean' },
        dry_run: { description: DRY_RUN_DESC, type: 'boolean' },
        initial_reply_to_tweet_id: { description: 'Optional parent tweet ID to attach the thread under.', type: 'string' },
        posts: { description: 'Ordered thread post texts.', items: { type: 'string' }, type: 'array' }
      },
      required: ['posts'],
      type: 'object'
    },
    name: 'x_thread'
  },
  {
    description: 'Verifies configured X OAuth 1.0a credentials read-only via GET /2/users/me without publishing anything.',
    inputSchema: { additionalProperties: false, properties: {}, type: 'object' },
    name: 'x_whoami'
  }
];

export const CREATOR_TOOLS = [
  {
    description:
      'Fee/net calculator for creator storefronts: net payout per sale (direct vs marketplace discover) and how many sales reach a net target.',
    inputSchema: {
      additionalProperties: false,
      properties: {
        gross: { description: 'Gross price of one sale.', type: 'number' },
        target_net: { description: 'Optional net revenue target; returns the number of sales needed.', type: 'number' },
        via_discover: { description: 'Use the marketplace-discover flat fee instead of direct-link fees.', type: 'boolean' }
      },
      required: ['gross'],
      type: 'object'
    },
    name: 'launchpad_fee_calc'
  },
  {
    _meta: UI_META,
    description:
      'Analyses a Gumroad/Stripe/Etsy sales CSV (passed as text): drops buyer PII on ingest, never mixes currencies, flags n<30. Returns a per-currency revenue dashboard.',
    inputSchema: {
      additionalProperties: false,
      properties: { csv: { description: 'Full CSV text of the sales export.', type: 'string' } },
      required: ['csv'],
      type: 'object'
    },
    name: 'shop_revenue_report'
  }
];

export const TOOLS = [...CREATOR_TOOLS, ...X_TOOLS].sort((a, b) => a.name.localeCompare(b.name));

function requireString(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Argument "${name}" must be a non-empty string`);
  return value;
}

function runCampaignBundle(args) {
  if (!Array.isArray(args.posts) || args.posts.length === 0) throw new Error('Argument "posts" must be a non-empty array');
  const thread = Boolean(args.thread);
  const items = args.posts.map((p, i) => {
    const text = requireString(p?.text, `posts[${i}].text`);
    const mode = p.mode || (thread ? (i === 0 ? 'thread_hook' : 'thread_body') : 'standalone');
    const seo = scoreXPost(text, { keywords: p.keywords, mode });
    return {
      index: i + 1,
      intentUrl: !thread || i === 0 ? buildIntentUrl({ text }) : null,
      replyIntentUrlTemplate: thread && i > 0 ? buildIntentUrl({ inReplyTo: '__POST_1_ID__', text }) : null,
      seo,
      text
    };
  });
  return {
    allPassed: items.every((i) => i.seo.passedHardGates),
    kind: 'campaign',
    minScore: Math.min(...items.map((i) => i.seo.score)),
    posts: items,
    thread
  };
}

export async function callTool(name, args = {}) {
  switch (name) {
    case 'x_seo_audit':
      return { kind: 'ranker', text: args.text, ...scoreXPost(requireString(args.text, 'text'), { keywords: args.keywords, mode: args.mode || 'standalone' }) };
    case 'x_intent_url': {
      const text = requireString(args.text, 'text');
      const mode = args.in_reply_to ? 'reply' : 'standalone';
      return { intentUrl: buildIntentUrl({ inReplyTo: args.in_reply_to, text }), kind: 'ranker', text, ...scoreXPost(text, { mode }) };
    }
    case 'x_post':
      return postTweet({
        allowOver280: Boolean(args.allow_over_280),
        dryRun: args.dry_run !== false,
        inReplyToTweetId: args.in_reply_to_tweet_id,
        quoteTweetId: args.quote_tweet_id,
        text: requireString(args.text, 'text')
      });
    case 'x_thread':
      return postThread({
        allowOver280: Boolean(args.allow_over_280),
        dryRun: args.dry_run !== false,
        initialReplyToTweetId: args.initial_reply_to_tweet_id,
        posts: args.posts
      });
    case 'x_campaign_bundle':
      return runCampaignBundle(args);
    case 'x_whoami':
      return verifyCredentials();
    case 'shop_revenue_report': {
      const analysis = analyzeCsvText(requireString(args.csv, 'csv'));
      return { kind: 'revenue', report_markdown: renderShopReport(analysis), ...analysis };
    }
    case 'launchpad_fee_calc': {
      if (!(Number(args.gross) > 0)) throw new Error('Argument "gross" must be a number > 0');
      const opts = { viaDiscover: Boolean(args.via_discover) };
      const net = computeNet(Number(args.gross), opts);
      return {
        feeModel: DEFAULT_FEE_MODEL,
        gross: Number(args.gross),
        net,
        salesForTarget: args.target_net ? unitsToTarget(Number(args.target_net), Number(args.gross), opts) : null,
        viaDiscover: opts.viaDiscover
      };
    }
    default:
      return undefined;
  }
}

function sendJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

export async function handleJsonRpcMessage(msg) {
  if (!msg || msg.jsonrpc !== '2.0') {
    return { error: { code: -32600, message: 'Invalid JSON-RPC 2.0 message' }, id: msg?.id ?? null, jsonrpc: '2.0' };
  }
  if (msg.id === undefined) return null;
  const reply = (result) => ({ id: msg.id, jsonrpc: '2.0', result });
  const fail = (code, message) => ({ error: { code, message }, id: msg.id, jsonrpc: '2.0' });

  try {
    switch (msg.method) {
      case 'initialize': {
        const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
        const requested = msg.params?.protocolVersion;
        return reply({
          capabilities: { resources: {}, tools: {} },
          protocolVersion: supported.includes(requested) ? requested : PROTOCOL_DEFAULT,
          serverInfo: { name: 'creator-growth-mcp', version: '1.0.0' }
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'resources/list':
        return reply({
          resources: [
            { _meta: { ui: { prefersBorder: false } }, mimeType: APP_MIME, name: 'Creator Growth app', uri: APP_URI }
          ]
        });
      case 'resources/read': {
        if (msg.params?.uri !== APP_URI) return fail(-32002, `Unknown resource: ${msg.params?.uri}`);
        return reply({
          contents: [{ _meta: { ui: { prefersBorder: false } }, mimeType: APP_MIME, text: fs.readFileSync(APP_PATH, 'utf8'), uri: APP_URI }]
        });
      }
      case 'tools/call': {
        const name = msg.params?.name;
        if (!TOOLS.some((t) => t.name === name)) return fail(-32601, `Unknown tool: ${name}`);
        try {
          const payload = await callTool(name, msg.params?.arguments || {});
          return reply({
            content: [{ text: JSON.stringify(payload, null, 2), type: 'text' }],
            isError: false,
            structuredContent: JSON.parse(JSON.stringify(payload))
          });
        } catch (err) {
          return reply({ content: [{ text: JSON.stringify({ error: err.message }, null, 2), type: 'text' }], isError: true });
        }
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  } catch (err) {
    return fail(-32603, err.message);
  }
}

export function startStdioServer() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
      try {
        const response = await handleJsonRpcMessage(JSON.parse(trimmed));
        if (response) sendJsonRpc(response);
      } catch (err) {
        sendJsonRpc({ error: { code: -32700, message: `Parse error: ${err.message}` }, id: null, jsonrpc: '2.0' });
      }
    });
  });
}

function isExecutedDirectly() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) startStdioServer();
