import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { log } from '../core/logger';

interface PendingEntry {
  messages: NormalizedMessage[];
  timer?: NodeJS.Timeout;
}

interface StoredQueue {
  scopes?: Record<string, NormalizedMessage[]>;
}

export type FlushHandler = (scope: string, batch: NormalizedMessage[]) => void;

/**
 * File-backed per-scope FIFO debounce queue. One scope is one Lark thread.
 * Messages in a scope run strictly sequentially; independent scopes are
 * limited separately by ProcessPool.
 */
export class PendingQueue {
  private readonly map = new Map<string, PendingEntry>();
  private readonly blocked = new Set<string>();
  private saving: Promise<void> = Promise.resolve();
  private started = false;

  constructor(
    private readonly delayMs: number,
    private readonly onFlush: FlushHandler,
    private readonly path?: string,
  ) {}

  async load(): Promise<void> {
    if (!this.path) return;
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as StoredQueue;
      for (const [storedScope, messages] of Object.entries(parsed.scopes ?? {})) {
        for (const message of messages.filter(isStoredMessage)) {
          const scope = message.rootId ? `${message.chatId}:${message.rootId}` : storedScope;
          const existing = this.map.get(scope);
          if (existing) existing.messages.push(message);
          else this.map.set(scope, { messages: [message] });
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /** Start timers only after the Lark transport is connected. */
  start(): void {
    if (this.started) return;
    this.started = true;
    for (const [scope, entry] of this.map) {
      if (!this.blocked.has(scope)) entry.timer = this.armTimer(scope);
    }
  }

  push(scope: string, msg: NormalizedMessage): number {
    const existing = this.map.get(scope);
    if (existing) {
      clearTimeout(existing.timer);
      existing.messages.push(msg);
      existing.timer =
        this.started && !this.blocked.has(scope) ? this.armTimer(scope) : undefined;
      this.schedulePersist();
      return existing.messages.length;
    }
    this.map.set(scope, {
      messages: [msg],
      timer:
        this.started && !this.blocked.has(scope) ? this.armTimer(scope) : undefined,
    });
    this.schedulePersist();
    return 1;
  }

  size(scope: string): number {
    return this.map.get(scope)?.messages.length ?? 0;
  }

  cancel(scope: string): NormalizedMessage[] {
    const entry = this.map.get(scope);
    if (!entry) return [];
    clearTimeout(entry.timer);
    this.map.delete(scope);
    this.schedulePersist();
    return entry.messages;
  }

  /** Stop timers but preserve queued messages for the next process start. */
  async close(): Promise<void> {
    this.started = false;
    for (const entry of this.map.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    this.blocked.clear();
    this.schedulePersist();
    await this.saving;
  }

  /** Pause the debounce timer; pushed messages keep accumulating. */
  block(scope: string): void {
    if (this.blocked.has(scope)) return;
    this.blocked.add(scope);
    const entry = this.map.get(scope);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    log.info('queue', 'blocked', { scope, queued: entry?.messages.length ?? 0 });
  }

  /** Resume the debounce timer; arms a fresh quiet window if anything queued. */
  unblock(scope: string): void {
    if (!this.blocked.has(scope)) return;
    this.blocked.delete(scope);
    const entry = this.map.get(scope);
    log.info('queue', 'unblocked', { scope, queued: entry?.messages.length ?? 0 });
    if (!this.started || !entry || entry.messages.length === 0) return;
    clearTimeout(entry.timer);
    entry.timer = this.armTimer(scope);
  }

  private armTimer(scope: string): NodeJS.Timeout {
    return setTimeout(() => this.flush(scope), this.delayMs);
  }

  private flush(scope: string): void {
    const entry = this.map.get(scope);
    if (!entry) return;
    this.map.delete(scope);
    this.schedulePersist();
    try {
      this.onFlush(scope, entry.messages);
    } catch (err) {
      log.fail('queue', err, { scope, batchSize: entry.messages.length });
    }
  }

  private schedulePersist(): void {
    if (!this.path) return;
    const scopes = Object.fromEntries(
      [...this.map].map(([scope, entry]) => [scope, entry.messages]),
    );
    this.saving = this.saving
      .then(async () => {
        await mkdir(dirname(this.path!), { recursive: true });
        await writeFile(this.path!, `${JSON.stringify({ scopes }, null, 2)}\n`, 'utf8');
      })
      .catch((err: unknown) => log.fail('queue', err, { step: 'persist' }));
  }
}

function isStoredMessage(value: unknown): value is NormalizedMessage {
  if (!value || typeof value !== 'object') return false;
  const msg = value as Partial<NormalizedMessage>;
  return (
    typeof msg.messageId === 'string' &&
    typeof msg.chatId === 'string' &&
    typeof msg.senderId === 'string' &&
    typeof msg.content === 'string' &&
    Array.isArray(msg.resources)
  );
}
