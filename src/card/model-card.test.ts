import { describe, expect, it } from 'vitest';
import { cardActionFormValue, cardActionPayload } from './dispatcher';
import { modelFormCard, modelSavedCard, providerFormCard } from './model-card';

describe('Lark model cards', () => {
  it('shows providers before any provider-specific models', () => {
    const rendered = JSON.stringify(providerFormCard({
      currentModel: 'agy/gemini-4-hydrogen-high',
      currentProvider: 'agy',
      availableProviders: [
        { value: 'openai-codex', label: 'OpenAI Codex' },
        { value: 'anthropic', label: 'Anthropic Claude' },
        { value: 'agy', label: 'Antigravity (AGY)' },
      ],
    }));

    expect(rendered).toContain('"name":"provider"');
    expect(rendered).toContain('"initial_option":"agy"');
    expect(rendered).toContain('OpenAI Codex');
    expect(rendered).toContain('Anthropic Claude');
    expect(rendered).not.toContain('Gemini 4 Hydrogen');
    expect(rendered).not.toContain('"tag":"form"');
    expect(rendered).not.toContain('Continue');
    expect(rendered).toContain('"cmd":"model.cancel"');
  });


  it('routes a native standalone provider selection into the model command', () => {
    const event = {
      messageId: 'message-1',
      chatId: 'chat-1',
      operator: { openId: 'user-1' },
      action: {
        value: undefined,
        tag: 'select_static',
        option: 'agy',
      },
    };
    expect(cardActionPayload(event)).toEqual({ cmd: 'model.provider' });
    expect(cardActionFormValue(event)).toEqual({ provider: 'agy' });
  });
  it('shows only the selected provider model dropdown', () => {
    const rendered = JSON.stringify(modelFormCard({
      currentModel: 'agy/gemini-4-hydrogen-high',
      providerLabel: 'Antigravity (AGY)',
      availableModels: [
        { value: 'agy/gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
        { value: 'agy/gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      ],
    }));

    expect(rendered).toContain('"name":"model"');
    expect(rendered).toContain('"initial_option":"agy/gemini-4-hydrogen-high"');
    expect(rendered).toContain('Gemini 4 Hydrogen (High)');
    expect(rendered).not.toContain('OpenAI Codex');
    expect(rendered).toContain('"cmd":"model.submit"');
    expect(rendered).toContain('"cmd":"model"');
    expect(rendered).toContain('"cmd":"model.cancel"');
  });

  it('confirms the selected global model', () => {
    const rendered = JSON.stringify(modelSavedCard('anthropic/claude-opus-4-6', false));
    expect(rendered).toContain('Global model updated');
    expect(rendered).toContain('All Lark sessions will use');
    expect(rendered).toContain('anthropic/claude-opus-4-6');
  });
});
