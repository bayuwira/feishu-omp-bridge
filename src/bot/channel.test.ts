import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import { describe, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentRun } from '../agent/types';
import type { Controls } from '../commands';
import type { AppConfig } from '../config/schema';
import { MediaCache } from '../media/cache';
import { SessionStore } from '../session/store';
import { WorkspaceStore } from '../workspace/store';
import { ActiveRuns } from './active-runs';
import { resolveAgyForceApproval, runAgentBatch } from './channel';

function message(): NormalizedMessage {
  return {
    messageId: 'message-resume',
    chatId: 'chat-1',
    chatType: 'group',
    threadId: 'thread-1',
    senderId: 'user-1',
    content: 'resume',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: true,
    createTime: Date.now(),
  };
}


describe('AGY per-message force approval', () => {
  it('enables force approval for an administrator and removes the control token', () => {
    expect(resolveAgyForceApproval('verify and push --force-approved', true)).toEqual({
      prompt: 'verify and push',
      requested: true,
      forceApproved: true,
    });
  });

  it('does not grant force approval to a non-administrator', () => {
    expect(resolveAgyForceApproval('verify and push --force-approved', false)).toEqual({
      prompt: 'verify and push',
      requested: true,
      forceApproved: false,
    });
  });

  it('ignores a control token that is not at the end of the message', () => {
    const content = '--force-approved explain this option';
    expect(resolveAgyForceApproval(content, true)).toEqual({
      prompt: content,
      requested: false,
      forceApproved: false,
    });
  });
});
describe('Lark run visibility', () => {
  it('does not start an agent run when the initial thinking card cannot be delivered', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lark-visible-run-'));
    const scope = 'chat-1:thread-1';
    const sessions = new SessionStore(join(dir, 'sessions.json'));
    sessions.set(scope, 'session-1', dir, 'omp');
    const workspaces = new WorkspaceStore(join(dir, 'workspaces.json'));
    workspaces.setCwd(scope, dir);

    let eventsConsumed = false;
    const run: AgentRun = {
      events: {
        async *[Symbol.asyncIterator]() {
          eventsConsumed = true;
          yield {
            type: 'ui_request' as const,
            request: {
              id: 'approval-1',
              method: 'confirm' as const,
              title: 'Permission approval',
              message: 'Approve this action',
              inline: true,
            },
          };
        },
      },
      stop: vi.fn(async () => {}),
      waitForExit: vi.fn(async () => true),
    };
    const agent: AgentAdapter = {
      id: 'omp',
      displayName: 'OMP',
      isAvailable: vi.fn(async () => true),
      run: vi.fn(() => run),
    };
    const channel = {
      stream: vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND open.larksuite.com')),
    } as unknown as LarkChannel;
    const activeRuns = new ActiveRuns();
    const cfg: AppConfig = {
      accounts: { app: { id: 'app', secret: 'secret', tenant: 'lark' } },
      preferences: { messageReply: 'card', messageReplyMigrated: true },
    };

    await runAgentBatch({
      channel,
      agent,
      sessions,
      workspaces,
      activeRuns,
      media: new MediaCache(channel),
      batch: [message()],
      controls: { cfg } as Controls,
      scope,
      mode: 'group',
      workingReactions: new Map(),
    });

    expect(channel.stream).toHaveBeenCalledOnce();
    expect(eventsConsumed).toBe(false);
    expect(run.stop).toHaveBeenCalledOnce();
    expect(activeRuns.has(scope)).toBe(false);
  });
});
