import { Injectable, BadRequestException, HttpException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SessionService } from '../session/session.service';
import { SendTextMessageDto, MessageResponseDto } from './dto';
import { Message, MessageDirection, MessageStatus } from './entities/message.entity';
import { HookManager } from '../../core/hooks';
import { createLogger } from '../../common/services/logger.service';
import { ConfigService } from '@nestjs/config';
import { TypingSimulatorService, PartialSendError } from './typing-simulator.service';
import { TypingOverrides, resolveTypingOptions } from './typing-options';
import { MessageResult } from '../../engine/interfaces/whatsapp-engine.interface';

export interface GetMessagesOptions {
  chatId?: string;
  limit?: number;
  offset?: number;
}

/** WhatsApp ack codes → stored status. 0 pending, 1 sent, 2 delivered, 3 read, 4 played. */
const ACK_TO_STATUS: Record<number, MessageStatus | undefined> = {
  1: MessageStatus.SENT,
  2: MessageStatus.DELIVERED,
  3: MessageStatus.READ,
  4: MessageStatus.READ,
};

/** Ordering used to guarantee status only ever moves forward. */
const ACK_RANK: Record<string, number> = {
  [MessageStatus.PENDING]: 0,
  [MessageStatus.FAILED]: 0,
  [MessageStatus.SENT]: 1,
  [MessageStatus.DELIVERED]: 2,
  [MessageStatus.READ]: 3,
};

/** Statuses that an ack may still upgrade. */
const ACK_UPGRADABLE = new Set<MessageStatus>([MessageStatus.PENDING, MessageStatus.SENT, MessageStatus.DELIVERED]);

@Injectable()
export class MessageService {
  private readonly logger = createLogger('MessageService');

  constructor(
    @InjectRepository(Message, 'data')
    private readonly messageRepository: Repository<Message>,
    private readonly sessionService: SessionService,
    private readonly hookManager: HookManager,
    private readonly configService: ConfigService,
    private readonly typingSimulator: TypingSimulatorService,
  ) {}

  async sendText(sessionId: string, dto: SendTextMessageDto): Promise<MessageResponseDto> {
    const { continue: shouldContinue, data: hookData } = await this.hookManager.execute(
      'message:sending',
      { sessionId, input: dto, type: 'text' },
      { sessionId, source: 'MessageService' },
    );

    if (!shouldContinue) {
      throw new BadRequestException('Message sending blocked by plugin');
    }

    const finalDto = (hookData as { input: SendTextMessageDto }).input;
    const engine = this.getEngine(sessionId);

    // Fetched once and threaded into saveOutgoingMessage: this used to be the
    // only query on the send path, and enabling typing must not add a second.
    const session = await this.sessionService.findOne(sessionId);
    const typingOptions = resolveTypingOptions(
      this.configService.get<TypingOverrides>('typing'),
      (session?.config as { typing?: TypingOverrides } | undefined)?.typing,
      finalDto.typing,
    );

    // Persist as PENDING first: a message being "typed" is already durable.
    const message = await this.saveOutgoingMessage(
      sessionId,
      {
        chatId: finalDto.chatId,
        body: finalDto.text,
        type: 'text',
      },
      session,
    );

    try {
      const { results, typingMs, chunks } = await this.typingSimulator.run<MessageResult>({
        sessionId,
        chatId: finalDto.chatId,
        text: finalDto.text,
        options: typingOptions,
        engine,
        send: chunk => engine.sendTextMessage(finalDto.chatId, chunk),
        onTypingStart: async plan => {
          await this.hookManager.execute(
            'message:typing:start',
            { sessionId, chatId: finalDto.chatId, plan },
            { sessionId, source: 'MessageService' },
          );
        },
        onTypingStop: async plan => {
          await this.hookManager.execute(
            'message:typing:stop',
            { sessionId, chatId: finalDto.chatId, plan },
            { sessionId, source: 'MessageService' },
          );
        },
      });

      const result = results[0];
      message.waMessageId = result.id;
      message.status = MessageStatus.SENT;
      message.timestamp = result.timestamp;
      // Persist whenever simulation ran, not only when chunked — otherwise you
      // cannot reconstruct from the DB why a single-bubble send took 12s.
      if (typingOptions.enabled) {
        message.metadata = {
          ...(message.metadata || {}),
          messageIds: results.map(r => r.id),
          typingMs,
          chunks,
        };
      }
      await this.messageRepository.save(message);

      await this.hookManager.execute(
        'message:sent',
        { sessionId, result, input: finalDto },
        { sessionId, source: 'MessageService' },
      );

      // Additive response: messageId/timestamp keep their exact former meaning.
      // The extra fields appear only when simulation actually ran.
      const response: MessageResponseDto = { messageId: result.id, timestamp: result.timestamp };
      if (typingOptions.enabled) {
        response.messageIds = results.map(r => r.id);
        response.typingMs = typingMs;
        response.chunks = chunks;
      }
      return response;
    } catch (error) {
      message.status = MessageStatus.FAILED;
      // A chunked send can fail after some bubbles already landed. Record them,
      // so a retry driven by this failure is recognisably a partial re-send.
      if (error instanceof PartialSendError) {
        const delivered = error.delivered as MessageResult[];
        message.metadata = {
          ...(message.metadata || {}),
          partialDelivery: true,
          messageIds: delivered.map(r => r.id),
        };
        if (delivered.length > 0) {
          message.waMessageId = delivered[0].id;
        }
      }
      await this.messageRepository.save(message);

      await this.hookManager.execute(
        'message:failed',
        { sessionId, error: error instanceof Error ? error.message : String(error), input: finalDto },
        { sessionId, source: 'MessageService' },
      );

      if (error instanceof HttpException) throw error;
      throw new BadRequestException(error instanceof Error ? error.message : String(error));
    }
  }

  async getMessages(
    sessionId: string,
    options: GetMessagesOptions = {},
  ): Promise<{ messages: Message[]; total: number }> {
    const { chatId } = options;
    // Clamp to a sane window so a caller can't request an unbounded page.
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);
    const offset = Math.max(Number(options.offset) || 0, 0);

    const query = this.messageRepository
      .createQueryBuilder('message')
      .where('message.sessionId = :sessionId', { sessionId })
      .orderBy('message.createdAt', 'DESC')
      .skip(offset)
      .take(limit);

    if (chatId) {
      query.andWhere('message.chatId = :chatId', { chatId });
    }

    const [messages, total] = await query.getManyAndCount();
    await this.refreshDeliveryStatus(sessionId, messages);
    return { messages, total };
  }

  /**
   * Bring stored delivery status up to date from WhatsApp's own acks.
   *
   * Polled here rather than driven by the `message_ack` event, because that
   * event does not fire on current WhatsApp Web builds — reading the store is
   * the only reliable signal. Best-effort throughout: a failure to refresh must
   * never turn a successful history read into an error.
   */
  private async refreshDeliveryStatus(sessionId: string, messages: Message[]): Promise<void> {
    const engine = this.sessionService.getEngine(sessionId);
    if (!engine?.getMessageAcks) return;

    // Only outgoing messages that could still progress, and only real IDs —
    // a synthetic 'unconfirmed:' id can never match an ack.
    const pending = messages.filter(
      m =>
        m.direction === MessageDirection.OUTGOING &&
        m.waMessageId &&
        !m.waMessageId.startsWith('unconfirmed:') &&
        ACK_UPGRADABLE.has(m.status),
    );
    if (pending.length === 0) return;

    const chatIds = [...new Set(pending.map(m => m.chatId))];
    const updated: Message[] = [];

    for (const chatId of chatIds) {
      let acks: Record<string, number>;
      try {
        acks = await engine.getMessageAcks(chatId);
      } catch (error) {
        this.logger.debug(`Ack refresh failed for ${chatId}: ${String(error)}`);
        continue;
      }

      for (const message of pending.filter(m => m.chatId === chatId)) {
        const next = ACK_TO_STATUS[acks[message.waMessageId]];
        // Status only ever moves forward: a stale or lower ack must not
        // demote a message that WhatsApp already reported as read.
        if (next && ACK_RANK[next] > ACK_RANK[message.status]) {
          message.status = next;
          updated.push(message);
        }
      }
    }

    if (updated.length > 0) {
      try {
        await this.messageRepository.save(updated);
      } catch (error) {
        this.logger.debug(`Could not persist refreshed delivery status: ${String(error)}`);
      }
    }
  }

  async saveIncomingMessage(sessionId: string, data: Partial<Message>): Promise<Message> {
    const message = this.messageRepository.create({
      ...data,
      sessionId,
      direction: MessageDirection.INCOMING,
    });
    return this.messageRepository.save(message);
  }

  private async saveOutgoingMessage(
    sessionId: string,
    data: {
      waMessageId?: string;
      chatId: string;
      body?: string;
      type: string;
      timestamp?: number;
      status?: MessageStatus;
    },
    /** Pass an already-loaded session to avoid a redundant lookup. */
    knownSession?: { phone?: string | null } | null,
  ): Promise<Message> {
    const session = knownSession !== undefined ? knownSession : await this.sessionService.findOne(sessionId);
    const message = this.messageRepository.create({
      sessionId,
      waMessageId: data.waMessageId,
      chatId: data.chatId,
      from: session?.phone || 'me',
      to: data.chatId,
      body: data.body,
      type: data.type,
      direction: MessageDirection.OUTGOING,
      timestamp: data.timestamp,
      status: data.status ?? MessageStatus.PENDING,
    });
    return this.messageRepository.save(message);
  }

  private getEngine(sessionId: string) {
    const engine = this.sessionService.getEngine(sessionId);
    if (!engine) {
      throw new BadRequestException(`Session '${sessionId}' is not active. Start the session first.`);
    }
    return engine;
  }
}
