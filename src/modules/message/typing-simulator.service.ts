import { Inject, Injectable, Optional } from '@nestjs/common';
import { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';
import { TypingOptions } from './typing-options';
import { chunkText } from './typing-chunker';

/** Injection token for the clock, so tests never wait in real time. */
export const TYPING_CLOCK = 'TYPING_CLOCK';

export interface TypingClock {
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  random(): number;
}

export class TypingAbortedError extends Error {
  constructor() {
    super('Typing simulation aborted');
    this.name = 'TypingAbortedError';
  }
}

/**
 * Raised when a chunked send fails partway through. Carries what was already
 * delivered so the caller can record it — without this the caller sees a plain
 * failure, retries, and re-sends the bubbles that already landed.
 */
export class PartialSendError extends Error {
  constructor(
    readonly cause: unknown,
    readonly delivered: unknown[],
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'PartialSendError';
  }
}

/** Real clock. Clears its timer on abort so a cancelled wait leaks nothing. */
export const realTypingClock: TypingClock = {
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new TypingAbortedError());
    if (ms <= 0) return Promise.resolve();

    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new TypingAbortedError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  },
  random: () => Math.random(),
};

export interface TypingPlan {
  chunks: string[];
  preDelayMs: number;
  chunkMs: number[];
  totalMs: number;
}

export interface TypingRunParams<T> {
  sessionId: string;
  chatId: string;
  text: string;
  options: TypingOptions;
  engine: IWhatsAppEngine;
  /**
   * Performs the actual delivery of one chunk. Keeps the simulator free of
   * repositories and hooks — the caller owns persistence.
   */
  send: (chunk: string) => Promise<T>;
  /**
   * Aborts the wait, skips the send, and clears the typing state.
   *
   * NOTE: caller-supplied only. Neither MessageService nor BulkMessageService
   * currently passes one, so a session dropping mid-simulation still waits out
   * its budget before the send fails. Wiring this to the session disconnect
   * callback would need changes in the session lifecycle, which is out of
   * scope here.
   */
  signal?: AbortSignal;
  onTypingStart?: (plan: TypingPlan) => Promise<void> | void;
  onTypingStop?: (plan: TypingPlan) => Promise<void> | void;
}

export interface TypingRunResult<T> {
  results: T[];
  typingMs: number;
  chunks: number;
}

/** A URL is pasted, not typed: charge it a flat cost instead of its length. */
const URL_EFFECTIVE_CHARS = 8;
/**
 * An emoji is one picker tap. Deliberately 1 rather than 2: a `👋` is already
 * 2 UTF-16 code units, so charging 2 would make emoji cost exactly what plain
 * text does and the "reduced rate" would be a no-op.
 */
const EMOJI_EFFECTIVE_CHARS = 1;
/** Added per sentence boundary — the beat between thoughts. */
const SENTENCE_PAUSE_MS = 300;

const URL_PATTERN = /https?:\/\/\S+/giu;
const EMOJI_PATTERN = /\p{Extended_Pictographic}/gu;
const SENTENCE_BOUNDARY_PATTERN = /[.?!\n]/gu;

@Injectable()
export class TypingSimulatorService {
  private readonly logger = createLogger('TypingSimulatorService');

  /**
   * Per-chat tail chain. Two concurrent sends to the same chat must not
   * interleave their composing/clear states — that shows as a flickering
   * indicator and out-of-order bubbles. Entries are deleted when the chain
   * drains, so this map cannot grow without bound.
   */
  private readonly chains = new Map<string, Promise<void>>();

  /**
   * Callers already queued per chat. Serializing is a latency source as well as
   * a correctness mechanism: the Nth concurrent send to one chat would wait
   * (N-1) budgets before its own began. Past this depth we send without
   * serializing — a briefly flickering indicator beats a hung HTTP request,
   * and delivery always outranks cosmetics.
   */
  private static readonly MAX_CHAIN_DEPTH = 8;
  private readonly chainDepth = new Map<string, number>();

  constructor(@Optional() @Inject(TYPING_CLOCK) private readonly clock: TypingClock = realTypingClock) {}

  /**
   * Compute the full schedule for one send without performing any waiting.
   * Pure given the injected RNG, which is what makes the timing testable.
   */
  plan(text: string, options: TypingOptions): TypingPlan {
    const split = options.chunk ? chunkText(text, options.chunkMaxChars) : [text];
    const chunks = split.length > 0 ? split : [text];

    const preDelayMs = Math.max(0, Math.round(this.jitter(options.preDelayMs, options.jitter)));
    const chunkMs = chunks.map(chunk =>
      Math.max(options.minMs, Math.round(this.jitter(this.rawTypingMs(chunk, options), options.jitter))),
    );

    // maxMs is a TOTAL budget. When the plan overruns it, scale every wait down
    // proportionally — the total ceiling outranks the per-chunk minMs floor,
    // because an OTP that takes 20s to arrive is a broken product.
    const rawTotal = preDelayMs + chunkMs.reduce((sum, ms) => sum + ms, 0);
    const scale = rawTotal > options.maxMs && rawTotal > 0 ? options.maxMs / rawTotal : 1;

    const scaledPreDelay = Math.round(preDelayMs * scale);
    const scaledChunks = chunkMs.map(ms => Math.max(0, Math.round(ms * scale)));

    return {
      chunks,
      preDelayMs: scaledPreDelay,
      chunkMs: scaledChunks,
      totalMs: scaledPreDelay + scaledChunks.reduce((sum, ms) => sum + ms, 0),
    };
  }

  /** Typing time for one chunk before jitter and clamping. */
  private rawTypingMs(text: string, options: TypingOptions): number {
    const charsPerSecond = (Math.max(1, options.wpm) * 5) / 60;
    const effectiveChars = this.effectiveLength(text);
    // Count boundaries on URL-free text: "example.com/a?b" is not three sentences.
    const withoutUrls = text.replace(URL_PATTERN, ' ');
    const boundaries = (withoutUrls.match(SENTENCE_BOUNDARY_PATTERN) || []).length;
    return (effectiveChars / charsPerSecond) * 1000 + boundaries * SENTENCE_PAUSE_MS;
  }

  /** Weighted character count: URLs and emoji cost less than they measure. */
  private effectiveLength(text: string): number {
    const urls = text.match(URL_PATTERN) || [];
    let remaining = text.replace(URL_PATTERN, '');
    let total = urls.length * URL_EFFECTIVE_CHARS;

    const emoji = remaining.match(EMOJI_PATTERN) || [];
    total += emoji.length * EMOJI_EFFECTIVE_CHARS;
    remaining = remaining.replace(EMOJI_PATTERN, '');

    return total + remaining.length;
  }

  /** Scale a base duration by a random factor in [1 - jitter, 1 + jitter]. */
  private jitter(baseMs: number, jitterFraction: number): number {
    if (jitterFraction <= 0) return baseMs;
    const factor = 1 + (this.clock.random() * 2 - 1) * jitterFraction;
    return baseMs * factor;
  }

  /** Diagnostic: how many chat chains are currently outstanding. */
  pendingChainCount(): number {
    return this.chains.size + this.chainDepth.size;
  }

  async run<T>(params: TypingRunParams<T>): Promise<TypingRunResult<T>> {
    const { options, text, send } = params;

    // Disabled: exactly today's behaviour — one send, no waits, no presence,
    // no serialization. Any change here is a backward-compatibility break.
    if (!options.enabled) {
      return { results: [await send(text)], typingMs: 0, chunks: 1 };
    }

    const key = `${params.sessionId}:${params.chatId}`;
    const depth = this.chainDepth.get(key) ?? 0;
    if (depth >= TypingSimulatorService.MAX_CHAIN_DEPTH) {
      this.logger.debug(`typing queue for ${key} at depth ${depth}; sending without serialization`, {
        action: 'typing_queue_bypass',
        chatId: params.chatId,
      });
      return this.simulate(params);
    }

    this.chainDepth.set(key, depth + 1);
    try {
      return await this.serialize(key, () => this.simulate(params));
    } finally {
      const remaining = (this.chainDepth.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        this.chainDepth.delete(key);
      } else {
        this.chainDepth.set(key, remaining);
      }
    }
  }

  private async simulate<T>(params: TypingRunParams<T>): Promise<TypingRunResult<T>> {
    const { chatId, options, engine, send, signal } = params;
    const plan = this.plan(params.text, options);
    const canSignalPresence = engine.supportsPresence?.() === true;

    await params.onTypingStart?.(plan);

    try {
      if (canSignalPresence && options.markSeen) {
        // A human reads before replying. Opt-in: it mutates real account state.
        await this.tryPresence(() => engine.markSeen?.(chatId), 'markSeen', chatId);
      }

      await this.clock.sleep(plan.preDelayMs, signal);

      const results: T[] = [];
      for (let i = 0; i < plan.chunks.length; i++) {
        if (canSignalPresence) {
          await this.tryPresence(() => engine.startTyping?.(chatId), 'startTyping', chatId);
        }
        await this.clock.sleep(plan.chunkMs[i], signal);
        try {
          results.push(await send(plan.chunks[i]));
        } catch (error) {
          // Bubbles 1..i-1 are already on the recipient's device. Surface them
          // so the caller records a partial delivery rather than a clean failure.
          if (results.length > 0) throw new PartialSendError(error, [...results]);
          throw error;
        }
      }

      return { results, typingMs: plan.totalMs, chunks: plan.chunks.length };
    } finally {
      // Always clear, including on the abort path and on send failure, and even
      // if startTyping itself failed — clearState is idempotent, and a stuck
      // composing state is visible to every member of a group chat.
      if (canSignalPresence) {
        await this.tryPresence(() => engine.stopTyping?.(chatId), 'stopTyping', chatId);
      }
      await params.onTypingStop?.(plan);
    }
  }

  /** Presence is cosmetic; delivery is not. Swallow and log, never propagate. */
  private async tryPresence(call: () => Promise<void> | undefined, name: string, chatId: string): Promise<void> {
    try {
      await call();
    } catch (error) {
      // Warn, not debug: presence is the anti-ban signal, so an operator needs
      // to know when it silently stops working.
      this.logger.warn(`${name} failed for ${chatId}: ${String(error)}`, {
        action: 'typing_presence_failed',
        chatId,
      });
    }
  }

  /**
   * Tail-chain per key: each caller waits for the previous one, then installs
   * itself as the new tail. The entry is removed once nobody is queued behind
   * it, keeping the map bounded.
   */
  private async serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();

    let release!: () => void;
    const done = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = previous.then(() => done);
    this.chains.set(key, tail);

    // A previous failure must not wedge everyone queued behind it.
    await previous.catch(() => undefined);

    try {
      return await work();
    } finally {
      release();
      // Only the last in line clears the entry; a newer caller owns it otherwise.
      if (this.chains.get(key) === tail) {
        this.chains.delete(key);
      }
    }
  }
}
