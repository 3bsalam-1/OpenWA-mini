import { registerProcessSafetyHandlers } from './process-safety';

describe('registerProcessSafetyHandlers', () => {
  let logged: Array<{ message: string; trace?: string }>;
  let logger: { error: jest.Mock };
  let exit: jest.SpyInstance;
  let cleanup: () => void;

  beforeEach(() => {
    logged = [];
    logger = {
      error: jest.fn().mockImplementation((message: string, trace?: string) => {
        logged.push({ message, trace });
      }),
    };
    exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    cleanup = registerProcessSafetyHandlers(logger);
  });

  afterEach(() => {
    cleanup();
    exit.mockRestore();
  });

  // The crash this exists for: whatsapp-web.js attaches an async 'framenavigated'
  // handler that calls inject(); when the browser is torn down (e.g. after a
  // LOGOUT-triggered reconnect) that promise rejects with "Execution context was
  // destroyed". Nothing awaits it, so Node's default behaviour kills the API.
  it('keeps the process alive on an unhandled rejection', () => {
    process.emit('unhandledRejection', new Error('Execution context was destroyed'), Promise.resolve());

    expect(logged[0].message).toMatch(/unhandled promise rejection/i);
    expect(logged[0].message).toMatch(/Execution context was destroyed/);
    expect(exit).not.toHaveBeenCalled();
  });

  it('records the stack so the detached source is diagnosable', () => {
    const err = new Error('boom');
    process.emit('unhandledRejection', err, Promise.resolve());

    expect(logged[0].trace).toContain('Error: boom');
  });

  it('handles a non-Error rejection reason without throwing', () => {
    expect(() => process.emit('unhandledRejection', 'plain string', Promise.resolve())).not.toThrow();
    expect(logged[0].message).toMatch(/plain string/);
    expect(exit).not.toHaveBeenCalled();
  });

  it('logs and exits non-zero on an uncaught exception', () => {
    // Distinct from a rejection: process state may be corrupt, so hand over to
    // the supervisor rather than limping on.
    process.emit('uncaughtException', new Error('fatal'));

    expect(logged[0].message).toMatch(/uncaught exception/i);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('removes only its own listeners on cleanup', () => {
    const before = process.listenerCount('unhandledRejection');
    cleanup();
    expect(process.listenerCount('unhandledRejection')).toBe(before - 1);
    cleanup = () => undefined;
  });
});
