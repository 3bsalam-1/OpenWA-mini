import { EventEmitter } from 'events';
import { Client, LocalAuth } from 'whatsapp-web.js';
import * as qrcode from 'qrcode';
import * as path from 'path';
import * as fs from 'fs';
import {
  IWhatsAppEngine,
  EngineStatus,
  EngineEventCallbacks,
  MessageResult,
  IncomingMessage,
} from '../interfaces/whatsapp-engine.interface';
import { createLogger } from '../../common/services/logger.service';

export interface WhatsAppWebJsConfig {
  sessionId: string;
  sessionDataPath: string;
  puppeteer?: {
    headless?: boolean;
    args?: string[];
  };
  proxy?: {
    url: string;
    type: 'http' | 'https' | 'socks4' | 'socks5';
  };
}

export class WhatsAppWebJsAdapter extends EventEmitter implements IWhatsAppEngine {
  private client: Client | null = null;
  private status: EngineStatus = EngineStatus.DISCONNECTED;
  private qrCode: string | null = null;
  private qrCodeRaw: string | null = null;
  private phoneNumber: string | null = null;
  private pushName: string | null = null;
  private callbacks: EngineEventCallbacks = {};

  /**
   * WhatsApp expires the server-side 'composing' state after 25 seconds
   * (Chat.sendStateTyping docs). Re-emit every 10s so a long typing simulation
   * never shows the indicator silently vanishing halfway through.
   */
  private static readonly TYPING_KEEPALIVE_MS = 10_000;
  private readonly typingKeepalives = new Map<string, NodeJS.Timeout>();

  /** Store lookups before a send is declared unconfirmable. */
  private static readonly SEND_CONFIRM_ATTEMPTS = 4;
  private static readonly SEND_CONFIRM_RETRY_MS = 400;

  constructor(private readonly config: WhatsAppWebJsConfig) {
    super();
  }

  private readonly logger = createLogger('WhatsAppWebJsAdapter');

  async initialize(callbacks: EngineEventCallbacks): Promise<void> {
    this.callbacks = callbacks;
    this.setStatus(EngineStatus.INITIALIZING);

    try {
      const puppeteerArgs = this.config.puppeteer?.args || [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu',
      ];

      if (this.config.proxy) {
        puppeteerArgs.push(`--proxy-server=${this.config.proxy.url}`);
        this.logger.log(
          `Using proxy: ${this.config.proxy.type}://${this.config.proxy.url.replace(/:[^:@]*@/, ':***@')}`,
        );
      }

      this.client = new Client({
        authStrategy: new LocalAuth({
          clientId: this.config.sessionId,
          dataPath: path.resolve(this.config.sessionDataPath),
        }),
        puppeteer: {
          headless: this.config.puppeteer?.headless ?? true,
          args: puppeteerArgs,
        },
        // Disable the local web-version cache. Its persist() regexes
        // `manifest-<version>.json` out of WhatsApp Web's HTML; current builds
        // no longer match, so it throws on null and the unhandled rejection
        // takes the whole API process down at session start.
        webVersionCache: { type: 'none' },
      });

      this.clearStaleChromiumLocks();
      this.setupEventHandlers();
      await this.client.initialize();
    } catch (error) {
      this.setStatus(EngineStatus.FAILED);
      throw error;
    }
  }

  /**
   * Remove Chromium's Singleton lock files from the persisted LocalAuth profile.
   * On container restart these stale locks (left by the previous container's
   * Chromium) make a new launch fail with "profile appears to be in use",
   * which blocks session restore and would force a re-scan after every redeploy.
   * Safe to delete here: no Chromium is using this profile yet.
   */
  private clearStaleChromiumLocks(): void {
    const profileDir = path.join(path.resolve(this.config.sessionDataPath), `session-${this.config.sessionId}`);
    for (const lockFile of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try {
        fs.rmSync(path.join(profileDir, lockFile), { force: true });
      } catch (error) {
        this.logger.warn(`Could not remove stale Chromium lock ${lockFile}`, String(error));
      }
    }
  }

  private setupEventHandlers(): void {
    if (!this.client) return;

    // eslint-disable-next-line @typescript-eslint/no-misused-promises
    this.client.on('qr', async (qr: string) => {
      try {
        this.qrCodeRaw = qr;
        this.qrCode = await qrcode.toDataURL(qr);
        this.setStatus(EngineStatus.QR_READY);
        this.callbacks.onQRCode?.(this.qrCode);
      } catch (error) {
        this.logger.error('Error generating QR code', String(error));
      }
    });

    this.client.on('authenticated', () => {
      this.setStatus(EngineStatus.AUTHENTICATING);
      this.qrCode = null;
      this.qrCodeRaw = null;
    });

    this.client.on('ready', () => {
      try {
        const info = this.client?.info;
        this.phoneNumber = info?.wid?.user || null;
        this.pushName = info?.pushname || null;
        this.setStatus(EngineStatus.READY);
        this.callbacks.onReady?.(this.phoneNumber || '', this.pushName || '');
      } catch (error) {
        this.logger.error('Error getting client info', String(error));
        this.setStatus(EngineStatus.READY);
        this.callbacks.onReady?.('', '');
      }
    });

    this.client.on('message', msg => {
      try {
        const incomingMessage: IncomingMessage = {
          id: msg.id._serialized,
          from: msg.from,
          to: msg.to,
          chatId: msg.from,
          body: msg.body,
          type: msg.type,
          timestamp: msg.timestamp,
          fromMe: msg.fromMe,
          isGroup: msg.from.endsWith('@g.us'),
        };
        this.callbacks.onMessage?.(incomingMessage);
      } catch (error) {
        this.logger.error('Error processing incoming message', String(error));
      }
    });

    this.client.on('message_ack', (msg, ack) => {
      this.callbacks.onMessageAck?.(msg.id._serialized, ack);
    });

    this.client.on('disconnected', reason => {
      this.clearPresenceState();
      this.setStatus(EngineStatus.DISCONNECTED);
      this.callbacks.onDisconnected?.(reason);
    });

    this.client.on('auth_failure', () => {
      this.clearPresenceState();
      this.setStatus(EngineStatus.FAILED);
      this.callbacks.onDisconnected?.('Authentication failed');
    });
  }

  private setStatus(status: EngineStatus): void {
    this.status = status;
    this.callbacks.onStateChanged?.(status);
    this.emit('stateChanged', status);
  }

  async disconnect(): Promise<void> {
    this.clearPresenceState();
    if (this.client) {
      try {
        await this.client.destroy();
      } catch (error) {
        this.logger.warn('Destroy client failed:', String(error));
      }
      this.client = null;
      this.setStatus(EngineStatus.DISCONNECTED);
    }
  }

  async logout(): Promise<void> {
    this.clearPresenceState();
    if (this.client) {
      try {
        await this.client.logout();
      } catch (error) {
        this.logger.warn('Logout failed:', String(error));
        try {
          await this.client.destroy();
        } catch (destroyError) {
          this.logger.warn('Client destroy also failed during logout fallback', String(destroyError));
        }
      }
      this.client = null;
      this.setStatus(EngineStatus.DISCONNECTED);
    }
  }

  async destroy(): Promise<void> {
    this.clearPresenceState();
    if (this.client) {
      await this.client.destroy();
      this.client = null;
      this.setStatus(EngineStatus.DISCONNECTED);
    }
  }

  getStatus(): EngineStatus {
    return this.status;
  }

  getQRCode(): string | null {
    return this.qrCode;
  }

  async getQRCodeImage(): Promise<Buffer | null> {
    if (!this.qrCodeRaw) {
      return null;
    }
    // Render the PNG directly from the raw QR payload instead of decoding the
    // data URL — avoids a fragile string round-trip and guarantees valid bytes.
    return qrcode.toBuffer(this.qrCodeRaw, { type: 'png', width: 320, margin: 2 });
  }

  getPhoneNumber(): string | null {
    return this.phoneNumber;
  }

  getPushName(): string | null {
    return this.pushName;
  }

  async sendTextMessage(chatId: string, text: string): Promise<MessageResult> {
    this.ensureReady();
    const msg = await this.client!.sendMessage(chatId, text);
    if (msg?.id?._serialized) {
      return { id: msg.id._serialized, timestamp: msg.timestamp };
    }

    // whatsapp-web.js 1.34.x can DELIVER the message and still resolve
    // undefined. On a LID-addressed chat (contacts identified as `…@lid`
    // rather than `…@c.us`) it dispatches the send, then looks the message
    // back up with `Msg.get(newMsgKey._serialized)` using a key it built from
    // `chat.id.isLid() ? lidUser : meUser` — the stored message lands under a
    // different key, so the lookup misses.
    //
    // Treating that as a failure is the dangerous reading: the caller marks a
    // delivered message FAILED and retries, duplicating it. For an OTP gateway
    // that is worse than a slow send. Recover the real message from history
    // instead, and only fail if we genuinely cannot confirm delivery.
    const recovered = await this.recoverSentMessage(chatId, text);
    if (recovered) {
      this.logger.debug(`Recovered send result for ${chatId} after an undefined return`, {
        action: 'send_result_recovered',
        chatId,
      });
      return recovered;
    }

    // Every returned ID is a real WhatsApp ID, so an unrecoverable send fails
    // rather than inventing one. Reaching here means repeated store lookups
    // never found the message, which is a genuine fault (dead page, dropped
    // session) rather than the routine LID-reporting quirk. The message may
    // still have gone out, hence the explicit warning against blind retries.
    this.logger.error(
      `Send to ${chatId} could not be confirmed after ${WhatsAppWebJsAdapter.SEND_CONFIRM_ATTEMPTS} store lookups`,
      undefined,
      { action: 'send_unconfirmed', chatId },
    );
    throw new Error(
      `Message to '${chatId}' could not be confirmed: it was dispatched but no matching message ` +
        `appeared in WhatsApp's store. It may still have been delivered — check the chat before ` +
        `retrying, to avoid sending a duplicate.`,
    );
  }

  /**
   * Wait for the `message_create` event that corresponds to the send we just
   * made. Deliberately NOT chat.fetchMessages(): that API throws on current
   * WhatsApp Web builds ("r: r"), which is the same class of breakage that
   * makes sendMessage's own return value unusable. The event is emitted by the
   * client itself and does not depend on the failing page API.
   */
  /**
   * Look for the message we just sent in WhatsApp's own store.
   *
   * Store-only by design. The `message_create` event never fires on current
   * WhatsApp Web builds, so an event-buffer fallback was pure dead weight, and
   * `chat.fetchMessages()` throws — the store scan is the one route that works.
   * Retried, because the message can take a beat to land and there is no
   * synthetic fallback: giving up after one look would fail a good send.
   */
  private async recoverSentMessage(chatId: string, text: string): Promise<MessageResult | null> {
    for (let attempt = 1; attempt <= WhatsAppWebJsAdapter.SEND_CONFIRM_ATTEMPTS; attempt++) {
      const found = await this.recoverFromPageStore(chatId, text);
      if (found) return found;
      if (attempt < WhatsAppWebJsAdapter.SEND_CONFIRM_ATTEMPTS) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, WhatsAppWebJsAdapter.SEND_CONFIRM_RETRY_MS);
          timer.unref?.();
        });
      }
    }
    return null;
  }

  /**
   * Last-resort lookup: scan the chat's in-page message collection for the
   * newest outgoing message with this exact body.
   *
   * This reaches into WhatsApp Web internals, which is unpleasant, but it is
   * the same layer whatsapp-web.js itself uses and it is the only one of the
   * three confirmation routes still functioning on current builds.
   */
  private async recoverFromPageStore(chatId: string, text: string): Promise<MessageResult | null> {
    const page = this.client?.pupPage;
    if (!page) return null;

    try {
      const found = await page.evaluate(
        async (id: string, body: string) => {
          const w = window as unknown as {
            WWebJS: {
              getChat: (
                chatId: string,
                opts: { getAsModel: boolean },
              ) => Promise<{
                msgs?: {
                  getModelsArray: () => Array<{
                    id?: { fromMe?: boolean; toString(): string };
                    body?: string;
                    t?: number;
                    ack?: number;
                  }>;
                };
              } | null>;
            };
          };
          const chat = await w.WWebJS.getChat(id, { getAsModel: false });
          const models = chat?.msgs?.getModelsArray?.() ?? [];
          for (let i = models.length - 1; i >= 0; i--) {
            const m = models[i];
            if (!m?.id?.fromMe || m.body !== body) continue;
            // NOT m.id._serialized: on current builds the serialized form lives
            // under a minified key ($1) and the property reads undefined, which
            // silently discarded every match. String(m.id) yields
            // "true_<chat>_<hex>" reliably.
            const serialized = String(m.id);
            if (!serialized || serialized === '[object Object]') continue;
            return { id: serialized, timestamp: m.t ?? 0, ack: typeof m.ack === 'number' ? m.ack : undefined };
          }
          return null;
        },
        chatId,
        text,
      );
      return found ?? null;
    } catch (error) {
      this.logger.debug(`Page-store send confirmation failed for ${chatId}: ${String(error)}`);
      return null;
    }
  }

  supportsPresence(): boolean {
    return true;
  }

  async startTyping(chatId: string): Promise<void> {
    this.ensureReady();
    await this.sendChatState(chatId, 'typing');

    // Replace any previous keepalive for this chat rather than stacking them.
    this.clearKeepalive(chatId);
    const timer = setInterval(() => {
      void this.refreshTyping(chatId);
    }, WhatsAppWebJsAdapter.TYPING_KEEPALIVE_MS);
    // Never let a typing indicator hold the Node process open at shutdown.
    timer.unref?.();
    this.typingKeepalives.set(chatId, timer);
  }

  async stopTyping(chatId: string): Promise<void> {
    this.clearKeepalive(chatId);
    try {
      await this.sendChatState(chatId, 'stop');
    } catch (error) {
      // stopTyping runs in a finally; it must never mask the caller's outcome.
      this.logger.debug(`clearState failed for ${chatId}: ${String(error)}`);
    }
  }

  async markSeen(chatId: string): Promise<void> {
    this.ensureReady();
    const page = this.client?.pupPage;
    if (!page) throw new Error('WhatsApp page is not available');

    // Same reasoning as sendChatState: avoid Chat model resolution entirely.
    const result = await page.evaluate(async (id: string) => {
      const w = window as unknown as { WWebJS?: { sendSeen?: (c: string) => Promise<boolean> } };
      if (typeof w.WWebJS?.sendSeen !== 'function') {
        return { ok: false, error: 'WWebJS.sendSeen is unavailable' };
      }
      try {
        await w.WWebJS.sendSeen(id);
        return { ok: true, error: '' };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }, chatId);

    if (!result.ok) {
      throw new Error(`markSeen failed for ${chatId}: ${result.error}`);
    }
  }

  private async refreshTyping(chatId: string): Promise<void> {
    if (this.status !== EngineStatus.READY || !this.client) {
      // The session went away under us — stop before evaluating on a dead page.
      this.clearKeepalive(chatId);
      return;
    }
    try {
      await this.sendChatState(chatId, 'typing');
    } catch (error) {
      this.logger.warn(`typing keepalive stopped for ${chatId}: ${String(error)}`);
      this.clearKeepalive(chatId);
    }
  }

  /**
   * Emit a chat-state (presence) and actually verify it worked.
   *
   * Chat.sendStateTyping() cannot be used: its page callback calls the async
   * `WWebJS.sendChatstate` WITHOUT awaiting it and then returns `true`
   * unconditionally, so a failure inside the page is swallowed as an unhandled
   * rejection and the caller is told the typing indicator was sent when it was
   * not. Presence is the anti-ban signal here, so a silent no-op is exactly the
   * failure we cannot afford — await it and surface the real error.
   *
   * Deliberately does NOT resolve the chat first. Client.getChatById() resolves
   * it *as a model*, which on current WhatsApp Web builds throws
   * "DataError: Failed to execute 'get' on 'IDBObjectStore'" — that single call
   * silently broke every presence signal. sendChatstate builds its own WID from
   * the raw id, so the plain '…@c.us' string is all it needs.
   */
  private async sendChatState(chatId: string, state: 'typing' | 'stop'): Promise<void> {
    const page = this.client?.pupPage;
    if (!page) throw new Error('WhatsApp page is not available');

    const result = await page.evaluate(
      async (id: string, chatState: string) => {
        const w = window as unknown as {
          WWebJS?: { sendChatstate?: (s: string, c: string) => Promise<boolean> };
        };
        if (typeof w.WWebJS?.sendChatstate !== 'function') {
          return { ok: false, error: 'WWebJS.sendChatstate is unavailable' };
        }
        try {
          await w.WWebJS.sendChatstate(chatState, id);
          return { ok: true, error: '' };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      },
      chatId,
      state,
    );

    if (!result.ok) {
      throw new Error(`chat state '${state}' failed for ${chatId}: ${result.error}`);
    }
  }

  async getMessageAcks(chatId: string): Promise<Record<string, number>> {
    this.ensureReady();
    const page = this.client?.pupPage;
    if (!page) return {};

    try {
      return await page.evaluate(async (id: string) => {
        const w = window as unknown as {
          WWebJS: {
            getChat: (
              chatId: string,
              opts: { getAsModel: boolean },
            ) => Promise<{
              msgs?: { getModelsArray: () => Array<{ id?: { fromMe?: boolean; toString(): string }; ack?: number }> };
            } | null>;
          };
        };
        const chat = await w.WWebJS.getChat(id, { getAsModel: false });
        const models = chat?.msgs?.getModelsArray?.() ?? [];
        const acks: Record<string, number> = {};
        for (const m of models) {
          if (!m?.id?.fromMe) continue;
          const serialized = String(m.id);
          if (!serialized || serialized === '[object Object]') continue;
          if (typeof m.ack === 'number') acks[serialized] = m.ack;
        }
        return acks;
      }, chatId);
    } catch (error) {
      this.logger.debug(`Could not read acks for ${chatId}: ${String(error)}`);
      return {};
    }
  }

  private clearKeepalive(chatId: string): void {
    const timer = this.typingKeepalives.get(chatId);
    if (timer) {
      clearInterval(timer);
      this.typingKeepalives.delete(chatId);
    }
  }

  /** Drop every timer and cached page handle. Safe to call repeatedly. */
  private clearPresenceState(): void {
    for (const timer of this.typingKeepalives.values()) {
      clearInterval(timer);
    }
    this.typingKeepalives.clear();
  }

  private ensureReady(): void {
    if (this.status !== EngineStatus.READY || !this.client) {
      throw new Error('WhatsApp client is not ready');
    }
  }
}
