import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BulkMessageService } from './bulk-message.service';
import { MessageBatch, BatchStatus } from './entities/message-batch.entity';
import { SessionService } from '../session/session.service';

describe('BulkMessageService', () => {
  let service: BulkMessageService;
  let batchRepo: { find: jest.Mock; save: jest.Mock; findOne: jest.Mock; create: jest.Mock };

  beforeEach(async () => {
    batchRepo = {
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockImplementation((b: unknown) => Promise.resolve(b)),
      findOne: jest.fn(),
      create: jest.fn(),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        BulkMessageService,
        { provide: getRepositoryToken(MessageBatch, 'data'), useValue: batchRepo },
        { provide: SessionService, useValue: { getEngine: jest.fn() } },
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
});
