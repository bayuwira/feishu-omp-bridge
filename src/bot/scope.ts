import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { ChatModeCache } from './chat-mode-cache';

/**
 * Compute the **session scope** for a message.
 *
 *  - **p2p / group top level**: scope = `chatId`.
 *  - **native group thread**: scope = `${chatId}:${threadId}` — each regular
 *    or topic-group thread is an independent conversation with its own
 *    session / cwd / pending queue.
 *  - **p2p threads** remain scoped to the direct chat.
 *
 * Async because chat mode requires an API lookup (cached after first hit).
 * Callers typically await this once at intake/cardAction entry and pass
 * the resolved scope through.
 */
export async function scopeFor(
  channel: LarkChannel,
  chatId: string,
  threadId: string | undefined,
  cache: ChatModeCache,
): Promise<string> {
  const mode = await cache.resolve(channel, chatId);
  if (mode !== 'p2p' && threadId) {
    return `${chatId}:${threadId}`;
  }
  return chatId;
}

/** Convenience overload from a NormalizedMessage. */
export async function scopeForMessage(
  channel: LarkChannel,
  msg: NormalizedMessage,
  cache: ChatModeCache,
): Promise<string> {
  return scopeFor(channel, msg.chatId, msg.threadId, cache);
}
