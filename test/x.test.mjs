import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTweetText } from '../src/twitter-text.mjs';
import { scoreXPost } from '../src/seo-scorer.mjs';
import { buildOAuth1Header, buildOAuth1Signature, encodeRFC3986, redactSecret } from '../src/oauth1.mjs';
import { buildIntentUrl, postThread, postTweet, verifyCredentials } from '../src/x-client.mjs';

const ENV = { X_API_KEY: 'testKey12345', X_API_SECRET: 'testSecret12345', X_ACCESS_TOKEN: 'testToken12345', X_ACCESS_TOKEN_SECRET: 'testTokenSecret12345' };

test('twitter-text v3: euro=2, emoji=2, parenthesised URL=23, bare domain=23, e-mail excluded', () => {
  const res = analyzeTweetText('€100 — Deal? 🤝🚀 https://example.com/foo_(bar)');
  // '€'(2) + '100 — Deal? '(12) + 2 emoji (4) + ' '(1) + URL(23) = 42
  assert.equal(res.weightedLength, 42);
  assert.deepEqual(res.urls, ['https://example.com/foo_(bar)']);

  const bare = analyzeTweetText('Visit example.com or example.org/test or email sales@example.com?');
  assert.deepEqual(bare.urls, ['example.com', 'example.org/test']);
  assert.equal(bare.weightedLength, 'Visit  or  or email sales@example.com?'.length + 46);
  assert.throws(() => analyzeTweetText(42), TypeError);
});

test('twitter-text: 280 boundary and mention/hashtag extraction', () => {
  assert.equal(analyzeTweetText('a'.repeat(280)).fitsStandard280, true);
  assert.equal(analyzeTweetText('a'.repeat(281)).fitsStandard280, false);
  assert.equal(analyzeTweetText('€'.repeat(141)).fitsStandard280, false);
  const m = analyzeTweetText('@alice hi #one and #two?');
  assert.equal(m.startsWithMention, true);
  assert.deepEqual(m.hashtags, ['#one', '#two']);
  assert.equal(m.endsWithQuestion, true);
});

test('Heavy-Ranker scorer is universal and catches the classic traps', () => {
  const good = scoreXPost('Shipped a Postgres 18 planner patch for Rust workloads:\n\nLatency dropped 42% across 10M rows with zero memory overhead.\n\nWant the benchmark repo?', { mode: 'standalone' });
  assert.equal(good.passedHardGates, true);
  assert.ok(good.score >= 95, `score ${good.score}`);

  const link = scoreXPost('Check out example.com/test right now!\n\nWhat do you think?', { mode: 'standalone' });
  assert.equal(link.passedHardGates, false);
  assert.equal(Object.fromEntries(link.checks.map((c) => [c.id, c.status])).link_penalty, 'fail');

  assert.equal(scoreXPost('@alice this looks great, thanks!\n\nAgree?', { mode: 'standalone' }).passedHardGates, false);
  assert.equal(scoreXPost('Link in thread body is fine:\nhttps://example.com\nOk?', { mode: 'thread_body' }).passedHardGates, true);
  assert.equal(scoreXPost('', {}).score, 0);
  assert.equal(scoreXPost('x'.repeat(300)).passedHardGates, false);
  const bait = scoreXPost('Retweet if you agree with this take about Postgres 18 planners and 10M rows', {});
  assert.ok(bait.checks.some((c) => c.id === 'reply_hook' && c.status === 'fail'));
  const kw = scoreXPost('Hello world\n\nAnything?', { keywords: ['Cloudflare'] });
  assert.deepEqual(kw.missingEntities, ['Cloudflare']);
});

test('OAuth 1.0a: RFC3986 encoding, deterministic HMAC-SHA1, header shape, redaction', () => {
  assert.equal(encodeRFC3986("Deal! '()*"), 'Deal%21%20%27%28%29%2A');
  assert.equal(redactSecret('abcdef1234567890'), 'abc...890');
  assert.equal(redactSecret('short'), '****');
  assert.equal(redactSecret(undefined), '<missing>');
  const args = {
    method: 'POST',
    url: 'https://api.x.com/2/tweets',
    oauthParams: { oauth_consumer_key: 'ck', oauth_nonce: 'n', oauth_signature_method: 'HMAC-SHA1', oauth_timestamp: '1318622958', oauth_token: 'tk', oauth_version: '1.0' },
    consumerSecret: 'cs',
    tokenSecret: 'ts'
  };
  assert.equal(buildOAuth1Signature(args).signature, buildOAuth1Signature(args).signature);
  const header = buildOAuth1Header({ method: 'GET', url: 'https://api.x.com/2/users/me', consumerKey: 'ck', consumerSecret: 'cs', token: 'tk', tokenSecret: 'ts', timestamp: '1', nonce: 'abc' });
  assert.match(header, /^OAuth oauth_consumer_key="ck", oauth_nonce="abc", oauth_signature="[^"]+", oauth_signature_method="HMAC-SHA1"/);
  assert.throws(() => buildOAuth1Header({ method: 'GET', url: 'https://x.test' }), /Missing X OAuth/);
});

test('Web Intent URLs: post vs reply endpoint, required text', () => {
  assert.match(buildIntentUrl({ text: 'Hi there?' }), /^https:\/\/x\.com\/intent\/post\?text=Hi%20there%3F$/);
  assert.match(buildIntentUrl({ text: 'Hi', inReplyTo: ' 555 ' }), /^https:\/\/x\.com\/intent\/tweet\?in_reply_to=555&text=Hi$/);
  assert.throws(() => buildIntentUrl({}), /non-empty text/);
});

test('postTweet: dry-run default, summoned-reply 403 guard with $0 intent fallback, quote has no warning', async () => {
  const reply = await postTweet({ text: 'Reply test?', inReplyToTweetId: '555', env: {} });
  assert.equal(reply.mode, 'dry_run');
  assert.ok(reply.apiReplyRestrictionWarning);
  assert.match(reply.zeroCostIntentUrl, /^https:\/\/x\.com\/intent\/tweet\?in_reply_to=555&text=/);
  const quote = await postTweet({ text: 'Quote test for @someone?', quoteTweetId: '777', env: {} });
  assert.equal(quote.payload.quote_tweet_id, '777');
  assert.equal(quote.apiReplyRestrictionWarning, undefined);
  await assert.rejects(() => postTweet({ text: 'x'.repeat(290), env: {} }), /exceeds standard 280/);

  const fetch403 = async () => ({ ok: false, status: 403, text: async () => '{"detail":"forbidden"}' });
  await assert.rejects(() => postTweet({ text: 'Cold reply?', inReplyToTweetId: '9', dryRun: false, env: ENV, fetchImpl: fetch403 }), /Summoned-Reply restriction[\s\S]*intent\/tweet\?in_reply_to=9/);
});

test('postTweet live: signs request and returns tweet id', async () => {
  let seen;
  const fetchOk = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 201, text: async () => '{"data":{"id":"42"}}' };
  };
  const res = await postTweet({ text: 'Live post?', dryRun: false, env: ENV, fetchImpl: fetchOk });
  assert.equal(res.tweetId, '42');
  assert.equal(seen.url, 'https://api.x.com/2/tweets');
  assert.match(seen.init.headers.Authorization, /^OAuth /);
  assert.deepEqual(JSON.parse(seen.init.body), { text: 'Live post?' });
});

test('postThread: atomic pre-flight (zero posts sent) and partial-progress preservation', async () => {
  let calls = 0;
  const never = async () => {
    calls += 1;
    return { ok: true, status: 201, text: async () => '{"data":{"id":"1"}}' };
  };
  await assert.rejects(() => postThread({ posts: ['Valid hook?', 'x'.repeat(290)], dryRun: false, env: ENV, fetchImpl: never }), /Zero posts were sent/);
  assert.equal(calls, 0);

  let n = 0;
  const failSecond = async () => {
    n += 1;
    return n === 1 ? { ok: true, status: 201, text: async () => '{"data":{"id":"999001"}}' } : { ok: false, status: 503, text: async () => '{"detail":"down"}' };
  };
  await assert.rejects(
    async () => {
      try {
        await postThread({ posts: ['First?', 'Second?'], dryRun: false, env: ENV, fetchImpl: failSecond });
      } catch (err) {
        assert.equal(err.publishedSoFar.length, 1);
        assert.equal(err.publishedSoFar[0].tweetId, '999001');
        throw err;
      }
    },
    /Published so far \(1\)/
  );
  const dry = await postThread({ posts: ['One?', 'Two?'], env: {} });
  assert.equal(dry.postCount, 2);
  assert.equal(dry.results[1].zeroCostIntentUrl, null);
  await assert.rejects(() => postThread({ posts: [] }), /non-empty array/);
});

test('verifyCredentials: unconfigured is read-only no-op; configured calls GET /2/users/me', async () => {
  assert.equal((await verifyCredentials({ env: {} })).authenticated, false);
  let method;
  const ok = async (_u, init) => {
    method = init.method;
    return { ok: true, status: 200, text: async () => '{"data":{"id":"1","username":"demo"}}' };
  };
  const res = await verifyCredentials({ env: ENV, fetchImpl: ok });
  assert.equal(method, 'GET');
  assert.equal(res.user.username, 'demo');
});
