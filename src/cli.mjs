#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildIntentUrl, postThread, postTweet, verifyCredentials } from './x-client.mjs';
import { scoreXPost } from './seo-scorer.mjs';
import { analyzeCsvText, renderShopReport, toKpiCsv } from './shop-analyze.mjs';
import {
  DEFAULT_FEE_MODEL,
  buildBufferCsv,
  buildUpsellPlan,
  computeNet,
  loadCatalog,
  unitsToTarget
} from './launchpad.mjs';
import { startStdioServer } from './mcp-server.mjs';

export const HELP = [
  'creator-growth-mcp - X Heavy-Ranker MCP, PII-safe shop analytics, creator launchpad maths',
  '',
  'X commands (dry-run by default; --live publishes):',
  '  audit   --text "..." [--mode standalone|quote|reply|thread_hook|thread_body] [--keyword K]',
  '  intent  --text "..." [--reply-to <tweet_id>]        $0 browser Web Intent (works where the API 403s)',
  '  post    --text "..." [--quote <id>] [--reply-to <id>] [--allow-over-280] [--live]',
  '  thread  --post "1" --post "2" [--reply-to <id>] [--allow-over-280] [--live]',
  '  whoami                                              read-only credential check (GET /2/users/me)',
  '',
  'Creator commands:',
  '  report  <sales.csv>... [--out-dir dir]              PII-stripped multi-currency revenue report',
  '  fees    --gross 19 [--target-net 1000] [--discover]  net payout per sale / sales to reach a target',
  '  plan    --catalog catalog.json                      bundle/upsell plan',
  '  buffer  --catalog catalog.json [--out file.csv]     Buffer bulk-upload CSV from catalog.schedule',
  '',
  'Server:',
  '  mcp                                                 start the stdio MCP server (same as the creator-growth-mcp-server bin)',
  '',
  'Env for live X calls: X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET'
].join('\n');

const OPTIONS = {
  'allow-over-280': { type: 'boolean', default: false },
  catalog: { type: 'string' },
  discover: { type: 'boolean', default: false },
  gross: { type: 'string' },
  help: { type: 'boolean', short: 'h', default: false },
  keyword: { type: 'string', multiple: true },
  live: { type: 'boolean', default: false },
  mode: { type: 'string' },
  'out-dir': { type: 'string' },
  out: { type: 'string' },
  post: { type: 'string', multiple: true },
  quote: { type: 'string' },
  'reply-to': { type: 'string' },
  'target-net': { type: 'string' },
  text: { type: 'string' }
};

const STRING_OPTIONS = new Set(Object.entries(OPTIONS).filter(([, v]) => v.type === 'string').map(([k]) => k));
const KNOWN = new Set(Object.keys(OPTIONS));

// Lets values start with "-" (e.g. --text "- bullet") without parseArgs treating them as flags.
function normalizeStringFlagArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--') && !arg.includes('=') && STRING_OPTIONS.has(arg.slice(2)) && argv[i + 1] !== undefined) {
      const next = argv[i + 1];
      const nextName = next.startsWith('--') ? next.slice(2).split('=')[0] : null;
      if (!nextName || !KNOWN.has(nextName)) {
        out.push(`${arg}=${next}`);
        i += 1;
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

export async function runCli(argv = process.argv.slice(2), { log = console.log } = {}) {
  const { values, positionals } = parseArgs({ args: normalizeStringFlagArgs(argv), allowPositionals: true, options: OPTIONS });
  const cmd = positionals[0] || 'help';
  const rest = positionals.slice(1);
  const text = values.text ?? rest.join(' ');
  const print = (obj) => {
    log(JSON.stringify(obj, null, 2));
    return obj;
  };

  if (values.help || cmd === 'help') {
    log(HELP);
    return null;
  }
  if (cmd === 'audit') {
    const res = scoreXPost(text, { keywords: values.keyword, mode: values.mode || 'standalone' });
    if (!res.passedHardGates) process.exitCode = 1;
    return print(res);
  }
  if (cmd === 'intent') {
    const mode = values['reply-to'] ? 'reply' : 'standalone';
    return print({ intentUrl: buildIntentUrl({ inReplyTo: values['reply-to'], text }), seo: scoreXPost(text, { keywords: values.keyword, mode }) });
  }
  if (cmd === 'whoami') return print(await verifyCredentials());
  if (cmd === 'post') {
    if (!text) throw new Error('Provide --text "..."');
    return print(
      await postTweet({
        allowOver280: values['allow-over-280'],
        dryRun: !values.live,
        inReplyToTweetId: values['reply-to'],
        keywords: values.keyword,
        quoteTweetId: values.quote,
        text
      })
    );
  }
  if (cmd === 'thread') {
    if (!values.post?.length) throw new Error('Provide repeatable --post "..." options');
    return print(
      await postThread({
        allowOver280: values['allow-over-280'],
        dryRun: !values.live,
        initialReplyToTweetId: values['reply-to'],
        posts: values.post
      })
    );
  }
  if (cmd === 'report') {
    if (!rest.length) throw new Error('Usage: report <sales.csv>... [--out-dir dir]');
    const outputs = rest.map((file) => {
      const analysis = analyzeCsvText(fs.readFileSync(file, 'utf8'));
      return { analysis, md: renderShopReport(analysis) };
    });
    const md = outputs.map((o) => o.md).join('\n');
    if (values['out-dir']) {
      fs.mkdirSync(values['out-dir'], { recursive: true });
      fs.writeFileSync(path.join(values['out-dir'], 'shop-report.md'), md);
      fs.writeFileSync(path.join(values['out-dir'], 'kpis.csv'), outputs.map((o) => toKpiCsv(o.analysis)).join(''));
      log(`Report written to ${values['out-dir']}`);
    } else {
      log(md);
    }
    return outputs.map((o) => o.analysis);
  }
  if (cmd === 'fees') {
    const gross = Number(values.gross);
    if (!(gross > 0)) throw new Error('Provide --gross <number > 0>');
    const opts = { viaDiscover: values.discover };
    return print({
      feeModel: DEFAULT_FEE_MODEL,
      gross,
      net: computeNet(gross, opts),
      salesForTarget: values['target-net'] ? unitsToTarget(Number(values['target-net']), gross, opts) : null
    });
  }
  if (cmd === 'plan') {
    if (!values.catalog) throw new Error('Provide --catalog <file.json>');
    return print(buildUpsellPlan(loadCatalog(values.catalog)));
  }
  if (cmd === 'buffer') {
    if (!values.catalog) throw new Error('Provide --catalog <file.json>');
    const csv = buildBufferCsv(loadCatalog(values.catalog).schedule ?? []);
    if (values.out) {
      fs.writeFileSync(values.out, csv);
      log(`Wrote ${values.out}`);
    } else {
      log(csv.trimEnd());
    }
    return csv;
  }
  if (cmd === 'mcp') {
    startStdioServer();
    return null;
  }
  throw new Error(`Unknown command "${cmd}". Run with --help.`);
}

function isExecutedDirectly() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runCli().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
