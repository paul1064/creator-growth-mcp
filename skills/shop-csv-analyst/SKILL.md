---
name: shop-csv-analyst
description: Analyses sales exports (CSV from Gumroad, Stripe, Etsy or custom shops) deterministically with zero dependencies - drops buyer PII on ingest, never mixes currencies, subtracts refunds/fees/discounts only when the export has those columns, warns when n < 30, and writes shop-report.md plus kpis.csv. Use when the user asks to evaluate a sales CSV, build a revenue report or compute shop KPIs.
argument-hint: "<export.csv> [--out-dir ./report]"
---

# Shop CSV analyst

The owner reads the report in five minutes and acts on it: every number must come from executed code, currencies must never be mixed, and buyer data must never be printed.

```bash
node scripts/analyze-sales.mjs sales.csv --out-dir ./report
```

<!-- INVARIANT START -->
## Invariants

1. Every figure in the report comes from running `analyze-sales.mjs` on the real CSV rows - never estimated or mentally summed.
2. Currencies (`EUR`, `USD`, `GBP`, ...) are reported separately and never added without an explicit exchange rate supplied by the user.
3. Personal buyer data (names, e-mail addresses, addresses, phone numbers, IP addresses, card details) is discarded at ingest and never appears in any output.
4. With fewer than 30 orders the small-sample warning (`n < 30`) leads the report.
<!-- INVARIANT END -->

## Rules applied by the script

- Recognises product (`Product`, `Item Name`, `Title`), amount (`Price`, `Gross`, `Amount`, `Total`), `Currency`, `Quantity`, date (`Date`, `Sale Date`, `Created (UTC)`) and optional `Refund`, `Fee`, `Discount` columns.
- Rows without a currency column are bucketed as `UNSPECIFIED` instead of being guessed.
- Groups by currency, then product and month.

## Next steps

Derive three follow-ups. Each names the concrete figure from `kpis.csv` it rests on and the metric to re-check after 30 days.
