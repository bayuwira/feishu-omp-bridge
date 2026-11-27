import { describe, expect, it } from 'vitest';
import { matchOmpModel } from './models';

const models = [
  'openai/gpt-5.6-sol',
  'openai/gpt-5.6-mini',
  'anthropic/claude-opus-4-6',
];

describe('OMP model matching', () => {
  it('accepts an exact provider/model or unique model id', () => {
    expect(matchOmpModel(models, 'openai/gpt-5.6-sol')).toBe('openai/gpt-5.6-sol');
    expect(matchOmpModel(models, 'claude-opus-4-6')).toBe('anthropic/claude-opus-4-6');
  });

  it('accepts an unambiguous fuzzy model name', () => {
    expect(matchOmpModel(models, 'opus-4-6')).toBe('anthropic/claude-opus-4-6');
  });

  it('rejects ambiguous or unknown names', () => {
    expect(() => matchOmpModel(models, 'gpt-5.6')).toThrow('matches multiple models');
    expect(() => matchOmpModel(models, 'missing')).toThrow('was not found');
  });
});
