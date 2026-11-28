import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { log } from '../core/logger';

interface StoredEvent {
  key: string;
  seenAt: number;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 10_000;

/** Persistent bounded deduplication for Lark delivery retries. */
export class EventDeduper {
  private readonly seen = new Map<string, number>();
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly path: string,
    private readonly ttlMs = DEFAULT_TTL_MS,
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
  ) {}

  async load(now = Date.now()): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as { events?: StoredEvent[] };
      for (const event of parsed.events ?? []) {
        if (typeof event.key !== 'string' || typeof event.seenAt !== 'number') continue;
        if (now - event.seenAt <= this.ttlMs) this.seen.set(event.key, event.seenAt);
      }
      this.prune(now);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /** Returns false when the event was already accepted inside the TTL. */
  accept(key: string, now = Date.now()): boolean {
    this.prune(now);
    const seenAt = this.seen.get(key);
    if (seenAt !== undefined && now - seenAt <= this.ttlMs) return false;
    this.seen.set(key, now);
    this.prune(now);
    this.schedulePersist();
    return true;
  }

  async flush(): Promise<void> {
    await this.saving;
  }

  private prune(now: number): void {
    for (const [key, seenAt] of this.seen) {
      if (now - seenAt > this.ttlMs) this.seen.delete(key);
    }
    while (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value as string | undefined;
      if (!oldest) break;
      this.seen.delete(oldest);
    }
  }

  private schedulePersist(): void {
    const events = [...this.seen].map(([key, seenAt]) => ({ key, seenAt }));
    this.saving = this.saving
      .then(async () => {
        await mkdir(dirname(this.path), { recursive: true });
        await writeFile(this.path, `${JSON.stringify({ events }, null, 2)}\n`, 'utf8');
      })
      .catch((err: unknown) => log.fail('dedup', err, { step: 'persist' }));
  }
}

export function eventKeyForMessage(msg: NormalizedMessage): string {
  const raw = (msg as NormalizedMessage & { raw?: unknown }).raw;
  const eventId = eventIdFromRaw(raw);
  return eventId ? `event:${eventId}` : `message:${msg.messageId}`;
}

function eventIdFromRaw(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const direct = raw.event_id;
  if (typeof direct === 'string' && direct) return direct;
  const header = raw.header;
  if (!isRecord(header)) return undefined;
  return typeof header.event_id === 'string' && header.event_id ? header.event_id : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
