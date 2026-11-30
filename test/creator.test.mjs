import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeCsvText, parseCsv, renderShopReport, toKpiCsv } from '../src/shop-analyze.mjs';
import { DEFAULT_FEE_MODEL, buildBufferCsv, buildProductUrl, buildUpsellPlan, computeNet, computeSalePrice, loadCatalog, unitsToTarget, validateCatalog } from '../src/launchpad.mjs';
import { HELP, runCli } from '../src/cli.mjs';
import { checkSkills } from '../scripts/sync-skills.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const example = (f) => path.join(root, 'examples', f);
const quiet = () => {};

test('CSV parser: quotes, escaped quotes, CRLF, BOM, embedded newlines', () => {
  const rows = parseCsv('\uFEFFa,b\r\n"x, y","say ""hi"""\r\n"multi\nline",z\r\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'say "hi"'], ['multi\nline', 'z']]);
});

test('shop analyzer: PII stripped, currencies never mixed, refund flag + fees applied, n<30 warning', () => {
  const res = analyzeCsvText(fs.readFileSync(example('sales-export.sample.csv'), 'utf8'));
  assert.equal(res.total_orders, 4);
  assert.equal(res.low_sample_warning, true);
  assert.deepEqual(res.stripped_pii_columns.sort(), ['buyer_name', 'email']);
  assert.deepEqual(Object.keys(res.currencies), ['EUR', 'USD']);
  // EUR: 19-2.35 + 19-2.35 + (9 refunded - 9 - 1.54) = 16.65 + 16.65 - 1.54
  assert.equal(res.currencies.EUR.net_total, 31.76);
  assert.equal(res.currencies.USD.net_total, 25.5);
  assert.equal(res.currencies.EUR.products[0].product, 'Mix Recipes');
  const md = renderShopReport(res);
  assert.match(md, /Small sample/);
  assert.match(md, /never added together/);
  assert.doesNotMatch(md + toKpiCsv(res), /example\.com|Alice|Bob|Carol|Dave/);
  assert.match(toKpiCsv(res), /^currency,product,units,net,avg_price,share_pct\nEUR,"Mix Recipes",2,33.3,16.65,/);
});

test('shop analyzer: Stripe/Etsy aliases, European number formats, missing deductions not invented, no sample warning at n>=30', () => {
  const stripe = 'Created (UTC),Amount,Currency,Fee,Description,Customer Email,Billing Name\n2026-11-02 10:00,"1.234,50",eur,"37,00",Course,x@example.com,Zed\n';
  const a = analyzeCsvText(stripe);
  assert.equal(a.currencies.EUR.net_total, 1197.5);
  assert.equal(a.has_fee_col, true);
  assert.equal(a.has_refund_col, false);
  assert.deepEqual(a.stripped_pii_columns.sort(), ['Billing Name', 'Customer Email']);
  assert.match(renderShopReport(a), /Deductions not in export \(not subtracted\):\*\* refunds, discounts/);

  const rows = ['Item Name,Price,Quantity,Currency,Sale Date,Discount Amount'];
  for (let i = 0; i < 30; i += 1) rows.push(`Print,10,2,USD,2026-${i % 2 ? '10' : '11'}-05,1`);
  const b = analyzeCsvText(rows.join('\n'));
  assert.equal(b.low_sample_warning, false);
  assert.equal(b.currencies.USD.products[0].units, 60);
  assert.deepEqual(Object.keys(b.currencies.USD.months), ['2026-10', '2026-11']);

  assert.equal(analyzeCsvText('product,price\nA,5\n').currencies.UNSPECIFIED.orders, 1);
  assert.equal(analyzeCsvText('product,price\nA,5\n', { defaultCurrency: 'chf' }).currencies.CHF.orders, 1);
  assert.throws(() => analyzeCsvText('a,b\n1,2\n'), /Required columns/);
  assert.throws(() => analyzeCsvText('product,price\n'), /empty/);
});

test('launchpad fee maths: net per sale, discover flat fee, sales-to-target, sale price', () => {
  assert.equal(computeNet(119), 102.88);
  assert.equal(computeNet(42), 35.81);
  assert.equal(computeNet(100, { viaDiscover: true }), 70);
  assert.equal(computeNet(0), 0);
  assert.equal(computeNet(0.5), 0);
  assert.equal(computeNet(100, { feeModel: { ...DEFAULT_FEE_MODEL, directPct: 0.1, directFixed: 0 } }), 90);
  assert.equal(unitsToTarget(5999, 119), 59);
  assert.equal(unitsToTarget(100, 0.1), Infinity);
  assert.equal(computeSalePrice(19, 70), 5.7);
  assert.throws(() => computeSalePrice(19, 120), RangeError);
});

test('catalog: validation, product URLs, upsell plan, Buffer CSV', () => {
  const catalog = loadCatalog(example('catalog.example.json'));
  assert.deepEqual(validateCatalog(catalog), []);
  assert.equal(buildProductUrl(catalog, 'mix-recipes', { code: 'LAUNCH70' }), 'https://example-creator.gumroad.com/l/mix-recipes/LAUNCH70');
  const [plan] = buildUpsellPlan(catalog);
  assert.equal(plan.regularSum, 47);
  assert.equal(plan.savingPct, 38.3);
  assert.equal(plan.upsellTrigger.fromSlug, 'release-checklist');
  assert.equal(plan.upsellTrigger.extraPay, 20);
  assert.equal(plan.worthwhile, true);

  const bad = validateCatalog({ storeUrl: 'http://x', products: [{ slug: 'A B', price: 0 }, { slug: 'a', price: 1, title: 't' }, { slug: 'a', price: 1, title: 't' }], bundles: [{ includes: ['zzz'], price: 1 }] });
  assert.ok(bad.length >= 6, bad.join('|'));

  const csv = buildBufferCsv([{ postingTime: '2026-12-01 17:30', text: 'Hello, "world"' }]);
  assert.equal(csv, 'Text,Image URL,Tags,Posting Time\n"Hello, ""world""",,,2026-12-01 17:30\n');
  assert.throws(() => buildBufferCsv([{ text: 'no time' }]), /postingTime/);
});

test('CLI: help, audit exit code, intent, fees, plan, report, dry-run post/thread, errors', async () => {
  const lines = [];
  const log = (s) => lines.push(s);
  assert.equal(await runCli(['--help'], { log }), null);
  assert.equal(lines[0], HELP);
  lines.length = 0;

  const intent = await runCli(['intent', '--text', '- starts with a dash?', '--reply-to', '55'], { log });
  assert.match(intent.intentUrl, /in_reply_to=55&text=-%20starts%20with%20a%20dash%3F/);

  const fees = await runCli(['fees', '--gross', '19', '--target-net', '1000', '--discover'], { log });
  assert.equal(fees.net, 13.3);
  assert.equal(fees.salesForTarget, 76);

  const plan = await runCli(['plan', '--catalog', example('catalog.example.json')], { log });
  assert.equal(plan[0].bundle, 'producer-bundle');

  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'cgm-'));
  try {
    const analyses = await runCli(['report', example('sales-export.sample.csv'), '--out-dir', out], { log });
    assert.equal(analyses[0].total_orders, 4);
    assert.match(fs.readFileSync(path.join(out, 'shop-report.md'), 'utf8'), /Currency: EUR/);
    assert.ok(fs.existsSync(path.join(out, 'kpis.csv')));
    const csvFile = path.join(out, 'schedule.csv');
    await runCli(['buffer', '--catalog', example('catalog.example.json'), '--out', csvFile], { log });
    assert.match(fs.readFileSync(csvFile, 'utf8'), /^Text,Image URL,Tags,Posting Time\n/);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }

  const post = await runCli(['post', '--text', 'Dry run by default?'], { log });
  assert.equal(post.published, false);
  const thread = await runCli(['thread', '--post', 'One?', '--post', '-- Two?'], { log });
  assert.equal(thread.results[1].text, '-- Two?');

  await assert.rejects(() => runCli(['bogus'], { log }), /Unknown command/);
  await assert.rejects(() => runCli(['fees'], { log }), /--gross/);
  await assert.rejects(() => runCli(['post'], { log }), /--text/);
  process.exitCode = 0;
});

test('bin: --help exits 0, audit exits 1 on failed hard gate, 0 on pass', () => {
  const bin = path.join(root, 'bin', 'creator-growth-mcp.mjs');
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /creator-growth-mcp/);
  const fail = spawnSync(process.execPath, [bin, 'audit', '--text', '@alice leading mention?'], { encoding: 'utf8' });
  assert.equal(fail.status, 1);
  const pass = spawnSync(process.execPath, [bin, 'audit', '--text', 'Postgres 18 planner patch cut latency 42% on 10M rows.\n\nWant the repo?'], { encoding: 'utf8' });
  assert.equal(pass.status, 0);
});

test('skills: valid frontmatter, invariant blocks, scripts in sync with src/ and runnable standalone', () => {
  assert.deepEqual(checkSkills(), []);
  for (const name of ['x-heavy-ranker', 'shop-csv-analyst', 'creator-launchpad']) {
    const md = fs.readFileSync(path.join(root, 'skills', name, 'SKILL.md'), 'utf8');
    const fm = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fm, `${name}: frontmatter`);
    assert.match(fm[1], new RegExp(`^name: ${name}$`, 'm'));
    assert.match(fm[1], /^description: .{40,}/m);
    assert.match(md, /<!-- INVARIANT START -->[\s\S]+<!-- INVARIANT END -->/);
    assert.ok(md.split('\n').length < 200);
  }
  const audit = path.join(root, 'skills', 'x-heavy-ranker', 'scripts', 'audit.mjs');
  const res = JSON.parse(execFileSync(process.execPath, [audit, '--text', 'Postgres 18 planner patch cut latency 42% on 10M rows.\n\nWant the repo?'], { encoding: 'utf8' }));
  assert.ok(res.score >= 90);
  const analyze = path.join(root, 'skills', 'shop-csv-analyst', 'scripts', 'analyze-sales.mjs');
  const md = execFileSync(process.execPath, [analyze, example('sales-export.sample.csv')], { encoding: 'utf8' });
  assert.match(md, /## Currency: USD/);
  assert.equal(spawnSync(process.execPath, [analyze], { encoding: 'utf8' }).status, 2);
  const plan = path.join(root, 'skills', 'creator-launchpad', 'scripts', 'plan.mjs');
  const fees = JSON.parse(execFileSync(process.execPath, [plan, 'fees', '--gross', '42'], { encoding: 'utf8' }));
  assert.equal(fees.net, 35.81);
});
