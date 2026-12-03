import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { LarkChannel, NormalizedMessage } from '@larksuiteoapi/node-sdk';
import type { AgentAdapter } from '../agent/types';
import {
  AGY_MODEL_PREFIX,
  DEFAULT_AGY_MODEL,
  addAgyPermissionRule,
  isAgyModel,
  listAgyModels,
  matchAgyModel,
} from '../agent/agy';
import { listOmpModels, resolveOmpModel } from '../agent/omp/models';
import type { ActiveRuns } from '../bot/active-runs';
import type { PendingQueue } from '../bot/pending-queue';
import {
  accountCurrentCard,
  accountFailureCard,
  accountFormCard,
  accountSuccessCard,
} from '../card/account-cards';
import { configCancelledCard, configFormCard, configSavedCard } from '../card/config-card';
import {
  modelFailureCard,
  modelFormCard,
  modelSavedCard,
  providerFormCard,
  type SelectOption,
} from '../card/model-card';
import {
  forgetManagedCard,
  scheduleManagedCardUpdate,
  sendManagedCard,
  updateManagedCard,
} from '../card/managed';
import { helpCard, statusCard, workspacesCard } from '../card/templates';
import type { AppConfig, MessageReplyMode, TenantBrand } from '../config/schema';
import {
  getAgentStopGraceMs,
  getAgyBinary,
  getAgyForceApproved,
  getMaxConcurrentRuns,
  getMessageReplyMode,
  getOmpBinary,
  getOmpModel,
  getOmpSessionDir,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  isAdmin,
  secretKeyForApp,
} from '../config/schema';
import { setSecret } from '../config/keystore';
import { buildEncryptedAccountConfig, saveConfig } from '../config/store';
import { log, readRecentLogs, sanitizeLogsForDoctor } from '../core/logger';
import { renderCard } from '../card/run-renderer';
import {
  finalizeIfRunning,
  initialState,
  markInterrupted,
  reduce,
  type RunState,
} from '../card/run-state';
import { isAlive, readAndPrune, resolveTarget } from '../runtime/registry';
import type { SessionStore } from '../session/store';
import { validateAppCredentials } from '../utils/feishu-auth';
import type { WorkspaceStore } from '../workspace/store';
import { createBoundChat, defaultChatName } from '../bot/group';

export interface Controls {
  /** Restart the bridge in-process: disconnect WS, kill OMP runs, reload
   * config, reconnect with the new credentials. */
  restart(): Promise<void>;
  /** Stop this whole process gracefully (disconnect + exit). Used by /exit
   * when the user targets the receiving process itself. */
  exit(): Promise<void>;
  /** Path to the config file the bridge was started with. */
  configPath: string;
  /** The current app config (snapshot at startChannel time). */
  cfg: AppConfig;
  /** This process's short id in the registry. Used by /ps to highlight the
   * receiving process and by /exit to detect self-target. */
  processId: string;
}

export interface CommandContext {
  channel: LarkChannel;
  msg: NormalizedMessage;
  /**
   * Session scope string. Direct messages and group top-level messages use
   * `msg.chatId`; native regular-group and topic-group threads use
   * `${chatId}:${threadId}`. All handlers should read/write session,
   * workspace, and active-run state through this scope.
   */
  scope: string;
  /** Resolved chat mode for `msg.chatId`. Used by /status to surface the
   * scope semantic to the user (`topic` shows "话题独立 session"). */
  chatMode: 'p2p' | 'group' | 'topic';
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  agent: AgentAdapter;
  activeRuns: ActiveRuns;
  pending: PendingQueue;
  controls: Controls;
  /** Set when invoked from a CardKit 2.0 form submit. Keys are input `name`s. */
  formValue?: Record<string, unknown>;
  /** True when this invocation came from a card button click rather than a
   * text command. Determines whether to update the existing card vs send a
   * new one. */
  fromCardAction?: boolean;
}

type Handler = (args: string, ctx: CommandContext) => Promise<void>;

const handlers: Record<string, Handler> = {
  '/new': handleNew,
  '/reset': handleNew,
  '/cd': handleCd,
  '/ws': handleWs,
  '/status': handleStatus,
  '/model': handleModel,
  '/compact': handleCompact,
  '/shake': handleCompact,
  '/agy': handleAgy,
  '/help': handleHelp,
  '/account': handleAccount,
  '/config': handleConfig,
  '/stop': handleStop,
  '/timeout': handleTimeout,
  '/ps': handlePs,
  '/exit': handleExit,
  '/doctor': handleDoctor,
  '/reconnect': handleReconnect,
};

/**
 * Commands that can mutate credentials, lifecycle, filesystem reach, or
 * surface sensitive runtime state. Gated on the configured admin allowlist;
 * empty list = no restriction (every allowed user can run them — see
 * `isAdmin` in config/schema).
 */
const ADMIN_COMMANDS = new Set([
  '/account',
  '/agy',
  '/config',
  '/exit',
  '/reconnect',
  '/doctor',
  '/cd',
  '/ws',
]);

function isAdminCommand(cmd: string): boolean {
  return ADMIN_COMMANDS.has(cmd.startsWith('/') ? cmd : `/${cmd}`);
}

export async function tryHandleCommand(ctx: CommandContext): Promise<boolean> {
  const trimmed = ctx.msg.content.trim();
  if (!trimmed.startsWith('/')) return false;
  const parts = trimmed.split(/\s+/);
  const cmd = parts[0] ?? '';
  const args = parts.slice(1).join(' ');
  const h = handlers[cmd];
  if (!h) return false;
  if (isAdminCommand(cmd) && !isAdmin(ctx.controls.cfg, ctx.msg.senderId)) {
    log.info('command', 'admin-deny', {
      cmd,
      sender: ctx.msg.senderId.slice(-6),
    });
    await reply(ctx, '❌ This command is restricted to administrators.');
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd });
  }
  return true;
}

/** Invoke a named command handler (e.g. from a card button click). */
export async function runCommandHandler(
  name: string,
  args: string,
  ctx: CommandContext,
): Promise<boolean> {
  const h = handlers[`/${name}`];
  if (!h) return false;
  if (isAdminCommand(name) && !isAdmin(ctx.controls.cfg, ctx.msg.senderId)) {
    log.info('command', 'admin-deny', {
      cmd: name,
      sender: ctx.msg.senderId.slice(-6),
      via: 'card',
    });
    // Card actions can't reply naturally (the `msg` is synthesized); the
    // click is silently denied. The button only renders for users who got
    // the original admin card in the first place, so this is an edge case.
    return true;
  }
  try {
    await h(args, ctx);
  } catch (err) {
    log.fail('command', err, { cmd: name });
  }
  return true;
}

/**
 * Send a plain markdown reply, swallowing any send error. Used by command
 * handlers where a failed reply shouldn't bubble up and crash the bot —
 * losing the message is better than dying.
 */
async function reply(ctx: CommandContext, markdown: string): Promise<void> {
  try {
    await ctx.channel.send(
      ctx.msg.chatId,
      { markdown },
      {
        replyTo: ctx.msg.messageId,
        ...(ctx.chatMode !== 'p2p' ? { replyInThread: true } : {}),
      },
    );
  } catch (err) {
    log.fail('command', err, { step: 'reply' });
  }
}

function expandTilde(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return `${homedir()}${p.slice(1)}`;
  return p;
}

async function resolveOmpSessionPath(
  sessionDir: string,
  sessionId: string,
): Promise<string | undefined> {
  try {
    const files = await readdir(sessionDir);
    const exact = files.find(
      (name) => name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`),
    );
    return exact ? join(sessionDir, exact) : undefined;
  } catch {
    return undefined;
  }
}

async function linkedProjectFiles(cwd: string): Promise<string[]> {
  const root = join(cwd, '.omp', 'projects');
  try {
    const features = await readdir(root, { withFileTypes: true });
    const files: string[] = [];
    for (const feature of features) {
      if (!feature.isDirectory()) continue;
      const entries = await readdir(join(root, feature.name), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile()) files.push(join('.omp', 'projects', feature.name, entry.name));
        if (files.length === 10) return files;
      }
    }
    return files;
  } catch {
    return [];
  }
}

async function handleAgy(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim();
  if (!trimmed.startsWith('allow ')) {
    await reply(ctx, 'Usage: `/agy allow <exact-rule>`');
    return;
  }
  const rule = trimmed.slice('allow '.length).trim();
  try {
    const added = await addAgyPermissionRule(rule);
    await reply(
      ctx,
      added
        ? `✓ Added AGY permission: \`${rule}\`\nMatching future actions are now auto-approved. Resend the original request.`
        : `AGY permission is already allowed: \`${rule}\`\nResend the original request.`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await reply(ctx, `❌ Could not add AGY permission: ${message}`);
  }
}

async function handleNew(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim();

  // /new chat [name]  — spin up a fresh group chat bound to a fresh session
  if (trimmed === 'chat' || trimmed.startsWith('chat ')) {
    const rawName = trimmed === 'chat' ? '' : trimmed.slice(5).trim();
    return handleNewChat(rawName, ctx);
  }

  const wasRunning = ctx.activeRuns.interrupt(ctx.scope);
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, wasRunning ? 'Stopped the active run and started a new session.' : 'Started a new session.');
}

async function handleNewChat(rawName: string, ctx: CommandContext): Promise<void> {
  const sourceCwd = ctx.workspaces.cwdFor(ctx.scope);
  const name = rawName || defaultChatName();

  let created;
  try {
    created = await createBoundChat({
      channel: ctx.channel,
      name,
      inviteOpenId: ctx.msg.senderId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await reply(ctx, `❌ Failed to create the group: ${msg}\n\nConfirm that the bot has the \`im:chat\` permission.`);
    return;
  }

  // Inherit cwd from the originating chat so the new group starts in the
  // same workspace; otherwise it'll fall back to $HOME.
  if (sourceCwd) {
    ctx.workspaces.setCwd(created.chatId, sourceCwd);
  }

  // Welcome the user inside the new group with a hint about how to start.
  const welcome = sourceCwd
    ? `🎉 Group created. The cwd was inherited from the source group: \`${sourceCwd}\`\n\nMention me with any message to start.`
    : '🎉 Group created.\n\nMention me with any message to start.';
  try {
    await ctx.channel.send(created.chatId, { markdown: welcome });
  } catch (err) {
    console.warn('[new-chat] welcome message failed:', err);
  }

  await reply(
    ctx,
    `✓ Created group **${created.name}**. Continue there.`,
  );
}

async function handleCd(args: string, ctx: CommandContext): Promise<void> {
  const input = args.trim();
  if (!input) {
    await reply(ctx, 'Usage: `/cd <absolute-path>` or `/cd ~/path`');
    return;
  }
  if (!input.startsWith('/') && !input.startsWith('~')) {
    await reply(ctx, 'Use an absolute path, or `~/path` for a directory under home.');
    return;
  }
  const absolute = expandTilde(input);
  try {
    const st = await stat(absolute);
    if (!st.isDirectory()) {
      await reply(ctx, `Path is not a directory: \`${absolute}\``);
      return;
    }
  } catch {
    await reply(ctx, `Path does not exist: \`${absolute}\``);
    return;
  }
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.workspaces.setCwd(ctx.scope, absolute);
  if (ctx.chatMode !== 'p2p' && !ctx.msg.threadId) {
    ctx.workspaces.setCwd(ctx.msg.chatId, absolute);
  }
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, `✓ Switched cwd to \`${absolute}\`\n(Session reset)`);
}

async function handleWs(args: string, ctx: CommandContext): Promise<void> {
  const parts = args.trim().split(/\s+/);
  const sub = parts[0] ?? '';
  const name = parts.slice(1).join(' ').trim();
  switch (sub) {
    case '':
    case 'list':
      return handleWsList(ctx);
    case 'save':
      return handleWsSave(name, ctx);
    case 'use':
      return handleWsUse(name, ctx);
    case 'remove':
    case 'rm':
      return handleWsRemove(name, ctx);
    default:
      await reply(ctx, 'Usage: `/ws [list|save <name>|use <name>|remove <name>]`');
  }
}

async function handleWsList(ctx: CommandContext): Promise<void> {
  const named = ctx.workspaces.listNamed();
  const currentCwd = ctx.workspaces.cwdFor(ctx.scope);
  const card = workspacesCard(currentCwd, named);
  await ctx.channel.send(
    ctx.msg.chatId,
    { card },
    {
      replyTo: ctx.msg.messageId,
      ...(ctx.chatMode !== 'p2p' ? { replyInThread: true } : {}),
    },
  );
}

async function handleWsSave(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, 'Usage: `/ws save <name>`');
    return;
  }
  const cwd = ctx.workspaces.cwdFor(ctx.scope);
  if (!cwd) {
    await reply(ctx, 'This chat has no cwd. Set one with `/cd` before saving it.');
    return;
  }
  ctx.workspaces.saveNamed(name, cwd);
  await reply(ctx, `✓ Saved workspace: \`${name}\` → ${cwd}`);
}

async function handleWsUse(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, 'Usage: `/ws use <name>`');
    return;
  }
  const cwd = ctx.workspaces.getNamed(name);
  if (!cwd) {
    await reply(ctx, `Workspace not found: \`${name}\``);
    return;
  }
  ctx.activeRuns.interrupt(ctx.scope);
  ctx.workspaces.setCwd(ctx.scope, cwd);
  if (ctx.chatMode !== 'p2p' && !ctx.msg.threadId) {
    ctx.workspaces.setCwd(ctx.msg.chatId, cwd);
  }
  ctx.sessions.clear(ctx.scope);
  await reply(ctx, `✓ Switched to \`${name}\` (${cwd})\n(Session reset)`);
}

async function handleWsRemove(name: string, ctx: CommandContext): Promise<void> {
  if (!name) {
    await reply(ctx, 'Usage: `/ws remove <name>`');
    return;
  }
  if (!ctx.workspaces.removeNamed(name)) {
    await reply(ctx, `Workspace not found: \`${name}\``);
    return;
  }
  await reply(ctx, `✓ Removed workspace: \`${name}\``);
}

async function handleStatus(_args: string, ctx: CommandContext): Promise<void> {
  const cwd = ctx.workspaces.cwdFor(ctx.scope) ?? ctx.workspaces.cwdFor(ctx.msg.chatId) ?? homedir();
  const sess = ctx.sessions.getRaw(ctx.scope);
  const model = getOmpModel(ctx.controls.cfg);
  const agentId = isAgyModel(model) ? 'agy' : 'omp';
  const [sessionPath, linkedFiles] = await Promise.all([
    sess?.sessionId && agentId === 'omp'
      ? resolveOmpSessionPath(getOmpSessionDir(ctx.controls.cfg), sess.sessionId)
      : Promise.resolve(undefined),
    linkedProjectFiles(cwd),
  ]);
  const card = statusCard({
    cwd,
    sessionId: sess?.sessionId,
    sessionPath,
    sessionMapPath: ctx.sessions.filePath(),
    sessionStale: Boolean(
      sess && (sess.cwd !== cwd || (sess.agentId ?? 'omp') !== agentId),
    ),
    agentName: agentId === 'agy' ? 'Antigravity CLI' : 'Oh My Pi',
    scope: ctx.scope,
    chatMode: ctx.chatMode,
    threadScoped: ctx.chatMode !== 'p2p',
    model,
    forceApproved: agentId === 'agy' ? getAgyForceApproved(ctx.controls.cfg) : undefined,
    queueDepth: ctx.pending.size(ctx.scope),
    linkedFiles,
  });
  await sendManagedCard(
    ctx.channel,
    ctx.msg.chatId,
    card,
    ctx.msg.messageId,
    ctx.chatMode !== 'p2p',
  );
}

async function handleStop(_args: string, ctx: CommandContext): Promise<void> {
  const interrupted = ctx.activeRuns.interrupt(ctx.scope);
  log.info('command', 'stop', { interrupted });
  await reply(
    ctx,
    interrupted
      ? '⏹ Stop requested. The run card will show **Interrupted** when the agent process exits.'
      : 'ℹ️ No active run is running in this thread.',
  );
}

async function handleCompact(_args: string, ctx: CommandContext): Promise<void> {
  if (ctx.activeRuns.has(ctx.scope)) {
    await reply(ctx, 'Stop the active run before compacting this session.');
    return;
  }
  const session = ctx.sessions.getRaw(ctx.scope);
  if (!session?.sessionId || !session.cwd) {
    await reply(ctx, 'This thread has no OMP session to compact yet.');
    return;
  }
  if ((session.agentId ?? 'omp') !== 'omp' || !ctx.agent.compactSession) {
    await reply(ctx, 'Compaction is unavailable for the selected agent.');
    return;
  }
  await reply(ctx, 'Compacting this thread session…');
  try {
    await ctx.agent.compactSession({ sessionId: session.sessionId, cwd: session.cwd });
    await reply(ctx, '✓ Session compacted. Continue in this thread.');
  } catch (err) {
    await reply(
      ctx,
      `❌ Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function handleTimeout(args: string, ctx: CommandContext): Promise<void> {
  const trimmed = args.trim().toLowerCase();
  const globalMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const globalMinutes = globalMs ? Math.round(globalMs / 60_000) : 0;
  const formatGlobal = (): string =>
    globalMinutes > 0 ? `${globalMinutes} minutes` : 'disabled';

  // /timeout — show effective value + source
  if (!trimmed) {
    const scopeMinutes = ctx.sessions.getIdleTimeoutMinutes(ctx.scope);
    const usage =
      '\n\nUsage:\n- `/timeout 15` sets this session to 15 minutes\n- `/timeout off` disables the timeout for this session\n- `/timeout default` clears the session override and uses the global default\n\n_Note: `/new` clears the session override and restores the global default_';
    if (scopeMinutes !== undefined) {
      const effective =
        scopeMinutes > 0 ? `${scopeMinutes} minutes` : 'disabled for this session';
      await reply(ctx, `⏱ Current session idle timeout: ${effective}\nGlobal default: ${formatGlobal()}${usage}`);
      return;
    }
    await reply(ctx, `⏱ Current session idle timeout: using global default (${formatGlobal()})${usage}`);
    return;
  }

  if (trimmed === 'default') {
    const cleared = ctx.sessions.clearIdleTimeoutOverride(ctx.scope);
    log.info('command', 'timeout-clear', { scope: ctx.scope, cleared });
    await reply(
      ctx,
      cleared
        ? `✅ Cleared the session override. Using the global default (${formatGlobal()}).`
        : `This session had no override. Using the global default (${formatGlobal()}).`,
    );
    return;
  }

  if (trimmed === 'off' || trimmed === '0') {
    ctx.sessions.setIdleTimeoutMinutes(ctx.scope, 0);
    log.info('command', 'timeout-off', { scope: ctx.scope });
    await reply(ctx, '✅ Disabled the idle timeout for this session.');
    return;
  }

  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < 1 || n > 120) {
    await reply(ctx, '❌ Usage: `/timeout <1-120>` / `/timeout off` / `/timeout default`');
    return;
  }
  ctx.sessions.setIdleTimeoutMinutes(ctx.scope, n);
  log.info('command', 'timeout-set', { scope: ctx.scope, minutes: n });
  await reply(ctx, `✅ Set this session idle timeout to ${n} minutes.`);
}

async function handlePs(_args: string, ctx: CommandContext): Promise<void> {
  const live = readAndPrune();
  log.info('command', 'ps', { count: live.length });
  if (live.length === 0) {
    await reply(ctx, 'No bots are running. This should be impossible because one is replying to you.');
    return;
  }

  const rows: string[] = [
    '| # | ID | Bot | Started |',
    '|---|---|---|---|',
  ];
  for (const [idx, e] of live.entries()) {
    const ago = formatAgo(Date.now() - new Date(e.startedAt).getTime());
    const me = e.id === ctx.controls.processId ? ' ← replying now' : '';
    const bot = e.botName ? `${e.botName} (\`${e.appId}\`)` : `\`${e.appId}\``;
    rows.push(`| ${idx + 1} | \`${e.id}\`${me} | ${bot} | ${ago} |`);
  }
  const body = [
    `🧭 **${live.length} bot(s) running**`,
    '',
    rows.join('\n'),
    '',
    'Use `/exit <id|#>` to stop one; `/exit ' + ctx.controls.processId + '` stops the bot replying to you.',
  ].join('\n');
  await reply(ctx, body);
}

async function handleExit(args: string, ctx: CommandContext): Promise<void> {
  const target = args.trim();
  if (!target) {
    await reply(
      ctx,
      'Usage: `/exit <id|#>` — `id` is the short ID shown by `/ps`; `#` is its row number.\n' +
        `The bot replying to you is \`${ctx.controls.processId}\`.`,
    );
    return;
  }
  const entry = resolveTarget(target);
  if (!entry) {
    await reply(ctx, `❌ No bot matches \`${target}\`. Send \`/ps\` to list available targets.`);
    return;
  }

  // Targeting ourselves — graceful disconnect + process.exit(0) via controls.
  if (entry.id === ctx.controls.processId) {
    log.info('command', 'exit-self', { id: entry.id });
    await reply(ctx, `👋 Stopping the current bot \`${entry.id}\`. Goodbye.`);
    // Detach to give the reply send a chance to complete before we tear
    // down. controls.exit() awaits disconnect then process.exit().
    void (async () => {
      await new Promise((r) => setTimeout(r, 300));
      await ctx.controls.exit().catch(() => {});
    })();
    return;
  }

  // Targeting another process — SIGTERM and report back. We can't easily
  // wait for it to die without blocking the command handler; trust the
  // target's own signal handler to unregister + exit.
  log.info('command', 'exit-other', { id: entry.id, pid: entry.pid });
  try {
    process.kill(entry.pid, 'SIGTERM');
  } catch (err) {
    await reply(ctx, `❌ Failed to stop bot \`${entry.id}\`: ${(err as Error).message}`);
    return;
  }
  // Brief grace before reporting.
  await new Promise((r) => setTimeout(r, 500));
  const stillAlive = isAlive(entry.pid);
  if (stillAlive) {
    await reply(
      ctx,
      `📨 Asked \`${entry.id}\` to stop, but it is still shutting down. Send \`/ps\` to check again.`,
    );
  } else {
    await reply(ctx, `✓ Stopped bot \`${entry.id}\`.`);
  }
}

function formatAgo(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

async function handleReconnect(_args: string, ctx: CommandContext): Promise<void> {
  log.info('command', 'reconnect');
  await reply(ctx, '⏳ Reconnecting...');
  try {
    await ctx.controls.restart();
    log.info('command', 'reconnect-ok');
  } catch (err) {
    log.fail('command', err, { step: 'reconnect' });
    await reply(ctx, `❌ Reconnect failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const DOCTOR_INSTRUCTIONS = `You are the feishu-omp-bridge diagnostic assistant. You receive:
1. The user's problem description
2. Recent runtime logs in JSON Lines format, oldest first

Log fields:
- ts: ISO timestamp
- level: info | warn | error
- phase: module phase. Common values: ws (WebSocket), intake, queue, flush, media, prompt, session, agent, card, comment, cardAction, command, sdk
- event: enter | exit | transition | fail | phase-specific event
- traceId: links events from the same logical operation
- chatId: Lark chat ID for correlating related events

Reply in English with exactly these three level-two Markdown sections:

## Possible causes
List the 1–3 most likely causes. Cite a concrete timestamp or traceId for each.

## Key log entries
Quote the 3–5 most relevant JSON lines and explain why each matters.

## Recommended next steps
List 1–3 concrete actions, such as checking a dependency, restarting a component, or waiting for recovery.

If the logs contain no relevant evidence, say "The logs are insufficient to determine the cause. Recommended next steps:" and list the actions. Be direct and omit greetings.`;

function buildDoctorPrompt(description: string, logs: string): string {
  const desc = description.trim() || '(No description provided. Identify the most significant anomaly in the logs.)';
  return `${DOCTOR_INSTRUCTIONS}

---

User problem description:
${desc}

Recent runtime logs:
\`\`\`
${logs}
\`\`\``;
}

async function handleDoctor(args: string, ctx: CommandContext): Promise<void> {
  log.info('command', 'doctor', {
    hasDescription: args.trim().length > 0,
    chatMode: ctx.chatMode,
  });
  // Killing any in-flight run on this chat — /doctor is a "I'm stuck" call.
  ctx.activeRuns.interrupt(ctx.scope);

  const rawLogs = await readRecentLogs({ maxBytes: 60_000 });
  if (!rawLogs.trim()) {
    await ctx.channel.send(
      ctx.msg.chatId,
      { text: 'No log files were found. The bridge may have just started or the log directory may be unavailable.' },
      { replyTo: ctx.msg.messageId },
    );
    return;
  }
  // Scrub identifying / credential material before the logs (a) reach
  // model provider via the agent prompt, and (b) end up in any card payload
  // Lark may cache server-side.
  const logs = sanitizeLogsForDoctor(rawLogs);

  // In group / topic chats other members would see the result card. Ack
  // in-channel, deliver the actual analysis privately to the operator's
  // open_id (Lark auto-opens the p2p chat with the bot).
  const isP2p = ctx.chatMode === 'p2p';
  if (!isP2p) {
    await reply(ctx, '🔍 Diagnostic request received. I will send the analysis to you in a direct message.');
  }

  const prompt = buildDoctorPrompt(args, logs);
  const run = ctx.agent.run({
    prompt,
    cwd: homedir(),
    stopGraceMs: getAgentStopGraceMs(ctx.controls.cfg),
  });
  const handle = ctx.activeRuns.register(ctx.scope, run);

  try {
    if (isP2p) {
      // Streaming card path — operator is the only viewer in p2p.
      await ctx.channel.stream(
        ctx.msg.chatId,
        {
          card: {
            initial: renderCard(initialState),
            producer: async (ctrl) => {
              let state: RunState = initialState;
              const flush = (): Promise<void> => ctrl.update(renderCard(state));
              for await (const evt of handle.run.events) {
                if (handle.interrupted) break;
                // /doctor runs are session-less: skip 'system' so we don't
                // persist a doctor's sessionId over the user's real session.
                if (evt.type === 'system') continue;
                if (evt.type === 'usage') {
                  if (evt.costUsd !== undefined) {
                    log.info('agent', 'usage', { step: 'doctor', costUsd: Number(evt.costUsd.toFixed(4)) });
                  }
                  continue;
                }
                state = reduce(state, evt);
                await flush();
                // Don't wait for stdout to close — OMP can have a brief
                // post-terminal cleanup tail, which would leave the for-await stuck.
                if (state.terminal !== 'running') break;
              }
              state = handle.interrupted ? markInterrupted(state) : finalizeIfRunning(state);
              await flush();
              await handle.run.stop();
            },
          },
        },
        { replyTo: ctx.msg.messageId },
      );
    } else {
      // Group / topic: buffer to completion, then DM the final card to the
      // operator. No live streaming — the group should see nothing past the
      // ack reply above.
      let state: RunState = initialState;
      for await (const evt of handle.run.events) {
        if (handle.interrupted) break;
        if (evt.type === 'system') continue;
        if (evt.type === 'usage') {
          if (evt.costUsd !== undefined) {
            log.info('agent', 'usage', { step: 'doctor', costUsd: Number(evt.costUsd.toFixed(4)) });
          }
          continue;
        }
        state = reduce(state, evt);
        if (state.terminal !== 'running') break;
      }
      state = handle.interrupted ? markInterrupted(state) : finalizeIfRunning(state);
      await handle.run.stop();
      // Send a one-shot interactive card by open_id. Lark routes it to the
      // user's p2p chat with the bot (auto-creates it if needed); other
      // group members never see this payload.
      await ctx.channel.rawClient.im.v1.message.create({
        params: { receive_id_type: 'open_id' },
        data: {
          receive_id: ctx.msg.senderId,
          msg_type: 'interactive',
          content: JSON.stringify(renderCard(state)),
        },
      });
    }
  } catch (err) {
    log.fail('command', err, { step: 'doctor' });
  } finally {
    ctx.activeRuns.unregister(ctx.scope, run);
  }
}

async function handleHelp(_args: string, ctx: CommandContext): Promise<void> {
  const card = helpCard();
  await ctx.channel.send(ctx.msg.chatId, { card }, { replyTo: ctx.msg.messageId });
}

// ─── /model ───────────────────────────────────────────────────────────────

async function handleModel(args: string, ctx: CommandContext): Promise<void> {
  const input = args.trim();
  if (!input) return showProviderForm(ctx);
  if (input === 'provider') {
    return showModelsForProvider(String(ctx.formValue?.provider ?? '').trim(), ctx);
  }
  if (input === 'submit') {
    return applyModel(String(ctx.formValue?.model ?? '').trim(), ctx);
  }
  if (input === 'cancel') return cancelModel(ctx);
  return applyModel(input, ctx);
}

const PROVIDER_LABELS: Record<string, string> = {
  default: 'OMP default',
  'openai-codex': 'OpenAI Codex',
  anthropic: 'Anthropic Claude',
  agy: 'Antigravity (AGY)',
};

async function showProviderForm(ctx: CommandContext, errorMessage?: string): Promise<void> {
  const currentModel = getOmpModel(ctx.controls.cfg);
  const [ompResult, agyResult] = await Promise.allSettled([
    listOmpModels(getOmpBinary(ctx.controls.cfg)),
    listAgyModels(getAgyBinary(ctx.controls.cfg)),
  ]);
  const providerIds = new Set<string>(['default']);
  if (ompResult.status === 'fulfilled') {
    for (const model of ompResult.value) providerIds.add(model.split('/', 1)[0]!);
  }
  if (agyResult.status === 'fulfilled' && agyResult.value.length > 0) providerIds.add('agy');
  if (providerIds.size === 1) {
    const message = 'Unable to read the OMP or AGY model catalogs';
    await finishModelAction(ctx, modelFailureCard(message), `❌ ${message}`);
    return;
  }
  const availableProviders = [...providerIds].map((provider) => ({
    value: provider,
    label: PROVIDER_LABELS[provider] ?? provider,
  }));
  await presentModelCard(ctx, providerFormCard({
    currentModel,
    currentProvider: providerForModel(currentModel),
    availableProviders,
    errorMessage,
  }));
}

async function showModelsForProvider(provider: string, ctx: CommandContext): Promise<void> {
  if (!provider) return showProviderForm(ctx, 'Choose a provider.');
  let availableModels: SelectOption[];
  try {
    if (provider === 'default') {
      availableModels = [{ value: 'default', label: 'Inherit OMP default' }];
    } else if (provider === 'agy') {
      availableModels = (await listAgyModels(getAgyBinary(ctx.controls.cfg))).map((model) => ({
        value: `${AGY_MODEL_PREFIX}${model.id}`,
        label: model.name,
      }));
    } else {
      availableModels = (await listOmpModels(getOmpBinary(ctx.controls.cfg)))
        .filter((model) => model.startsWith(`${provider}/`))
        .map((model) => ({ value: model, label: model.slice(provider.length + 1) }));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to read that provider catalog';
    return finishModelAction(ctx, modelFailureCard(message), `❌ ${message}`);
  }
  if (availableModels.length === 0) {
    const message = `No models are available for ${PROVIDER_LABELS[provider] ?? provider}`;
    return finishModelAction(ctx, modelFailureCard(message), `❌ ${message}`);
  }
  const currentModel = getOmpModel(ctx.controls.cfg);
  await presentModelCard(ctx, modelFormCard({
    currentModel,
    providerLabel: PROVIDER_LABELS[provider] ?? provider,
    availableModels,
  }));
}

function providerForModel(model: string | undefined): string {
  if (!model) return 'default';
  return model.startsWith(AGY_MODEL_PREFIX) ? 'agy' : model.split('/', 1)[0]!;
}

async function presentModelCard(ctx: CommandContext, card: object): Promise<void> {
  if (ctx.fromCardAction) {
    scheduleManagedCardUpdate(ctx.channel, ctx.msg.messageId, card, FORM_SETTLE_MS);
    return;
  }
  await sendManagedCard(
    ctx.channel,
    ctx.msg.chatId,
    card,
    ctx.msg.messageId,
    ctx.chatMode !== 'p2p',
  );
}

async function applyModel(requested: string, ctx: CommandContext): Promise<void> {
  const tokens = requested.trim().split(/\s+/).filter(Boolean);
  const forceApproved = tokens.includes('--force-approved');
  const modelRequest = tokens.filter((token) => token !== '--force-approved').join(' ');
  if (!modelRequest) {
    return finishModelAction(ctx, modelFailureCard('Choose a model or `default`.'), '❌ Choose a model or `default`.');
  }
  if (forceApproved && !isAdmin(ctx.controls.cfg, ctx.msg.senderId)) {
    return finishModelAction(
      ctx,
      modelFailureCard('Force approval is restricted to administrators.'),
      '❌ Force approval is restricted to administrators.',
    );
  }

  let selected: string | undefined;
  if (!/^(default|auto|inherit)$/i.test(modelRequest)) {
    try {
      if (/^agy(?:\/|$)/i.test(modelRequest)) {
        const models = await listAgyModels(getAgyBinary(ctx.controls.cfg));
        const query = modelRequest.toLowerCase() === 'agy' ? DEFAULT_AGY_MODEL : modelRequest;
        selected = `${AGY_MODEL_PREFIX}${matchAgyModel(models, query).id}`;
      } else {
        selected = await resolveOmpModel(getOmpBinary(ctx.controls.cfg), modelRequest);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unable to resolve that model';
      return finishModelAction(ctx, modelFailureCard(message), `❌ ${message}`);
    }
  }
  if (forceApproved && !isAgyModel(selected)) {
    return finishModelAction(
      ctx,
      modelFailureCard('`--force-approved` is only valid with an AGY model.'),
      '❌ `--force-approved` is only valid with an AGY model.',
    );
  }


  const previousPreferences = ctx.controls.cfg.preferences;
  const {
    ompModel: _ompModel,
    codexModel: _codexModel,
    agyForceApproved: _agyForceApproved,
    ...preferences
  } = previousPreferences ?? {};
  ctx.controls.cfg.preferences = selected
    ? {
        ...preferences,
        ompModel: selected,
        ...(forceApproved ? { agyForceApproved: true } : {}),
      }
    : preferences;
  try {
    await saveConfig(ctx.controls.cfg, ctx.controls.configPath);
  } catch (err) {
    ctx.controls.cfg.preferences = previousPreferences;
    const message = err instanceof Error ? err.message : 'Unable to save the global model';
    await finishModelAction(ctx, modelFailureCard(message), `❌ ${message}`);
    return;
  }

  const interruptedRuns = await ctx.activeRuns.stopAll();
  const label = selected ?? 'OMP default';
  const text = `✅ All Lark sessions will use \`${label}\` on their next turn.` +
    (forceApproved ? '\n\n⚠️ AGY permission requests will be auto-approved for every run.' : '') +
    (interruptedRuns > 0 ? '\n\nActive runs were stopped so the model change takes effect immediately.' : '');
  await finishModelAction(ctx, modelSavedCard(selected, interruptedRuns > 0), text);
}

async function cancelModel(ctx: CommandContext): Promise<void> {
  if (!ctx.fromCardAction) return;
  await recallMessage(ctx, ctx.msg.messageId);
  forgetManagedCard(ctx.msg.messageId);
}

async function finishModelAction(ctx: CommandContext, card: object, text: string): Promise<void> {
  if (!ctx.fromCardAction) {
    await reply(ctx, text);
    return;
  }
  const messageId = ctx.msg.messageId;
  void (async () => {
    await new Promise((resolve) => setTimeout(resolve, FORM_SETTLE_MS));
    await updateManagedCard(ctx.channel, messageId, card).catch((err) =>
      log.warn('command', 'model-card-update-failed', { err: String(err) }),
    );
    forgetManagedCard(messageId);
  })();
}

// ─── /account ─────────────────────────────────────────────────────────────

async function handleAccount(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showCurrent(ctx);
    case 'change':
      return showForm(ctx);
    case 'submit':
      return submitAccount(ctx);
    case 'cancel':
      return cancelAccount(ctx);
    default:
      await reply(ctx, 'Usage: `/account` or `/account change`');
  }
}

async function showCurrent(ctx: CommandContext): Promise<void> {
  // Current-status cards are display-only, so an inline card is sufficient.
  const card = accountCurrentCard({
    appId: ctx.controls.cfg.accounts.app.id,
    botName: ctx.channel.botIdentity?.name,
    tenant: ctx.controls.cfg.accounts.app.tenant,
  });
  await ctx.channel.send(
    ctx.msg.chatId,
    { card },
    {
      replyTo: ctx.msg.messageId,
      ...(ctx.chatMode !== 'p2p' ? { replyInThread: true } : {}),
    },
  );
}

async function showForm(ctx: CommandContext): Promise<void> {
  const card = accountFormCard({ initialTenant: ctx.controls.cfg.accounts.app.tenant });
  if (ctx.fromCardAction) {
    await recallMessage(ctx, ctx.msg.messageId);
  }
  await sendManagedCard(
    ctx.channel,
    ctx.msg.chatId,
    card,
    ctx.fromCardAction ? undefined : ctx.msg.messageId,
    ctx.chatMode !== 'p2p',
  );
}

async function cancelAccount(ctx: CommandContext): Promise<void> {
  // Cancel = remove the form card. No follow-up message.
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
}

// Lark's client holds a local "form just submitted" state for a short
// window after the click that overrides any cardkit.card.update we issue.
// We always wait at least this long before flipping the form card to its
// terminal (success/failure) state. Empirically ~1s is enough; less than
// that and the update gets reverted to the form's pre-submit state.
const FORM_SETTLE_MS = 1000;

async function submitAccount(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const appId = String(fv.app_id ?? '').trim();
  const appSecret = String(fv.app_secret ?? '').trim();
  const tenant = (fv.tenant === 'lark' ? 'lark' : 'feishu') as TenantBrand;

  const formMsgId = ctx.msg.messageId;
  const channel = ctx.channel;
  const configPath = ctx.controls.configPath;
  const restart = ctx.controls.restart;

  // CRITICAL: detach the work from the cardAction handler. Lark's client
  // keeps the form locked while the handler is pending — if we await the
  // 2s settle window inline, the lock holds, and the moment we return the
  // client snaps the card back to its cached form state (overwriting any
  // update we made). Returning immediately lets the lock release; the
  // delayed updateManagedCard then sticks.
  const chatId = ctx.msg.chatId;
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    // Success path: in-place update. The card never accepts another submit
    // (success card has no form), so this is fine.
    const finishSuccess = async (card: object): Promise<void> => {
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, card).catch((err) =>
        console.warn('[account] form update failed:', err),
      );
      forgetManagedCard(formMsgId);
    };

    // Failure path: leave the old form card as a static "❌ 校验失败" record
    // (in-place update to a non-form card so it stops responding to clicks),
    // then post a fresh managed form card below for retry. We can't reuse
    // the original card_id for the retry form because Lark's client locks
    // form interactions on it once submitted — even a re-rendered form on
    // the same card_id no longer fires cardActions.
    const finishFailure = async (errorMessage: string): Promise<void> => {
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, accountFailureCard(errorMessage))
        .catch((err) => console.warn('[account] mark old form failed:', err));
      forgetManagedCard(formMsgId);
      // Don't prefill the secret on retry — pre-filled secrets can get
      // echoed back into the card payload and may persist in Lark's
      // server-side card cache. Keep appId prefilled (non-sensitive).
      const retry = accountFormCard({
        initialTenant: tenant,
        prefillAppId: appId,
      });
      await sendManagedCard(channel, chatId, retry).catch((err) =>
        console.warn('[account] post retry form failed:', err),
      );
    };

    if (!appId || !appSecret) {
      await finishFailure('App ID or App Secret is empty');
      return;
    }

    const result = await validateAppCredentials(appId, appSecret, tenant);
    if (!result.ok) {
      await finishFailure(result.reason ?? 'unknown');
      return;
    }

    // Encrypted-at-rest path: store the plaintext secret in the AES keystore,
    // and write config.json with an exec-provider SecretRef instead of the
    // raw secret. lark-cli's `config bind --source lark-channel` reads the
    // same SecretRef and goes through the exec protocol to retrieve the
    // plaintext into its own OS keychain — no plaintext on disk.
    let newCfg: AppConfig;
    try {
      newCfg = await buildEncryptedAccountConfig(
        appId,
        tenant,
        ctx.controls.cfg.preferences,
      );
      await setSecret(secretKeyForApp(appId), appSecret);
      await saveConfig(newCfg, configPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await finishFailure(`Failed to save credentials: ${msg}`);
      return;
    }

    await finishSuccess(accountSuccessCard({ appId, botName: result.botName, tenant }));

    // Give the user 1.5s to read the success state before we tear down the
    // WS and reconnect with new credentials.
    setTimeout(() => {
      void restart().catch((err) => {
        console.error('[account] restart failed:', err);
        process.exit(1);
      });
    }, 1500);
  })();
}

async function recallMessage(ctx: CommandContext, messageId: string): Promise<void> {
  try {
    await ctx.channel.rawClient.im.v1.message.delete({
      path: { message_id: messageId },
    });
  } catch (err) {
    console.warn('[recall failed]', err);
  }
}

// ────────────── /config — preferences form ──────────────

async function handleConfig(args: string, ctx: CommandContext): Promise<void> {
  const sub = args.trim().split(/\s+/)[0] ?? '';
  switch (sub) {
    case '':
      return showConfigForm(ctx);
    case 'submit':
      return submitConfig(ctx);
    case 'cancel':
      return cancelConfig(ctx);
    default:
      await reply(ctx, 'Usage: `/config`');
  }
}

async function showConfigForm(ctx: CommandContext): Promise<void> {
  const ms = getRunIdleTimeoutMs(ctx.controls.cfg);
  const access = ctx.controls.cfg.preferences?.access ?? {};
  const card = configFormCard({
    messageReply: getMessageReplyMode(ctx.controls.cfg),
    showToolCalls: getShowToolCalls(ctx.controls.cfg),
    maxConcurrentRuns: getMaxConcurrentRuns(ctx.controls.cfg),
    runIdleTimeoutMinutes: ms ? Math.round(ms / 60_000) : 0,
    requireMentionInGroup: getRequireMentionInGroup(ctx.controls.cfg),
    allowedUsers: (access.allowedUsers ?? []).join(', '),
    allowedChats: (access.allowedChats ?? []).join(', '),
    admins: (access.admins ?? []).join(', '),
  });
  if (ctx.fromCardAction) await recallMessage(ctx, ctx.msg.messageId);
  await sendManagedCard(
    ctx.channel,
    ctx.msg.chatId,
    card,
    ctx.fromCardAction ? undefined : ctx.msg.messageId,
    ctx.chatMode !== 'p2p',
  );
}

async function cancelConfig(ctx: CommandContext): Promise<void> {
  if (ctx.fromCardAction) {
    const formMsgId = ctx.msg.messageId;
    void (async () => {
      await new Promise((r) => setTimeout(r, FORM_SETTLE_MS));
      await updateManagedCard(ctx.channel, formMsgId, configCancelledCard()).catch((err) =>
        log.warn('command', 'config-cancel-update-failed', { err: String(err) }),
      );
      forgetManagedCard(formMsgId);
    })();
  }
}

async function submitConfig(ctx: CommandContext): Promise<void> {
  const fv = ctx.formValue ?? {};
  const rawReply = String(fv.message_reply ?? '').trim();
  const messageReply: MessageReplyMode =
    rawReply === 'markdown' || rawReply === 'text' || rawReply === 'card'
      ? (rawReply as MessageReplyMode)
      : 'card';
  const rawTools = String(fv.show_tool_calls ?? '').trim();
  const showToolCalls = rawTools !== 'hide';
  // Parse max_concurrent_runs; invalid input falls back to current value.
  const rawMaxCC = String(fv.max_concurrent_runs ?? '').trim();
  const parsedMaxCC = Number(rawMaxCC);
  const maxConcurrentRuns =
    Number.isFinite(parsedMaxCC) && parsedMaxCC >= 1
      ? Math.min(50, Math.floor(parsedMaxCC))
      : getMaxConcurrentRuns(ctx.controls.cfg);
  // Parse run_idle_timeout_minutes. 0 disables; otherwise clamp 1-120.
  // Empty string keeps current value.
  const rawIdle = String(fv.run_idle_timeout_minutes ?? '').trim();
  const currentIdleMs = getRunIdleTimeoutMs(ctx.controls.cfg);
  const currentIdleMinutes = currentIdleMs ? Math.round(currentIdleMs / 60_000) : 0;
  let runIdleTimeoutMinutes: number;
  if (rawIdle === '') {
    runIdleTimeoutMinutes = currentIdleMinutes;
  } else {
    const parsedIdle = Number(rawIdle);
    if (!Number.isFinite(parsedIdle) || parsedIdle < 0) {
      runIdleTimeoutMinutes = currentIdleMinutes;
    } else if (parsedIdle === 0) {
      runIdleTimeoutMinutes = 0;
    } else {
      runIdleTimeoutMinutes = Math.min(120, Math.max(1, Math.floor(parsedIdle)));
    }
  }
  // Parse require_mention_in_group. Empty / unexpected keeps current.
  const rawRequireMention = String(fv.require_mention_in_group ?? '').trim();
  let requireMentionInGroup: boolean;
  if (rawRequireMention === 'yes') requireMentionInGroup = true;
  else if (rawRequireMention === 'no') requireMentionInGroup = false;
  else requireMentionInGroup = getRequireMentionInGroup(ctx.controls.cfg);

  // Parse access lists. Comma-separated; trim each, drop empties, dedupe.
  // Empty list = unrestricted (back-compat).
  const parseList = (raw: unknown): string[] => {
    return [...new Set(
      String(raw ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )];
  };
  const allowedUsers = parseList(fv.allowed_users);
  const allowedChats = parseList(fv.allowed_chats);
  const admins = parseList(fv.admins);

  // Self-lockout guard: if the submitter sets a non-empty admins list that
  // doesn't include themselves, they immediately lose the ability to reopen
  // /config. Refuse the submit and tell them what's wrong.
  if (admins.length > 0 && !admins.includes(ctx.msg.senderId)) {
    log.warn('command', 'config-lockout-refused', {
      kind: 'admins',
      sender: ctx.msg.senderId.slice(-6),
      proposedAdmins: admins.length,
    });
    await reply(
      ctx,
      `❌ Submission rejected: the administrator list is not empty but does not include your open_id (\`${ctx.msg.senderId}\`). This would immediately lock you out of /config. Add your open_id and submit again.`,
    );
    return;
  }

  // Symmetrical guard for chat allowlist: if the submitter restricts chats
  // but the chat they're currently in isn't on the list, every message
  // (including the next /config) is silently dropped at intake. Common
  // mistake: filling in *another* chat's id and forgetting the current one.
  //
  // Skipped for p2p: `allowedChats` is group-only (see intakeMessage), so
  // submitting from a DM never locks the submitter out regardless of the
  // chat list contents. Using `chatMode` not `msg.chatType` because card
  // submissions arrive with a synthesized msg that always has chatType='p2p'.
  if (
    ctx.chatMode !== 'p2p' &&
    allowedChats.length > 0 &&
    !allowedChats.includes(ctx.msg.chatId)
  ) {
    log.warn('command', 'config-lockout-refused', {
      kind: 'chats',
      currentChat: ctx.msg.chatId.slice(-6),
      proposedChats: allowedChats.length,
    });
    await reply(
      ctx,
      `❌ Submission rejected: the group allowlist is not empty but does not include the current chat_id (\`${ctx.msg.chatId}\`). Future messages from this chat would be silently ignored. Add the current chat_id or leave the group allowlist empty to allow all groups.`,
    );
    return;
  }

  const formMsgId = ctx.msg.messageId;
  const channel = ctx.channel;
  const configPath = ctx.controls.configPath;

  // Detach: same reason as account submit — Lark's client locks the form
  // while the cardAction handler is running. Wait out FORM_SETTLE_MS *after*
  // returning so the in-place card update sticks.
  void (async () => {
    const submittedAt = Date.now();
    const waitForSettle = async (): Promise<void> => {
      const elapsed = Date.now() - submittedAt;
      if (elapsed < FORM_SETTLE_MS) {
        await new Promise<void>((r) => setTimeout(r, FORM_SETTLE_MS - elapsed));
      }
    };

    // In-place mutation — the cfg object is shared by reference with
    // runAgentBatch's reads, so this takes effect on the next message.
    ctx.controls.cfg.preferences = {
      ...(ctx.controls.cfg.preferences ?? {}),
      messageReply,
      // Mark the messageReply value as living in the new (post-0.1.27)
      // semantic — `text` now means real plain text, not the lightweight
      // markdown card. Set unconditionally on every submit so a user who
      // explicitly picks any option gets out of the legacy-coerce path.
      messageReplyMigrated: true,
      showToolCalls,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      // Empty arrays serialize fine but read identically to omitted ones
      // (isUserAllowed / isAdmin both treat length===0 as unrestricted).
      access: { allowedUsers, allowedChats, admins },
    };

    try {
      await saveConfig(ctx.controls.cfg, configPath);
    } catch (err) {
      log.fail('command', err, { step: 'config.save' });
      await waitForSettle();
      await updateManagedCard(channel, formMsgId, configCancelledCard()).catch(() => {});
      forgetManagedCard(formMsgId);
      return;
    }

    log.info('command', 'config-saved', {
      messageReply,
      showToolCalls,
      maxConcurrentRuns,
      runIdleTimeoutMinutes,
      requireMentionInGroup,
      allowedUsersCount: allowedUsers.length,
      allowedChatsCount: allowedChats.length,
      adminsCount: admins.length,
    });
    await waitForSettle();
    await updateManagedCard(
      channel,
      formMsgId,
      configSavedCard({
        messageReply,
        showToolCalls,
        maxConcurrentRuns,
        runIdleTimeoutMinutes,
        requireMentionInGroup,
        allowedUsers: allowedUsers.join(', '),
        allowedChats: allowedChats.join(', '),
        admins: admins.join(', '),
      }),
    ).catch((err) =>
      log.warn('command', 'config-save-update-failed', { err: String(err) }),
    );
    forgetManagedCard(formMsgId);
  })();
}
