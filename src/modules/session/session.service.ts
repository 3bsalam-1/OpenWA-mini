import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, In, DataSource } from 'typeorm';
import { Session, SessionStatus } from './entities/session.entity';
import { CreateSessionDto } from './dto';
import { EngineFactory } from '../../engine/engine.factory';
import { IWhatsAppEngine, EngineStatus } from '../../engine/interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';
import { HookManager } from '../../core/hooks';

interface ReconnectState {
  attempts: number;
  timer: NodeJS.Timeout | null;
  maxAttempts: number;
  baseDelay: number;
}

@Injectable()
export class SessionService implements OnModuleDestroy, OnModuleInit {
  private readonly logger = createLogger('SessionService');

  private engines: Map<string, IWhatsAppEngine> = new Map();
  private reconnectStates: Map<string, ReconnectState> = new Map();
  // Watchdog timers that fail a session if it hangs in a transient state
  // (e.g. whatsapp-web.js stuck on the "authenticating"/loading screen).
  private settleTimers: Map<string, NodeJS.Timeout> = new Map();
  /** Settle retries consumed per session; reset whenever a session settles. */
  private readonly settleRetries: Map<string, number> = new Map();
  private static readonly MAX_SETTLE_RETRIES = 1;
  private readonly settleTimeoutMs = parseInt(process.env.SESSION_SETTLE_TIMEOUT_MS || '90000', 10);

  constructor(
    @InjectRepository(Session, 'data')
    private readonly sessionRepository: Repository<Session>,
    @InjectDataSource('data')
    private readonly dataSource: DataSource,
    private readonly engineFactory: EngineFactory,
    private readonly hookManager: HookManager,
  ) {}

  async onModuleInit(): Promise<void> {
    const activeStatuses = [
      SessionStatus.READY,
      SessionStatus.INITIALIZING,
      SessionStatus.QR_READY,
      SessionStatus.AUTHENTICATING,
    ];

    const previouslyActive = await this.sessionRepository.find({
      where: { status: In(activeStatuses) },
    });

    const result = await this.sessionRepository.update(
      { status: In(activeStatuses) },
      { status: SessionStatus.DISCONNECTED },
    );

    if (result.affected && result.affected > 0) {
      this.logger.log(`Reset ${result.affected} session(s) to disconnected on startup`, {
        action: 'startup_reset',
        affected: result.affected,
      });

      for (const session of previouslyActive) {
        this.logger.log(`Auto-starting session: ${session.name}`, {
          sessionId: session.id,
          action: 'auto_start',
        });
        try {
          await this.start(session.id);
        } catch (error) {
          this.logger.error(`Failed to auto-start session: ${session.name}`, (error as Error).message, {
            sessionId: session.id,
            action: 'auto_start_failed',
          });
        }
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    for (const [sessionId, engine] of this.engines) {
      this.logger.log(`Destroying engine for session ${sessionId}`, {
        sessionId,
        action: 'shutdown',
      });
      await engine.destroy();
    }
    this.engines.clear();

    for (const [, state] of this.reconnectStates) {
      if (state.timer) {
        clearTimeout(state.timer);
      }
    }
    this.reconnectStates.clear();

    for (const timer of this.settleTimers.values()) {
      clearTimeout(timer);
    }
    this.settleTimers.clear();
    this.settleRetries.clear();
  }

  async create(dto: CreateSessionDto): Promise<Session> {
    const existing = await this.sessionRepository.findOne({
      where: { name: dto.name },
    });

    if (existing) {
      throw new ConflictException(`Session with name '${dto.name}' already exists`);
    }

    const session = this.sessionRepository.create({
      name: dto.name,
      config: dto.config || {},
      proxyUrl: dto.proxyUrl || null,
      proxyType: dto.proxyType || null,
      status: SessionStatus.CREATED,
    });

    const saved = await this.dataSource.transaction(async manager => {
      return await manager.save(session);
    });
    this.logger.log(`Session created: ${saved.name}`, { sessionId: saved.id, action: 'create' });

    await this.hookManager.execute('session:created', saved, {
      sessionId: saved.id,
      source: 'SessionService',
    });

    return saved;
  }

  async findAll(): Promise<Session[]> {
    return this.sessionRepository.find({ order: { createdAt: 'DESC' } });
  }

  async findOne(id: string): Promise<Session> {
    const session = await this.sessionRepository.findOne({ where: { id } });
    if (!session) {
      throw new NotFoundException(`Session with id '${id}' not found`);
    }
    return session;
  }

  async findByName(name: string): Promise<Session> {
    const session = await this.sessionRepository.findOne({ where: { name } });
    if (!session) {
      throw new NotFoundException(`Session with name '${name}' not found`);
    }
    return session;
  }

  async delete(id: string): Promise<void> {
    const session = await this.findOne(id);

    this.cancelReconnect(id);

    const engine = this.engines.get(id);
    if (engine) {
      await engine.destroy();
      this.engines.delete(id);
    }

    await this.hookManager.execute(
      'session:deleted',
      { id: session.id, name: session.name, phone: session.phone, pushName: session.pushName },
      { sessionId: id, source: 'SessionService' },
    );

    await this.dataSource.transaction(async manager => {
      await manager.remove(session);
    });
    this.logger.log(`Session deleted: ${session.name}`, { sessionId: id, action: 'delete' });
  }

  async start(id: string): Promise<Session> {
    const session = await this.findOne(id);

    if (this.engines.has(id)) {
      throw new BadRequestException('Session is already started');
    }

    await this.hookManager.execute('session:starting', { sessionId: id }, { sessionId: id, source: 'SessionService' });

    const config = session.config as { maxReconnectAttempts?: number; reconnectBaseDelay?: number } | null;
    this.reconnectStates.set(id, {
      attempts: 0,
      timer: null,
      maxAttempts: config?.maxReconnectAttempts ?? 5,
      baseDelay: config?.reconnectBaseDelay ?? 5000,
    });

    await this.initializeEngine(id, session);
    return this.findOne(id);
  }

  private async initializeEngine(id: string, session: Session): Promise<void> {
    this.logger.log(`Initializing engine for session: ${session.name}`, {
      sessionId: id,
      action: 'engine_init',
      proxyEnabled: !!session.proxyUrl,
    });

    const engine = this.engineFactory.create({
      sessionId: session.name,
      proxyUrl: session.proxyUrl || undefined,
      proxyType: session.proxyType || undefined,
    });
    this.engines.set(id, engine);

    // Set INITIALIZING *before* initialize(): whatsapp-web.js resolves initialize()
    // right after emitting the QR, so setting it afterwards would overwrite the
    // qr_ready (or later) status that the engine callbacks set during startup.
    await this.updateStatus(id, SessionStatus.INITIALIZING);

    await engine.initialize({
      onQRCode: (): void => {
        this.logger.log('QR code generated', { sessionId: id, action: 'qr_generated' });
        void this.hookManager.execute('session:qr', { sessionId: id }, { sessionId: id, source: 'Engine' });
        void this.updateStatus(id, SessionStatus.QR_READY);
      },
      onReady: (phone: string, pushName: string): void => {
        this.logger.log(`Session ready: ${phone}`, { sessionId: id, phone, pushName, action: 'ready' });
        void this.hookManager.execute('session:ready', { phone, pushName }, { sessionId: id, source: 'Engine' });

        const reconnectState = this.reconnectStates.get(id);
        if (reconnectState) {
          reconnectState.attempts = 0;
        }

        void this.sessionRepository.update(id, {
          status: SessionStatus.READY,
          phone,
          pushName,
          connectedAt: new Date(),
          lastActiveAt: new Date(),
        });
      },
      onMessage: (message): void => {
        this.logger.debug(`Message received from ${message.from}`, {
          sessionId: id,
          messageId: message.id,
          from: message.from,
          action: 'message_received',
        });
        void this.sessionRepository.update(id, { lastActiveAt: new Date() });
        const messageData = { ...message };

        void this.hookManager.execute('message:received', messageData, { sessionId: id, source: 'Engine' });
      },
      onDisconnected: (reason: string): void => {
        this.logger.warn(`Session disconnected: ${reason}`, { sessionId: id, reason, action: 'disconnected' });
        void this.hookManager.execute('session:disconnected', { reason }, { sessionId: id, source: 'Engine' });
        void this.updateStatus(id, SessionStatus.DISCONNECTED);

        if (SessionService.isUnrecoverableDisconnect(reason)) {
          // The device was unlinked (or auth was rejected): no amount of
          // reconnecting can restore this session — it needs a fresh QR scan.
          // Retrying is not merely futile, it re-enters the whatsapp-web.js
          // teardown path whose detached 'framenavigated' handler rejects with
          // "Execution context was destroyed" once the browser is gone.
          this.logger.warn(`Session requires re-authentication after '${reason}' — not reconnecting`, {
            sessionId: id,
            reason,
            action: 'reauth_required',
          });
          void this.teardownEngine(id);
          return;
        }

        this.scheduleReconnect(id, session);
      },
      onStateChanged: (engineState: EngineStatus): void => {
        const statusMap: Record<EngineStatus, SessionStatus> = {
          [EngineStatus.DISCONNECTED]: SessionStatus.DISCONNECTED,
          [EngineStatus.INITIALIZING]: SessionStatus.INITIALIZING,
          [EngineStatus.QR_READY]: SessionStatus.QR_READY,
          [EngineStatus.AUTHENTICATING]: SessionStatus.AUTHENTICATING,
          [EngineStatus.READY]: SessionStatus.READY,
          [EngineStatus.FAILED]: SessionStatus.FAILED,
        };
        const newStatus = statusMap[engineState];
        if (newStatus) {
          // Arm the watchdog while transient; clear it once settled. QR_READY is
          // "settled" (legitimately waiting for the user to scan), so it does not
          // count as stuck.
          if (newStatus === SessionStatus.INITIALIZING || newStatus === SessionStatus.AUTHENTICATING) {
            this.armSettleTimer(id);
          } else {
            // Settled (ready / qr_ready / disconnected): stop the watchdog and
            // restore the retry budget for any future stall.
            this.clearSettleTimer(id);
            this.settleRetries.delete(id);
          }
          void this.updateStatus(id, newStatus);
        }
      },
    });
  }

  private armSettleTimer(id: string): void {
    this.clearSettleTimer(id);
    this.settleTimers.set(
      id,
      setTimeout(() => {
        void this.handleStuckSession(id);
      }, this.settleTimeoutMs),
    );
  }

  private clearSettleTimer(id: string): void {
    const timer = this.settleTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.settleTimers.delete(id);
    }
  }

  // Fail a session that never finished initializing/authenticating. Without this,
  // a whatsapp-web.js loading hang pins a Chromium forever and (with auto-start)
  // re-hangs on every restart. Marking it FAILED frees the engine and stops the
  // auto-start loop (FAILED sessions are not auto-started).
  private async handleStuckSession(id: string): Promise<void> {
    this.settleTimers.delete(id);
    const seconds = Math.round(this.settleTimeoutMs / 1000);

    // Tear the stalled engine down first either way — its Chromium is wedged.
    const engine = this.engines.get(id);
    if (engine) {
      try {
        await engine.destroy();
      } catch (error) {
        this.logger.warn('Engine destroy failed during settle-timeout cleanup', { error: String(error) });
      }
      this.engines.delete(id);
    }

    // A stalled restore very often succeeds on a second attempt, and failing
    // costs the operator a physical QR re-scan. Retry before writing it off.
    const attempts = (this.settleRetries.get(id) ?? 0) + 1;
    if (attempts <= SessionService.MAX_SETTLE_RETRIES) {
      this.settleRetries.set(id, attempts);
      this.logger.warn(`Session stuck for ${seconds}s — retrying initialization (attempt ${attempts})`, {
        sessionId: id,
        action: 'settle_retry',
        attempt: attempts,
      });
      try {
        const session = await this.findOne(id);
        await this.initializeEngine(id, session);
        return;
      } catch (error) {
        this.logger.warn('Settle-timeout retry failed to initialize', { sessionId: id, error: String(error) });
      }
    }

    this.settleRetries.delete(id);
    this.logger.error(
      `Session stuck initializing/authenticating for ${seconds}s after ${attempts} attempt(s) — marking failed`,
      undefined,
      { sessionId: id, action: 'settle_timeout' },
    );
    this.cancelReconnect(id);
    await this.updateStatus(id, SessionStatus.FAILED);
  }

  /**
   * Disconnect reasons that reconnecting can never fix — the link is gone at
   * WhatsApp's end, so only a new QR scan restores the session.
   */
  private static isUnrecoverableDisconnect(reason: string): boolean {
    const normalised = (reason || '').toUpperCase();
    return normalised.includes('LOGOUT') || normalised.includes('AUTHENTICATION FAILED');
  }

  /** Drop the engine and its browser, cancelling any pending reconnect. */
  private async teardownEngine(id: string): Promise<void> {
    this.cancelReconnect(id);
    this.clearSettleTimer(id);
    this.settleRetries.delete(id);

    const engine = this.engines.get(id);
    if (!engine) return;
    this.engines.delete(id);
    try {
      await engine.destroy();
    } catch (error) {
      this.logger.warn('Engine destroy failed during teardown', { sessionId: id, error: String(error) });
    }
  }

  private scheduleReconnect(id: string, session: Session): void {
    const state = this.reconnectStates.get(id);
    if (!state) return;

    if (state.attempts >= state.maxAttempts) {
      this.logger.error(`Max reconnect attempts reached for session: ${session.name}`, undefined, {
        sessionId: id,
        attempts: state.attempts,
        action: 'reconnect_failed',
      });
      return;
    }

    const delay = state.baseDelay * Math.pow(2, state.attempts) + Math.random() * 1000;
    state.attempts++;

    this.logger.log(
      `Scheduling reconnect attempt ${state.attempts}/${state.maxAttempts} in ${Math.round(delay / 1000)}s`,
      { sessionId: id, attempt: state.attempts, delayMs: delay, action: 'reconnect_scheduled' },
    );

    state.timer = setTimeout(() => {
      void this.executeReconnect(id, session, state);
    }, delay);
  }

  private async executeReconnect(id: string, session: Session, state: ReconnectState): Promise<void> {
    try {
      const oldEngine = this.engines.get(id);
      if (oldEngine) {
        await oldEngine.destroy();
        this.engines.delete(id);
      }
      await this.initializeEngine(id, session);
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Reconnect attempt ${state.attempts} failed`, errorMessage, {
        sessionId: id,
        action: 'reconnect_error',
      });
      this.scheduleReconnect(id, session);
    }
  }

  private cancelReconnect(id: string): void {
    const state = this.reconnectStates.get(id);
    if (state?.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.reconnectStates.delete(id);
    this.clearSettleTimer(id);
  }

  async stop(id: string): Promise<Session> {
    const session = await this.findOne(id);

    this.cancelReconnect(id);

    const engine = this.engines.get(id);
    if (engine) {
      await engine.disconnect();
      this.engines.delete(id);
    }

    this.logger.log(`Session stopped: ${session.name}`, { sessionId: id, action: 'stop' });
    await this.updateStatus(id, SessionStatus.DISCONNECTED);
    return this.findOne(id);
  }

  async getQRCode(id: string): Promise<{ qrCode: string; status: SessionStatus }> {
    const session = await this.findOne(id);
    const engine = this.engines.get(id);

    if (!engine) {
      throw new BadRequestException('Session is not started. Call POST /sessions/:id/start first.');
    }

    const qrCode = engine.getQRCode();

    if (!qrCode) {
      if (session.status === SessionStatus.READY) {
        throw new BadRequestException('Session is already authenticated, no QR code needed');
      }
      throw new BadRequestException('QR code is not ready yet. Please wait...');
    }

    return { qrCode, status: session.status };
  }

  async getQRImage(id: string): Promise<Buffer> {
    const session = await this.findOne(id);
    const engine = this.engines.get(id);

    if (!engine) {
      throw new BadRequestException('Session is not started. Call POST /sessions/:id/start first.');
    }

    const image = await engine.getQRCodeImage();

    if (!image) {
      if (session.status === SessionStatus.READY) {
        throw new BadRequestException('Session is already authenticated, no QR code needed');
      }
      throw new BadRequestException('QR code is not ready yet. Please wait...');
    }

    return image;
  }

  getEngine(id: string): IWhatsAppEngine | undefined {
    return this.engines.get(id);
  }

  private async updateStatus(id: string, status: SessionStatus): Promise<void> {
    await this.sessionRepository.update(id, { status });
    this.logger.debug(`Session status updated to ${status}`, { sessionId: id, status, action: 'status_update' });
  }

  async getStats(): Promise<{
    total: number;
    active: number;
    ready: number;
    disconnected: number;
    byStatus: Record<string, number>;
    memoryUsage: { heapUsed: number; heapTotal: number; rss: number };
  }> {
    const sessions = await this.findAll();
    const byStatus: Record<string, number> = {};

    for (const session of sessions) {
      byStatus[session.status] = (byStatus[session.status] || 0) + 1;
    }

    const memory = process.memoryUsage();

    return {
      total: sessions.length,
      active: this.engines.size,
      ready: byStatus[SessionStatus.READY] || 0,
      disconnected: byStatus[SessionStatus.DISCONNECTED] || 0,
      byStatus,
      memoryUsage: {
        heapUsed: Math.round(memory.heapUsed / 1024 / 1024),
        heapTotal: Math.round(memory.heapTotal / 1024 / 1024),
        rss: Math.round(memory.rss / 1024 / 1024),
      },
    };
  }

  getActiveCount(): number {
    return this.engines.size;
  }

  isActive(id: string): boolean {
    return this.engines.has(id);
  }
}
