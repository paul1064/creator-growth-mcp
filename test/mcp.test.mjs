import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APP_MIME, APP_URI, CREATOR_TOOLS, TOOLS, X_TOOLS, handleJsonRpcMessage } from '../src/mcp-server.mjs';

const server = fileURLToPath(new URL('../bin/creator-growth-mcp-server.mjs', import.meta.url));
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });

test('tool surface: 6 X tools + 2 creator tools, deterministically sorted, UI tools point at the app', () => {
  assert.equal(X_TOOLS.length, 6);
  assert.equal(CREATOR_TOOLS.length, 2);
  assert.equal(TOOLS.length, 8);
  const names = TOOLS.map((t) => t.name);
  assert.deepEqual(names, [...names].sort());
  assert.deepEqual(X_TOOLS.map((t) => t.name), ['x_campaign_bundle', 'x_intent_url', 'x_post', 'x_seo_audit', 'x_thread', 'x_whoami']);
  for (const name of ['x_seo_audit', 'x_campaign_bundle', 'shop_revenue_report', 'x_intent_url']) {
    assert.equal(TOOLS.find((t) => t.name === name)._meta.ui.resourceUri, APP_URI);
  }
  // publishing tools are never UI-only and default to dry-run in their description
  for (const name of ['x_post', 'x_thread']) assert.match(TOOLS.find((t) => t.name === name).inputSchema.properties.dry_run.description, /Defaults to true/);
});

test('initialize negotiates protocol, advertises tools + resources; unknown method errors', async () => {
  const init = await handleJsonRpcMessage(rpc(1, 'initialize', { protocolVersion: '2025-06-18' }));
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(Object.keys(init.result.capabilities).sort(), ['resources', 'tools']);
  assert.equal((await handleJsonRpcMessage(rpc(2, 'initialize', { protocolVersion: '1999' }))).result.protocolVersion, '2024-11-05');
  assert.equal((await handleJsonRpcMessage(rpc(3, 'nope', {}))).error.code, -32601);
  assert.equal(await handleJsonRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await handleJsonRpcMessage({ id: 1 })).error.code, -32600);
});

test('MCP App resource: ui:// URI, mcp-app MIME, self-contained HTML (no external loads)', async () => {
  const list = await handleJsonRpcMessage(rpc(1, 'resources/list'));
  assert.equal(list.result.resources[0].uri, APP_URI);
  assert.equal(list.result.resources[0].mimeType, APP_MIME);
  const read = await handleJsonRpcMessage(rpc(2, 'resources/read', { uri: APP_URI }));
  const html = read.result.contents[0].text;
  assert.equal(read.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(html.length > 1000 && html.length < 10 * 1024 * 1024);
  assert.match(html, /ui\/initialize/);
  assert.match(html, /ui\/notifications\/tool-result/);
  assert.match(html, /Heavy-Ranker score/);
  assert.match(html, /Currencies are never added together/);
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=|@import|https?:\/\/[^'")\s]+\.(js|css)/i);
  assert.equal(html, fs.readFileSync(new URL('../app/creator-app.html', import.meta.url), 'utf8'));
  assert.equal((await handleJsonRpcMessage(rpc(3, 'resources/read', { uri: 'ui://other' }))).error.code, -32002);
});

test('tools/call returns text + structuredContent the app can render', async () => {
  const audit = await handleJsonRpcMessage(rpc(1, 'tools/call', { name: 'x_seo_audit', arguments: { text: 'Plain post about Postgres 18 and 10M rows.\n\nThoughts?' } }));
  assert.equal(audit.result.isError, false);
  assert.equal(audit.result.structuredContent.kind, 'ranker');
  assert.equal(typeof audit.result.structuredContent.score, 'number');
  assert.equal(JSON.parse(audit.result.content[0].text).kind, 'ranker');

  const bundle = await handleJsonRpcMessage(rpc(2, 'tools/call', { name: 'x_campaign_bundle', arguments: { thread: true, posts: [{ text: 'Hook line about Cloudflare Workers in 2026:\n\nWhat would you build?' }, { text: 'Details: https://example.com/guide\nThanks?' }] } }));
  const sc = bundle.result.structuredContent;
  assert.equal(sc.kind, 'campaign');
  assert.equal(sc.posts[0].seo.mode, 'thread_hook');
  assert.equal(sc.posts[1].seo.mode, 'thread_body');
  assert.match(sc.posts[0].intentUrl, /intent\/post/);
  assert.equal(sc.posts[1].intentUrl, null);
  assert.match(sc.posts[1].replyIntentUrlTemplate, /__POST_1_ID__/);

  const intent = await handleJsonRpcMessage(rpc(3, 'tools/call', { name: 'x_intent_url', arguments: { text: 'Reply text?', in_reply_to: '123' } }));
  assert.match(intent.result.structuredContent.intentUrl, /in_reply_to=123/);
});

test('x_post / x_thread default to dry-run; errors surface as isError, not crashes', async () => {
  const post = await handleJsonRpcMessage(rpc(1, 'tools/call', { name: 'x_post', arguments: { text: 'Dry run only?' } }));
  assert.equal(post.result.structuredContent.published, false);
  const thread = await handleJsonRpcMessage(rpc(2, 'tools/call', { name: 'x_thread', arguments: { posts: ['One?', 'Two?'] } }));
  assert.equal(thread.result.structuredContent.mode, 'dry_run');
  const bad = await handleJsonRpcMessage(rpc(3, 'tools/call', { name: 'x_seo_audit', arguments: {} }));
  assert.equal(bad.result.isError, true);
  assert.equal((await handleJsonRpcMessage(rpc(4, 'tools/call', { name: 'does_not_exist' }))).error.code, -32601);
});

test('creator tools: revenue report (PII stripped, currencies separate) and fee calculator', async () => {
  const csv = 'product,price,currency,email,buyer_name\nA,10.00,EUR,a@example.com,Ann\nB,20.00,USD,b@example.com,Bob\n';
  const res = await handleJsonRpcMessage(rpc(1, 'tools/call', { name: 'shop_revenue_report', arguments: { csv } }));
  const sc = res.result.structuredContent;
  assert.equal(sc.kind, 'revenue');
  assert.deepEqual(Object.keys(sc.currencies), ['EUR', 'USD']);
  assert.doesNotMatch(JSON.stringify(res.result), /example\.com|Ann|Bob/);

  const fee = await handleJsonRpcMessage(rpc(2, 'tools/call', { name: 'launchpad_fee_calc', arguments: { gross: 119, target_net: 5999 } }));
  assert.equal(fee.result.structuredContent.net, 102.88);
  assert.equal(fee.result.structuredContent.salesForTarget, 59);
});

test('stdio transport: ordered batch of requests over a real child process', async () => {
  const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'pipe'] });
  const responses = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const l of lines) if (l.trim()) responses.push(JSON.parse(l));
  });
  child.stdin.write(
    [
      rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} }),
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      rpc(2, 'tools/list', {}),
      rpc(3, 'tools/call', { name: 'x_post', arguments: { text: 'Quote test?', quote_tweet_id: '12345' } }),
      rpc(4, 'resources/read', { uri: APP_URI })
    ].map((r) => JSON.stringify(r)).join('\n') + '\nnot json\n'
  );
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  assert.deepEqual(responses.map((r) => r.id), [1, 2, 3, 4, null]);
  assert.equal(responses[1].result.tools.length, 8);
  assert.equal(JSON.parse(responses[2].result.content[0].text).payload.quote_tweet_id, '12345');
  assert.equal(responses[3].result.contents[0].mimeType, APP_MIME);
  assert.equal(responses[4].error.code, -32700);
});
