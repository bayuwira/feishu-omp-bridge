import { describe, expect, it } from 'vitest';
import { modelFormCard, modelSavedCard } from './model-card';

describe('Lark model cards', () => {
  it('submits an available model from a dropdown through a card callback', () => {
    const rendered = JSON.stringify(modelFormCard({
      currentModel: 'openai/gpt-5.6-sol',
      scopeOverride: true,
      availableModels: ['openai/gpt-5.6-sol', 'anthropic/claude-opus-4-6'],
    }));

    expect(rendered).toContain('"tag":"select_static"');
    expect(rendered).toContain('"name":"model"');
    expect(rendered).toContain('"initial_option":"openai/gpt-5.6-sol"');
    expect(rendered).toContain('anthropic/claude-opus-4-6');
    expect(rendered).toContain('OMP default (inherit)');
    expect(rendered).toContain('"form_action_type":"submit"');
    expect(rendered).toContain('"cmd":"model.submit"');
    expect(rendered).toContain('"cmd":"model.cancel"');
  });

  it('confirms the selected scope model', () => {
    expect(JSON.stringify(modelSavedCard('anthropic/claude-opus-4-6', false))).toContain(
      'anthropic/claude-opus-4-6',
    );
  });
});
