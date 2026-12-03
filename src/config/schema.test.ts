import { describe, expect, it } from 'vitest';
import {
  getAgyBinary,
  getAgyForceApproved,
  getOmpBinary,
  getOmpModel,
  getOmpSessionDir,
  getOmpThinking,
  getOmpTools,
  getWorkspaceDirs,
  type AppConfig,
} from './schema';

function cfg(preferences: AppConfig['preferences'] = {}): AppConfig {
  return {
    accounts: { app: { id: 'cli_x', secret: 'secret', tenant: 'feishu' } },
    preferences,
  };
}

describe('OMP preferences', () => {
  it('defaults OMP binary to omp', () => {
    expect(getOmpBinary(cfg())).toBe('omp');
  });

  it('defaults and trims the AGY binary', () => {
    expect(getAgyBinary(cfg())).toBe('agy');
    expect(getAgyBinary(cfg({ agyBinary: ' /opt/bin/agy ' }))).toBe('/opt/bin/agy');
  });

  it('enables AGY force approval only when explicitly true', () => {
    expect(getAgyForceApproved(cfg())).toBe(false);
    expect(getAgyForceApproved(cfg({ agyForceApproved: true }))).toBe(true);
  });

  it('trims configured OMP binary and model', () => {
    expect(getOmpBinary(cfg({ ompBinary: ' /opt/bin/omp ' }))).toBe('/opt/bin/omp');
    expect(getOmpModel(cfg({ ompModel: ' gpt-5.5 ' }))).toBe('gpt-5.5');
  });

  it('falls back to legacy Codex binary and model when OMP fields are absent', () => {
    expect(getOmpBinary(cfg({ codexBinary: ' /opt/bin/codex ' }))).toBe('/opt/bin/codex');
    expect(getOmpModel(cfg({ codexModel: ' gpt-5.1 ' }))).toBe('gpt-5.1');
  });

  it('omits empty optional OMP flags', () => {
    expect(getOmpModel(cfg({ ompModel: '   ' }))).toBeUndefined();
    expect(getOmpThinking(cfg({ ompThinking: '   ' }))).toBeUndefined();
    expect(getOmpTools(cfg({ ompTools: '   ' }))).toBeUndefined();
  });

  it('trims OMP thinking, tools, and session dir', () => {
    expect(getOmpThinking(cfg({ ompThinking: ' xhigh ' }))).toBe('xhigh');
    expect(getOmpTools(cfg({ ompTools: ' read,bash ' }))).toBe('read,bash');
    expect(getOmpSessionDir(cfg({ ompSessionDir: ' /tmp/sessions ' }))).toBe('/tmp/sessions');
  });

  it('trims and deduplicates extra workspace directories', () => {
    expect(getWorkspaceDirs(cfg({ workspaceDirs: [' /repo ', '', '/repo', '/other'] }))).toEqual([
      '/repo',
      '/other',
    ]);
  });
});
