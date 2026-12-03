import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ChildProcessByStdio } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { log } from '../core/logger';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions, AgentUiResponse } from './types';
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
  permissionSettingsPath?: string;
  workspaceDirs?: string[];
  forceApproved?: boolean;
}

type AgyChild = ChildProcessByStdio<null, Readable, Readable>;

interface AgyExecution {
  child: AgyChild;
  stdout: Readable;
  stderr: Promise<string>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  getError(): Error | undefined;
}

interface AgyApproval {
  id: string;
  response: Promise<AgentUiResponse>;
  resolve(response: AgentUiResponse): void;
}

export class AgyAdapter implements AgentAdapter {
  readonly id = 'agy';
  readonly displayName = 'Antigravity CLI';

  private readonly binary: string;
  private readonly permissionSettingsPath: string | undefined;
  private readonly workspaceDirs: string[];
  private readonly forceApproved: boolean;

  constructor(opts: AgyAdapterOptions = {}) {
    this.binary = opts.binary ?? 'agy';
    this.permissionSettingsPath = opts.permissionSettingsPath;
    this.workspaceDirs = opts.workspaceDirs ?? [];
    this.forceApproved = opts.forceApproved === true;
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
    const stopGraceMs = opts.stopGraceMs ?? 5000;
    let active: AgyExecution | undefined;
    let pendingApproval: AgyApproval | undefined;
    let approvalSequence = 0;
    let stopped = false;

    const spawnExecution = (prompt: string, sessionId: string | undefined): AgyExecution => {
      const args = ['--sandbox', '--mode', 'accept-edits', '--output-format', 'stream-json', '--model', model];
      if (this.forceApproved) args.push('--dangerously-skip-permissions');
      if (sessionId) args.push('--conversation', sessionId);
      const workspaceDirs = [...new Set([opts.cwd, ...this.workspaceDirs].filter((dir): dir is string => Boolean(dir)))];
      for (const directory of workspaceDirs) args.push('--add-dir', directory);
      args.push('-p', buildOmpPrompt(prompt));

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
      let runtimeError: Error | undefined;
      child.once('error', (err) => {
        runtimeError = err;
      });
      const execution: AgyExecution = {
        child,
        stdout: child.stdout,
        stderr: collect(child.stderr),
        exited: waitForExit(child),
        getError: () => runtimeError,
      };
      active = execution;
      log.info('agent', 'spawn', {
        agent: 'agy',
        pid: child.pid ?? null,
        cwd: opts.cwd ?? process.cwd(),
        hasSession: Boolean(sessionId),
        promptChars: prompt.length,
        model,
      });
      return execution;
    };

    const createApproval = (): AgyApproval => {
      let resolve!: (response: AgentUiResponse) => void;
      const approval: AgyApproval = {
        id: `agy-permission-${Date.now()}-${++approvalSequence}`,
        response: new Promise<AgentUiResponse>((settle) => {
          resolve = settle;
        }),
        resolve: (response) => resolve(response),
      };
      pendingApproval = approval;
      return approval;
    };

    return {
      events: agyEvents({
        model,
        prompt: opts.prompt,
        sessionId: opts.sessionId,
        permissionSettingsPath: this.permissionSettingsPath,
        spawnExecution,
        createApproval,
        isStopped: () => stopped,
      }),
      respondToUi(requestId, response) {
        if (pendingApproval?.id !== requestId) return false;
        const approval = pendingApproval;
        pendingApproval = undefined;
        setTimeout(() => approval.resolve(response), 0);
        return true;
      },
      async stop() {
        stopped = true;
        const approval = pendingApproval;
        pendingApproval = undefined;
        approval?.resolve({ cancelled: true });
        const execution = active;
        if (!execution || execution.child.exitCode !== null || execution.child.signalCode !== null) return;
        signalProcessGroup(execution.child, 'SIGTERM');
        if (await waitForExitWithin(execution.exited, stopGraceMs)) return;
        signalProcessGroup(execution.child, 'SIGKILL');
        await execution.exited;
      },
      waitForExit(timeoutMs: number): Promise<boolean> {
        return active ? waitForExitWithin(active.exited, timeoutMs) : Promise.resolve(true);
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

export function parseAgyStreamEvent(raw: string, executionSequence = 0): AgentEvent | undefined {
  let record: Record<string, unknown> | undefined;
  try {
    record = asRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
  if (!record) return undefined;

  if (record.event === 'result') {
    const result = asRecord(record.result);
    const usage = asRecord(result?.usage);
    const inputTokens = numberValue(usage?.input_tokens);
    const outputTokens = numberValue(usage?.output_tokens);
    if (inputTokens === undefined && outputTokens === undefined) return undefined;
    return { type: 'usage', ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}) };
  }

  if (record.event !== 'step_update') return undefined;
  const update = asRecord(record.step_update);
  if (!update) return undefined;
  const stepType = stringValue(update.step_type);
  const state = stringValue(update.state);
  const text = stringValue(update.text_delta);
  if (stepType === 'agent_response' && state === 'ACTIVE' && text) {
    return { type: 'text', delta: text };
  }
  if (['thinking', 'reasoning', 'thought'].includes(stepType) && text) {
    return { type: 'thinking', delta: text };
  }
  if (stepType !== 'tool') return undefined;

  const info = asRecord(update.tool_info);
  const name = stringValue(update.tool_name) || stringValue(info?.name);
  if (!name) return undefined;
  const stepIndex = typeof update.step_index === 'number' || typeof update.step_index === 'string'
    ? String(update.step_index)
    : name;
  const id = `agy-${executionSequence}-${stepIndex}`;
  if (state === 'ACTIVE') {
    return { type: 'tool_use', id, name, input: asRecord(info?.parameters) ?? {} };
  }
  if (state !== 'DONE' && state !== 'ERROR' && state !== 'FAILED') return undefined;
  const outputValue = info?.output;
  const output = typeof outputValue === 'string'
    ? outputValue
    : outputValue === undefined
      ? state
      : JSON.stringify(outputValue);
  return { type: 'tool_result', id, output, isError: state !== 'DONE' };
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

interface AgyEventsOptions {
  model: string;
  prompt: string;
  sessionId?: string;
  permissionSettingsPath?: string;
  spawnExecution(prompt: string, sessionId: string | undefined): AgyExecution;
  createApproval(): AgyApproval;
  isStopped(): boolean;
}

const MAX_PERMISSION_APPROVALS = 20;

async function* agyEvents(opts: AgyEventsOptions): AsyncGenerator<AgentEvent> {
  yield { type: 'system', model: `${AGY_MODEL_PREFIX}${opts.model}` };
  let prompt = opts.prompt;
  let sessionId = opts.sessionId;
  let approvals = 0;
  let executionSequence = 0;

  while (!opts.isStopped()) {
    const execution = opts.spawnExecution(prompt, sessionId);
    executionSequence += 1;
    const lines: string[] = [];
    let streamedReply = false;
    for await (const line of createInterface({ input: execution.stdout, crlfDelay: Infinity })) {
      lines.push(line);
      const event = parseAgyStreamEvent(line, executionSequence);
      if (!event) continue;
      if (event.type === 'text') streamedReply = true;
      yield event;
    }
    const [diagnostic, result] = await Promise.all([execution.stderr, execution.exited]);
    if (diagnostic.trim()) log.warn('agent', 'agy-stderr', { chars: diagnostic.length });
    if (execution.getError()) {
      yield { type: 'error', message: 'AGY could not be started' };
      return;
    }
    const parsed = parseAgyOutput(lines.join('\n'));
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
      sessionId = parsed.conversationId;
      yield {
        type: 'system',
        sessionId,
        model: `${AGY_MODEL_PREFIX}${opts.model}`,
      };
    }
    if (parsed?.reply && !streamedReply) yield { type: 'text', delta: parsed.reply };

    if (parsed?.permissionRule) {
      if (approvals >= MAX_PERMISSION_APPROVALS) {
        yield { type: 'error', message: 'AGY requested too many permissions in one run.' };
        return;
      }
      if (isAutoApprovableAgyPermissionRule(parsed.permissionRule)) {
        try {
          await addAgyPermissionRule(parsed.permissionRule, opts.permissionSettingsPath);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          yield { type: 'error', message: `Could not save the AGY permission: ${message}` };
          return;
        }
        approvals += 1;
        log.info('agent', 'agy-permission-auto-approved', { tool: 'lark-cli' });
        prompt = 'The exact lark-cli permission was approved and saved. Retry it and continue the previous task now.';
        continue;
      }
      const approval = opts.createApproval();
      yield {
        type: 'ui_request',
        request: {
          id: approval.id,
          method: 'confirm',
          title: 'AGY permission approval',
          message: [
            'AGY needs this exact action:',
            '```',
            parsed.permissionRule,
            '```',
            'Approve to add it to the persistent whitelist and continue automatically.',
          ].join('\n'),
          confirmLabel: 'Approve',
          denyLabel: 'Reject',
          adminOnly: true,
          inline: true,
        },
      };
      const response = await approval.response;
      if (opts.isStopped()) return;
      if (!('confirmed' in response) || !response.confirmed) {
        yield {
          type: 'ui_resolved',
          targetId: approval.id,
          status: 'rejected',
          message: 'AGY permission rejected. Nothing was added to the whitelist.',
        };
        yield { type: 'done', ...(sessionId ? { sessionId } : {}) };
        return;
      }
      try {
        await addAgyPermissionRule(parsed.permissionRule, opts.permissionSettingsPath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        yield {
          type: 'ui_resolved',
          targetId: approval.id,
          status: 'rejected',
          message: `Could not save the AGY permission: ${message}`,
        };
        yield { type: 'error', message: `Could not save the AGY permission: ${message}` };
        return;
      }
      approvals += 1;
      yield {
        type: 'ui_resolved',
        targetId: approval.id,
        status: 'approved',
        message: 'AGY permission saved. Continuing automatically.',
      };
      prompt = 'The requested tool permission was approved and saved. Continue the previous task now.';
      continue;
    }

    if (!parsed?.reply) {
      yield { type: 'error', message: 'AGY returned no reply. Check the gateway logs for its diagnostic.' };
      return;
    }
    yield { type: 'done', ...(sessionId ? { sessionId } : {}) };
    return;
  }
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
  let unsandboxed = false;
  let candidate: { name: string; parameters: Record<string, unknown> } | undefined;

  for (const value of values) {
    const record = asRecord(value);
    if (!record) continue;
    const result = asRecord(record.result);
    const deniedActions = result?.denied_actions ?? record.denied_actions;
    if (Array.isArray(deniedActions) && deniedActions.length > 0) {
      denied = true;
      if (deniedActions.some((entry) => asRecord(entry)?.action === 'unsandboxed')) unsandboxed = true;
    }

    const update = asRecord(record.step_update);
    const info = asRecord(update?.tool_info);
    const parameters = asRecord(info?.parameters);
    const name = stringValue(update?.tool_name) || stringValue(info?.name);
    if (update?.step_type === 'tool' && name && parameters) {
      candidate = { name, parameters };
    }
  }
  if (!denied || !candidate) return undefined;
  return permissionRuleForTool(candidate.name, candidate.parameters, unsandboxed);
}

function permissionRuleForTool(
  name: string,
  parameters: Record<string, unknown>,
  unsandboxed = false,
): string | undefined {
  const permission = name === 'run_command' ? (unsandboxed ? 'unsandboxed' : 'command') : name;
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
    !/^(?:command|unsandboxed)\((?:bash|sh|zsh|fish)(?:\s|\))/i.test(trimmed) &&
    /^[A-Za-z_][A-Za-z0-9_-]*\(.+\)$/.test(trimmed)
  );
}

export function isAutoApprovableAgyPermissionRule(rule: string): boolean {
  return /^(?:command|unsandboxed)\((?:\/[^\s)]+\/)?lark-cli(?:\s|\))/i.test(rule.trim());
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
