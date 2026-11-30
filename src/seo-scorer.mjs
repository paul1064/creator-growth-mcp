import { analyzeTweetText } from './twitter-text.mjs';

/**
 * General-purpose deterministic X Heavy-Ranker & X-Search SEO Auditor.
 *
 * Works cleanly on ANY X post without Goodhart campaign lock-in:
 * - Structural & Heavy-Ranker mechanics (length, leading-@, link penalty, hashtag spam,
 *   emoji restraint, mobile dwell blocks, conversational reply hook, generic entity density)
 *   are scored universally.
 * - Optional `keywords` (array of strings) or `semanticGroups` (array of { label, regex })
 *   verify campaign-specific X-Search terms when requested.
 */

const ENGAGEMENT_BAIT_REGEX =
  /\b(retweet\s+if|rt\s+if|like\s+and\s+follow|share\s+this\s+everywhere|smash\s+that\s+like)\b/iu;

// Detects concrete X-Search anchor tokens (Capitalized Proper Nouns, Acronyms, @handles, or Numbers/Currencies)
const CONCRETE_ENTITY_TOKEN_REGEX =
  /(?:@[a-zA-Z0-9_]{2,15}|\b[A-Z][a-zA-Z0-9+-]{1,}\b|(?:â‚¬|\$|USD|EUR)\s*\d+|\b\d+(?:[.,]\d+)?\s*(?:â‚¬|\$|%|B|M|Mrd)\b)/gu;

export function scoreXPost(text, options = {}) {
  const mode = options.mode || 'standalone'; // 'standalone' | 'thread_hook' | 'thread_body' | 'reply' | 'quote'
  const metrics = analyzeTweetText(text);
  const checks = [];
  let score = 100;

  if (metrics.weightedLength === 0) {
    return {
      score: 0,
      grade: 'F',
      mode,
      passedHardGates: false,
      metrics,
      matchedEntities: [],
      missingEntities: [],
      checks: [{ id: 'length', status: 'fail', delta: -100, detail: 'Post text is empty.' }],
      fixes: ['Provide non-empty post text.']
    };
  }

  // 1. Weighted 280-char limit (Hard Gate)
  if (!metrics.fitsStandard280) {
    score -= 40;
    checks.push({
      id: 'weighted_length',
      status: 'fail',
      delta: -40,
      detail: `Weighted length is ${metrics.weightedLength}/280 (+${metrics.weightedLength - 280} over standard X limit).`
    });
  } else if (metrics.weightedLength >= 120 && metrics.weightedLength <= 276) {
    checks.push({
      id: 'weighted_length',
      status: 'pass',
      delta: 0,
      detail: `Optimal weighted length ${metrics.weightedLength}/280 (${metrics.remainingStandardChars} remaining).`
    });
  } else {
    score -= 6;
    checks.push({
      id: 'weighted_length',
      status: 'warn',
      delta: -6,
      detail: `Weighted length ${metrics.weightedLength}/280 fits, but 120-276 chars maximizes dwell time without cliff-edge truncation.`
    });
  }

  // 2. Leading @mention trap (Critical for standalone, quote, & thread_hook)
  if ((mode === 'standalone' || mode === 'thread_hook' || mode === 'quote') && metrics.startsWithMention) {
    score -= 30;
    checks.push({
      id: 'leading_mention',
      status: 'fail',
      delta: -30,
      detail: 'Starts with @mention: X treats leading-@ standalone posts as replies and suppresses normal timeline distribution.'
    });
  } else if (mode === 'reply' && metrics.mentions.length >= 2) {
    score -= 8;
    checks.push({
      id: 'reply_mention_clutter',
      status: 'warn',
      delta: -8,
      detail: 'Reply body repeats multiple @mentions even though X reply metadata already notifies parent authors.'
    });
  } else {
    checks.push({
      id: 'leading_mention',
      status: 'pass',
      delta: 0,
      detail:
        mode === 'reply'
          ? 'Clean reply opening without redundant @mention spam.'
          : 'Does not start with @mention; inline mentions preserve full timeline distribution.'
    });
  }

  // 3. Outbound URL link penalty (catches both https:// and bare domains like example.com)
  if (metrics.urls.length > 0 && mode !== 'thread_body') {
    score -= 25;
    checks.push({
      id: 'link_penalty',
      status: 'fail',
      delta: -25,
      detail: `Contains ${metrics.urls.length} t.co-wrapped URL/domain(s) (${metrics.urls.join(', ')}); outbound links hurt dwell time. Use @handles instead of bare domains or move URLs to a self-reply.`
    });
  } else {
    checks.push({
      id: 'link_penalty',
      status: 'pass',
      delta: 0,
      detail: 'Zero t.co-wrapped URLs or bare domains in primary post (no outbound dwell-time penalty).'
    });
  }

  // 4. Hashtag stuffing check
  if (metrics.hashtags.length === 0) {
    checks.push({
      id: 'hashtag_hygiene',
      status: 'pass',
      delta: 0,
      detail: 'Zero hashtags: avoids Grox spam-tier demotion and relies on natural semantic entities.'
    });
  } else if (metrics.hashtags.length === 1) {
    score -= 3;
    checks.push({
      id: 'hashtag_hygiene',
      status: 'warn',
      delta: -3,
      detail: '1 hashtag present; 0 hashtags generally performs cleaner for technical audiences.'
    });
  } else {
    score -= 18;
    checks.push({
      id: 'hashtag_hygiene',
      status: 'fail',
      delta: -18,
      detail: `${metrics.hashtags.length} hashtags detected (${metrics.hashtags.join(', ')}); >= 2 hashtags risks spam demotion.`
    });
  }

  // 5. Emoji restraint
  if (metrics.emojiCount <= 2) {
    checks.push({
      id: 'emoji_restraint',
      status: 'pass',
      delta: 0,
      detail: `Clean emoji count (${metrics.emojiCount} <= 2); high-signal human tone.`
    });
  } else {
    score -= 10;
    checks.push({
      id: 'emoji_restraint',
      status: 'warn',
      delta: -10,
      detail: `${metrics.emojiCount} emojis detected; > 2 emojis reads like automated promo copy.`
    });
  }

  // 6. Multi-line dwell formatting
  if (metrics.lineCount >= 2 && metrics.lineCount <= 5) {
    checks.push({
      id: 'dwell_structure',
      status: 'pass',
      delta: 0,
      detail: `${metrics.lineCount} visual blocks create mobile scan-stops and increase dwell time.`
    });
  } else {
    score -= 8;
    checks.push({
      id: 'dwell_structure',
      status: 'warn',
      delta: -8,
      detail: `Line block count is ${metrics.lineCount}; 2-5 short blocks perform best for mobile dwell time.`
    });
  }

  // 7. Semantic entity / keyword check (universal proper-noun check by default, or explicit campaign keywords)
  const matchedEntities = [];
  const missingEntities = [];

  if (Array.isArray(options.semanticGroups) && options.semanticGroups.length > 0) {
    for (const g of options.semanticGroups) {
      if (g.regex.test(text)) {
        matchedEntities.push(g.label);
      } else {
        missingEntities.push(g.label);
      }
    }
    if (missingEntities.length === 0) {
      checks.push({
        id: 'semantic_entities',
        status: 'pass',
        delta: 0,
        detail: `Matched all ${matchedEntities.length}/${options.semanticGroups.length} required campaign X-Search entity groups.`
      });
    } else {
      const penalty = missingEntities.length * 6;
      score -= penalty;
      checks.push({
        id: 'semantic_entities',
        status: 'warn',
        delta: -penalty,
        detail: `Missing campaign X-Search entities: ${missingEntities.join('; ')}.`
      });
    }
  } else if (Array.isArray(options.keywords) && options.keywords.length > 0) {
    const lower = text.toLowerCase();
    for (const kw of options.keywords) {
      if (lower.includes(String(kw).toLowerCase())) {
        matchedEntities.push(kw);
      } else {
        missingEntities.push(kw);
      }
    }
    if (missingEntities.length === 0) {
      checks.push({
        id: 'semantic_entities',
        status: 'pass',
        delta: 0,
        detail: `Matched all ${matchedEntities.length} target X-Search keywords.`
      });
    } else {
      const penalty = missingEntities.length * 6;
      score -= penalty;
      checks.push({
        id: 'semantic_entities',
        status: 'warn',
        delta: -penalty,
        detail: `Missing target X-Search keywords: ${missingEntities.join(', ')}.`
      });
    }
  } else {
    const genericTokens = [...new Set(text.match(CONCRETE_ENTITY_TOKEN_REGEX) || [])];
    matchedEntities.push(...genericTokens.slice(0, 8));
    if (genericTokens.length >= 3) {
      checks.push({
        id: 'semantic_entities',
        status: 'pass',
        delta: 0,
        detail: `Contains ${genericTokens.length} concrete named entities/numbers for X semantic search indexing.`
      });
    } else {
      score -= 8;
      checks.push({
        id: 'semantic_entities',
        status: 'warn',
        delta: -8,
        detail: 'Few concrete named entities/numbers (< 3); specific product names and metrics improve X Search & SimCluster indexing.'
      });
    }
  }

  // 8. Reply multiplier hook & anti-engagement-bait check
  if (ENGAGEMENT_BAIT_REGEX.test(text)) {
    score -= 25;
    checks.push({
      id: 'reply_hook',
      status: 'fail',
      delta: -25,
      detail: 'Contains engagement-bait phrasing that triggers mute/not-interested negative weights (-53 to -58.8).'
    });
  } else if (metrics.endsWithQuestion) {
    checks.push({
      id: 'reply_hook',
      status: 'pass',
      delta: 0,
      detail: 'Ends with a direct conversational question hook to trigger high-weight replies (13.5x-27x like weight).'
    });
  } else {
    score -= 7;
    checks.push({
      id: 'reply_hook',
      status: 'warn',
      delta: -7,
      detail: 'Does not end with a crisp question hook; closing with a clear decision question boosts reply velocity.'
    });
  }

  const clampedScore = Math.max(0, Math.min(100, score));
  const passedHardGates =
    metrics.fitsStandard280 &&
    !((mode === 'standalone' || mode === 'thread_hook' || mode === 'quote') && metrics.startsWithMention) &&
    (metrics.urls.length === 0 || mode === 'thread_body');

  const grade =
    clampedScore >= 95 ? 'A+' :
    clampedScore >= 90 ? 'A' :
    clampedScore >= 80 ? 'B' :
    clampedScore >= 70 ? 'C' : 'D';

  const fixes = checks
    .filter((c) => c.status !== 'pass')
    .map((c) => c.detail);

  return {
    score: clampedScore,
    grade,
    mode,
    passedHardGates,
    metrics,
    matchedEntities,
    missingEntities,
    checks,
    fixes
  };
}
