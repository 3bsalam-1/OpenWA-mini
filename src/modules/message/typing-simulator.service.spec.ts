import {
  TypingSimulatorService,
  TypingClock,
  TypingAbortedError,
  PartialSendError,
  realTypingClock,
} from './typing-simulator.service';
import { TYPING_DEFAULTS, TypingOptions } from './typing-options';

/** Typed view over a jest mock's recorded calls — avoids `any` member access. */
const callsOf = <T extends unknown[]>(mock: jest.Mock): T[] => {
  const calls: unknown = mock.mock.calls;
  return calls as T[];
};

function makeClock(random = 0.5): { clock: TypingClock; sleep: jest.Mock; random: jest.Mock } {
  const sleep = jest.fn().mockResolvedValue(undefined);
  const randomFn = jest.fn().mockReturnValue(random);
  return { clock: { sleep, random: randomFn }, sleep, random: randomFn };
}

function makeService(random = 0.5) {
  const { clock, sleep, random: randomFn } = makeClock(random);
  return { service: new TypingSimulatorService(clock), sleep, random: randomFn };
}

const on = (over: Partial<TypingOptions> = {}): TypingOptions => ({
  ...TYPING_DEFAULTS,
  enabled: true,
  ...over,
});

describe('TypingSimulatorService.plan', () => {
  it('derives typing time from characters per second at the configured wpm', () => {
    // random()=0.5 → jitter factor exactly 1.0, so the maths is checkable by hand.
    const { service } = makeService(0.5);
    // 45 wpm → 3.75 chars/sec. 75 chars → 20000ms raw, capped by the 12000 total budget.
    const plan = service.plan('a'.repeat(75), on({ preDelayMs: 0, minMs: 0 }));
    expect(plan.totalMs).toBe(12000);
  });

  it('scales roughly linearly with length below the clamp', () => {
    const { service } = makeService(0.5);
    const short = service.plan('a'.repeat(10), on({ preDelayMs: 0, minMs: 0, maxMs: 600000 }));
    const long = service.plan('a'.repeat(20), on({ preDelayMs: 0, minMs: 0, maxMs: 600000 }));
    expect(long.totalMs).toBeGreaterThan(short.totalMs * 1.9);
    expect(long.totalMs).toBeLessThan(short.totalMs * 2.1);
  });

  it('types faster at a higher wpm', () => {
    const { service } = makeService(0.5);
    const slow = service.plan('hello world', on({ wpm: 20, preDelayMs: 0, maxMs: 600000 }));
    const fast = service.plan('hello world', on({ wpm: 80, preDelayMs: 0, maxMs: 600000 }));
    expect(fast.totalMs).toBeLessThan(slow.totalMs);
  });

  it('applies the minMs floor to a very short message', () => {
    const { service } = makeService(0.5);
    const plan = service.plan('hi', on({ preDelayMs: 0, minMs: 700 }));
    expect(plan.chunkMs[0]).toBe(700);
  });

  it('never exceeds maxMs as a TOTAL, including the pre-delay', () => {
    const { service } = makeService(0.5);
    const plan = service.plan('a'.repeat(5000), on({ maxMs: 12000, preDelayMs: 800 }));
    expect(plan.totalMs).toBeLessThanOrEqual(12000);
    expect(plan.preDelayMs + plan.chunkMs.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(12000);
  });

  it('keeps the total under maxMs even when chunking produces many chunks', () => {
    const { service } = makeService(0.5);
    const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} goes here.`).join(' ');
    const plan = service.plan(text, on({ chunk: true, chunkMaxChars: 60, maxMs: 12000 }));
    expect(plan.chunks.length).toBeGreaterThan(5);
    expect(plan.totalMs).toBeLessThanOrEqual(12000);
  });

  it('adds a jittered pre-typing delay', () => {
    const { service } = makeService(0.5);
    const plan = service.plan('hello', on({ preDelayMs: 800, maxMs: 600000 }));
    expect(plan.preDelayMs).toBe(800);
  });

  it('jitters within [1-jitter, 1+jitter] of the base', () => {
    const low = makeService(0);
    const high = makeService(1);
    const opts = on({ preDelayMs: 1000, jitter: 0.15, maxMs: 600000 });
    expect(low.service.plan('hello', opts).preDelayMs).toBe(850);
    expect(high.service.plan('hello', opts).preDelayMs).toBe(1150);
  });

  it('adds pauses at sentence boundaries', () => {
    const { service } = makeService(0.5);
    const opts = on({ preDelayMs: 0, minMs: 0, maxMs: 600000 });
    const flat = service.plan('aaaaaaaaaaaaaaaaaaaa', opts);
    const punctuated = service.plan('aaaa. aaaa. aaaa. a', opts);
    expect(punctuated.totalMs).toBeGreaterThan(flat.totalMs);
  });

  it('counts a URL at a reduced rate — nobody types a link character by character', () => {
    const { service } = makeService(0.5);
    const opts = on({ preDelayMs: 0, minMs: 0, maxMs: 600000 });
    const url = 'https://example.com/some/quite/long/path?with=query';
    const withUrl = service.plan(url, opts);
    const withPlainText = service.plan('x'.repeat(url.length), opts);
    expect(withUrl.totalMs).toBeLessThan(withPlainText.totalMs);
  });

  it('does not treat punctuation inside a URL as a sentence pause', () => {
    const { service } = makeService(0.5);
    const opts = on({ preDelayMs: 0, minMs: 0, maxMs: 600000 });
    const bare = service.plan('https://example.com/path', opts);
    const noPunctuation = service.plan('https://exampleXcom/path', opts);
    expect(bare.totalMs).toBe(noPunctuation.totalMs);
  });

  it('counts emoji at a reduced rate relative to their code-unit length', () => {
    const { service } = makeService(0.5);
    const opts = on({ preDelayMs: 0, minMs: 0, maxMs: 600000 });
    const emoji = service.plan('👋👋👋👋👋', opts);
    const plain = service.plan('x'.repeat('👋👋👋👋👋'.length), opts);
    expect(emoji.totalMs).toBeLessThan(plain.totalMs);
  });

  it('produces a single chunk when chunking is disabled, whatever the length', () => {
    const { service } = makeService(0.5);
    const text = Array.from({ length: 30 }, (_, i) => `Sentence ${i}.`).join(' ');
    const plan = service.plan(text, on({ chunk: false }));
    expect(plan.chunks).toEqual([text]);
  });

  it('handles empty text without dividing by zero', () => {
    const { service } = makeService(0.5);
    const plan = service.plan('', on());
    expect(Number.isFinite(plan.totalMs)).toBe(true);
    expect(plan.totalMs).toBeGreaterThanOrEqual(0);
  });

  it('never returns a negative or fractional wait', () => {
    const { service } = makeService(0.5);
    const plan = service.plan('Hello there, friend.', on({ chunk: true, chunkMaxChars: 8 }));
    expect(plan.preDelayMs).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(plan.preDelayMs)).toBe(true);
    for (const ms of plan.chunkMs) {
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(ms)).toBe(true);
    }
  });
});

type MockEngine = {
  supportsPresence: jest.Mock;
  startTyping: jest.Mock;
  stopTyping: jest.Mock;
  markSeen: jest.Mock;
};

function makeEngine(overrides: Partial<MockEngine> = {}): MockEngine {
  return {
    supportsPresence: jest.fn().mockReturnValue(true),
    startTyping: jest.fn().mockResolvedValue(undefined),
    stopTyping: jest.fn().mockResolvedValue(undefined),
    markSeen: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('TypingSimulatorService.run', () => {
  it('sends immediately with no sleeps or presence calls when disabled', async () => {
    const { service, sleep } = makeService();
    const engine = makeEngine();
    const send = jest.fn().mockResolvedValue('msg-1');

    const result = await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'Your OTP is 482910',
      options: { ...TYPING_DEFAULTS, enabled: false },
      engine: engine as never,
      send,
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('Your OTP is 482910');
    expect(sleep).not.toHaveBeenCalled();
    expect(engine.startTyping).not.toHaveBeenCalled();
    expect(engine.stopTyping).not.toHaveBeenCalled();
    expect(result).toEqual({ results: ['msg-1'], typingMs: 0, chunks: 1 });
  });

  it('orders the cycle: pre-delay, startTyping, typing wait, send, stopTyping', async () => {
    const order: string[] = [];
    const sleep = jest.fn().mockImplementation((ms: number) => {
      order.push(`sleep:${ms}`);
      return Promise.resolve();
    });
    const service = new TypingSimulatorService({ sleep, random: () => 0.5 });
    const engine = makeEngine();
    engine.startTyping.mockImplementation(() => {
      order.push('startTyping');
      return Promise.resolve();
    });
    engine.stopTyping.mockImplementation(() => {
      order.push('stopTyping');
      return Promise.resolve();
    });
    const send = jest.fn().mockImplementation(() => {
      order.push('send');
      return Promise.resolve('msg-1');
    });

    await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'hello there',
      options: on({ preDelayMs: 800 }),
      engine: engine as never,
      send,
    });

    expect(order[0]).toBe('sleep:800');
    expect(order[1]).toBe('startTyping');
    expect(order[2]).toMatch(/^sleep:/u);
    expect(order[3]).toBe('send');
    expect(order[4]).toBe('stopTyping');
  });

  it('calls markSeen before typing only when the option is on', async () => {
    const { service } = makeService();
    const engine = makeEngine();
    await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'hi',
      options: on({ markSeen: false }),
      engine: engine as never,
      send: jest.fn().mockResolvedValue('m'),
    });
    expect(engine.markSeen).not.toHaveBeenCalled();

    await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'hi',
      options: on({ markSeen: true }),
      engine: engine as never,
      send: jest.fn().mockResolvedValue('m'),
    });
    expect(engine.markSeen).toHaveBeenCalledWith('c1@c.us');
  });

  it('still sends when the engine cannot do presence at all', async () => {
    const { service } = makeService();
    const engine = makeEngine({ supportsPresence: jest.fn().mockReturnValue(false) });
    const send = jest.fn().mockResolvedValue('msg-1');

    const result = await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'hello',
      options: on(),
      engine: engine as never,
      send,
    });

    expect(engine.startTyping).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.results).toEqual(['msg-1']);
  });

  it('still sends when startTyping throws', async () => {
    const { service } = makeService();
    const engine = makeEngine({ startTyping: jest.fn().mockRejectedValue(new Error('page closed')) });
    const send = jest.fn().mockResolvedValue('msg-1');

    const result = await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'hello',
      options: on(),
      engine: engine as never,
      send,
    });

    expect(result.results).toEqual(['msg-1']);
  });

  it('calls stopTyping even when the send itself throws', async () => {
    const { service } = makeService();
    const engine = makeEngine();
    const send = jest.fn().mockRejectedValue(new Error('send failed'));

    await expect(
      service.run({
        sessionId: 's1',
        chatId: 'c1@c.us',
        text: 'hello',
        options: on(),
        engine: engine as never,
        send,
      }),
    ).rejects.toThrow('send failed');

    expect(engine.stopTyping).toHaveBeenCalledWith('c1@c.us');
  });

  it('sends one message per chunk when chunking is on', async () => {
    const { service } = makeService();
    const engine = makeEngine();
    const send = jest.fn().mockImplementation((c: string) => Promise.resolve(`id:${c.slice(0, 4)}`));

    const result = await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'First sentence here. Second sentence here. Third sentence here.',
      options: on({ chunk: true, chunkMaxChars: 25 }),
      engine: engine as never,
      send,
    });

    expect(send.mock.calls.length).toBeGreaterThan(1);
    expect(result.chunks).toBe(send.mock.calls.length);
    expect(result.results.length).toBe(send.mock.calls.length);
  });

  it('serializes concurrent sends to the same chat', async () => {
    const order: string[] = [];
    const service = new TypingSimulatorService({
      sleep: jest.fn().mockResolvedValue(undefined),
      random: () => 0.5,
    });
    const engine = makeEngine();

    const makeSend = (label: string) =>
      jest.fn().mockImplementation(async () => {
        order.push(`${label}:start`);
        await Promise.resolve();
        order.push(`${label}:end`);
        return label;
      });

    await Promise.all([
      service.run({
        sessionId: 's1',
        chatId: 'same@c.us',
        text: 'aaa',
        options: on(),
        engine: engine as never,
        send: makeSend('A'),
      }),
      service.run({
        sessionId: 's1',
        chatId: 'same@c.us',
        text: 'bbb',
        options: on(),
        engine: engine as never,
        send: makeSend('B'),
      }),
    ]);

    // No interleaving: one send fully finishes before the other starts.
    expect(order).toEqual(['A:start', 'A:end', 'B:start', 'B:end']);
  });

  it('does not serialize across different chats', async () => {
    const service = new TypingSimulatorService({
      sleep: jest.fn().mockResolvedValue(undefined),
      random: () => 0.5,
    });
    const engine = makeEngine();

    // A barrier that only lifts once both sends are inside simultaneously.
    // If the simulator serialized across chats this would deadlock and time out.
    let entered = 0;
    let lift!: () => void;
    const barrier = new Promise<void>(resolve => {
      lift = resolve;
    });
    const send = jest.fn().mockImplementation(async () => {
      entered += 1;
      if (entered === 2) lift();
      await barrier;
      return 'm';
    });

    await Promise.all([
      service.run({ sessionId: 's1', chatId: 'a@c.us', text: 'a', options: on(), engine: engine as never, send }),
      service.run({ sessionId: 's1', chatId: 'b@c.us', text: 'b', options: on(), engine: engine as never, send }),
    ]);

    expect(entered).toBe(2);
  });

  it('a failed send does not wedge the chain for the next send to that chat', async () => {
    const service = new TypingSimulatorService({
      sleep: jest.fn().mockResolvedValue(undefined),
      random: () => 0.5,
    });
    const engine = makeEngine();

    await expect(
      service.run({
        sessionId: 's1',
        chatId: 'c1@c.us',
        text: 'a',
        options: on(),
        engine: engine as never,
        send: jest.fn().mockRejectedValue(new Error('boom')),
      }),
    ).rejects.toThrow('boom');

    const result = await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'b',
      options: on(),
      engine: engine as never,
      send: jest.fn().mockResolvedValue('ok'),
    });
    expect(result.results).toEqual(['ok']);
  });

  it('does not retain chain entries after the queue drains', async () => {
    const service = new TypingSimulatorService({
      sleep: jest.fn().mockResolvedValue(undefined),
      random: () => 0.5,
    });
    const engine = makeEngine();

    for (let i = 0; i < 25; i++) {
      await service.run({
        sessionId: 's1',
        chatId: `chat-${i}@c.us`,
        text: 'hi',
        options: on(),
        engine: engine as never,
        send: jest.fn().mockResolvedValue('m'),
      });
    }

    expect(service.pendingChainCount()).toBe(0);
  });

  it('releases the chain entry even after concurrent sends to one chat', async () => {
    const service = new TypingSimulatorService({
      sleep: jest.fn().mockResolvedValue(undefined),
      random: () => 0.5,
    });
    const engine = makeEngine();

    await Promise.all(
      Array.from({ length: 5 }, () =>
        service.run({
          sessionId: 's1',
          chatId: 'busy@c.us',
          text: 'hi',
          options: on(),
          engine: engine as never,
          send: jest.fn().mockResolvedValue('m'),
        }),
      ),
    );

    expect(service.pendingChainCount()).toBe(0);
  });

  it('aborts the wait, skips the send, and still clears the typing state', async () => {
    const controller = new AbortController();
    const sleep = jest.fn().mockImplementation((_ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) return Promise.reject(new TypingAbortedError());
      return Promise.resolve();
    });
    const service = new TypingSimulatorService({ sleep, random: () => 0.5 });
    const engine = makeEngine();
    const send = jest.fn().mockResolvedValue('m');

    controller.abort();

    await expect(
      service.run({
        sessionId: 's1',
        chatId: 'c1@c.us',
        text: 'hello',
        options: on(),
        engine: engine as never,
        send,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(TypingAbortedError);

    expect(send).not.toHaveBeenCalled();
    expect(engine.stopTyping).toHaveBeenCalledWith('c1@c.us');
  });

  it('fires the typing start and stop callbacks around the simulation', async () => {
    const { service } = makeService();
    const engine = makeEngine();
    const onTypingStart = jest.fn();
    const onTypingStop = jest.fn();

    await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'hello',
      options: on(),
      engine: engine as never,
      send: jest.fn().mockResolvedValue('m'),
      onTypingStart,
      onTypingStop,
    });

    expect(onTypingStart).toHaveBeenCalledTimes(1);
    expect(onTypingStop).toHaveBeenCalledTimes(1);
    expect(callsOf<[unknown]>(onTypingStart)[0][0]).toHaveProperty('totalMs');
  });

  it('reports the planned typing time in the result', async () => {
    const { service } = makeService();
    const engine = makeEngine();

    const result = await service.run({
      sessionId: 's1',
      chatId: 'c1@c.us',
      text: 'hello there friend',
      options: on(),
      engine: engine as never,
      send: jest.fn().mockResolvedValue('m'),
    });

    expect(result.typingMs).toBeGreaterThan(0);
    expect(result.chunks).toBe(1);
  });
});

// The real clock is the code behind the "a cancelled wait leaks no timer"
// claim, and every other test injects a fake clock — so cover it directly.
describe('realTypingClock', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('resolves after the requested delay', async () => {
    jest.useFakeTimers();
    let settled = false;
    const wait = realTypingClock.sleep(1000).then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await wait;
    expect(settled).toBe(true);
  });

  it('resolves immediately for a non-positive delay', async () => {
    await expect(realTypingClock.sleep(0)).resolves.toBeUndefined();
    await expect(realTypingClock.sleep(-5)).resolves.toBeUndefined();
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(realTypingClock.sleep(1000, controller.signal)).rejects.toBeInstanceOf(TypingAbortedError);
  });

  it('rejects and clears the pending timer when aborted mid-wait', async () => {
    jest.useFakeTimers();
    const clearSpy = jest.spyOn(global, 'clearTimeout');
    const controller = new AbortController();

    const wait = realTypingClock.sleep(10_000, controller.signal);
    controller.abort();

    await expect(wait).rejects.toBeInstanceOf(TypingAbortedError);
    expect(clearSpy).toHaveBeenCalled();

    // Nothing is left pending: advancing past the original delay is a no-op.
    expect(jest.getTimerCount()).toBe(0);
    clearSpy.mockRestore();
  });

  it('produces values in [0, 1)', () => {
    for (let i = 0; i < 20; i++) {
      const value = realTypingClock.random();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});

describe('TypingSimulatorService queue bounding and partial sends', () => {
  const engineFor = () => ({
    supportsPresence: jest.fn().mockReturnValue(true),
    startTyping: jest.fn().mockResolvedValue(undefined),
    stopTyping: jest.fn().mockResolvedValue(undefined),
    markSeen: jest.fn().mockResolvedValue(undefined),
  });

  it('stops serializing past the depth cap so a request cannot queue forever', async () => {
    const service = new TypingSimulatorService({
      sleep: jest.fn().mockResolvedValue(undefined),
      random: () => 0.5,
    });
    const engine = engineFor();

    // Hold every send open until released, so the queue really does build up.
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let concurrent = 0;
    let peak = 0;
    const send = jest.fn().mockImplementation(async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await gate;
      concurrent -= 1;
      return 'm';
    });

    const runs = Array.from({ length: 20 }, () =>
      service.run({
        sessionId: 's1',
        chatId: 'hot@c.us',
        text: 'hi',
        options: { ...TYPING_DEFAULTS, enabled: true },
        engine: engine as never,
        send,
      }),
    );

    await Promise.resolve();
    await Promise.resolve();
    release();
    await Promise.all(runs);

    // Serialization alone would cap concurrency at 1; the bypass lets the
    // overflow past the cap run in parallel rather than waiting N budgets.
    expect(peak).toBeGreaterThan(1);
    expect(send).toHaveBeenCalledTimes(20);
    expect(service.pendingChainCount()).toBe(0);
  });

  it('surfaces already-delivered chunks when a later chunk fails', async () => {
    const service = new TypingSimulatorService({
      sleep: jest.fn().mockResolvedValue(undefined),
      random: () => 0.5,
    });
    const engine = engineFor();

    let call = 0;
    const send = jest.fn().mockImplementation(() => {
      call += 1;
      if (call >= 3) return Promise.reject(new Error('link down'));
      return Promise.resolve({ id: `wa-${call}` });
    });

    const error: unknown = await service
      .run({
        sessionId: 's1',
        chatId: 'c1@c.us',
        text: 'First sentence here. Second sentence here. Third sentence here. Fourth one here.',
        options: { ...TYPING_DEFAULTS, enabled: true, chunk: true, chunkMaxChars: 25 },
        engine: engine as never,
        send,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PartialSendError);
    expect((error as PartialSendError).delivered).toEqual([{ id: 'wa-1' }, { id: 'wa-2' }]);
    expect((error as PartialSendError).message).toBe('link down');
    expect(engine.stopTyping).toHaveBeenCalled();
  });

  it('throws the original error, not a partial, when the very first chunk fails', async () => {
    const service = new TypingSimulatorService({
      sleep: jest.fn().mockResolvedValue(undefined),
      random: () => 0.5,
    });
    const engine = engineFor();

    const error: unknown = await service
      .run({
        sessionId: 's1',
        chatId: 'c1@c.us',
        text: 'hello',
        options: { ...TYPING_DEFAULTS, enabled: true },
        engine: engine as never,
        send: jest.fn().mockImplementation(() => Promise.reject(new Error('link down'))),
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PartialSendError);
    expect((error as Error).message).toBe('link down');
  });
});
