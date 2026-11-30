// Cloudflare Worker: pay-per-use X post audit with a dual-rail gate.
//   Rail 1 (humans):  Stripe Checkout subscription -> API key (Authorization: Bearer cgm_...)
//   Rail 2 (agents):  HTTP 402 + x402 payment requirements (USDC) verified via a facilitator
// Fail-closed: if a rail is not configured it is simply not offered; with no rail at all -> 503.
import { scoreXPost } from '../../src/seo-scorer.mjs';

const MAX_BODY_BYTES = 8 * 1024;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

export const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(text) {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

export function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

export async function verifyStripeSignature(rawBody, header, secret, { toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=', 2)));
  const t = Number(parts.t);
  if (!parts.v1 || !Number.isFinite(t) || Math.abs(nowSec - t) > toleranceSec) return false;
  return timingSafeEqualHex(await hmacSha256Hex(secret, `${t}.${rawBody}`), parts.v1);
}

export function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return `cgm_${hex(bytes)}`;
}

async function readBoundedJson(request) {
  const text = await request.text();
  if (enc.encode(text).length > MAX_BODY_BYTES) throw Object.assign(new Error('Payload too large'), { status: 413 });
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

export function railsConfigured(env) {
  return {
    stripe: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_PRICE_ID && env.STRIPE_WEBHOOK_SECRET && env.KEYS),
    x402: Boolean(env.X402_PAY_TO && env.X402_FACILITATOR_URL)
  };
}

export async function isValidApiKey(env, presented) {
  if (!presented || !/^cgm_[0-9a-f]{48}$/.test(presented)) return false;
  const digest = await sha256Hex(presented);
  const static_ = (env.PRO_KEY_HASHES || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (static_.some((h) => timingSafeEqualHex(h, digest))) return true;
  return Boolean(env.KEYS && (await env.KEYS.get(`key:${digest}`)));
}

export function paymentRequirements(env, resource) {
  return {
    asset: env.X402_ASSET || '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    description: 'One Heavy-Ranker X post audit (0-100 score + fixes)',
    extra: { name: 'USDC', version: '2' },
    maxAmountRequired: env.X402_PRICE_ATOMIC || '10000', // 0.01 USDC (6 decimals)
    maxTimeoutSeconds: 60,
    mimeType: 'application/json',
    network: env.X402_NETWORK || 'base',
    payTo: env.X402_PAY_TO,
    resource,
    scheme: 'exact'
  };
}

async function facilitator(env, path, paymentHeader, requirements) {
  let payload;
  try {
    payload = JSON.parse(atob(paymentHeader));
  } catch {
    return { isValid: false, invalidReason: 'malformed_payment_header' };
  }
  const res = await fetch(`${env.X402_FACILITATOR_URL.replace(/\/+$/, '')}${path}`, {
    body: JSON.stringify({ paymentPayload: payload, paymentRequirements: requirements, x402Version: 1 }),
    headers: { 'content-type': 'application/json' },
    method: 'POST'
  });
  if (!res.ok) return { isValid: false, invalidReason: `facilitator_http_${res.status}` };
  return res.json();
}

function paymentRequired(env, url, reason) {
  const rails = railsConfigured(env);
  const body = { error: reason, x402Version: 1 };
  if (rails.x402) body.accepts = [paymentRequirements(env, url)];
  if (rails.stripe) body.checkout = { method: 'POST', url: `${new URL(url).origin}/api/checkout` };
  return json(body, 402, rails.x402 ? { 'x-payment-required': 'x402' } : {});
}

async function handleAudit(request, env, ctx) {
  const rails = railsConfigured(env);
  if (!rails.stripe && !rails.x402 && !env.PRO_KEY_HASHES) return json({ error: 'No payment rail configured' }, 503);

  const bearer = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '') || request.headers.get('x-api-key');
  let authorised = await isValidApiKey(env, bearer);
  let settle = null;

  if (!authorised && rails.x402 && request.headers.get('x-payment')) {
    const requirements = paymentRequirements(env, request.url);
    const verdict = await facilitator(env, '/verify', request.headers.get('x-payment'), requirements);
    if (verdict.isValid) {
      authorised = true;
      settle = () => facilitator(env, '/settle', request.headers.get('x-payment'), requirements);
    } else {
      return paymentRequired(env, request.url, verdict.invalidReason || 'payment_invalid');
    }
  }
  if (!authorised) return paymentRequired(env, request.url, 'payment_required');

  const body = await readBoundedJson(request);
  if (typeof body.text !== 'string' || !body.text.trim()) return json({ error: 'text must be a non-empty string' }, 400);
  const result = scoreXPost(body.text, { keywords: Array.isArray(body.keywords) ? body.keywords.map(String) : undefined, mode: body.mode || 'standalone' });
  if (settle) ctx?.waitUntil?.(settle().catch(() => {}));
  return json(result);
}

async function handleCheckout(request, env) {
  if (!railsConfigured(env).stripe) return json({ error: 'Stripe rail not configured' }, 503);
  const origin = new URL(request.url).origin;
  const form = new URLSearchParams({
    cancel_url: env.CHECKOUT_CANCEL_URL || `${origin}/`,
    mode: 'subscription',
    'line_items[0][price]': env.STRIPE_PRICE_ID,
    'line_items[0][quantity]': '1',
    success_url: `${env.CHECKOUT_SUCCESS_URL || `${origin}/success`}?session_id={CHECKOUT_SESSION_ID}`
  });
  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    body: form,
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
    method: 'POST'
  });
  const data = await res.json();
  if (!res.ok) return json({ error: 'Stripe error', detail: data?.error?.message }, 502);
  return json({ id: data.id, url: data.url });
}

async function handleStripeWebhook(request, env) {
  if (!railsConfigured(env).stripe) return json({ error: 'Stripe rail not configured' }, 503);
  const raw = await request.text();
  if (!(await verifyStripeSignature(raw, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET))) {
    return json({ error: 'Invalid signature' }, 400);
  }
  const event = JSON.parse(raw);
  if (event.type === 'checkout.session.completed') {
    const key = randomKey();
    await env.KEYS.put(`key:${await sha256Hex(key)}`, event.data.object.id);
    await env.KEYS.put(`session:${event.data.object.id}`, key, { expirationTtl: 86400 });
  }
  return json({ received: true });
}

async function handleSuccess(url, env) {
  const id = url.searchParams.get('session_id');
  if (!id || !env.KEYS) return json({ error: 'Missing session_id' }, 400);
  const key = await env.KEYS.get(`session:${id}`);
  if (!key) return json({ error: 'Key not ready or already retrieved. Retry in a few seconds.' }, 404);
  await env.KEYS.delete(`session:${id}`); // shown exactly once
  return json({ apiKey: key, note: 'Store this key now; it is shown once.' });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/health' && request.method === 'GET') return json({ ok: true, rails: railsConfigured(env) });
      if (url.pathname === '/api/audit' && request.method === 'POST') return await handleAudit(request, env, ctx);
      if (url.pathname === '/api/checkout' && request.method === 'POST') return await handleCheckout(request, env);
      if (url.pathname === '/api/stripe/webhook' && request.method === 'POST') return await handleStripeWebhook(request, env);
      if (url.pathname === '/success' && request.method === 'GET') return await handleSuccess(url, env);
      return json({ error: 'Not found' }, 404);
    } catch (err) {
      return json({ error: err.status ? err.message : 'Internal error' }, err.status || 500);
    }
  }
};
