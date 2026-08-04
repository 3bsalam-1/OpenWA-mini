/** Minimal logger surface, so this can be unit tested without Nest. */
export interface ProcessSafetyLogger {
  error(message: string, trace?: string): void;
}

/**
 * Keep the API alive when a detached promise rejects.
 *
 * whatsapp-web.js attaches async handlers directly to Puppeteer events — most
 * notably `pupPage.on('framenavigated', async () => { ... await this.inject() })`
 * (Client.js). Nothing awaits those handlers, so when the browser is torn down
 * underneath one (a LOGOUT-triggered reconnect destroying the old engine, for
 * example) it rejects with "Execution context was destroyed" and, since Node 15,
 * an unhandled rejection terminates the process.
 *
 * A caller-side try/catch cannot help: the rejection was never in our promise
 * chain. For an OTP gateway, one session's browser dying must not take down
 * every other session with it — so log it loudly and keep serving.
 *
 * `uncaughtException` is treated differently on purpose: process state may be
 * corrupt afterwards, so it is logged and handed to the supervisor to restart.
 *
 * @returns a function that removes the handlers (used by tests).
 */
export function registerProcessSafetyHandlers(logger: ProcessSafetyLogger): () => void {
  const onUnhandledRejection = (reason: unknown): void => {
    const message = reason instanceof Error ? reason.message : String(reason);
    const trace = reason instanceof Error ? reason.stack : undefined;
    logger.error(
      `Unhandled promise rejection (process kept alive): ${message}`,
      trace ?? '(no stack — rejection reason was not an Error)',
    );
  };

  const onUncaughtException = (error: Error): void => {
    logger.error(`Uncaught exception — shutting down: ${error.message}`, error.stack);
    process.exit(1);
  };

  process.on('unhandledRejection', onUnhandledRejection);
  process.on('uncaughtException', onUncaughtException);

  return () => {
    process.off('unhandledRejection', onUnhandledRejection);
    process.off('uncaughtException', onUncaughtException);
  };
}
