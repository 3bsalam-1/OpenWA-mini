/**
 * Split text into message-sized chunks on natural boundaries.
 *
 * A human sending a long paragraph sends 2-4 shorter bubbles, not one wall of
 * text. The splitter therefore prefers sentence boundaries, falls back to word
 * boundaries, and never breaks a word or a URL — a half-URL is unclickable, so
 * an over-length chunk is strictly better than a broken one.
 */

const SENTENCE_TERMINATORS = '.?!';
const URL_PATTERN = /https?:\/\/\S+/giu;

export function chunkText(text: string, maxChars: number): string[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];

  // A non-positive limit would make every token "too long"; clamp to 1 so the
  // splitter degrades to one-word-per-chunk instead of looping.
  const limit = Math.max(1, maxChars);
  if (trimmed.length <= limit) return [trimmed];

  const chunks: string[] = [];
  let current = '';

  const flush = (): void => {
    const value = current.trim();
    if (value.length > 0) chunks.push(value);
    current = '';
  };

  for (const sentence of splitSentences(trimmed)) {
    if (sentence.length > limit) {
      // Too long on its own — break it on word boundaries instead.
      flush();
      for (const part of splitWords(sentence, limit)) {
        chunks.push(part);
      }
      continue;
    }
    if (current.length > 0 && current.length + 1 + sentence.length > limit) {
      flush();
    }
    current = current.length > 0 ? `${current} ${sentence}` : sentence;
  }
  flush();

  return chunks;
}

/**
 * Split into sentences on . ? ! and newlines — but never inside a URL. A query
 * string ("?with=query") and a hostname ("example.com") are full of characters
 * that look like sentence terminators, so URL spans are computed first and
 * punctuation inside them is ignored.
 */
function splitSentences(text: string): string[] {
  const protectedSpans = urlSpans(text);
  const isProtected = (index: number): boolean => protectedSpans.some(([start, end]) => index >= start && index < end);

  const sentences: string[] = [];
  let sliceStart = 0;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const isTerminator = SENTENCE_TERMINATORS.includes(char) || char === '\n';
    if (!isTerminator || isProtected(i)) continue;

    // Absorb runs like "!!!" or "?!" into the same boundary.
    let end = i;
    while (end + 1 < text.length && SENTENCE_TERMINATORS.includes(text[end + 1]) && !isProtected(end + 1)) {
      end++;
    }

    const piece = text.slice(sliceStart, end + 1).trim();
    if (piece.length > 0) sentences.push(piece);
    sliceStart = end + 1;
    i = end;
  }

  const tail = text.slice(sliceStart).trim();
  if (tail.length > 0) sentences.push(tail);

  return sentences.length > 0 ? sentences : [text.trim()];
}

/** Half-open [start, end) index spans covering every URL in the text. */
function urlSpans(text: string): Array<[number, number]> {
  URL_PATTERN.lastIndex = 0;
  const spans: Array<[number, number]> = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    spans.push([start, start + match[0].length]);
  }
  return spans;
}

/**
 * Break on whitespace, treating each URL as one indivisible token. A token that
 * is itself longer than the limit is emitted whole and over-length.
 */
function splitWords(text: string, limit: number): string[] {
  const parts: string[] = [];
  let current = '';

  for (const token of tokenize(text)) {
    if (current.length === 0) {
      current = token;
      continue;
    }
    if (current.length + 1 + token.length > limit) {
      parts.push(current);
      current = token;
      continue;
    }
    current = `${current} ${token}`;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/** Whitespace-separated tokens, with URLs kept atomic. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let lastIndex = 0;
  URL_PATTERN.lastIndex = 0;

  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    pushWords(text.slice(lastIndex, start), tokens);
    tokens.push(match[0]);
    lastIndex = start + match[0].length;
  }
  pushWords(text.slice(lastIndex), tokens);
  return tokens;
}

function pushWords(segment: string, into: string[]): void {
  for (const word of segment.split(/\s+/u)) {
    if (word.length > 0) into.push(word);
  }
}
