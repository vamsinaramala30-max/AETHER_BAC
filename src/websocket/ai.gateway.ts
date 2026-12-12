import { Server } from 'socket.io';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { AuthenticatedSocket, SocketEvent } from './socketTypes';
import { AetherModelProvider } from '../modules/ai/llm/providers/aether-provider';
import { AETHER_BASE_SYSTEM_PROMPT } from '../modules/ai/prompts/system-prompts';
import { logger } from '../config';

export const AI_SOCKET_LIMITS = {
  maxPromptChars: 8000,
  maxPromptsPerWindow: 20,
  windowMs: 60_000,
} as const;

const promptPayloadSchema = z.object({
  conversationId: z.string().trim().min(1).max(128),
  prompt: z.string().trim().min(1).max(AI_SOCKET_LIMITS.maxPromptChars),
  workspaceId: z.string().max(64).optional(),
});

export class AIGateway {
  private aiProvider: AetherModelProvider;
  private recentPrompts = new Map<string, number[]>();
  private activeStreams = new Set<string>();

  constructor() {
    this.aiProvider = new AetherModelProvider();
  }

  /** Sliding-window per-user limiter. Returns false when the user is over the limit. */
  private consumeQuota(userId: string): boolean {
    const now = Date.now();
    const windowStart = now - AI_SOCKET_LIMITS.windowMs;
    const recent = (this.recentPrompts.get(userId) ?? []).filter((t) => t > windowStart);

    if (recent.length >= AI_SOCKET_LIMITS.maxPromptsPerWindow) {
      this.recentPrompts.set(userId, recent);
      return false;
    }

    recent.push(now);
    this.recentPrompts.set(userId, recent);
    return true;
  }

  public registerHandlers(io: Server, socket: AuthenticatedSocket): void {
    socket.on(SocketEvent.AI_PROMPT, async (rawPayload: unknown) => {
      const userId = socket.user?.id;
      const requestedConversationId = (rawPayload as { conversationId?: unknown } | null)?.conversationId;
      const conversationId = typeof requestedConversationId === 'string' ? requestedConversationId : undefined;

      const fail = (error: string, code: string) =>
        socket.emit(SocketEvent.AI_STREAM_ERROR, { conversationId, error, code });

      if (!userId) {
        fail('Authentication required.', 'UNAUTHORIZED');
        return;
      }

      const parsed = promptPayloadSchema.safeParse(rawPayload);
      if (!parsed.success) {
        fail(
          `Invalid payload: prompt (max ${AI_SOCKET_LIMITS.maxPromptChars} characters) and conversationId are required.`,
          'INVALID_PAYLOAD',
        );
        return;
      }

      if (this.activeStreams.has(userId)) {
        fail('Another AI response is still streaming. Please wait for it to finish.', 'AI_STREAM_IN_PROGRESS');
        return;
      }

      if (!this.consumeQuota(userId)) {
        fail('Too many AI requests. Please slow down.', 'AI_RATE_LIMITED');
        return;
      }

      const { prompt } = parsed.data;
      this.activeStreams.add(userId);

      try {
        logger.info(`Streaming AI response for user ${userId} in conversation ${parsed.data.conversationId}`);

        let fullText = '';
        const streamResult = await this.aiProvider.generateStream(
          {
            requestId: `req_${randomUUID()}`,
            modelId: 'qwen2.5-1.5b-instruct-q4km',
            messages: [
              { role: 'system', content: AETHER_BASE_SYSTEM_PROMPT },
              { role: 'user', content: prompt },
            ],
            stream: true,
          },
          (chunk) => {
            const textDelta = chunk.delta || '';
            fullText += textDelta;
            socket.emit(SocketEvent.AI_STREAM_CHUNK, {
              conversationId: parsed.data.conversationId,
              chunk: textDelta,
            });
          },
        );

        if (!streamResult.ok) {
          throw streamResult.error;
        }

        socket.emit(SocketEvent.AI_STREAM_COMPLETE, {
          conversationId: parsed.data.conversationId,
          fullText,
        });
      } catch (error) {
        logger.error('WebSocket AI Streaming Error:', error);
        fail('Failed to process AI stream request.', 'AI_STREAM_FAILED');
      } finally {
        this.activeStreams.delete(userId);
      }
    });
  }
}