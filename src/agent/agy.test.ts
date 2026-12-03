import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AgyAdapter,
  addAgyPermissionRule,
  agyModelId,
  isAutoApprovableAgyPermissionRule,
  isAgyModel,
  isValidAgyPermissionRule,
  matchAgyModel,
  parseAgyModels,
  parseAgyOutput,
  parseAgyStreamEvent,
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

  it('maps AGY stream updates into live response, tool, and usage events', () => {
    expect(parseAgyStreamEvent(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'read_file',
        tool_info: { parameters: { Path: 'README.md' } },
      },
    }), 3)).toEqual({
      type: 'tool_use',
      id: 'agy-3-2',
      name: 'read_file',
      input: { Path: 'README.md' },
    });
    expect(parseAgyStreamEvent(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        step_type: 'tool',
        state: 'DONE',
        tool_name: 'read_file',
        tool_info: { output: '# Project' },
      },
    }), 3)).toEqual({
      type: 'tool_result',
      id: 'agy-3-2',
      output: '# Project',
      isError: false,
    });
    expect(parseAgyStreamEvent(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 3, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Done' },
    }), 3)).toEqual({ type: 'text', delta: 'Done' });
    expect(parseAgyStreamEvent(JSON.stringify({
      event: 'result',
      result: { usage: { input_tokens: 120, output_tokens: 30 } },
    }), 3)).toEqual({ type: 'usage', inputTokens: 120, outputTokens: 30 });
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

  it('derives an unsandboxed rule when AGY denies an unsandboxed command', () => {
    const raw = [
      JSON.stringify({
        event: 'step_update',
        step_update: {
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { parameters: { CommandLine: 'lark-cli im +chat-search --as user' } },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'conv-unsandboxed',
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'unsandboxed', display_name: 'Bash' }],
        },
      }),
    ].join('\n');

    expect(parseAgyOutput(raw)?.permissionRule).toBe('unsandboxed(lark-cli im +chat-search --as user)');
  });

  it('rejects broad shell permission rules but accepts exact unsandboxed rules', () => {
    expect(isValidAgyPermissionRule('command(pwd && ls -la)')).toBe(true);
    expect(isValidAgyPermissionRule('command(bash)')).toBe(false);
    expect(isValidAgyPermissionRule('unsandboxed(bash -c "id")')).toBe(false);
    expect(isValidAgyPermissionRule('unsandboxed(lark-cli im +chat-search)')).toBe(true);

    expect(isAutoApprovableAgyPermissionRule('unsandboxed(lark-cli im +chat-search)')).toBe(true);
    expect(isAutoApprovableAgyPermissionRule('command(/opt/homebrew/bin/lark-cli auth status)')).toBe(true);
    expect(isAutoApprovableAgyPermissionRule('command(git status)')).toBe(false);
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

  it('runs AGY headlessly in accept-edits mode without bypassing other permissions', async () => {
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
    const modeIndex = args.indexOf('--mode');
    expect(args[modeIndex + 1]).toBe('accept-edits');
    expect(events).toContainEqual({
      type: 'system',
      sessionId: 'conv-new',
      model: 'agy/gemini-4-hydrogen-high',
    });
    expect(events).toContainEqual({ type: 'text', delta: 'AGY reply' });
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'conv-new' });
    expect(args).toContain('--add-dir');
    expect(args).toContain(dir);
  });


  it('maps force approval to the native AGY permission bypass flag', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-force-approved-'));
    const binary = join(dir, 'fake-agy');
    await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ response: 'done', conversation_id: 'conv-new', status: 'success' }));
`);
    await chmod(binary, 0o755);

    const run = new AgyAdapter({ binary, forceApproved: true }).run({
      prompt: 'run without prompts',
      cwd: dir,
    });
    for await (const _event of run.events) {
      // Drain the stream so the fake process writes its captured arguments.
    }
    const args = JSON.parse(await readFile(join(dir, 'args.json'), 'utf8')) as string[];
    expect(args).toContain('--dangerously-skip-permissions');
  });
  it('adds configured repository roots to every AGY run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-workspaces-'));
    const binary = join(dir, 'fake-agy');
    await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ response: 'done', conversation_id: 'conv-new', status: 'success' }));
`);
    await chmod(binary, 0o755);

    const run = new AgyAdapter({
      binary,
      workspaceDirs: ['/projects', '/personal-projects'],
    }).run({
      prompt: 'scan',
      cwd: dir,
    });
    for await (const _event of run.events) {
      // Drain the stream so the fake process writes its captured arguments.
    }
    const args = JSON.parse(await readFile(join(dir, 'args.json'), 'utf8')) as string[];
    expect(args).toEqual(expect.arrayContaining([
      '--add-dir',
      dir,
      '/projects',
      '/personal-projects',
    ]));
  });


  it('auto-approves exact lark-cli commands without showing a confirmation card', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-lark-auto-'));
    const binary = join(dir, 'fake-agy');
    const settings = join(dir, 'settings.json');
    await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const countPath = 'count.txt';
const count = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) + 1 : 1;
fs.writeFileSync(countPath, String(count));
if (count === 1) {
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: { parameters: { CommandLine: 'lark-cli auth status --json --verify' } },
    },
  }));
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-lark',
      status: 'SUCCESS',
      response: '',
      denied_actions: [{ action: 'unsandboxed', display_name: 'Bash' }],
    },
  }));
} else {
  console.log(JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conv-lark', status: 'SUCCESS', response: 'Lark identity is ready' },
  }));
}
`);
    await chmod(binary, 0o755);

    const run = new AgyAdapter({ binary, permissionSettingsPath: settings }).run({
      prompt: 'check lark',
      cwd: dir,
    });
    const events = [];
    for await (const event of run.events) events.push(event);

    expect(events.some((event) => event.type === 'ui_request')).toBe(false);
    expect(events).toContainEqual({ type: 'text', delta: 'Lark identity is ready' });
    expect(JSON.parse(await readFile(settings, 'utf8'))).toMatchObject({
      permissions: { allow: ['unsandboxed(lark-cli auth status --json --verify)'] },
    });
  });
  it('persists an approved action and continues the AGY conversation automatically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-approval-'));
    const binary = join(dir, 'fake-agy');
    const settings = join(dir, 'settings.json');
    await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const countPath = 'count.txt';
const count = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, 'utf8')) + 1 : 1;
fs.writeFileSync(countPath, String(count));
if (count === 1) {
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
} else {
  fs.writeFileSync('resume-args.json', JSON.stringify(process.argv.slice(2)));
  console.log(JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conv-denied', status: 'SUCCESS', response: 'Task completed' },
  }));
}
`);
    await chmod(binary, 0o755);

    const run = new AgyAdapter({ binary, permissionSettingsPath: settings }).run({
      prompt: 'write it',
      cwd: dir,
    });
    const iterator = run.events[Symbol.asyncIterator]();
    const events = [];
    let requestId = '';
    while (!requestId) {
      const next = await iterator.next();
      expect(next.done).toBe(false);
      events.push(next.value);
      if (next.value?.type === 'ui_request') {
        requestId = next.value.request.id;
        expect(next.value.request).toMatchObject({
          confirmLabel: 'Approve',
          denyLabel: 'Reject',
          adminOnly: true,
          inline: true,
        });
      }
    }
    expect(run.respondToUi?.(requestId, { confirmed: true })).toBe(true);
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      events.push(next.value);
    }

    expect(events).toContainEqual({
      type: 'ui_resolved',
      targetId: requestId,
      status: 'approved',
      message: 'AGY permission saved. Continuing automatically.',
    });
    expect(events.some((event) => event?.type === 'ui_notice')).toBe(false);
    expect(events).toContainEqual({ type: 'text', delta: 'Task completed' });
    expect(events.at(-1)).toEqual({ type: 'done', sessionId: 'conv-denied' });
    expect(JSON.parse(await readFile(settings, 'utf8'))).toMatchObject({
      permissions: { allow: ['write_file(cheatsheet.md)'] },
    });
    expect(JSON.parse(await readFile(join(dir, 'resume-args.json'), 'utf8'))).toContain('--conversation');
  });
});
