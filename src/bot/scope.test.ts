import { describe, expect, it } from 'vitest';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import { scopeFor } from './scope';

describe('Lark session scopes', () => {
  it('isolates native threads in regular and topic groups', async () => {
    const channel = {} as LarkChannel;
    const groupCache = { resolve: async () => 'group' as const };
    const topicCache = { resolve: async () => 'topic' as const };

    await expect(scopeFor(channel, 'chat-1', 'thread-1', groupCache as never)).resolves.toBe('chat-1:thread-1');
    await expect(scopeFor(channel, 'chat-1', 'thread-2', topicCache as never)).resolves.toBe('chat-1:thread-2');
  });

  it('keeps direct messages shared and isolates every top-level group post', async () => {
    const channel = {} as LarkChannel;
    const p2pCache = { resolve: async () => 'p2p' as const };
    const groupCache = { resolve: async () => 'group' as const };

    await expect(scopeFor(channel, 'chat-1', 'thread-1', p2pCache as never, 'msg-1')).resolves.toBe('chat-1');
    await expect(scopeFor(channel, 'chat-2', undefined, groupCache as never, 'msg-1')).resolves.toBe('chat-2:msg-1');
    await expect(scopeFor(channel, 'chat-2', undefined, groupCache as never, 'msg-2')).resolves.toBe('chat-2:msg-2');
  });
});
