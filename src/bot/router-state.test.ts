import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chunkText, stripLeadingBotMention } from './channel';
import { EventDeduper, eventKeyForMessage } from './event-deduper';
import { PendingQueue } from './pending-queue';

function message(messageId: string, content = 'hello'): NormalizedMessage {
  return {
    messageId,
    chatId: 'chat-1',
    chatType: 'group',
    threadId: 'root-1',
    senderId: 'user-1',
    content,
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
  };
}

afterEach(() => vi.useRealTimers());

describe('Lark router durable state', () => {
  it('deduplicates raw event ids across process restarts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lark-dedup-'));
    const path = join(dir, 'events.json');
    const msg = { ...message('message-1'), raw: { header: { event_id: 'event-1' } } };
    expect(eventKeyForMessage(msg)).toBe('event:event-1');

    const first = new EventDeduper(path);
    await first.load(1_000);
    expect(first.accept(eventKeyForMessage(msg), 1_000)).toBe(true);
    await first.flush();

    const restarted = new EventDeduper(path);
    await restarted.load(2_000);
    expect(restarted.accept(eventKeyForMessage(msg), 2_000)).toBe(false);
  });

  it('restores queued messages and flushes one thread in FIFO order', async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'lark-queue-'));
    const path = join(dir, 'queue.json');
    const first = new PendingQueue(10, () => {}, path);
    first.push('chat-1:root-1', message('message-1'));
    first.push('chat-1:root-1', message('message-2'));
    await first.close();

    const flushed: string[][] = [];
    const restarted = new PendingQueue(10, (_scope, batch) => {
      flushed.push(batch.map((item) => item.messageId));
    }, path);
    await restarted.load();
    expect(restarted.size('chat-1:root-1')).toBe(2);
    restarted.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(flushed).toEqual([['message-1', 'message-2']]);
    await restarted.close();
  });

  it('migrates queued thread-id entries to the root-message session scope', async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), 'lark-queue-root-'));
    const path = join(dir, 'queue.json');
    const reply = {
      ...message('message-1'),
      rootId: 'root-message-1',
      threadId: 'generated-thread-1',
      replyToMessageId: 'root-message-1',
    };
    await writeFile(path, JSON.stringify({
      scopes: { 'chat-1:generated-thread-1': [reply] },
    }));

    const flushed: string[] = [];
    const queue = new PendingQueue(10, (scope) => flushed.push(scope), path);
    await queue.load();
    expect(queue.size('chat-1:root-message-1')).toBe(1);
    expect(queue.size('chat-1:generated-thread-1')).toBe(0);

    queue.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(flushed).toEqual(['chat-1:root-message-1']);
    await queue.close();
  });
});

describe('Lark router message normalization', () => {
  it('removes only the leading bot mention', () => {
    expect(stripLeadingBotMention('@Owllie   /status', 'Owllie')).toBe('/status');
    expect(stripLeadingBotMention('<at user_id="bot">Owllie</at> review this')).toBe('review this');
  });

  it('chunks long plain-text output without dropping content', () => {
    const source = 'abcdefghij';
    const chunks = chunkText(source, 4);
    expect(chunks).toEqual(['abcd', 'efgh', 'ij']);
    expect(chunks.join('')).toBe(source);
  });
});
