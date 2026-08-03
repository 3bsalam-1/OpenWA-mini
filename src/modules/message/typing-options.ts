/**
 * Typing-simulation options and their three-layer resolution.
 *
 * Precedence: request > session > env > built-in defaults.
 * Every layer is partial; an absent (undefined) field never erases a lower layer.
 */
export interface TypingOptions {
  /** Master switch. Off by default — see README "Backward compatibility". */
  enabled: boolean;
  /** Words per minute. Characters per second = wpm * 5 / 60. */
  wpm: number;
  /** Floor for a single chunk's typing time. */
  minMs: number;
  /**
   * Ceiling for the WHOLE send: pre-delay plus every chunk. Not per chunk —
   * otherwise a chunked 4096-char message could block a request for minutes.
   */
  maxMs: number;
  /** Base "read and think" pause before the indicator turns on. */
  preDelayMs: number;
  /** Jitter fraction; 0.15 means every wait is scaled by a random [0.85, 1.15]. */
  jitter: number;
  /** Mark the chat read before replying. Off by default. */
  markSeen: boolean;
  /** Split long text into several bubbles, each with its own typing cycle. */
  chunk: boolean;
  /** Soft ceiling on chunk length; a single unbreakable token may exceed it. */
  chunkMaxChars: number;
}

/** The subset a session or an API caller may override. */
export type TypingOverrides = Partial<TypingOptions>;

export const TYPING_DEFAULTS: TypingOptions = {
  enabled: false,
  wpm: 45,
  minMs: 700,
  maxMs: 12000,
  preDelayMs: 800,
  jitter: 0.15,
  markSeen: false,
  chunk: false,
  chunkMaxChars: 280,
};

/**
 * Overlay only the keys the layer actually defines, so an undefined field never
 * erases a lower layer, and an unrecognised key is ignored rather than injected.
 */
function applyLayer(base: TypingOptions, layer?: TypingOverrides): TypingOptions {
  if (!layer) return base;
  const defined: unknown = Object.fromEntries(
    Object.entries(layer).filter(([key, value]) => value !== undefined && key in TYPING_DEFAULTS),
  );
  return { ...base, ...(defined as TypingOverrides) };
}

/** Hard bounds applied to every resolved value, whatever layer supplied it. */
const BOUNDS: Record<string, [number, number]> = {
  wpm: [10, 200],
  minMs: [0, 30_000],
  maxMs: [0, 30_000],
  preDelayMs: [0, 10_000],
  jitter: [0, 1],
  chunkMaxChars: [1, 4096],
};

function clampNumber(value: number, fallback: number, [lo, hi]: [number, number]): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(Math.max(numeric, lo), hi);
}

/**
 * Enforce bounds after merging. The request DTO validates its own fields, but
 * env vars and the session `config` column are unvalidated free-form input —
 * an unbounded maxMs from either would block a worker for as long as it liked.
 * Clamping here covers all three layers instead of just the DTO.
 */
function normalize(options: TypingOptions): TypingOptions {
  return {
    ...options,
    enabled: Boolean(options.enabled),
    markSeen: Boolean(options.markSeen),
    chunk: Boolean(options.chunk),
    wpm: clampNumber(options.wpm, TYPING_DEFAULTS.wpm, BOUNDS.wpm),
    minMs: clampNumber(options.minMs, TYPING_DEFAULTS.minMs, BOUNDS.minMs),
    maxMs: clampNumber(options.maxMs, TYPING_DEFAULTS.maxMs, BOUNDS.maxMs),
    preDelayMs: clampNumber(options.preDelayMs, TYPING_DEFAULTS.preDelayMs, BOUNDS.preDelayMs),
    jitter: clampNumber(options.jitter, TYPING_DEFAULTS.jitter, BOUNDS.jitter),
    chunkMaxChars: clampNumber(options.chunkMaxChars, TYPING_DEFAULTS.chunkMaxChars, BOUNDS.chunkMaxChars),
  };
}

export function resolveTypingOptions(
  env?: TypingOverrides,
  session?: TypingOverrides,
  request?: TypingOverrides,
): TypingOptions {
  return normalize(applyLayer(applyLayer(applyLayer(TYPING_DEFAULTS, env), session), request));
}
