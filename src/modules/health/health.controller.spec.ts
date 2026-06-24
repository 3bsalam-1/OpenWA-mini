import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { ServiceUnavailableException } from '@nestjs/common';
import { HealthController } from './health.controller';

describe('HealthController', () => {
  let controller: HealthController;
  const mainDs = { query: jest.fn() };
  const dataDs = { query: jest.fn() };

  beforeEach(async () => {
    mainDs.query.mockResolvedValue([{ '1': 1 }]);
    dataDs.query.mockResolvedValue([{ '1': 1 }]);

    const module: TestingModule = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        { provide: getDataSourceToken('main'), useValue: mainDs },
        { provide: getDataSourceToken('data'), useValue: dataDs },
      ],
    }).compile();

    controller = module.get<HealthController>(HealthController);
  });

  describe('check', () => {
    it('should return ok status', () => {
      const result = controller.check();
      expect(result.status).toBe('ok');
      expect(result.timestamp).toBeDefined();
    });
  });

  describe('liveness', () => {
    it('should return ok status for liveness probe', () => {
      expect(controller.liveness().status).toBe('ok');
    });
  });

  describe('readiness', () => {
    it('should return ok when both databases respond', async () => {
      const result = await controller.readiness();
      expect(result.status).toBe('ok');
      expect(result.details.main.status).toBe('up');
      expect(result.details.data.status).toBe('up');
    });

    it('should throw 503 when a database is down', async () => {
      dataDs.query.mockRejectedValue(new Error('connection refused'));
      await expect(controller.readiness()).rejects.toThrow(ServiceUnavailableException);
    });
  });
});
