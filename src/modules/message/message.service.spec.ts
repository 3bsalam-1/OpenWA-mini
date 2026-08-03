import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BadRequestException } from '@nestjs/common';
import { MessageService } from './message.service';
import { Message, MessageDirection, MessageStatus } from './entities/message.entity';
import { SessionService } from '../session/session.service';
import { HookManager } from '../../core/hooks';
import { ConfigService } from '@nestjs/config';
import { TypingSimulatorService } from './typing-simulator.service';

const mockEngineResult = { id: 'wa-msg-1', timestamp: 1706868000 };

/** Typed view over a jest mock's recorded calls — avoids `any` member access. */
const callsOf = <T extends unknown[]>(mock: jest.Mock): T[] => {
  const calls: unknown = mock.mock.calls;
  return calls as T[];
};

describe('MessageService', () => {
  let service: MessageService;
  let repository: jest.Mocked<Partial<Repository<Message>>>;
  let sessionService: jest.Mocked<Partial<SessionService>>;
  let hookManager: jest.Mocked<Partial<HookManager>>;
  let mockEngine: { sendTextMessage: jest.Mock };
  let configService: jest.Mocked<Partial<ConfigService>>;
  let typingSimulator: { run: jest.Mock };

  beforeEach(async () => {
    repository = {
      create: jest.fn().mockImplementation((data: Partial<Message>) => ({ id: 'msg-uuid-1', ...data }) as Message),
      save: jest.fn().mockImplementation(msg => Promise.resolve(msg)),
      createQueryBuilder: jest.fn(),
    };

    mockEngine = {
      sendTextMessage: jest.fn().mockResolvedValue(mockEngineResult),
    };

    sessionService = {
      getEngine: jest.fn().mockReturnValue(mockEngine),
      findOne: jest.fn().mockResolvedValue({ id: 'sess-1', phone: '628123456789' }),
    };

    // Echo the payload back, like the real HookManager does when no plugin
    // mutates it. A fixed return value would hide whether sendText actually
    // threads the caller's DTO through the hook chain.
    hookManager = {
      execute: jest
        .fn()
        .mockImplementation((_event: string, data: unknown) => Promise.resolve({ continue: true, data })),
    };

    configService = { get: jest.fn().mockReturnValue(undefined) };

    // Default stub: behaves like the simulator with typing disabled — one send,
    // full text, no waiting. Individual tests override it.
    typingSimulator = {
      run: jest.fn().mockImplementation(async (params: { text: string; send: (c: string) => Promise<unknown> }) => ({
        results: [await params.send(params.text)],
        typingMs: 0,
        chunks: 1,
      })),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MessageService,
        { provide: getRepositoryToken(Message, 'data'), useValue: repository },
        { provide: SessionService, useValue: sessionService },
        { provide: HookManager, useValue: hookManager },
        { provide: ConfigService, useValue: configService },
        { provide: TypingSimulatorService, useValue: typingSimulator },
      ],
    }).compile();

    service = module.get<MessageService>(MessageService);
  });

  // ── sendText ──────────────────────────────────────────────────────

  describe('sendText', () => {
    it('should send text message and return messageId + timestamp', async () => {
      const result = await service.sendText('sess-1', {
        chatId: '628123456789@c.us',
        text: 'Hello',
      });

      expect(result.messageId).toBe('wa-msg-1');
      expect(result.timestamp).toBe(1706868000);
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('628123456789@c.us', 'Hello');
    });

    it('should save outgoing message as pending before sending, then update to sent', async () => {
      await service.sendText('sess-1', {
        chatId: '628123456789@c.us',
        text: 'Hello',
      });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          direction: MessageDirection.OUTGOING,
          type: 'text',
          body: 'Hello',
          status: MessageStatus.PENDING,
        }),
      );
      expect(repository.save).toHaveBeenCalledTimes(2);
    });

    it('should execute message:sending and message:sent hooks', async () => {
      await service.sendText('sess-1', {
        chatId: '628123456789@c.us',
        text: 'Hello',
      });

      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sending',
        expect.objectContaining({ type: 'text' }),
        expect.any(Object),
      );
      expect(hookManager.execute).toHaveBeenCalledWith(
        'message:sent',
        expect.objectContaining({ result: mockEngineResult }),
        expect.any(Object),
      );
    });

    it('should throw BadRequestException when plugin blocks sending', async () => {
      (hookManager.execute as jest.Mock).mockResolvedValueOnce({ continue: false, data: {} });

      await expect(service.sendText('sess-1', { chatId: 'test@c.us', text: 'blocked' })).rejects.toThrow(
        'Message sending blocked by plugin',
      );
    });

    it('should throw BadRequestException if session is not active', async () => {
      (sessionService.getEngine as jest.Mock).mockReturnValue(undefined);

      await expect(service.sendText('inactive', { chatId: 'test@c.us', text: 'hello' })).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ── saveIncomingMessage ───────────────────────────────────────────

  describe('saveIncomingMessage', () => {
    it('should save with INCOMING direction', async () => {
      await service.saveIncomingMessage('sess-1', {
        waMessageId: 'wa-in-1',
        chatId: 'sender@c.us',
        body: 'Hi there',
        type: 'text',
      });

      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'sess-1',
          direction: MessageDirection.INCOMING,
        }),
      );
    });
  });

  describe('sendText typing simulation', () => {
    it('sends exactly one message with byte-identical text when simulation is off', async () => {
      // The backward-compatibility guarantee: TYPING_SIMULATION_ENABLED=false
      // must reproduce today's behaviour exactly.
      configService.get = jest.fn().mockReturnValue({ enabled: false });

      const text = 'Your OTP is 482910. Do not share it.';
      await service.sendText('sess-1', { chatId: '628123456789@c.us', text });

      expect(mockEngine.sendTextMessage).toHaveBeenCalledTimes(1);
      expect(mockEngine.sendTextMessage).toHaveBeenCalledWith('628123456789@c.us', text);
    });

    it('returns only messageId and timestamp when simulation is off', async () => {
      configService.get = jest.fn().mockReturnValue({ enabled: false });

      const result = await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });

      expect(result.messageId).toBe('wa-msg-1');
      expect(result.timestamp).toBe(1706868000);
      expect(result.chunks).toBeUndefined();
      expect(result.typingMs).toBeUndefined();
      expect(result.messageIds).toBeUndefined();
    });

    it('persists the message as PENDING before the simulation runs', async () => {
      const statusesAtSimulationTime: string[] = [];
      typingSimulator.run = jest
        .fn()
        .mockImplementation(async (params: { text: string; send: (c: string) => Promise<unknown> }) => {
          statusesAtSimulationTime.push(...callsOf<[Message]>(repository.save as jest.Mock).map(c => c[0].status));
          return { results: [await params.send(params.text)], typingMs: 1234, chunks: 1 };
        });

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });

      expect(statusesAtSimulationTime[0]).toBe(MessageStatus.PENDING);
    });

    it('reports typingMs and chunks when simulation is enabled', async () => {
      configService.get = jest.fn().mockReturnValue({ enabled: true });
      typingSimulator.run = jest.fn().mockResolvedValue({
        results: [
          { id: 'wa-1', timestamp: 111 },
          { id: 'wa-2', timestamp: 222 },
        ],
        typingMs: 4200,
        chunks: 2,
      });

      const result = await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'A. B.' });

      expect(result.messageId).toBe('wa-1');
      expect(result.timestamp).toBe(111);
      expect(result.messageIds).toEqual(['wa-1', 'wa-2']);
      expect(result.typingMs).toBe(4200);
      expect(result.chunks).toBe(2);
    });

    it('passes request overrides through to the resolved options', async () => {
      configService.get = jest.fn().mockReturnValue({ enabled: false, wpm: 45 });

      await service.sendText('sess-1', {
        chatId: '628123456789@c.us',
        text: 'Hello',
        typing: { enabled: true, wpm: 90 },
      });

      const params = callsOf<[{ options: { enabled: boolean; wpm: number } }]>(typingSimulator.run)[0][0];
      expect(params.options.enabled).toBe(true);
      expect(params.options.wpm).toBe(90);
    });

    it('lets session config override env config', async () => {
      configService.get = jest.fn().mockReturnValue({ enabled: true, wpm: 45 });
      sessionService.findOne = jest
        .fn()
        .mockResolvedValue({ id: 'sess-1', phone: '628123456789', config: { typing: { wpm: 20 } } });

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });

      const params = callsOf<[{ options: { wpm: number } }]>(typingSimulator.run)[0][0];
      expect(params.options.wpm).toBe(20);
    });

    it('fires message:typing:start and message:typing:stop hooks', async () => {
      const plan = { totalMs: 1000, chunks: ['x'], preDelayMs: 0, chunkMs: [1000] };
      typingSimulator.run = jest
        .fn()
        .mockImplementation(
          async (params: {
            text: string;
            send: (c: string) => Promise<unknown>;
            onTypingStart?: (p: unknown) => Promise<void>;
            onTypingStop?: (p: unknown) => Promise<void>;
          }) => {
            await params.onTypingStart?.(plan);
            const result = await params.send(params.text);
            await params.onTypingStop?.(plan);
            return { results: [result], typingMs: 1000, chunks: 1 };
          },
        );

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });

      const events = callsOf<[string]>(hookManager.execute as jest.Mock).map(c => c[0]);
      expect(events).toContain('message:typing:start');
      expect(events).toContain('message:typing:stop');
      expect(events.indexOf('message:typing:start')).toBeLessThan(events.indexOf('message:sent'));
    });

    it('preserves the existing hook order around the simulation', async () => {
      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });

      const events = callsOf<[string]>(hookManager.execute as jest.Mock).map(c => c[0]);
      expect(events[0]).toBe('message:sending');
      expect(events[events.length - 1]).toBe('message:sent');
    });

    it('marks the message FAILED and fires message:failed when the simulation aborts', async () => {
      typingSimulator.run = jest.fn().mockRejectedValue(new Error('Typing simulation aborted'));

      await expect(service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' })).rejects.toThrow(
        BadRequestException,
      );

      const saved = callsOf<[Message]>(repository.save as jest.Mock).map(c => c[0].status);
      expect(saved).toContain(MessageStatus.FAILED);
      const events = callsOf<[string]>(hookManager.execute as jest.Mock).map(c => c[0]);
      expect(events).toContain('message:failed');
    });

    it('records chunk metadata on the persisted message when chunked', async () => {
      configService.get = jest.fn().mockReturnValue({ enabled: true });
      typingSimulator.run = jest.fn().mockResolvedValue({
        results: [
          { id: 'wa-1', timestamp: 111 },
          { id: 'wa-2', timestamp: 222 },
        ],
        typingMs: 4200,
        chunks: 2,
      });

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'A. B.' });

      const saved = callsOf<[Message]>(repository.save as jest.Mock).map(c => c[0]);
      const sent = saved.find(m => m.status === MessageStatus.SENT);
      expect(sent?.metadata).toMatchObject({ messageIds: ['wa-1', 'wa-2'], chunks: 2, typingMs: 4200 });
    });
  });

  // Uses the REAL TypingSimulatorService (with a fake clock) rather than a mock,
  // so this proves the adapter/simulator/service layers actually compose.
  describe('sendText with the real simulator and a fake clock', () => {
    let realService: MessageService;
    let sleepCalls: number[];
    let engine: {
      sendTextMessage: jest.Mock;
      supportsPresence: jest.Mock;
      startTyping: jest.Mock;
      stopTyping: jest.Mock;
      markSeen: jest.Mock;
    };

    const build = async (typingConfig: Record<string, unknown>): Promise<void> => {
      sleepCalls = [];
      const clock = {
        sleep: (ms: number): Promise<void> => {
          sleepCalls.push(ms);
          return Promise.resolve();
        },
        random: () => 0.5,
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          MessageService,
          { provide: getRepositoryToken(Message, 'data'), useValue: repository },
          {
            provide: SessionService,
            useValue: { ...sessionService, getEngine: jest.fn().mockReturnValue(engine) },
          },
          { provide: HookManager, useValue: hookManager },
          { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(typingConfig) } },
          { provide: TypingSimulatorService, useValue: new TypingSimulatorService(clock) },
        ],
      }).compile();

      realService = module.get<MessageService>(MessageService);
    };

    beforeEach(async () => {
      engine = {
        sendTextMessage: jest.fn().mockResolvedValue(mockEngineResult),
        supportsPresence: jest.fn().mockReturnValue(true),
        startTyping: jest.fn().mockResolvedValue(undefined),
        stopTyping: jest.fn().mockResolvedValue(undefined),
        markSeen: jest.fn().mockResolvedValue(undefined),
      };
      await build({ enabled: true });
    });

    it('signals typing, waits a content-proportional time, then sends', async () => {
      await realService.sendText('sess-1', {
        chatId: '628123456789@c.us',
        text: 'Hello there, this is a reasonably long message to type out.',
      });

      expect(engine.startTyping).toHaveBeenCalledWith('628123456789@c.us');
      expect(engine.stopTyping).toHaveBeenCalledWith('628123456789@c.us');
      expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
      // A pre-delay plus a typing wait.
      expect(sleepCalls.length).toBe(2);
      expect(sleepCalls[0]).toBeGreaterThan(0);
      expect(sleepCalls[1]).toBeGreaterThan(0);
    });

    it('waits longer for longer text', async () => {
      await realService.sendText('sess-1', { chatId: 'a@c.us', text: 'Hi' });
      const shortWait = sleepCalls[1];

      sleepCalls.length = 0;
      await realService.sendText('sess-1', { chatId: 'a@c.us', text: 'x'.repeat(200) });
      const longWait = sleepCalls[1];

      expect(longWait).toBeGreaterThan(shortWait);
    });

    it('applies typing to group chats too', async () => {
      await realService.sendText('sess-1', { chatId: '12036300000@g.us', text: 'Announcement for the group.' });

      expect(engine.startTyping).toHaveBeenCalledWith('12036300000@g.us');
      expect(engine.stopTyping).toHaveBeenCalledWith('12036300000@g.us');
    });

    it('never exceeds the total budget for a very long message', async () => {
      await realService.sendText('sess-1', { chatId: 'a@c.us', text: 'x'.repeat(4000) });

      const total = sleepCalls.reduce((sum, ms) => sum + ms, 0);
      expect(total).toBeLessThanOrEqual(12000);
    });

    it('never exceeds the total budget even when chunking is on', async () => {
      await build({ enabled: true, chunk: true, chunkMaxChars: 40 });
      const text = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(' ');

      await realService.sendText('sess-1', { chatId: 'a@c.us', text });

      const total = sleepCalls.reduce((sum, ms) => sum + ms, 0);
      expect(total).toBeLessThanOrEqual(12000);
      expect(engine.sendTextMessage.mock.calls.length).toBeGreaterThan(1);
    });

    it('delivers every chunk, losing no words', async () => {
      await build({ enabled: true, chunk: true, chunkMaxChars: 40 });
      const text = 'First sentence here. Second sentence here. Third sentence here.';

      await realService.sendText('sess-1', { chatId: 'a@c.us', text });

      const delivered = callsOf<[string, string]>(engine.sendTextMessage)
        .map(c => c[1])
        .join(' ');
      expect(delivered.split(/\s+/)).toEqual(text.split(/\s+/));
    });

    it('still delivers when the engine has no presence support', async () => {
      engine.supportsPresence.mockReturnValue(false);

      const result = await realService.sendText('sess-1', { chatId: 'a@c.us', text: 'Hello' });

      expect(result.messageId).toBe('wa-msg-1');
      expect(engine.startTyping).not.toHaveBeenCalled();
      expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
    });

    it('sends with zero waiting and no presence when disabled via config', async () => {
      await build({ enabled: false });

      const text = 'Your OTP is 482910.';
      await realService.sendText('sess-1', { chatId: 'a@c.us', text });

      expect(sleepCalls).toEqual([]);
      expect(engine.startTyping).not.toHaveBeenCalled();
      expect(engine.stopTyping).not.toHaveBeenCalled();
      expect(engine.sendTextMessage).toHaveBeenCalledTimes(1);
      expect(engine.sendTextMessage).toHaveBeenCalledWith('a@c.us', text);
    });
  });

  describe('send path query cost', () => {
    it('looks the session up exactly once per send when typing is off', async () => {
      configService.get = jest.fn().mockReturnValue({ enabled: false });

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Your OTP is 482910' });

      // Enabling this feature must not add a second lookup to the OTP path.
      expect(sessionService.findOne).toHaveBeenCalledTimes(1);
    });

    it('looks the session up exactly once per send when typing is on', async () => {
      configService.get = jest.fn().mockReturnValue({ enabled: true });

      await service.sendText('sess-1', { chatId: '628123456789@c.us', text: 'Hello' });

      expect(sessionService.findOne).toHaveBeenCalledTimes(1);
    });

    it('records partial delivery when a chunked send fails midway', async () => {
      configService.get = jest.fn().mockReturnValue({ enabled: true });
      const { PartialSendError } =
        jest.requireActual<typeof import('./typing-simulator.service')>('./typing-simulator.service');
      typingSimulator.run = jest
        .fn()
        .mockRejectedValue(new PartialSendError(new Error('link down'), [{ id: 'wa-1' }, { id: 'wa-2' }]));

      await expect(service.sendText('sess-1', { chatId: 'a@c.us', text: 'A. B. C.' })).rejects.toThrow('link down');

      const saved = callsOf<[Message]>(repository.save as jest.Mock).map(c => c[0]);
      const failed = saved.find(m => m.status === MessageStatus.FAILED);
      expect(failed?.metadata).toMatchObject({ partialDelivery: true, messageIds: ['wa-1', 'wa-2'] });
    });
  });

  describe('delivery status refresh from acks', () => {
    const ackMessages = (rows: Partial<Message>[]) => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getManyAndCount: jest.fn().mockResolvedValue([rows as Message[], rows.length]),
      };
      (repository.createQueryBuilder as jest.Mock).mockReturnValue(qb);
      return qb;
    };

    it('promotes sent -> delivered when the engine reports ack 2', async () => {
      const row = {
        id: 'm1',
        waMessageId: 'true_x_A',
        chatId: 'a@c.us',
        status: MessageStatus.SENT,
        direction: MessageDirection.OUTGOING,
      } as Message;
      ackMessages([row]);
      mockEngine.getMessageAcks = jest.fn().mockResolvedValue({ true_x_A: 2 });

      const res = await service.getMessages('sess-1', { chatId: 'a@c.us' });

      expect(res.messages[0].status).toBe(MessageStatus.DELIVERED);
      expect(repository.save).toHaveBeenCalled();
    });

    it('promotes to read on ack 3', async () => {
      const row = {
        id: 'm1',
        waMessageId: 'true_x_A',
        chatId: 'a@c.us',
        status: MessageStatus.SENT,
        direction: MessageDirection.OUTGOING,
      } as Message;
      ackMessages([row]);
      mockEngine.getMessageAcks = jest.fn().mockResolvedValue({ true_x_A: 3 });

      const res = await service.getMessages('sess-1', { chatId: 'a@c.us' });

      expect(res.messages[0].status).toBe(MessageStatus.READ);
    });

    it('never downgrades a status', async () => {
      const row = {
        id: 'm1',
        waMessageId: 'true_x_A',
        chatId: 'a@c.us',
        status: MessageStatus.READ,
        direction: MessageDirection.OUTGOING,
      } as Message;
      ackMessages([row]);
      mockEngine.getMessageAcks = jest.fn().mockResolvedValue({ true_x_A: 1 });

      const res = await service.getMessages('sess-1', { chatId: 'a@c.us' });

      expect(res.messages[0].status).toBe(MessageStatus.READ);
      expect(repository.save).not.toHaveBeenCalled();
    });

    it('skips synthetic ids, which can never match an ack', async () => {
      const row = {
        id: 'm1',
        waMessageId: 'unconfirmed:abc',
        chatId: 'a@c.us',
        status: MessageStatus.SENT,
        direction: MessageDirection.OUTGOING,
      } as Message;
      ackMessages([row]);
      mockEngine.getMessageAcks = jest.fn().mockResolvedValue({ true_x_A: 3 });

      const res = await service.getMessages('sess-1', { chatId: 'a@c.us' });

      expect(res.messages[0].status).toBe(MessageStatus.SENT);
    });

    it('is a no-op when the engine cannot report acks', async () => {
      const row = {
        id: 'm1',
        waMessageId: 'true_x_A',
        chatId: 'a@c.us',
        status: MessageStatus.SENT,
        direction: MessageDirection.OUTGOING,
      } as Message;
      ackMessages([row]);
      delete (mockEngine as { getMessageAcks?: unknown }).getMessageAcks;

      const res = await service.getMessages('sess-1', { chatId: 'a@c.us' });

      expect(res.messages[0].status).toBe(MessageStatus.SENT);
    });

    it('never fails the read when the ack lookup throws', async () => {
      const row = {
        id: 'm1',
        waMessageId: 'true_x_A',
        chatId: 'a@c.us',
        status: MessageStatus.SENT,
        direction: MessageDirection.OUTGOING,
      } as Message;
      ackMessages([row]);
      mockEngine.getMessageAcks = jest.fn().mockRejectedValue(new Error('page closed'));

      await expect(service.getMessages('sess-1', { chatId: 'a@c.us' })).resolves.toBeDefined();
    });
  });
});
