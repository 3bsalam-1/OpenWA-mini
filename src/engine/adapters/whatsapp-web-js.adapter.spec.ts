import { EventEmitter } from 'events';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';

type MockChat = {
  id: { _serialized: string };
  sendStateTyping: jest.Mock;
  clearState: jest.Mock;
  sendSeen: jest.Mock;
  fetchMessages: jest.Mock;
};

function makeChat(): MockChat {
  return {
    id: { _serialized: 'chat@c.us' },
    sendStateTyping: jest.fn().mockResolvedValue(true),
    clearState: jest.fn().mockResolvedValue(true),
    sendSeen: jest.fn().mockResolvedValue(true),
    fetchMessages: jest.fn().mockResolvedValue([]),
  };
}

/**
 * The adapter builds its Client inside initialize(), which would launch a real
 * Chromium. Tests inject a fake client into the private field instead and force
 * the status to READY so ensureReady() passes.
 */
function makeAdapter(chat: MockChat, getChatById = jest.fn().mockResolvedValue(chat)) {
  const adapter = new WhatsAppWebJsAdapter({
    sessionId: 'sess-1',
    sessionDataPath: './data/sessions',
  });
  const client = {
    getChatById,
    destroy: jest.fn().mockResolvedValue(undefined),
    // Presence goes through pupPage.evaluate so failures inside the page are
    // actually surfaced (Chat.sendStateTyping swallows them).
    pupPage: {
      evaluate: jest
        .fn()
        .mockImplementation((_fn: unknown, _a: unknown, b: unknown) =>
          b === undefined || b === 'typing' || b === 'stop'
            ? Promise.resolve({ ok: true, error: '' })
            : Promise.resolve(null),
        ),
    },
  };
  Object.assign(adapter as unknown as Record<string, unknown>, {
    client,
    status: EngineStatus.READY,
  });
  return { adapter, client, getChatById };
}

/** Typed view over a jest mock's recorded calls. */
const callsOf = <T extends unknown[]>(mock: jest.Mock): T[] => {
  const calls: unknown = mock.mock.calls;
  return calls as T[];
};

/** Count presence evaluate() calls for a given chat state. */
const presenceCalls = (client: { pupPage: { evaluate: jest.Mock } }, state: 'typing' | 'stop'): number =>
  callsOf<[unknown, string, string]>(client.pupPage.evaluate).filter(c => c[2] === state).length;

describe('WhatsAppWebJsAdapter presence', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('advertises presence support', () => {
    const { adapter } = makeAdapter(makeChat());
    expect(adapter.supportsPresence()).toBe(true);
  });

  it('startTyping emits the composing state', async () => {
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.startTyping('628123456789@c.us');

    expect(presenceCalls(client, 'typing')).toBe(1);

    await adapter.stopTyping('628123456789@c.us');
  });

  it('re-emits the composing state on an interval so it cannot expire server-side', async () => {
    jest.useFakeTimers();
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.startTyping('628123456789@c.us');
    expect(presenceCalls(client, 'typing')).toBe(1);

    // WhatsApp expires 'composing' after 25s; the keepalive must fire well before.
    await jest.advanceTimersByTimeAsync(10_000);
    expect(presenceCalls(client, 'typing')).toBe(2);

    await jest.advanceTimersByTimeAsync(10_000);
    expect(presenceCalls(client, 'typing')).toBe(3);

    await adapter.stopTyping('628123456789@c.us');
  });

  it('stopTyping clears the state and stops the keepalive', async () => {
    jest.useFakeTimers();
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.startTyping('628123456789@c.us');
    await adapter.stopTyping('628123456789@c.us');

    expect(presenceCalls(client, 'stop')).toBe(1);
    const callsAfterStop = presenceCalls(client, 'typing');

    await jest.advanceTimersByTimeAsync(60_000);
    expect(presenceCalls(client, 'typing')).toBe(callsAfterStop);
  });

  it('stopTyping never throws even when the page call rejects', async () => {
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.startTyping('628123456789@c.us');
    // Only the stop call fails, mimicking a page that died mid-typing.
    client.pupPage.evaluate = jest.fn().mockRejectedValue(new Error('page closed'));
    await expect(adapter.stopTyping('628123456789@c.us')).resolves.toBeUndefined();
  });

  // Client.getChatById() resolves the chat as a MODEL, which throws
  // "DataError: Failed to execute 'get' on 'IDBObjectStore'" on current
  // WhatsApp Web builds. That one call silently broke every presence signal,
  // so presence must never depend on it.
  it('never resolves a Chat model for presence', async () => {
    const chat = makeChat();
    const { adapter, getChatById } = makeAdapter(chat);

    await adapter.startTyping('628123456789@c.us');
    await adapter.markSeen('628123456789@c.us');
    await adapter.stopTyping('628123456789@c.us');

    expect(getChatById).not.toHaveBeenCalled();
  });

  it('sends presence using the raw chat id the caller supplied', async () => {
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.startTyping('628123456789@c.us');

    const call = callsOf<[unknown, string, string]>(client.pupPage.evaluate)[0];
    expect(call[1]).toBe('628123456789@c.us');
    expect(call[2]).toBe('typing');
  });

  it('markSeen marks the chat as read via the page util', async () => {
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.markSeen('628123456789@c.us');

    const ids = callsOf<[unknown, string]>(client.pupPage.evaluate).map(c => c[1]);
    expect(ids).toContain('628123456789@c.us');
  });

  it('markSeen surfaces an in-page failure to the caller', async () => {
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);
    client.pupPage.evaluate = jest.fn().mockResolvedValue({ ok: false, error: 'no such chat' });

    await expect(adapter.markSeen('unknown@c.us')).rejects.toThrow('no such chat');
  });

  it('disconnect clears every keepalive', async () => {
    jest.useFakeTimers();
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.startTyping('a@c.us');
    await adapter.startTyping('b@c.us');
    const callsBefore = presenceCalls(client, 'typing');

    await adapter.disconnect();

    // No interval survives teardown — a leaked one would keep hitting a dead page.
    await jest.advanceTimersByTimeAsync(60_000);
    expect(presenceCalls(client, 'typing')).toBe(callsBefore);
  });

  it('the keepalive stops itself if the client goes away mid-typing', async () => {
    jest.useFakeTimers();
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.startTyping('628123456789@c.us');
    Object.assign(adapter as unknown as Record<string, unknown>, {
      status: EngineStatus.DISCONNECTED,
    });

    await jest.advanceTimersByTimeAsync(30_000);
    expect(presenceCalls(client, 'typing')).toBe(1);
  });

  it('starting typing twice for one chat does not stack keepalive intervals', async () => {
    jest.useFakeTimers();
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);

    await adapter.startTyping('628123456789@c.us');
    await adapter.startTyping('628123456789@c.us');
    const callsSoFar = presenceCalls(client, 'typing');

    await jest.advanceTimersByTimeAsync(10_000);

    // Exactly one keepalive tick, not two.
    expect(presenceCalls(client, 'typing')).toBe(callsSoFar + 1);

    await adapter.stopTyping('628123456789@c.us');
  });

  it('throws from startTyping when the client is not ready', async () => {
    const chat = makeChat();
    const { adapter } = makeAdapter(chat);
    Object.assign(adapter as unknown as Record<string, unknown>, {
      status: EngineStatus.DISCONNECTED,
    });

    await expect(adapter.startTyping('a@c.us')).rejects.toThrow('WhatsApp client is not ready');
  });

  it('returns the message id and timestamp on a successful send', async () => {
    const chat = makeChat();
    const { adapter, client } = makeAdapter(chat);
    (client as unknown as { sendMessage: jest.Mock }).sendMessage = jest
      .fn()
      .mockResolvedValue({ id: { _serialized: 'true_x@c.us_ABC' }, timestamp: 1706868000 });

    await expect(adapter.sendTextMessage('x@c.us', 'hi')).resolves.toEqual({
      id: 'true_x@c.us_ABC',
      timestamp: 1706868000,
    });
  });

  describe('send-result recovery from the page store', () => {
    const makeStoreAdapter = (evaluate: jest.Mock) => {
      const chat = makeChat();
      const client = new EventEmitter() as EventEmitter & {
        getChatById: jest.Mock;
        sendMessage: jest.Mock;
        pupPage: { evaluate: jest.Mock };
      };
      client.getChatById = jest.fn().mockResolvedValue(chat);
      client.sendMessage = jest.fn().mockResolvedValue(undefined);
      client.pupPage = { evaluate };
      const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions' });
      Object.assign(adapter as unknown as Record<string, unknown>, { client, status: EngineStatus.READY });
      (adapter as unknown as { setupEventHandlers: () => void }).setupEventHandlers();
      return { adapter, client };
    };

    it('recovers the message id from the page store when events never fire', async () => {
      jest.useFakeTimers();
      const evaluate = jest.fn().mockResolvedValue({ id: 'true_lid_STORE', timestamp: 1706868999 });
      const { adapter } = makeStoreAdapter(evaluate);

      const pending = adapter.sendTextMessage('201021433836@c.us', 'Your OTP is 482910');
      await jest.advanceTimersByTimeAsync(8000);

      await expect(pending).resolves.toEqual({ id: 'true_lid_STORE', timestamp: 1706868999 });
      expect(evaluate).toHaveBeenCalled();
    });

    it('still throws unconfirmed when the store has no match either', async () => {
      jest.useFakeTimers();
      const evaluate = jest.fn().mockResolvedValue(null);
      const { adapter } = makeStoreAdapter(evaluate);

      const pending = adapter.sendTextMessage('x@c.us', 'nope').catch((e: Error) => e);
      await jest.advanceTimersByTimeAsync(8000);

      const err = await pending;
      expect(err).toBeInstanceOf(Error);
    });

    it('survives the page evaluate itself throwing', async () => {
      jest.useFakeTimers();
      const evaluate = jest.fn().mockRejectedValue(new Error('r: r'));
      const { adapter } = makeStoreAdapter(evaluate);

      const pending = adapter.sendTextMessage('x@c.us', 'boom').catch((e: Error) => e);
      await jest.advanceTimersByTimeAsync(8000);

      const err = await pending;
      expect(err).toBeInstanceOf(Error);
    });
  });

  describe('real message id recovery from the page store', () => {
    const makeStore = (evaluate: jest.Mock) => {
      const chat = makeChat();
      const client = new EventEmitter() as EventEmitter & {
        getChatById: jest.Mock;
        sendMessage: jest.Mock;
        pupPage: { evaluate: jest.Mock };
      };
      client.getChatById = jest.fn().mockResolvedValue(chat);
      client.sendMessage = jest.fn().mockResolvedValue(undefined);
      client.pupPage = { evaluate };
      const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions' });
      Object.assign(adapter as unknown as Record<string, unknown>, { client, status: EngineStatus.READY });
      (adapter as unknown as { setupEventHandlers: () => void }).setupEventHandlers();
      return { adapter, client };
    };

    it('returns the real id and ack, marking the send confirmed', async () => {
      jest.useFakeTimers();
      const evaluate = jest
        .fn()
        .mockImplementation((_fn: unknown, _a: unknown, b: unknown) =>
          b === undefined || b === 'typing' || b === 'stop'
            ? Promise.resolve({ ok: true, error: '' })
            : Promise.resolve({ id: 'true_54644986380460@lid_3EB013D2369A09ED8D9469', timestamp: 1785753575, ack: 3 }),
        );
      const { adapter } = makeStore(evaluate);

      const pending = adapter.sendTextMessage('201021433836@c.us', 'Your OTP is: 192890');
      await jest.advanceTimersByTimeAsync(2000);

      const res = await pending;
      expect(res.id).toBe('true_54644986380460@lid_3EB013D2369A09ED8D9469');
      expect(res.timestamp).toBe(1785753575);
      expect(res.ack).toBe(3);
    });

    it('fails clearly when the store never yields a match', async () => {
      jest.useFakeTimers();
      const evaluate = jest
        .fn()
        .mockImplementation((_fn: unknown, _a: unknown, b: unknown) =>
          b === undefined || b === 'typing' || b === 'stop'
            ? Promise.resolve({ ok: true, error: '' })
            : Promise.resolve(null),
        );
      const { adapter } = makeStore(evaluate);

      const pending = adapter.sendTextMessage('x@c.us', 'nothing here').catch((e: Error) => e);
      await jest.advanceTimersByTimeAsync(6000);

      const err = await pending;
      expect(err).toBeInstanceOf(Error);
    });
  });

  it('retries the store lookup before giving up', async () => {
    jest.useFakeTimers();
    const chat = makeChat();
    const client = new EventEmitter() as EventEmitter & {
      getChatById: jest.Mock;
      sendMessage: jest.Mock;
      pupPage: { evaluate: jest.Mock };
    };
    client.getChatById = jest.fn().mockResolvedValue(chat);
    client.sendMessage = jest.fn().mockResolvedValue(undefined);
    let attempts = 0;
    client.pupPage = {
      evaluate: jest.fn().mockImplementation((_fn: unknown, _a: unknown, b: unknown) => {
        if (b === undefined || b === 'typing' || b === 'stop') return Promise.resolve({ ok: true, error: '' });
        attempts += 1;
        // The store only catches up on the third look.
        return Promise.resolve(attempts >= 3 ? { id: 'true_late_ID', timestamp: 42, ack: 1 } : null);
      }),
    };
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions' });
    Object.assign(adapter as unknown as Record<string, unknown>, { client, status: EngineStatus.READY });
    (adapter as unknown as { setupEventHandlers: () => void }).setupEventHandlers();

    const pending = adapter.sendTextMessage('x@c.us', 'late arrival');
    await jest.advanceTimersByTimeAsync(4000);

    await expect(pending).resolves.toMatchObject({ id: 'true_late_ID' });
    expect(attempts).toBeGreaterThanOrEqual(3);
  });
});
