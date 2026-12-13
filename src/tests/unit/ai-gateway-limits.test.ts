import { describe, it, expect, vi, beforeEach } from 'vitest';

const { generateStream } = vi.hoisted(() => ({ generateStream: vi.fn() }));

vi.mock('../../modules/ai/llm/providers/aether-provider', () => ({
  AetherModelProvider: class {
    generateStream = generateStream;
  },
}));

import { AIGateway, AI_SOCKET_LIMITS } from '../../websocket/ai.gateway';
import { SocketEvent } from '../../websocket/socketTypes';

const makeSocket = (userId = 'user-1') => {
  const handlers: Record<string, (p: unknown) => Promise<void>> = {};
  const socket: any = {
    user: { id: userId, email: 'u@x.com', role: 'USER' },
    emit: vi.fn(),
    on: (event: string, handler: any) => {
      handlers[event] = handler;
    },
  };
  new AIGateway().registerHandlers({} as any, socket);
  return { socket, prompt: handlers[SocketEvent.AI_PROMPT] };
};

const errorCodes = (socket: any) =>
  socket.emit.mock.calls
    .filter(([event]: [string]) => event === SocketEvent.AI_STREAM_ERROR)
    .map(([, payload]: [string, { code: string }]) => payload.code);

describe('AIGateway limits', () => {
  beforeEach(() => generateStream.mockReset());

  it('rejects oversized prompts without calling the model', async () => {
    const { socket, prompt } = makeSocket();
    await prompt({ conversationId: 'c1', prompt: 'x'.repeat(AI_SOCKET_LIMITS.maxPromptChars + 1) });
    expect(errorCodes(socket)).toEqual(['INVALID_PAYLOAD']);
    expect(generateStream).not.toHaveBeenCalled();
  });

  it('does not crash on a missing payload', async () => {
    const { socket, prompt } = makeSocket();
    await prompt(undefined);
    expect(errorCodes(socket)).toEqual(['INVALID_PAYLOAD']);
  });

  it('allows only one stream at a time per user', async () => {
    let release!: (v: unknown) => void;
    generateStream.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const { socket, prompt } = makeSocket();

    const first = prompt({ conversationId: 'c1', prompt: 'hello' });
    await prompt({ conversationId: 'c1', prompt: 'again' });
    expect(errorCodes(socket)).toEqual(['AI_STREAM_IN_PROGRESS']);

    release({ ok: true });
    await first;
  });

  it('enforces the per-user window', async () => {
    generateStream.mockResolvedValue({ ok: true });
    const { socket, prompt } = makeSocket();
    for (let i = 0; i < AI_SOCKET_LIMITS.maxPromptsPerWindow; i++) {
      await prompt({ conversationId: 'c1', prompt: `p${i}` });
    }
    expect(errorCodes(socket)).toEqual([]);
    await prompt({ conversationId: 'c1', prompt: 'one too many' });
    expect(errorCodes(socket)).toEqual(['AI_RATE_LIMITED']);
  });
});