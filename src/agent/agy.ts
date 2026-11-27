import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ChildProcessByStdio } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { Readable } from 'node:stream';
import { log } from '../core/logger';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from './types';
import { buildOmpPrompt } from './omp/args';

const execFileAsync = promisify(execFile);

export const AGY_MODEL_PREFIX = 'agy/';
export const DEFAULT_AGY_MODEL = 'gemini-4-hydrogen-high';

export interface AgyModel {
  id: string;
  name: string;
}

export interface AgyAdapterOptions {
  binary?: string;
}

type AgyChild = ChildProcessByStdio<null, Readable, Readable>;

export class AgyAdapter implements AgentAdapter {
  readonly id = 'agy';
  readonly displayName = 'Antigravity CLI';

  private readonly binary: string;

  constructor(opts: AgyAdapterOptions = {}) {
    this.binary = opts.binary ?? 'agy';
  }

  async isAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn(this.binary, ['--version'], { stdio: 'ignore' });
      child.once('error', () => resolve(false));
      child.once('exit', (code) => resolve(code === 0));
    });
  }

  run(opts: AgentRunOptions): AgentRun {
    const model = opts.model?.trim() || DEFAULT_AGY_MODEL;
    const args = ['--sandbox', '--output-format', 'stream-json', '--model', model];
    if (opts.sessionId) args.push('--conversation', opts.sessionId);
    if (opts.cwd) args.push('--add-dir', opts.cwd);
    args.push('-p', buildOmpPrompt(opts.prompt));

    const child = spawn(this.binary, args, {
      cwd: opts.cwd,
      detached: true,
      env: {
        ...process.env,
        LARK_CHANNEL: process.env.LARK_CHANNEL ?? '1',
        FEISHU_OMP_BRIDGE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }) as AgyChild;
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const exited = waitForExit(child);
    let runtimeError: Error | undefined;
    child.once('error', (err) => {
      runtimeError = err;
    });

    log.info('agent', 'spawn', {
      agent: 'agy',
      pid: child.pid ?? null,
      cwd: opts.cwd ?? process.cwd(),
      hasSession: Boolean(opts.sessionId),
      promptChars: opts.prompt.length,
      model,
    });

    const stopGraceMs = opts.stopGraceMs ?? 5000;
    return {
      events: agyEvents(model, stdout, stderr, exited, () => runtimeError),
      async stop() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        signalProcessGroup(child, 'SIGTERM');
        if (await waitForExitWithin(exited, stopGraceMs)) return;
        signalProcessGroup(child, 'SIGKILL');
        await exited;
      },
      waitForExit(timeoutMs: number): Promise<boolean> {
        return waitForExitWithin(exited, timeoutMs);
      },
    };
  }
}

export function isAgyModel(model: string | undefined): boolean {
  return model?.startsWith(AGY_MODEL_PREFIX) === true;
}

export function agyModelId(model: string): string {
  return model.slice(AGY_MODEL_PREFIX.length) || DEFAULT_AGY_MODEL;
}

export async function listAgyModels(binary: string): Promise<AgyModel[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(binary, ['models'], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      timeout: 15_000,
    }));
  } catch {
    throw new Error('Unable to read the AGY model catalog');
  }
  const models = parseAgyModels(stdout);
  if (models.length === 0) throw new Error('AGY returned no available models');
  return models;
}

export function parseAgyModels(raw: string): AgyModel[] {
  return raw.split(/\r?\n/).flatMap((line) => {
    const [id, ...nameParts] = line.trim().split(/\t+/);
    const name = nameParts.join(' ').trim();
    return id && name && /^[a-z0-9][a-z0-9._-]*$/i.test(id) ? [{ id, name }] : [];
  });
}

export function matchAgyModel(models: readonly AgyModel[], requested: string): AgyModel {
  const query = requested.trim().toLowerCase().replace(/^agy\//, '');
  const exact = models.filter((model) => model.id.toLowerCase() === query || model.name.toLowerCase() === query);
  if (exact.length === 1) return exact[0]!;
  const fuzzy = models.filter((model) =>
    model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query),
  );
  if (fuzzy.length === 1) return fuzzy[0]!;
  if (fuzzy.length > 1) throw new Error(`AGY model \`${requested}\` matches multiple models`);
  throw new Error(`AGY model \`${requested}\` was not found`);
}

export interface ParsedAgyOutput {
  reply: string;
  conversationId: string;
  permissionRule?: string;
}

export function parseAgyOutput(raw: string): ParsedAgyOutput | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const values: unknown[] = [];
  try {
    values.push(JSON.parse(trimmed));
  } catch {
    for (const line of trimmed.split(/\r?\n/)) {
      try {
        values.push(JSON.parse(line));
      } catch {
        // Ignore non-JSON diagnostic lines.
      }
    }
  }

  let parsed: ParsedAgyOutput | undefined;
  for (const value of [...values].reverse()) {
    parsed = outputFromValue(value);
    if (parsed) break;
  }
  const permissionRule = permissionRuleFromValues(values);
  if (!parsed && !permissionRule) return undefined;
  return {
    reply: parsed?.reply ?? '',
    conversationId: parsed?.conversationId ?? '',
    ...(permissionRule ? { permissionRule } : {}),
  };
}

async function* agyEvents(
  model: string,
  stdout: Promise<string>,
  stderr: Promise<string>,
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  getError: () => Error | undefined,
): AsyncGenerator<AgentEvent> {
  yield { type: 'system', model: `${AGY_MODEL_PREFIX}${model}` };
  const [raw, diagnostic, result] = await Promise.all([stdout, stderr, exited]);
  if (diagnostic.trim()) log.warn('agent', 'agy-stderr', { chars: diagnostic.length });
  const runtimeError = getError();
  if (runtimeError) {
    yield { type: 'error', message: 'AGY could not be started' };
    return;
  }
  const parsed = parseAgyOutput(raw);
  if (result.code !== 0) {
    yield {
      type: 'error',
      message: result.signal
        ? `AGY stopped by ${result.signal}`
        : `AGY exited with code ${result.code ?? 'unknown'}`,
    };
    return;
  }
  if (parsed?.conversationId) {
    yield {
      type: 'system',
      sessionId: parsed.conversationId,
      model: `${AGY_MODEL_PREFIX}${model}`,
    };
  }
  if (parsed?.reply) yield { type: 'text', delta: parsed.reply };
  if (parsed?.permissionRule) {
    yield { type: 'text', delta: agyPermissionApprovalMessage(parsed.permissionRule) };
  }
  if (!parsed?.reply && !parsed?.permissionRule) {
    yield { type: 'error', message: 'AGY returned no reply. Check the gateway logs for its diagnostic.' };
    return;
  }
  yield {
    type: 'done',
    ...(parsed.conversationId ? { sessionId: parsed.conversationId } : {}),
  };
}

function outputFromValue(value: unknown): ParsedAgyOutput | undefined {
  if (Array.isArray(value)) {
    for (const item of [...value].reverse()) {
      const parsed = outputFromValue(item);
      if (parsed) return parsed;
    }
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as {
    response?: unknown;
    result?: unknown;
    conversation_id?: unknown;
    session_id?: unknown;
  };
  const nested = outputFromValue(record.result);
  const reply =
    stringValue(record.response) ||
    (typeof record.result === 'string' ? record.result : '') ||
    nested?.reply ||
    '';
  const conversationId =
    stringValue(record.conversation_id) ||
    stringValue(record.session_id) ||
    nested?.conversationId ||
    '';
  return reply || conversationId ? { reply, conversationId } : undefined;
}

function permissionRuleFromValues(values: readonly unknown[]): string | undefined {
  let denied = false;
  let candidate: { name: string; parameters: Record<string, unknown> } | undefined;

  for (const value of values) {
    const record = asRecord(value);
    if (!record) continue;
    const result = asRecord(record.result);
    const deniedActions = result?.denied_actions ?? record.denied_actions;
    if (Array.isArray(deniedActions) && deniedActions.length > 0) denied = true;

    const update = asRecord(record.step_update);
    const info = asRecord(update?.tool_info);
    const parameters = asRecord(info?.parameters);
    const name = stringValue(update?.tool_name) || stringValue(info?.name);
    if (update?.step_type === 'tool' && name && parameters) {
      candidate = { name, parameters };
    }
  }
  if (!denied || !candidate) return undefined;
  return permissionRuleForTool(candidate.name, candidate.parameters);
}

function permissionRuleForTool(name: string, parameters: Record<string, unknown>): string | undefined {
  const permission = name === 'run_command' ? 'command' : name;
  const preferredKeys =
    name === 'run_command'
      ? ['CommandLine', 'command', 'cmd']
      : ['Path', 'path', 'file_path', 'url'];
  const target =
    preferredKeys.map((key) => stringValue(parameters[key])).find(Boolean) ??
    Object.values(parameters).map(stringValue).find(Boolean);
  if (!target) return undefined;
  const rule = `${permission}(${target.trim()})`;
  return isValidAgyPermissionRule(rule) ? rule : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isValidAgyPermissionRule(rule: string): boolean {
  const trimmed = rule.trim();
  return (
    trimmed.length <= 2000 &&
    !/[\r\n\0`]/.test(trimmed) &&
    !/^unsandboxed\(/i.test(trimmed) &&
    !/^command\((?:bash|sh|zsh|fish)(?:\s|\))/i.test(trimmed) &&
    /^[A-Za-z_][A-Za-z0-9_-]*\(.+\)$/.test(trimmed)
  );
}

export async function addAgyPermissionRule(
  rule: string,
  settingsPath = join(homedir(), '.gemini', 'antigravity-cli', 'settings.json'),
): Promise<boolean> {
  const trimmed = rule.trim();
  if (!isValidAgyPermissionRule(trimmed)) {
    throw new Error('Invalid or unsafe AGY permission rule');
  }

  let added = false;
  permissionWrites = permissionWrites.catch(() => undefined).then(async () => {
    let root: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(await readFile(settingsPath, 'utf8'));
      if (!asRecord(parsed)) throw new Error('AGY settings root must be a JSON object');
      root = parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const permissions = { ...(asRecord(root.permissions) ?? {}) };
    const allow = Array.isArray(permissions.allow)
      ? permissions.allow.filter((entry): entry is string => typeof entry === 'string')
      : [];
    if (allow.includes(trimmed)) return;
    permissions.allow = [...allow, trimmed];
    root.permissions = permissions;

    await mkdir(dirname(settingsPath), { recursive: true });
    const temporaryPath = join(
      dirname(settingsPath),
      `.${basename(settingsPath)}.${process.pid}.${Date.now()}.tmp`,
    );
    await writeFile(temporaryPath, `${JSON.stringify(root, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(temporaryPath, settingsPath);
    added = true;
  });
  await permissionWrites;
  return added;
}

function agyPermissionApprovalMessage(rule: string): string {
  return [
    'AGY needs approval for this exact action.',
    '',
    'Approve it permanently as an administrator, then resend your request:',
    '```',
    `/agy allow ${rule}`,
    '```',
    'Matching future actions will be approved automatically. Broad shell or unsandboxed rules are not accepted.',
  ].join('\n');
}

let permissionWrites: Promise<void | undefined> = Promise.resolve();

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function collect(stream: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      value += chunk;
    });
    stream.once('end', () => resolve(value));
    stream.once('error', reject);
  });
}

function waitForExit(
  child: AgyChild,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function waitForExitWithin(
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: NodeJS.Timeout;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

function signalProcessGroup(child: AgyChild, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}
