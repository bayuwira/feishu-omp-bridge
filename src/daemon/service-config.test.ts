import { describe, expect, it } from 'vitest';
import { buildPlist } from './launchd';
import { buildLauncherCmd } from './schtasks';
import { buildUnit } from './systemd';

const base = {
  nodePath: '/runtime/node',
  bridgeEntryPath: '/bridge/cli.js',
  envPath: '/usr/bin',
};

describe('daemon config path', () => {
  it('persists a custom config in every service definition', () => {
    const configPath = '/workspace with spaces/.omp/lark-gateway.local.json';

    expect(buildPlist({ ...base, configPath })).toContain(
      '<string>--config</string>\n        <string>/workspace with spaces/.omp/lark-gateway.local.json</string>',
    );
    expect(buildUnit({ ...base, configPath })).toContain(
      'run --config "/workspace with spaces/.omp/lark-gateway.local.json"',
    );
    expect(buildLauncherCmd({ ...base, configPath })).toContain(
      'run --config "/workspace with spaces/.omp/lark-gateway.local.json"',
    );
  });

  it('keeps the default service command when no config is supplied', () => {
    expect(buildPlist(base)).not.toContain('--config');
    expect(buildUnit(base)).not.toContain('--config');
    expect(buildLauncherCmd(base)).not.toContain('--config');
  });
});
