import { describe, expect, it } from 'vitest';
import { modelFormCard, modelSavedCard } from './model-card';

describe('Lark model cards', () => {
  it('submits an available model from a dropdown through a card callback', () => {
    const rendered = JSON.stringify(modelFormCard({
      currentModel: 'agy/gemini-4-hydrogen-high',
      availableModels: [
        { value: 'openai/gpt-5.6-sol', label: 'OMP · openai/gpt-5.6-sol' },
        { value: 'agy/gemini-4-hydrogen-high', label: 'AGY · Gemini 4 Hydrogen (High)' },
      ],
    }));

    expect(rendered).toContain('"tag":"select_static"');
    expect(rendered).toContain('"name":"model"');
    expect(rendered).toContain('"initial_option":"agy/gemini-4-hydrogen-high"');
    expect(rendered).toContain('AGY · Gemini 4 Hydrogen (High)');
    expect(rendered).toContain('"value":"agy/gemini-4-hydrogen-high"');
    expect(rendered).toContain('OMP default (inherit)');
    expect(rendered).toContain('"form_action_type":"submit"');
    expect(rendered).toContain('"cmd":"model.submit"');
    expect(rendered).toContain('"cmd":"model.cancel"');
  });

  it('confirms the selected global model', () => {
    const rendered = JSON.stringify(modelSavedCard('anthropic/claude-opus-4-6', false));
    expect(rendered).toContain('Global model updated');
    expect(rendered).toContain('All Lark sessions will use');
    expect(rendered).toContain('anthropic/claude-opus-4-6');
  });
});
