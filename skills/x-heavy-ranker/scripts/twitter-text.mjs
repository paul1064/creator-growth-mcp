/**
 * twitter-text v3 compatible weighted character counter & entity extractor.
 *
 * Weighted length rules:
 * - HTTP(S) URLs (including balanced 1-level parentheses) AND bare-domain URLs
 *   on common TLDs (not preceded by '@' email local-parts) count as flat 23 weighted chars (t.co).
 * - Emoji grapheme clusters count as flat 2 weighted chars.
 * - Weight-1 code point intervals (official twitter-text v3):
 *   U+0000..U+10FF, U+2000..U+200D, U+2010..U+201F, U+2032..U+2037
 * - All other code points (e.g. 'â‚¬' U+20AC, CJK, 'â„¢') count as 2 weighted chars.
 */

const PROTOCOL_URL_REGEX =
  /https?:\/\/(?:[^\s<>()"']|\([^\s<>()]*\))+(?<![.,!?;:'"\]])/giu;

// Matches bare domains like example.com, example.org/path while excluding emails (sales@example.com) and @handles
const BARE_DOMAIN_URL_REGEX =
  /(?<![a-zA-Z0-9_@ï¼ /.-])(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+(?:ai|com|io|org|net|dev|app|co|me|gg|xyz|de|uk|us|edu|gov|tech|cloud)(?:\/(?:[^\s<>()"']|\([^\s<>()]*\))*)?(?<![.,!?;:'"\]])/gu;

const MENTION_REGEX = /(^|[^a-zA-Z0-9_!#$%&*@ï¼ .])[@ï¼ ]([a-zA-Z0-9_]{1,15})\b/gu;
const HASHTAG_REGEX = /(^|[^\p{L}\p{N}_])[#ï¼ƒ]([\p{L}\p{N}_]+)\b/gu;
const EMOJI_GRAPHEME_REGEX =
  /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3/u;

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

export function isWeightOneCodePoint(cp) {
  return (
    (cp >= 0x0000 && cp <= 0x10ff) ||
    (cp >= 0x2000 && cp <= 0x200d) ||
    (cp >= 0x2010 && cp <= 0x201f) ||
    (cp >= 0x2032 && cp <= 0x2037)
  );
}

export function analyzeTweetText(rawText) {
  if (typeof rawText !== 'string') {
    throw new TypeError('Tweet text must be a string');
  }
  const normalized = rawText.normalize('NFC');

  const urls = [];
  let urlCharsWeight = 0;

  // Step 1: Strip protocol URLs first (placeholders prevent bare-domain double match)
  const afterProtocolUrls = normalized.replace(PROTOCOL_URL_REGEX, (match) => {
    urls.push(match);
    urlCharsWeight += 23;
    return ' ';
  });

  // Step 2: Strip bare-domain URLs that X wraps via t.co
  const strippedOfUrls = afterProtocolUrls.replace(BARE_DOMAIN_URL_REGEX, (match) => {
    urls.push(match);
    urlCharsWeight += 23;
    return '';
  });

  // Recompute non-URL text without the spacer we inserted in Step 1
  const textWithoutUrls = normalized
    .replace(PROTOCOL_URL_REGEX, '')
    .replace(BARE_DOMAIN_URL_REGEX, '');

  let textWeight = 0;
  let emojiCount = 0;
  let weightTwoCharCount = 0;

  for (const { segment } of segmenter.segment(textWithoutUrls)) {
    if (EMOJI_GRAPHEME_REGEX.test(segment)) {
      textWeight += 2;
      emojiCount += 1;
      continue;
    }
    for (const ch of segment) {
      const cp = ch.codePointAt(0);
      if (isWeightOneCodePoint(cp)) {
        textWeight += 1;
      } else {
        textWeight += 2;
        weightTwoCharCount += 1;
      }
    }
  }

  const mentions = [];
  for (const m of strippedOfUrls.matchAll(MENTION_REGEX)) {
    mentions.push(`@${m[2]}`);
  }

  const hashtags = [];
  for (const h of strippedOfUrls.matchAll(HASHTAG_REGEX)) {
    hashtags.push(`#${h[2]}`);
  }

  const startsWithMention = /^\s*[@ï¼ ][a-zA-Z0-9_]{1,15}\b/u.test(normalized);
  const nonEmptyLines = normalized
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const weightedLength = textWeight + urlCharsWeight;

  return {
    rawLength: rawText.length,
    weightedLength,
    remainingStandardChars: 280 - weightedLength,
    fitsStandard280: weightedLength > 0 && weightedLength <= 280,
    urls,
    mentions,
    hashtags,
    emojiCount,
    weightTwoCharCount,
    startsWithMention,
    lineCount: nonEmptyLines.length,
    endsWithQuestion: /\?\s*(?:[\p{Extended_Pictographic}\uFE0F\u200D]+)?\s*$/u.test(normalized.trim())
  };
}
