import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore } from './store';

describe('SessionStore model isolation', () => {
  it('persists a separate model override for each Lark scope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-session-store-'));
    const path = join(dir, 'sessions.json');
    const store = new SessionStore(path);

    store.setModel('chat-a', 'openai/gpt-5.6-sol');
    store.setModel('chat-b:thread-1', 'anthropic/claude-opus-4-6');
    store.set('chat-c', 'omp-session', '/repo', 'omp');
    await store.flush();

    const loaded = new SessionStore(path);
    await loaded.load();
    expect(loaded.getModel('chat-a')).toBe('openai/gpt-5.6-sol');
    expect(loaded.getModel('chat-b:thread-1')).toBe('anthropic/claude-opus-4-6');
    expect(loaded.resumeFor('chat-c', '/repo', 'omp')).toBe('omp-session');
    expect(loaded.resumeFor('chat-c', '/repo', 'agy')).toBeUndefined();
    loaded.set('chat-c', 'agy-session', '/repo', 'agy');
    expect(loaded.resumeFor('chat-c', '/repo', 'agy')).toBe('agy-session');
    expect(loaded.resumeFor('chat-c', '/repo', 'omp')).toBeUndefined();

    loaded.clear('chat-a');
    expect(loaded.getModel('chat-a')).toBeUndefined();
    expect(loaded.getModel('chat-b:thread-1')).toBe('anthropic/claude-opus-4-6');
  });
});
