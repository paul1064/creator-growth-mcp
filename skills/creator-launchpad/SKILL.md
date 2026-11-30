---
name: creator-launchpad
description: Storefront maths for indie creators and producers - net payout per sale after marketplace fees, number of sales needed for a revenue goal, bundle/upsell plan with savings and best upsell trigger, and a Buffer bulk-upload CSV built from a user-owned catalog JSON. Use when the user asks about pricing, bundles, fee impact, sales targets or scheduling launch posts.
argument-hint: "fees --gross 19 [--target-net 1000] | plan --catalog catalog.json | buffer --catalog catalog.json"
---

# Creator launchpad

All catalog data comes from the user's own JSON file (`examples/catalog.example.json` shows the schema). Nothing personal ships with this skill.

```bash
node scripts/plan.mjs fees --gross 19 --target-net 1000
node scripts/plan.mjs plan --catalog catalog.json
node scripts/plan.mjs buffer --catalog catalog.json --out schedule.csv
```

<!-- INVARIANT START -->
## Invariants

1. Fee figures use the documented `DEFAULT_FEE_MODEL` (direct link: 12.9 % + 0.77 per sale; discover: flat 30 %); state these as assumptions and let the user override them - platforms change fees.
2. Never invent catalog entries, prices, ISRC/UPC codes or sales figures; missing data stays missing.
3. Catalog validation errors stop the run - do not "repair" a catalog silently.
4. Payout planning is not tax or legal advice; remind the user to check payout-account and earnings-threshold rules in their country before scaling.
<!-- INVARIANT END -->
