import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const j = (...p) => p.join('');

// Patterns are assembled from fragments so this file never matches itself.
const FORBIDDEN = [
  [j('C:', '\\\\Users'), 'local Windows user path'],
  [j('/Users', '/paul'), 'local user path'],
  [j('paul', 'f\\b'), 'local account name'],
  [j('feicht', 'inger'), 'real surname'],
  [j('uverion', 'tra'), 'personal filter term'],
  [j('commit', '.?24'), 'personal project term'],
  [j('\\.edge', '-token'), 'secret file name'],
  [j('\\.sc', '-session'), 'secret file name'],
  [j('mint', 'paul93'), 'personal e-mail'],
  [j('ableton', 'tekno@'), 'personal e-mail'],
  [j('NOBIS23', 'LAUNCH'), 'personal discount code'],
  [j('elon', 'musk'), 'personal campaign'],
  [j('AT\\d{2}\\s?\\d{4}\\s?\\d{4}'), 'IBAN-like number']
].map(([src, why]) => [new RegExp(src, 'i'), why]);

const SKIP_DIRS = new Set(['.git', 'node_modules', '.wrangler']);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

test('VETO-B hygiene: no personal paths, names, codes or secrets anywhere in the tree', () => {
  const hits = [];
  for (const file of walk(root)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [re, why] of FORBIDDEN) if (re.test(text)) hits.push(`${path.relative(root, file)}: ${why}`);
  }
  assert.deepEqual(hits, []);
});

test('no secret-bearing files are committed; .gitignore protects them', () => {
  const names = walk(root).map((f) => path.relative(root, f).replace(/\\/g, '/'));
  assert.ok(!names.some((n) => /(^|\/)\.dev\.vars$|(^|\/)\.env(\..*)?$/.test(n) && !n.endsWith('.example')));
  const ignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  for (const needle of ['.dev.vars', '.env', '*.local.json', 'node_modules/']) assert.ok(ignore.includes(needle), needle);
  assert.ok(names.includes('worker/.dev.vars.example'));
});

test('zero runtime dependencies and required distribution files exist', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.ok(pkg.engines.node);
  for (const f of ['README.md', 'LICENSE', '.github/workflows/ci.yml', 'worker/wrangler.jsonc', 'app/creator-app.html']) {
    assert.ok(fs.existsSync(path.join(root, f)), f);
  }
  for (const bin of Object.values(pkg.bin)) assert.ok(fs.existsSync(path.join(root, bin)), bin);
});

test('README wires the store upgrade links and documents install paths', () => {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /https:\/\/nobis23\.gumroad\.com/);
  assert.match(readme, /https:\/\/paul1064\.github\.io\/creator-growth-mcp\//);
  assert.match(readme, /npx skills add paul1064\/creator-growth-mcp/);
  assert.match(readme, /x402/);
  assert.match(readme, /dry-run/i);
});

test('GitHub Pages SEO interactive tool (docs/) is complete, valid, and self-contained', () => {
  for (const f of ['docs/.nojekyll', 'docs/robots.txt', 'docs/sitemap.xml', 'docs/index.html']) {
    assert.ok(fs.existsSync(path.join(root, f)), f);
  }
  const robots = fs.readFileSync(path.join(root, 'docs/robots.txt'), 'utf8');
  assert.match(robots, /Sitemap:\s*https:\/\/paul1064\.github\.io\/creator-growth-mcp\/sitemap\.xml/);

  const sitemap = fs.readFileSync(path.join(root, 'docs/sitemap.xml'), 'utf8');
  assert.match(sitemap, /<loc>https:\/\/paul1064\.github\.io\/creator-growth-mcp\/<\/loc>/);

  const html = fs.readFileSync(path.join(root, 'docs/index.html'), 'utf8');
  assert.match(html, /<title>Free X Thread Algorithm Score Calculator &amp; Creator Fee Analyzer \| creator-growth-mcp<\/title>/);
  assert.match(html, /<meta name="description" content="[^"]{50,}"/);
  assert.match(html, /<link rel="canonical" href="https:\/\/paul1064\.github\.io\/creator-growth-mcp\/">/);
  assert.match(html, /property="og:title"/);
  assert.match(html, /https:\/\/github\.com\/paul1064\/creator-growth-mcp/);
  assert.match(html, /npx skills add paul1064\/creator-growth-mcp/);
  assert.match(html, /https:\/\/nobis23\.gumroad\.com/);

  const ldMatch = html.match(/<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/);
  assert.ok(ldMatch, 'Schema.org JSON-LD present');
  const ld = JSON.parse(ldMatch[1]);
  assert.equal(ld['@type'], 'WebApplication');
  assert.equal(ld.url, 'https://paul1064.github.io/creator-growth-mcp/');

  for (const m of html.matchAll(/<script(?![^>]*type="application\/ld\+json")[^>]*>([\s\S]*?)<\/script>/g)) {
    new vm.Script(m[1]);
  }
});
