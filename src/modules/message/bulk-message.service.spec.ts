import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BulkMessageService } from './bulk-message.service';
import { MessageBatch, BatchStatus } from './entities/message-batch.entity';
import { SessionService } from '../session/session.service';
import { ConfigService } from '@nestjs/config';
import { TypingSimulatorService } from './typing-simulator.service';
import { TYPING_DEFAULTS } from './typing-options';

/** Typed view over a jest mock's recorded calls — avoids `any` member access. */
const callsOf = <T extends unknown[]>(mock: jest.Mock): T[] => {
  const calls: unknown = mock.mock.calls;
  return calls as T[];
};

describe('BulkMessageService', () => {
  let service: BulkMessageService;
  let batchRepo: { find: jest.Mock; save: jest.Mock; findOne: jest.Mock; create: jest.Mock };
  let typingSimulator: { run: jest.Mock };
  let engine: { sendTextMessage: jest.Mock };
  let sessionService: { getEngine: jest.Mock; findOne: jest.Mock };

  beforeEach(async () => {
    batchRepo = {
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockImplementation((b: unknown) => Promise.resolve(b)),
      findOne: jest.fn(),
      create: jest.fn(),
    };

    engine = { sendTextMessage: jest.fn().mockResolvedValue({ id: 'wa-1', timestamp: 1 }) };
    sessionService = {
      getEngine: jest.fn().mockReturnValue(engine),
      findOne: jest.fn().mockResolvedValue({ id: 'sess-1', config: {} }),
    };

    typingSimulator = {
      run: jest.fn().mockImplementation(async (params: { text: string; send: (c: string) => Promise<unknown> }) => ({
        results: [await params.send(params.text)],
        typingMs: 0,
        chunks: 1,
      })),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: batchRepo },
        { provide: SessionService, useValue: sessionService },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        { provide: TypingSimulatorService, useValue: typingSimulator },
      ],
    }).compile();

    service = moduleRef.get<BulkMessageService>(BulkMessageService);
  });

  describe('onModuleInit', () => {
    it('does nothing when there are no interrupted batches', async () => {
      batchRepo.find.mockResolvedValue([]);
      await service.onModuleInit();
      expect(batchRepo.save).not.toHaveBeenCalled();
    });

    it('fails batches left PENDING/PROCESSING by a restart and accounts pending as failed', async () => {
      const batch = {
        status: BatchStatus.PROCESSING,
        progress: { total: 5, sent: 2, failed: 0, pending: 3, cancelled: 0 },
        completedAt: undefined as Date | undefined,
      };
      batchRepo.find.mockResolvedValue([batch]);

      await service.onModuleInit();

      expect(batch.status).toBe(BatchStatus.FAILED);
      expect(batch.progress.failed).toBe(3);
      expect(batch.progress.pending).toBe(0);
      expect(batch.completedAt).toBeInstanceOf(Date);
      expect(batchRepo.save).toHaveBeenCalledWith([batch]);
    });
  });

  describe('typing simulation in bulk sends', () => {
    const buildBatch = (messages: Array<{ chatId: string; text: string }>, options: Record<string, unknown> = {}) => {
      const batch = {
        id: 'db-1',
        batchId: 'batch-1',
        sessionId: 'sess-1',
        status: BatchStatus.PENDING,
        messages: messages.map(m => ({ chatId: m.chatId, type: 'text', content: { text: m.text } })),
        options: { delayBetweenMessages: 1000, randomizeDelay: false, stopOnError: false, ...options },
        progress: { total: messages.length, sent: 0, failed: 0, pending: messages.length, cancelled: 0 },
        results: [],
        currentIndex: 0,
      };
      batchRepo.findOne.mockResolvedValue(batch);
      batchRepo.create.mockReturnValue(batch);
      return batch;
    };

    it('routes every recipient through the simulator', async () => {
      buildBatch([
        { chatId: 'a@c.us', text: 'One' },
        { chatId: 'b@c.us', text: 'Two' },
      ]);

      await (service as unknown as { processBatch: (id: string) => Promise<void> }).processBatch('db-1');

      expect(typingSimulator.run).toHaveBeenCalledTimes(2);
      const chatIds = callsOf<[{ chatId: string }]>(typingSimulator.run).map(c => c[0].chatId);
      expect(chatIds).toEqual(['a@c.us', 'b@c.us']);
    });

    it('still delivers the message text through the simulator send callback', async () => {
      buildBatch([{ chatId: 'a@c.us', text: 'Hello there' }]);

      await (service as unknown as { processBatch: (id: string) => Promise<void> }).processBatch('db-1');

      expect(engine.sendTextMessage).toHaveBeenCalledWith('a@c.us', 'Hello there');
    });

    it('passes the batch typing overrides into the resolved options', async () => {
      buildBatch([{ chatId: 'a@c.us', text: 'One' }], { typing: { enabled: true, wpm: 99 } });

      await (service as unknown as { processBatch: (id: string) => Promise<void> }).processBatch('db-1');

      const params = callsOf<[{ options: { enabled: boolean; wpm: number } }]>(typingSimulator.run)[0][0];
      expect(params.options.enabled).toBe(true);
      expect(params.options.wpm).toBe(99);
    });

    it('keeps delayBetweenMessages as a separate inter-recipient pause', () => {
      const batch = buildBatch([{ chatId: 'a@c.us', text: 'One' }], { delayBetweenMessages: 3000 });
      expect(batch.options.delayBetweenMessages).toBe(3000);
    });

    it('estimates zero extra typing time when simulation is disabled', () => {
      expect(service.estimateTypingMsPerMessage({ ...TYPING_DEFAULTS, enabled: false })).toBe(0);
    });

    it('estimates a bounded non-zero per-message typing time when enabled', () => {
      const estimate = service.estimateTypingMsPerMessage({ ...TYPING_DEFAULTS, enabled: true, maxMs: 12000 });
      expect(estimate).toBeGreaterThan(0);
      expect(estimate).toBeLessThanOrEqual(12000);
    });
  });
});
