import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { randomKey, sha256Hex, timingSafeEqualHex, verifyStripeSignature } from '../src/index.mjs';

class MemKV {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.get(k) ?? null; }
  async put(k, v) { this.m.set(k, v); }
  async delete(k) { this.m.delete(k); }
}

const POST = (path, body, headers = {}) => new Request(`https://gate.example.workers.dev${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers });
const GOOD = 'Postgres 18 planner patch cut latency 42% on 10M rows.\n\nWant the repo?';

function fullEnv(extra = {}) {
  return { KEYS: new MemKV(), STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_PRICE_ID: 'price_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', X402_PAY_TO: '0xabc', X402_FACILITATOR_URL: 'https://fac.example', ...extra };
}

async function stripeHeader(body, secret, t = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`)))].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `t=${t},v1=${sig}`;
}

test('health reports which rails are configured; unknown routes 404', async () => {
  const res = await worker.fetch(new Request('https://gate.example.workers.dev/health'), fullEnv());
  assert.deepEqual((await res.json()).rails, { stripe: true, x402: true });
  const bare = await worker.fetch(new Request('https://gate.example.workers.dev/health'), {});
  assert.deepEqual((await bare.json()).rails, { stripe: false, x402: false });
  assert.equal((await worker.fetch(new Request('https://gate.example.workers.dev/nope'), {})).status, 404);
});

test('audit fails closed: 503 with no rail, 402 with x402 requirements + checkout hint otherwise', async () => {
  assert.equal((await worker.fetch(POST('/api/audit', { text: GOOD }), {})).status, 503);
  const res = await worker.fetch(POST('/api/audit', { text: GOOD }), fullEnv());
  assert.equal(res.status, 402);
  const body = await res.json();
  assert.equal(body.x402Version, 1);
  assert.equal(body.accepts[0].scheme, 'exact');
  assert.equal(body.accepts[0].payTo, '0xabc');
  assert.equal(body.accepts[0].maxAmountRequired, '10000');
  assert.equal(body.accepts[0].resource, 'https://gate.example.workers.dev/api/audit');
  assert.equal(body.checkout.url, 'https://gate.example.workers.dev/api/checkout');
  assert.equal(res.headers.get('x-payment-required'), 'x402');
});

test('audit with a valid API key (KV or static hash) returns the score; bad keys do not', async () => {
  const env = fullEnv();
  const key = randomKey();
  assert.match(key, /^cgm_[0-9a-f]{48}$/);
  await env.KEYS.put(`key:${await sha256Hex(key)}`, 'cs_1');
  const ok = await worker.fetch(POST('/api/audit', { text: GOOD }, { authorization: `Bearer ${key}` }), env);
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).score >= 90);

  const staticKey = randomKey();
  const env2 = { PRO_KEY_HASHES: `deadbeef, ${await sha256Hex(staticKey)}` };
  assert.equal((await worker.fetch(POST('/api/audit', { text: GOOD }, { 'x-api-key': staticKey }), env2)).status, 200);

  assert.equal((await worker.fetch(POST('/api/audit', { text: GOOD }, { authorization: `Bearer ${randomKey()}` }), env)).status, 402);
  assert.equal((await worker.fetch(POST('/api/audit', { text: GOOD }, { authorization: 'Bearer not-a-key' }), env)).status, 402);

  assert.equal((await worker.fetch(POST('/api/audit', {}, { authorization: `Bearer ${key}` }), env)).status, 400);
  assert.equal((await worker.fetch(POST('/api/audit', '{bad', { authorization: `Bearer ${key}` }), env)).status, 400);
  assert.equal((await worker.fetch(POST('/api/audit', { text: 'x'.repeat(9000) }, { authorization: `Bearer ${key}` }), env)).status, 413);
});

test('x402 rail: valid payment verified + settled via facilitator; invalid payment re-challenged', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    const valid = JSON.parse(init.body).paymentPayload.ok === true;
    return new Response(JSON.stringify(url.endsWith('/verify') ? { isValid: valid, invalidReason: valid ? undefined : 'bad_signature' } : { success: true }), { status: 200 });
  };
  try {
    const waits = [];
    const ctx = { waitUntil: (p) => waits.push(p) };
    const env = fullEnv();
    const pay = (ok) => btoa(JSON.stringify({ ok }));
    const good = await worker.fetch(POST('/api/audit', { text: GOOD }, { 'x-payment': pay(true) }), env, ctx);
    assert.equal(good.status, 200);
    await Promise.all(waits);
    assert.deepEqual(calls, ['https://fac.example/verify', 'https://fac.example/settle']);

    const bad = await worker.fetch(POST('/api/audit', { text: GOOD }, { 'x-payment': pay(false) }), env, ctx);
    assert.equal(bad.status, 402);
    assert.equal((await bad.json()).error, 'bad_signature');
    const garbage = await worker.fetch(POST('/api/audit', { text: GOOD }, { 'x-payment': '%%%' }), env, ctx);
    assert.equal(garbage.status, 402);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Stripe signature verification: valid, tampered, stale, missing', async () => {
  const body = '{"type":"x"}';
  const header = await stripeHeader(body, 'whsec_x');
  assert.equal(await verifyStripeSignature(body, header, 'whsec_x'), true);
  assert.equal(await verifyStripeSignature(`${body} `, header, 'whsec_x'), false);
  assert.equal(await verifyStripeSignature(body, header, 'other'), false);
  assert.equal(await verifyStripeSignature(body, await stripeHeader(body, 'whsec_x', 1000), 'whsec_x'), false);
  assert.equal(await verifyStripeSignature(body, null, 'whsec_x'), false);
  assert.equal(timingSafeEqualHex('ab', 'abc'), false);
});

test('Stripe rail end-to-end: checkout session -> signed webhook mints key -> one-time key retrieval -> audit works', async () => {
  const env = fullEnv();
  const realFetch = globalThis.fetch;
  let stripeReq;
  globalThis.fetch = async (url, init) => {
    stripeReq = { url, init };
    return new Response(JSON.stringify({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }), { status: 200 });
  };
  try {
    const co = await worker.fetch(POST('/api/checkout', {}), env);
    assert.equal(co.status, 200);
    assert.equal((await co.json()).url, 'https://checkout.stripe.com/c/pay/cs_test_1');
    assert.equal(stripeReq.url, 'https://api.stripe.com/v1/checkout/sessions');
    assert.equal(stripeReq.init.headers.authorization, 'Bearer sk_test_x');
    assert.equal(stripeReq.init.body.get('mode'), 'subscription');
    assert.equal(stripeReq.init.body.get('line_items[0][price]'), 'price_x');
  } finally {
    globalThis.fetch = realFetch;
  }

  const event = JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: 'cs_test_1' } } });
  assert.equal((await worker.fetch(POST('/api/stripe/webhook', event, { 'stripe-signature': 't=1,v1=00' }), env)).status, 400);
  const hook = await worker.fetch(POST('/api/stripe/webhook', event, { 'stripe-signature': await stripeHeader(event, 'whsec_x') }), env);
  assert.equal(hook.status, 200);

  const success = await worker.fetch(new Request('https://gate.example.workers.dev/success?session_id=cs_test_1'), env);
  const { apiKey } = await success.json();
  assert.match(apiKey, /^cgm_/);
  assert.equal((await worker.fetch(new Request('https://gate.example.workers.dev/success?session_id=cs_test_1'), env)).status, 404);
  assert.equal((await worker.fetch(POST('/api/audit', { text: GOOD }, { authorization: `Bearer ${apiKey}` }), env)).status, 200);
});

test('checkout/webhook are 503 when the Stripe rail is not configured', async () => {
  assert.equal((await worker.fetch(POST('/api/checkout', {}), { X402_PAY_TO: '0x1', X402_FACILITATOR_URL: 'https://f.example' })).status, 503);
  assert.equal((await worker.fetch(POST('/api/stripe/webhook', '{}'), {})).status, 503);
});
