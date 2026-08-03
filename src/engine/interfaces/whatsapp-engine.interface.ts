// WhatsApp Engine Interface - OTP-only minimal surface

export enum EngineStatus {
  DISCONNECTED = 'disconnected',
  INITIALIZING = 'initializing',
  QR_READY = 'qr_ready',
  AUTHENTICATING = 'authenticating',
  READY = 'ready',
  FAILED = 'failed',
}

export interface MessageResult {
  id: string;
  timestamp: number;
  ack?: number;
}

export interface IncomingMessage {
  id: string;
  from: string;
  to: string;
  chatId: string;
  body: string;
  type: string;
  timestamp: number;
  fromMe: boolean;
  isGroup: boolean;
}

export interface EngineEventCallbacks {
  onQRCode?: (qr: string) => void;
  onReady?: (phone: string, pushName: string) => void;
  onMessage?: (message: IncomingMessage) => void;
  onMessageAck?: (messageId: string, ack: number) => void;
  onDisconnected?: (reason: string) => void;
  onStateChanged?: (state: EngineStatus) => void;
}

export interface IWhatsAppEngine {
  // Lifecycle
  initialize(callbacks: EngineEventCallbacks): Promise<void>;
  disconnect(): Promise<void>;
  logout(): Promise<void>;
  destroy(): Promise<void>;

  // Status
  getStatus(): EngineStatus;
  getQRCode(): string | null;
  /** QR code rendered as a PNG image buffer, or null if no QR is pending. */
  getQRCodeImage(): Promise<Buffer | null>;
  getPhoneNumber(): string | null;
  getPushName(): string | null;

  // Messaging
  sendTextMessage(chatId: string, text: string): Promise<MessageResult>;

  // Presence (optional — an adapter that cannot signal presence simply omits
  // these, and callers degrade to sending without a typing indicator)
  supportsPresence?(): boolean;
  startTyping?(chatId: string): Promise<void>;
  stopTyping?(chatId: string): Promise<void>;
  markSeen?(chatId: string): Promise<void>;

  /**
   * Current delivery acks for outgoing messages in a chat, keyed by message ID.
   *
   * Polled rather than event-driven: the `message_ack` event does not fire on
   * current WhatsApp Web builds, so reading the store is the only reliable way
   * to learn whether a message was actually delivered.
   *
   * ack values: 0 pending, 1 sent (✓), 2 delivered (✓✓), 3 read, 4 played.
   */
  getMessageAcks?(chatId: string): Promise<Record<string, number>>;
}
