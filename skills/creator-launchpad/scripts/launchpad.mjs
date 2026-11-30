// Generalised creator storefront maths: fee/net calculator, sale pricing, upsell/bundle plan,
// Buffer bulk-upload CSV. All catalog data comes from a user-supplied JSON file
// (see examples/catalog.example.json) - nothing personal is bundled.
import fs from 'node:fs';

export const DEFAULT_FEE_MODEL = Object.freeze({
  // Editable assumptions: direct-link sale = pct of gross + fixed per sale; marketplace discover = flat pct.
  directPct: 0.129,
  directFixed: 0.77,
  discoverPct: 0.3
});

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

export function computeNet(gross, { viaDiscover = false, feeModel = DEFAULT_FEE_MODEL } = {}) {
  if (!(gross > 0)) return 0;
  const net = viaDiscover ? gross * (1 - feeModel.discoverPct) : gross * (1 - feeModel.directPct) - feeModel.directFixed;
  return Math.max(0, round2(net));
}

export function computeSalePrice(price, pct) {
  if (!(pct >= 0 && pct <= 100)) throw new RangeError('discount pct must be 0..100');
  return round2((price * (100 - pct)) / 100);
}

export function unitsToTarget(targetNet, grossPerUnit, opts) {
  const net = computeNet(grossPerUnit, opts);
  return net > 0 ? Math.ceil(targetNet / net) : Infinity;
}

export function validateCatalog(catalog) {
  const errors = [];
  if (!catalog || typeof catalog !== 'object') return ['catalog must be an object'];
  if (!catalog.storeUrl || !/^https:\/\//.test(catalog.storeUrl)) errors.push('storeUrl must be an https URL');
  if (!Array.isArray(catalog.products) || catalog.products.length === 0) errors.push('products must be a non-empty array');
  const slugs = new Set();
  for (const [i, p] of (catalog.products ?? []).entries()) {
    if (!p.slug || !/^[a-z0-9-]+$/.test(p.slug)) errors.push(`products[${i}].slug must be kebab-case`);
    if (slugs.has(p.slug)) errors.push(`products[${i}].slug duplicated: ${p.slug}`);
    slugs.add(p.slug);
    if (!(p.price > 0)) errors.push(`products[${i}].price must be > 0`);
    if (!p.title) errors.push(`products[${i}].title missing`);
  }
  for (const [i, b] of (catalog.bundles ?? []).entries()) {
    for (const s of b.includes ?? []) if (!slugs.has(s)) errors.push(`bundles[${i}] includes unknown slug: ${s}`);
    if (!(b.price > 0)) errors.push(`bundles[${i}].price must be > 0`);
  }
  return errors;
}

export function loadCatalog(file) {
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errors = validateCatalog(catalog);
  if (errors.length) throw new Error(`Invalid catalog: ${errors.join('; ')}`);
  return catalog;
}

export function buildProductUrl(catalog, slug, { code } = {}) {
  const base = catalog.storeUrl.replace(/\/+$/, '');
  return `${base}/l/${slug}${code ? `/${code}` : ''}`;
}

/** For each bundle: regular sum, saving, net per sale and the best single-product upsell trigger. */
export function buildUpsellPlan(catalog, opts = {}) {
  const bySlug = new Map(catalog.products.map((p) => [p.slug, p]));
  return (catalog.bundles ?? []).map((b) => {
    const parts = (b.includes ?? []).map((s) => bySlug.get(s));
    const regularSum = round2(parts.reduce((s, p) => s + p.price, 0));
    const cheapest = parts.reduce((m, p) => (p.price < m.price ? p : m), parts[0]);
    return {
      bundle: b.slug,
      price: b.price,
      regularSum,
      savingPct: regularSum > 0 ? Math.round((1 - b.price / regularSum) * 1000) / 10 : 0,
      netPerSale: computeNet(b.price, opts),
      upsellTrigger: cheapest ? { fromSlug: cheapest.slug, extraPay: round2(b.price - cheapest.price) } : null,
      worthwhile: regularSum > b.price && b.price > Math.max(...parts.map((p) => p.price))
    };
  });
}

function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Buffer bulk-upload header: Text,Image URL,Tags,Posting Time */
export function buildBufferCsv(rows) {
  const lines = ['Text,Image URL,Tags,Posting Time'];
  for (const r of rows) {
    if (!r.text || !r.postingTime) throw new Error('every schedule row needs text and postingTime');
    lines.push([r.text, r.imageUrl ?? '', r.tags ?? '', r.postingTime].map(csvEscape).join(','));
  }
  return `${lines.join('\n')}\n`;
}
