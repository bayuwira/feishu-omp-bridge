import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionStore } from './store';

describe('SessionStore backend isolation', () => {
  it('persists resumable sessions and discards legacy per-scope models', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-session-store-'));
    const path = join(dir, 'sessions.json');
    await writeFile(path, JSON.stringify({
      'chat-a': {
        sessionId: 'omp-session',
        cwd: '/repo',
        agentId: 'omp',
        model: 'openai/gpt-5.6-sol',
        updatedAt: Date.now(),
      },
    }));

    const loaded = new SessionStore(path);
    await loaded.load();
    expect(loaded.getRaw('chat-a')).toEqual({
      sessionId: 'omp-session',
      cwd: '/repo',
      agentId: 'omp',
      updatedAt: expect.any(Number),
    });
    expect(loaded.resumeFor('chat-a', '/repo', 'omp')).toBe('omp-session');
    expect(loaded.resumeFor('chat-a', '/repo', 'agy')).toBeUndefined();

    loaded.set('chat-a', 'agy-session', '/repo', 'agy');
    expect(loaded.resumeFor('chat-a', '/repo', 'agy')).toBe('agy-session');
    expect(loaded.resumeFor('chat-a', '/repo', 'omp')).toBeUndefined();
  });
});
