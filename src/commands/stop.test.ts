import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentRun } from '../agent/types';
import { ActiveRuns } from '../bot/active-runs';
import { PendingQueue } from '../bot/pending-queue';
import type { AppConfig } from '../config/schema';
import { SessionStore } from '../session/store';
import { WorkspaceStore } from '../workspace/store';
import { tryHandleCommand, type Controls } from './index';

async function* emptyEvents() {
  return;
}

async function runStop(active: boolean): Promise<string> {
  const sent: string[] = [];
  const send = vi.fn(async (_chatId: string, content: { markdown?: string }) => {
    sent.push(content.markdown ?? '');
    return { messageId: 'reply-1' };
  });
  const activeRuns = new ActiveRuns();
  if (active) {
    const run: AgentRun = {
      events: emptyEvents(),
      stop: vi.fn(async () => {}),
      waitForExit: vi.fn(async () => true),
    };
    activeRuns.register('chat-1', run);
  }
  const cfg: AppConfig = {
    accounts: {
      app: {
        id: 'cli_test',
        secret: { source: 'env', id: 'LARK_APP_SECRET' },
        tenant: 'lark',
      },
    },
  };
  const controls: Controls = {
    cfg,
    configPath: join(tmpdir(), 'bridge-stop-test.json'),
    processId: 'process-1',
    restart: vi.fn(async () => {}),
    exit: vi.fn(async () => {}),
  };
  const message: NormalizedMessage = {
    messageId: 'message-1',
    chatId: 'chat-1',
    chatType: 'p2p',
    senderId: 'user-1',
    content: '/stop',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: Date.now(),
  };

  await tryHandleCommand({
    channel: { send } as unknown as LarkChannel,
    msg: message,
    scope: 'chat-1',
    chatMode: 'p2p',
    sessions: new SessionStore(join(tmpdir(), 'bridge-stop-sessions.json')),
    workspaces: new WorkspaceStore(join(tmpdir(), 'bridge-stop-workspaces.json')),
    agent: {} as AgentAdapter,
    activeRuns,
    pending: new PendingQueue(10, () => {}),
    controls,
  });

  return sent[0] ?? '';
}

describe('Stop command feedback', () => {
  it('confirms that an active run received the Stop request', async () => {
    await expect(runStop(true)).resolves.toContain('Stop requested');
  });

  it('reports when there is no active run to stop', async () => {
    await expect(runStop(false)).resolves.toContain('No active run');
  });
});
