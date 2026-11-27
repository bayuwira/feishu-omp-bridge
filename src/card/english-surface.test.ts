import { describe, expect, it } from 'vitest';
import {
  accountCancelledCard,
  accountCurrentCard,
  accountFailureCard,
  accountFormCard,
  accountSuccessCard,
  accountValidatingCard,
} from './account-cards';
import { configCancelledCard, configFormCard, configSavedCard } from './config-card';
import { modelFailureCard, modelFormCard, modelSavedCard } from './model-card';
import { renderOmpUiRequestCard, renderOmpUiResultCard } from './omp-ui';
import { renderCard } from './run-renderer';
import { initialState, markInterrupted } from './run-state';
import { renderText } from './text-renderer';
import { helpCard, statusCard, workspacesCard } from './templates';

const HAN_CHARACTERS = /[\u3400-\u9fff]/u;

const config = {
  messageReply: 'markdown' as const,
  showToolCalls: true,
  maxConcurrentRuns: 10,
  runIdleTimeoutMinutes: 0,
  requireMentionInGroup: true,
  allowedUsers: '',
  allowedChats: '',
  admins: '',
};

describe('English Lark surfaces', () => {
  it('renders built-in cards without Chinese text', () => {
    const permissionCard = renderOmpUiRequestCard({
      id: 'ui-1',
      method: 'confirm',
      title: 'AGY permission approval',
      message: 'Allow write_file(cheatsheet.md)?',
      confirmLabel: 'Approve',
      denyLabel: 'Reject',
      adminOnly: true,
    });
    const cards = [
      statusCard({
        cwd: '/repo',
        sessionId: 'session-123',
        sessionStale: true,
        agentName: 'Oh My Pi',
        scope: 'chat:thread',
        chatMode: 'group',
        threadScoped: true,
        model: 'openai/gpt-5.6-sol',
      }),
      helpCard(),
      workspacesCard('/repo', { repo: '/repo' }),
      accountCurrentCard({ appId: 'cli_1234567890123456', botName: 'Owllie', tenant: 'lark' }),
      accountFormCard({ errorMessage: 'Invalid credentials' }),
      accountValidatingCard(),
      accountSuccessCard({ appId: 'cli_1234567890123456', botName: 'Owllie', tenant: 'lark' }),
      accountFailureCard('Invalid credentials'),
      accountCancelledCard(),
      configFormCard(config),
      configSavedCard(config),
      configCancelledCard(),
      modelFormCard({
        currentModel: 'agy/gemini-4-hydrogen-high',
        scopeOverride: true,
        availableModels: [
          { value: 'openai/gpt-5.6-sol', label: 'OMP · openai/gpt-5.6-sol' },
          { value: 'agy/gemini-4-hydrogen-high', label: 'AGY · Gemini 4 Hydrogen (High)' },
        ],
      }),
      modelSavedCard('openai/gpt-5.6-sol', false),
      modelFailureCard('Unknown model'),
      permissionCard,
      renderOmpUiResultCard('AGY permission approval', 'approved'),
      renderOmpUiResultCard('AGY permission approval', 'rejected'),
      renderCard(markInterrupted(initialState)),
    ];

    for (const card of cards) {
      expect(JSON.stringify(card)).not.toMatch(HAN_CHARACTERS);
    }
    expect(JSON.stringify(permissionCard)).toContain('Approve');
    expect(JSON.stringify(permissionCard)).toContain('Reject');
    expect(renderText(markInterrupted(initialState))).not.toMatch(HAN_CHARACTERS);
  });
});
