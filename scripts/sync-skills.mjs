#!/usr/bin/env node
// Keeps the self-contained skill scripts (what `npx skills add` installs) byte-identical to src/.
//   node scripts/sync-skills.mjs         copy src -> skills
//   node scripts/sync-skills.mjs --check exit 1 if any copy drifted
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MAPPING = [
  ['src/twitter-text.mjs', 'skills/x-heavy-ranker/scripts/twitter-text.mjs'],
  ['src/seo-scorer.mjs', 'skills/x-heavy-ranker/scripts/seo-scorer.mjs'],
  ['src/shop-analyze.mjs', 'skills/shop-csv-analyst/scripts/analyze-sales.mjs'],
  ['src/launchpad.mjs', 'skills/creator-launchpad/scripts/launchpad.mjs']
];

export function checkSkills() {
  return MAPPING.filter(([from, to]) => {
    const a = fs.readFileSync(path.join(root, from), 'utf8');
    const b = fs.existsSync(path.join(root, to)) ? fs.readFileSync(path.join(root, to), 'utf8') : null;
    return a !== b;
  }).map(([, to]) => to);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv.includes('--check')) {
    const drift = checkSkills();
    if (drift.length) {
      console.error(`Skill scripts out of sync: ${drift.join(', ')} (run: node scripts/sync-skills.mjs)`);
      process.exit(1);
    }
    console.log('skills in sync');
  } else {
    for (const [from, to] of MAPPING) {
      fs.mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
      fs.copyFileSync(path.join(root, from), path.join(root, to));
    }
    console.log(`synced ${MAPPING.length} files`);
  }
}
