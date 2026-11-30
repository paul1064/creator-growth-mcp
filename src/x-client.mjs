import { buildOAuth1Header, encodeRFC3986, redactSecret } from './oauth1.mjs';
import { scoreXPost } from './seo-scorer.mjs';

const X_TWEETS_ENDPOINT = 'https://api.x.com/2/tweets';
const X_USERS_ME_ENDPOINT = 'https://api.x.com/2/users/me';

/**
 * Builds an X Web Intent URL.
 * Uses `/intent/tweet` when `inReplyTo` is supplied because X's router reliably
 * honors `in_reply_to=<TWEET_ID>` on `/intent/tweet` on desktop browsers.
 */
export function buildIntentUrl({ text, inReplyTo, url, via } = {}) {
  if (!text || typeof text !== 'string') {
    throw new Error('buildIntentUrl requires a non-empty text string.');
  }
  const cleanReplyId = inReplyTo ? String(inReplyTo).trim() : '';
  const endpoint = cleanReplyId ? 'https://x.com/intent/tweet' : 'https://x.com/intent/post';
  const parts = [];
  if (cleanReplyId) parts.push(`in_reply_to=${encodeRFC3986(cleanReplyId)}`);
  parts.push(`text=${encodeRFC3986(text)}`);
  if (url) parts.push(`url=${encodeRFC3986(url)}`);
  if (via) parts.push(`via=${encodeRFC3986(String(via).replace(/^@/, ''))}`);
  return `${endpoint}?${parts.join('&')}`;
}

export function buildMailtoUrl({ to, cc, subject, body }) {
  const params = [];
  if (cc) params.push(`cc=${encodeRFC3986(cc)}`);
  if (subject) params.push(`subject=${encodeRFC3986(subject)}`);
  if (body) params.push(`body=${encodeRFC3986(body)}`);
  return `mailto:${to}${params.length ? `?${params.join('&')}` : ''}`;
}

export function inspectCredentials(env = process.env) {
  const consumerKey = env.X_API_KEY || '';
  const consumerSecret = env.X_API_SECRET || '';
  const token = env.X_ACCESS_TOKEN || '';
  const tokenSecret = env.X_ACCESS_TOKEN_SECRET || '';

  const configured = Boolean(consumerKey && consumerSecret && token && tokenSecret);
  return {
    configured,
    apiKeyPreview: redactSecret(consumerKey),
    apiSecretPreview: redactSecret(consumerSecret),
    accessTokenPreview: redactSecret(token),
    accessTokenSecretPreview: redactSecret(tokenSecret)
  };
}

/**
 * Read-only credential & handle verification via GET /2/users/me (publishes nothing).
 */
export async function verifyCredentials({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const status = inspectCredentials(env);
  if (!status.configured) {
    return {
      authenticated: false,
      credentials: status,
      detail: 'X OAuth 1.0a environment variables are not configured yet.'
    };
  }

  const authHeader = buildOAuth1Header({
    method: 'GET',
    url: X_USERS_ME_ENDPOINT,
    consumerKey: env.X_API_KEY,
    consumerSecret: env.X_API_SECRET,
    token: env.X_ACCESS_TOKEN,
    tokenSecret: env.X_ACCESS_TOKEN_SECRET
  });

  const res = await fetchImpl(X_USERS_ME_ENDPOINT, {
    method: 'GET',
    headers: {
      Authorization: authHeader,
      'User-Agent': 'creator-growth-mcp/1.0'
    }
  });

  const rawBody = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    parsed = { raw: rawBody };
  }

  if (!res.ok) {
    throw new Error(`X API v2 GET /2/users/me failed with HTTP ${res.status}: ${JSON.stringify(parsed)}`);
  }

  return {
    authenticated: true,
    user: parsed?.data || null,
    credentials: status
  };
}

export async function postTweet({
  text,
  inReplyToTweetId,
  quoteTweetId,
  selfThread = false,
  dryRun = true,
  allowOver280 = false,
  keywords,
  env = process.env,
  fetchImpl = globalThis.fetch
}) {
  const mode = inReplyToTweetId ? 'reply' : quoteTweetId ? 'quote' : 'standalone';
  const seo = scoreXPost(text, { mode, keywords });

  if (!seo.metrics.fitsStandard280 && !allowOver280) {
    throw new Error(
      `Tweet exceeds standard 280 weighted-char limit (${seo.metrics.weightedLength}/280). Shorten text or set allowOver280=true for X Premium.`
    );
  }

  const bodyPayload = { text };
  if (inReplyToTweetId) {
    bodyPayload.reply = { in_reply_to_tweet_id: String(inReplyToTweetId).trim() };
  }
  if (quoteTweetId) {
    bodyPayload.quote_tweet_id = String(quoteTweetId).trim();
  }

  const intentFallbackUrl = buildIntentUrl({
    text,
    inReplyTo: inReplyToTweetId
  });
  const credentialStatus = inspectCredentials(env);

  // X API Self-Serve "Summoned Reply" policy notice for cold third-party replies
  const apiReplyRestrictionWarning =
    inReplyToTweetId && !selfThread
      ? 'NOTE: On self-serve/pay-per-use X API tiers, POST /2/tweets blocks replies to third-party tweets (HTTP 403) unless the parent tweet @mentioned or quoted your handle. For cold replies to third-party posts, use zeroCostIntentUrl in the browser OR pass quoteTweetId (--quote) via API.'
      : null;

  if (dryRun) {
    return {
      mode: 'dry_run',
      published: false,
      endpoint: X_TWEETS_ENDPOINT,
      payload: bodyPayload,
      credentials: credentialStatus,
      estimatedApiCostUsd: 0.015,
      zeroCostIntentUrl: intentFallbackUrl,
      ...(apiReplyRestrictionWarning ? { apiReplyRestrictionWarning } : {}),
      seo: {
        score: seo.score,
        grade: seo.grade,
        weightedLength: seo.metrics.weightedLength,
        passedHardGates: seo.passedHardGates,
        fixes: seo.fixes
      }
    };
  }

  const authHeader = buildOAuth1Header({
    method: 'POST',
    url: X_TWEETS_ENDPOINT,
    consumerKey: env.X_API_KEY,
    consumerSecret: env.X_API_SECRET,
    token: env.X_ACCESS_TOKEN,
    tokenSecret: env.X_ACCESS_TOKEN_SECRET
  });

  const res = await fetchImpl(X_TWEETS_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
      'User-Agent': 'creator-growth-mcp/1.0'
    },
    body: JSON.stringify(bodyPayload)
  });

  const rawBody = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    parsed = { raw: rawBody };
  }

  if (!res.ok) {
    const hint =
      res.status === 403 && inReplyToTweetId && !selfThread
        ? ` (Likely X's Summoned-Reply restriction on unmentioned third-party replies. Use Browser Intent ${intentFallbackUrl} or quoteTweetId instead.)`
        : '';
    throw new Error(
      `X API v2 POST /2/tweets failed with HTTP ${res.status}${hint}: ${JSON.stringify(parsed)}`
    );
  }

  const tweetId = parsed?.data?.id;
  return {
    mode: 'live',
    published: true,
    tweetId,
    url: tweetId ? `https://x.com/i/web/status/${tweetId}` : null,
    response: parsed,
    seo: {
      score: seo.score,
      grade: seo.grade,
      weightedLength: seo.metrics.weightedLength
    }
  };
}

export async function postThread({
  posts,
  initialReplyToTweetId,
  dryRun = true,
  allowOver280 = false,
  env = process.env,
  fetchImpl = globalThis.fetch
}) {
  if (!Array.isArray(posts) || posts.length === 0) {
    throw new Error('postThread requires a non-empty array of post strings.');
  }

  // PHASE 1: Atomic pre-flight validation of EVERY post BEFORE any live network request!
  const preflight = posts.map((text, i) => {
    const seoMode = i === 0 ? (initialReplyToTweetId ? 'reply' : 'thread_hook') : 'thread_body';
    const seo = scoreXPost(text, { mode: seoMode });
    if (!seo.metrics.fitsStandard280 && !allowOver280) {
      throw new Error(
        `Pre-flight failed before publishing: Thread post #${i + 1} exceeds 280 weighted chars (${seo.metrics.weightedLength}/280). Zero posts were sent.`
      );
    }
    return { text, seo };
  });

  if (dryRun) {
    return {
      mode: 'dry_run',
      published: false,
      postCount: posts.length,
      credentials: inspectCredentials(env),
      estimatedApiCostUsd: Number((posts.length * 0.015).toFixed(3)),
      results: preflight.map(({ text, seo }, i) => ({
        index: i + 1,
        inReplyToTweetId: i === 0 ? initialReplyToTweetId || null : `<id_of_post_${i}>`,
        text,
        zeroCostIntentUrl: i === 0 ? buildIntentUrl({ text, inReplyTo: initialReplyToTweetId }) : null,
        seo: {
          score: seo.score,
          grade: seo.grade,
          weightedLength: seo.metrics.weightedLength,
          passedHardGates: seo.passedHardGates,
          fixes: seo.fixes
        }
      }))
    };
  }

  // PHASE 2: Live sequential publishing with partial-progress preservation on mid-thread failure
  const results = [];
  let parentId = initialReplyToTweetId || undefined;

  for (let i = 0; i < preflight.length; i += 1) {
    try {
      const liveRes = await postTweet({
        text: preflight[i].text,
        inReplyToTweetId: parentId,
        selfThread: i > 0,
        dryRun: false,
        allowOver280,
        env,
        fetchImpl
      });
      parentId = liveRes.tweetId;
      results.push({
        index: i + 1,
        ...liveRes
      });
    } catch (err) {
      const partialError = new Error(
        `Thread failed at post #${i + 1}/${preflight.length}: ${err.message}. Published so far (${results.length}): ${JSON.stringify(
          results.map((r) => ({ index: r.index, tweetId: r.tweetId, url: r.url }))
        )}`
      );
      partialError.publishedSoFar = results;
      throw partialError;
    }
  }

  return {
    mode: 'live',
    published: true,
    postCount: posts.length,
    credentials: inspectCredentials(env),
    estimatedApiCostUsd: Number((posts.length * 0.015).toFixed(3)),
    results
  };
}

