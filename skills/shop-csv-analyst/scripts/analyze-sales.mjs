#!/usr/bin/env node
// Zero-dependency sales-export analyzer (Gumroad / Stripe / Etsy / generic CSV).
// Guarantees: PII columns are dropped on ingest, currencies are never mixed,
// deductions are only applied when the export contains the column, n<30 is flagged.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PII_COLUMNS =
  /^(e-?mail.*|buyer.*|customer.*|full[ _]?name|first[ _]?name|last[ _]?name|name|ship.*|billing.*|address.*|street|city|zip.*|postal.*|country|phone.*|ip[ _]?address|card.*)$/i;

const COLUMN_ALIASES = {
  product: /^(product(\s+name)?|item(\s+name)?|title|description|listing)$/i,
  gross: /^(price|gross|amount|subtotal|total|revenue|sale\s+price)$/i,
  currency: /^(currency|currency\s+code)$/i,
  quantity: /^(quantity|qty|units)$/i,
  date: /^(date|sale\s+date|purchase\s+date|created(\s*\(utc\))?|created[ _]at|order\s+date)$/i,
  refund: /^(refund(ed)?(\s+amount)?|amount\s+refunded|refunded\??)$/i,
  fee: /^(fee|fees|gumroad\s+fee|processing\s+fee|stripe\s+fee|transaction\s+fee)$/i,
  discount: /^(discount(\s+amount)?|coupon\s+amount)$/i
};

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cur = '';
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cur.trim());
      cur = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(cur.trim());
      cur = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else {
      cur += ch;
    }
  }
  row.push(cur.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function toNumber(value) {
  if (value === undefined || value === null) return 0;
  const s = String(value).trim();
  if (!s) return 0;
  const negative = /^\(.*\)$/.test(s) || s.startsWith('-');
  let cleaned = s.replace(/[^0-9.,]/g, '');
  if (cleaned.includes(',') && cleaned.includes('.')) {
    cleaned =
      cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')
        ? cleaned.replace(/\./g, '').replace(',', '.')
        : cleaned.replace(/,/g, '');
  } else if (cleaned.includes(',')) {
    cleaned = /,\d{1,2}$/.test(cleaned) ? cleaned.replace(',', '.') : cleaned.replace(/,/g, '');
  }
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return 0;
  return negative ? -Math.abs(n) : n;
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

export function analyzeCsvText(csvText, { defaultCurrency = null } = {}) {
  const table = parseCsv(csvText);
  if (table.length < 2) throw new Error('CSV is empty or has only a header row');
  const headers = table[0];
  const find = (re) => headers.findIndex((h) => !PII_COLUMNS.test(h) && re.test(h));
  const idx = Object.fromEntries(Object.entries(COLUMN_ALIASES).map(([k, re]) => [k, find(re)]));
  if (idx.product < 0 || idx.gross < 0) {
    throw new Error('Required columns not recognised: need a product/item column and a price/amount column');
  }

  const buckets = new Map();
  let totalOrders = 0;
  let skippedUnknownCurrency = 0;
  for (const row of table.slice(1)) {
    if (row.length < headers.length) continue;
    const product = row[idx.product] || 'Unknown';
    const rawCurrency = idx.currency >= 0 ? row[idx.currency].toUpperCase() : '';
    const currency = rawCurrency || (defaultCurrency ? defaultCurrency.toUpperCase() : 'UNSPECIFIED');
    if (currency === 'UNSPECIFIED') skippedUnknownCurrency += 1;
    const qty = idx.quantity >= 0 ? Math.max(1, Math.trunc(toNumber(row[idx.quantity])) || 1) : 1;
    const gross = toNumber(row[idx.gross]);
    let refund = 0;
    if (idx.refund >= 0) {
      const raw = row[idx.refund].toLowerCase();
      refund = ['true', 'yes', '1'].includes(raw) ? gross : ['false', 'no', '0', ''].includes(raw) ? 0 : Math.abs(toNumber(raw));
    }
    const fee = idx.fee >= 0 ? Math.abs(toNumber(row[idx.fee])) : 0;
    const discount = idx.discount >= 0 ? Math.abs(toNumber(row[idx.discount])) : 0;
    const net = gross - refund - fee - discount;
    const month = idx.date >= 0 && /^\d{4}-\d{2}/.test(row[idx.date]) ? row[idx.date].slice(0, 7) : 'all';

    totalOrders += 1;
    if (!buckets.has(currency)) buckets.set(currency, { net: 0, gross: 0, orders: 0, products: new Map(), months: new Map() });
    const b = buckets.get(currency);
    b.net += net;
    b.gross += gross;
    b.orders += 1;
    const p = b.products.get(product) ?? { units: 0, net: 0 };
    p.units += qty;
    p.net += net;
    b.products.set(product, p);
    b.months.set(month, (b.months.get(month) ?? 0) + net);
  }

  const currencies = {};
  for (const [cur, b] of [...buckets.entries()].sort()) {
    currencies[cur] = {
      orders: b.orders,
      gross_total: round2(b.gross),
      net_total: round2(b.net),
      products: [...b.products.entries()]
        .map(([product, v]) => ({
          product,
          units: v.units,
          net: round2(v.net),
          avg_price: round2(v.net / v.units),
          share_pct: b.net > 0 ? Math.round((v.net / b.net) * 1000) / 10 : 0
        }))
        .sort((a, c) => c.net - a.net || a.product.localeCompare(c.product)),
      months: Object.fromEntries([...b.months.entries()].sort().map(([m, v]) => [m, round2(v)]))
    };
  }

  return {
    total_orders: totalOrders,
    low_sample_warning: totalOrders < 30,
    has_refund_col: idx.refund >= 0,
    has_fee_col: idx.fee >= 0,
    has_discount_col: idx.discount >= 0,
    unspecified_currency_rows: skippedUnknownCurrency,
    stripped_pii_columns: headers.filter((h) => PII_COLUMNS.test(h)),
    currencies
  };
}

export function renderShopReport(res) {
  const out = ['# Shop report', ''];
  if (res.low_sample_warning) {
    out.push(
      `> **Small sample:** only **n = ${res.total_orders}** orders (< 30). Patterns are hypotheses, not conclusions.`,
      ''
    );
  }
  const missing = [
    !res.has_refund_col && 'refunds',
    !res.has_fee_col && 'fees',
    !res.has_discount_col && 'discounts'
  ].filter(Boolean);
  if (missing.length) out.push(`- **Deductions not in export (not subtracted):** ${missing.join(', ')}.`);
  if (res.stripped_pii_columns.length) {
    out.push(`- **Buyer-data columns dropped on ingest (PII):** ${res.stripped_pii_columns.join(', ')}.`);
  }
  out.push('- **Currencies are reported separately and never added together.**', '');
  for (const [cur, d] of Object.entries(res.currencies)) {
    out.push(`## Currency: ${cur} (orders: ${d.orders}, net: ${d.net_total.toFixed(2)} ${cur})`, '');
    out.push('| Product | Units | Net | Avg price | Share |', '|---|---:|---:|---:|---:|');
    for (const p of d.products) {
      out.push(`| ${p.product.replace(/\|/g, '/')} | ${p.units} | ${p.net.toFixed(2)} ${cur} | ${p.avg_price.toFixed(2)} ${cur} | ${p.share_pct.toFixed(1)} % |`);
    }
    out.push('');
  }
  return `${out.join('\n')}\n`;
}

export function toKpiCsv(res) {
  const rows = ['currency,product,units,net,avg_price,share_pct'];
  for (const [cur, d] of Object.entries(res.currencies)) {
    for (const p of d.products) {
      rows.push(`${cur},"${p.product.replace(/"/g, '""')}",${p.units},${p.net},${p.avg_price},${p.share_pct}`);
    }
  }
  return `${rows.join('\n')}\n`;
}

function isMain() {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf('--out-dir');
  const outDir = outIdx >= 0 ? argv.splice(outIdx, 2)[1] : null;
  if (!argv.length || !fs.existsSync(argv[0])) {
    console.error('Usage: shop-analyze.mjs <export.csv> [--out-dir dir]');
    process.exit(2);
  }
  const res = analyzeCsvText(fs.readFileSync(argv[0], 'utf8'));
  const md = renderShopReport(res);
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'shop-report.md'), md);
    fs.writeFileSync(path.join(outDir, 'kpis.csv'), toKpiCsv(res));
    console.log(`Report written to ${outDir} (n=${res.total_orders}, currencies=${Object.keys(res.currencies).join(',')})`);
  } else {
    process.stdout.write(md);
  }
}
