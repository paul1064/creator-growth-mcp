---
name: x-heavy-ranker
description: Audits X (Twitter) post drafts before publishing - twitter-text v3 weighted 280-character count (bare domains = 23, emoji = 2, euro sign = 2), leading-@ distribution trap, outbound-link penalty, hashtag and emoji hygiene, dwell-time line blocks, reply-hook ending - and returns a 0-100 score with concrete fixes. Use when the user asks to check, score or improve an X post or thread, or wants a free browser Web Intent link instead of an API call.
argument-hint: '--text "<draft post>" [--mode standalone|reply|quote|thread_hook|thread_body] [--keyword K]'
---

# X Heavy-Ranker audit

Deterministic, zero-dependency scoring of a draft post. Every number comes from running the script, never from estimation.

```bash
node scripts/audit.mjs --text "Shipped a planner patch: latency down 42% on 10M rows.

Want the benchmark repo?" --mode standalone
```

<!-- INVARIANT START -->
## Invariants

1. Report the score and every `fixes` entry exactly as the script prints them; do not invent a score.
2. Exit code 1 means a hard gate failed (over 280 weighted chars, leading `@` in a standalone post, or a URL outside a thread body). Never recommend publishing such a draft unchanged.
3. Replies to third-party posts go through the free Web Intent URL (`https://x.com/intent/tweet?in_reply_to=<id>`), because self-serve X API tiers answer cold replies with HTTP 403. Prefer a quote-post when the API is required.
4. Never publish live without explicit user confirmation; all posting tools default to dry-run.
<!-- INVARIANT END -->

## Workflow

1. Run `scripts/audit.mjs` on the draft (use `--mode thread_hook` / `thread_body` for threads, `--mode reply` for replies).
2. Apply each fix, re-run until the score is >= 95 and hard gates pass.
3. Hand the user the intent link (`creator-growth-mcp intent --text "..."`) or, with the MCP server installed, the `x_intent_url` tool.
