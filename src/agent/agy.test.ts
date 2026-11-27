import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgyAdapter,
  addAgyPermissionRule,
  agyModelId,
  isAgyModel,
  isValidAgyPermissionRule,
  matchAgyModel,
  parseAgyModels,
  parseAgyOutput,
} from './agy';

const catalog = [
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
];

describe('AGY model integration', () => {
  it('parses and resolves the AGY model catalog', () => {
    expect(parseAgyModels('Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n')).toEqual([
      catalog[0],
    ]);
    expect(matchAgyModel(catalog, 'hydrogen-high')).toEqual(catalog[0]);
    expect(isAgyModel('agy/gemini-4-hydrogen-high')).toBe(true);
    expect(agyModelId('agy/gemini-4-hydrogen-high')).toBe('gemini-4-hydrogen-high');
  });

  it('parses direct, nested, and noisy AGY results', () => {
    expect(parseAgyOutput('{"response":"hello","conversation_id":"conv-1"}')).toEqual({
      reply: 'hello',
      conversationId: 'conv-1',
    });
    expect(parseAgyOutput('banner\n{"type":"result","result":{"response":"done","session_id":"conv-2"}}')).toEqual({
      reply: 'done',
      conversationId: 'conv-2',
    });
  });

  it('turns a denied headless tool into an exact approval rule', () => {
    const raw = [
      JSON.stringify({
        event: 'step_update',
        step_update: {
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { parameters: { CommandLine: 'pwd && ls -la' } },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-denied',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      }),
    ].join('\n');

    expect(parseAgyOutput(raw)).toEqual({
      reply: '',
      conversationId: 'conv-denied',
      permissionRule: 'command(pwd && ls -la)',
    });
  });

  it('rejects unsandboxed and broad shell permission rules', () => {
    expect(isValidAgyPermissionRule('command(pwd && ls -la)')).toBe(true);
    expect(isValidAgyPermissionRule('command(bash)')).toBe(false);
    expect(isValidAgyPermissionRule('unsandboxed(lark-cli)')).toBe(false);
  });

  it('persists an approved rule without replacing existing AGY settings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-settings-'));
    const settings = join(dir, 'settings.json');
    await writeFile(settings, JSON.stringify({
      customSetting: true,
      permissions: { allow: ['command(ls)'], ask: ['write_file'] },
    }));

    expect(await addAgyPermissionRule('write_file(cheatsheet.md)', settings)).toBe(true);
    expect(await addAgyPermissionRule('write_file(cheatsheet.md)', settings)).toBe(false);
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({
      customSetting: true,
      permissions: {
        allow: ['command(ls)', 'write_file(cheatsheet.md)'],
        ask: ['write_file'],
      },
    });
  });

  it('runs AGY headlessly without implicit permission bypass', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-'));
    const binary = join(dir, 'fake-agy');
    await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') process.exit(0);
fs.writeFileSync('args.json', JSON.stringify(args));
console.log(JSON.stringify({ response: 'AGY reply', conversation_id: 'conv-new', status: 'success' }));
`);
    await chmod(binary, 0o755);

    const run = new AgyAdapter({ binary }).run({
      prompt: 'hello',
      cwd: dir,
      sessionId: 'conv-old',
      model: 'gemini-4-hydrogen-high',
    });
    const events = [];
    for await (const event of run.events) events.push(event);
    const args = JSON.parse(await readFile(join(dir, 'args.json'), 'utf8')) as string[];

    expect(args).toContain('--sandbox');
    expect(args).toContain('--conversation');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(events).toContainEqual({
      type: 'system',
      sessionId: 'conv-new',
      model: 'agy/gemini-4-hydrogen-high',
    });
    expect(events).toContainEqual({ type: 'text', delta: 'AGY reply' });
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'conv-new' });
  });

  it('reports a code-zero denied action instead of a generic exit error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-denied-'));
    const binary = join(dir, 'fake-agy');
    await writeFile(binary, `#!/usr/bin/env node
console.log(JSON.stringify({
  event: 'step_update',
  step_update: {
    state: 'ERROR',
    step_type: 'tool',
    tool_name: 'write_file',
    tool_info: { parameters: { Path: 'cheatsheet.md' } },
  },
}));
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-denied',
    status: 'SUCCESS',
    response: '',
    denied_actions: [{ action: 'write_file', display_name: 'Write file' }],
  },
}));
`);
    await chmod(binary, 0o755);

    const run = new AgyAdapter({ binary }).run({ prompt: 'write it', cwd: dir });
    const events = [];
    for await (const event of run.events) events.push(event);

    expect(events).toContainEqual({
      type: 'text',
      delta: expect.stringContaining('/agy allow write_file(cheatsheet.md)'),
    });
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'conv-denied' });
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });
});
