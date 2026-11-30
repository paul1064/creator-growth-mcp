import crypto from 'node:crypto';

/**
 * RFC 5849 OAuth 1.0a HMAC-SHA1 request signer for X API v2 (POST /2/tweets)
 * using zero external dependencies.
 */

export function encodeRFC3986(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function redactSecret(secret) {
  if (!secret || typeof secret !== 'string') return '<missing>';
  if (secret.length <= 8) return '****';
  return `${secret.slice(0, 3)}...${secret.slice(-3)}`;
}

export function buildOAuth1Signature({
  method,
  url,
  oauthParams,
  queryParams = {},
  consumerSecret,
  tokenSecret = ''
}) {
  const parsedUrl = new URL(url);
  const baseUrl = `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname}`;

  const collected = [];
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    collected.push([encodeRFC3986(k), encodeRFC3986(v)]);
  }
  for (const [k, v] of Object.entries(queryParams)) {
    if (v !== undefined && v !== null) {
      collected.push([encodeRFC3986(k), encodeRFC3986(v)]);
    }
  }
  for (const [k, v] of Object.entries(oauthParams)) {
    if (k !== 'oauth_signature' && v !== undefined && v !== null) {
      collected.push([encodeRFC3986(k), encodeRFC3986(v)]);
    }
  }

  collected.sort((a, b) => {
    if (a[0] === b[0]) return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
    return a[0] < b[0] ? -1 : 1;
  });

  const normalizedParamString = collected.map(([k, v]) => `${k}=${v}`).join('&');
  const signatureBaseString = [
    method.toUpperCase(),
    encodeRFC3986(baseUrl),
    encodeRFC3986(normalizedParamString)
  ].join('&');

  const signingKey = `${encodeRFC3986(consumerSecret)}&${encodeRFC3986(tokenSecret)}`;
  const signature = crypto
    .createHmac('sha1', signingKey)
    .update(signatureBaseString, 'utf8')
    .digest('base64');

  return { signature, signatureBaseString };
}

export function buildOAuth1Header({
  method,
  url,
  queryParams = {},
  consumerKey,
  consumerSecret,
  token,
  tokenSecret,
  timestamp = String(Math.floor(Date.now() / 1000)),
  nonce = crypto.randomBytes(16).toString('hex')
}) {
  if (!consumerKey || !consumerSecret || !token || !tokenSecret) {
    throw new Error(
      'Missing X OAuth 1.0a credentials. Required env vars: X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET.'
    );
  }

  const oauthParams = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp),
    oauth_token: token,
    oauth_version: '1.0'
  };

  const { signature } = buildOAuth1Signature({
    method,
    url,
    oauthParams,
    queryParams,
    consumerSecret,
    tokenSecret
  });

  const fullParams = {
    ...oauthParams,
    oauth_signature: signature
  };

  const headerFields = Object.keys(fullParams)
    .sort()
    .map((k) => `${encodeRFC3986(k)}="${encodeRFC3986(fullParams[k])}"`)
    .join(', ');

  return `OAuth ${headerFields}`;
}
