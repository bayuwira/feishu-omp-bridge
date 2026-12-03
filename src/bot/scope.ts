import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { ChatModeCache } from './chat-mode-cache';

/**
 * Compute the session scope for a message.
 *
 * Direct messages share one chat session. Every top-level group message uses
 * its own message id as the thread key, while replies reuse Lark's thread id.
 * This makes a new group post a fresh session and keeps iterative replies in
 * one continuous context.
 */
export async function scopeFor(
  channel: LarkChannel,
  chatId: string,
  threadId: string | undefined,
  cache: ChatModeCache,
  rootMessageId?: string,
): Promise<string> {
  const mode = await cache.resolve(channel, chatId);
  if (mode === 'p2p') return chatId;
  const threadKey = threadId ?? rootMessageId;
  return threadKey ? `${chatId}:${threadKey}` : chatId;
}

export async function scopeForMessage(
  channel: LarkChannel,
  msg: NormalizedMessage,
  cache: ChatModeCache,
): Promise<string> {
  return scopeFor(channel, msg.chatId, msg.rootId ?? msg.threadId, cache, msg.messageId);
}
