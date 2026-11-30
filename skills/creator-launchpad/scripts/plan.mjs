#!/usr/bin/env node
// Self-contained CLI for the creator-launchpad skill.
//   node plan.mjs fees --gross 19 [--target-net 1000] [--discover]
//   node plan.mjs plan --catalog catalog.json
//   node plan.mjs buffer --catalog catalog.json [--out schedule.csv]
import fs from 'node:fs';
import { DEFAULT_FEE_MODEL, buildBufferCsv, buildUpsellPlan, computeNet, loadCatalog, unitsToTarget } from './launchpad.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};

if (cmd === 'fees') {
  const gross = Number(flag('--gross'));
  if (!(gross > 0)) {
    console.error('Usage: plan.mjs fees --gross <number> [--target-net N] [--discover]');
    process.exit(2);
  }
  const opts = { viaDiscover: rest.includes('--discover') };
  const target = flag('--target-net');
  console.log(JSON.stringify({ feeModel: DEFAULT_FEE_MODEL, gross, net: computeNet(gross, opts), salesForTarget: target ? unitsToTarget(Number(target), gross, opts) : null }, null, 2));
} else if (cmd === 'plan' || cmd === 'buffer') {
  const file = flag('--catalog');
  if (!file) {
    console.error(`Usage: plan.mjs ${cmd} --catalog <catalog.json>`);
    process.exit(2);
  }
  const catalog = loadCatalog(file);
  if (cmd === 'plan') {
    console.log(JSON.stringify(buildUpsellPlan(catalog), null, 2));
  } else {
    const csv = buildBufferCsv(catalog.schedule ?? []);
    const out = flag('--out');
    if (out) fs.writeFileSync(out, csv);
    else process.stdout.write(csv);
  }
} else {
  console.error('Usage: plan.mjs fees|plan|buffer ...');
  process.exit(2);
}
