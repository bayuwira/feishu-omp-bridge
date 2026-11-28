import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter } from '../agent/types';
import { ActiveRuns } from '../bot/active-runs';
import { PendingQueue } from '../bot/pending-queue';
import type { AppConfig } from '../config/schema';
import { tryHandleCommand, type Controls } from './index';
import { SessionStore } from '../session/store';
import { WorkspaceStore } from '../workspace/store';

const message: NormalizedMessage = {
  messageId: 'message-1',
  chatId: 'chat-1',
  chatType: 'p2p',
  senderId: 'user-1',
  content: '/model default',
  rawContentType: 'text',
  resources: [],
  mentions: [],
  mentionAll: false,
  mentionedBot: false,
  createTime: Date.now(),
};

describe('global Lark model selection', () => {
  it('updates and persists the gateway default instead of one session scope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bridge-global-model-'));
    const configPath = join(dir, 'config.json');
    const cfg: AppConfig = {
      accounts: {
        app: {
          id: 'cli_test',
          secret: { source: 'env', id: 'LARK_APP_SECRET' },
          tenant: 'lark',
        },
      },
      preferences: { ompModel: 'agy/gemini-4-hydrogen-high' },
    };
    const controls: Controls = {
      cfg,
      configPath,
      processId: 'process-1',
      restart: vi.fn(async () => {}),
      exit: vi.fn(async () => {}),
    };
    const send = vi.fn(async () => ({ messageId: 'reply-1' }));
    const sessions = new SessionStore(join(dir, 'sessions.json'));

    const handled = await tryHandleCommand({
      channel: { send } as unknown as LarkChannel,
      msg: message,
      scope: 'chat-1',
      chatMode: 'p2p',
      sessions,
      workspaces: new WorkspaceStore(join(dir, 'workspaces.json')),
      agent: {} as AgentAdapter,
      activeRuns: new ActiveRuns(),
      pending: new PendingQueue(10, () => {}),
      controls,
    });

    expect(handled).toBe(true);
    expect(cfg.preferences?.ompModel).toBeUndefined();
    expect(sessions.getRaw('chat-1')).toBeUndefined();
    const saved = JSON.parse(await readFile(configPath, 'utf8')) as AppConfig;
    expect(saved.preferences?.ompModel).toBeUndefined();
  });
});
