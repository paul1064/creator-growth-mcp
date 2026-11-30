#!/usr/bin/env node
// Self-contained audit CLI for the x-heavy-ranker skill (needs only the sibling files in this folder).
//   node audit.mjs --text "post text" [--mode standalone|reply|quote|thread_hook|thread_body] [--keyword K]
import { scoreXPost } from './seo-scorer.mjs';

const argv = process.argv.slice(2);
const get = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};
const text = get('--text');
if (!text) {
  console.error('Usage: audit.mjs --text "post text" [--mode standalone|reply|quote|thread_hook|thread_body] [--keyword K]');
  process.exit(2);
}
const keywords = argv.flatMap((a, i) => (a === '--keyword' ? [argv[i + 1]] : []));
const res = scoreXPost(text, { keywords: keywords.length ? keywords : undefined, mode: get('--mode') || 'standalone' });
console.log(JSON.stringify(res, null, 2));
process.exit(res.passedHardGates ? 0 : 1);
