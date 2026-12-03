import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  LarkChannel,
  LarkChannelOptions,
  NormalizedMessage,
} from '@larksuiteoapi/node-sdk';
import { Domain, LoggerLevel, createLarkChannel } from '@larksuiteoapi/node-sdk';
import type { AgentAdapter, AgentUiRequest } from '../agent/types';
import { AgyAdapter, agyModelId, isAgyModel } from '../agent/agy';
import { handleCardAction } from '../card/dispatcher';
import { upsertManagedCard, updateManagedCard } from '../card/managed';
import { renderOmpUiRequestCard, renderOmpUiResultCard } from '../card/omp-ui';
import { renderCard } from '../card/run-renderer';
import {
  finalizeIfRunning,
  initialState,
  markIdleTimeout,
  markInterrupted,
  reduce,
  type RunState,
} from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { tryHandleCommand, type Controls } from '../commands';
import type { AppConfig } from '../config/schema';
import {
  getAgentStopGraceMs,
  getAgyBinary,
  getAgyForceApproved,
  getOmpModel,
  getMaxConcurrentRuns,
  getCommandPrefixes,
  getMessageReplyMode,
  getRouterStateDir,
  getRequireMentionInGroup,
  getRunIdleTimeoutMs,
  getShowToolCalls,
  getWorkspaceDirs,
  isChatAllowed,
  isUserAllowed,
  isAdmin,
} from '../config/schema';
import { scopeForMessage } from './scope';
import { resolveAppSecret } from '../config/secret-resolver';
import { log, withTrace } from '../core/logger';
import { MediaCache, type LocalAttachment } from '../media/cache';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';
import { ActiveRuns, type RunHandle } from './active-runs';
import { ChatModeCache, type ChatMode } from './chat-mode-cache';
import { handleCommentMention } from './comments';
import { createFeishuHostIntegration } from './feishu-host';
import { expandInteractiveCard } from './interactive-card';
import { startKeepalive } from './keepalive';
import { configureNetwork } from './network-config';
import { EventDeduper, eventKeyForMessage } from './event-deduper';
import { PendingQueue } from './pending-queue';
import { ProcessPool } from './process-pool';
import { fetchQuotedContext, renderQuotedBlock, type QuotedContext } from './quote';
import { addWorkingReaction, removeReaction } from './reaction';

const DEBOUNCE_MS = 600;
// Feishu CardKit streaming (markdown mode) cards auto-close ~10 minutes
// after creation — SDK note: "Feishu auto-closes after 10min regardless".
// Content updates after that are silently dropped (accepted, never
// rendered), while bridge logs stay perfectly clean. Long-lived agent runs
// (CI waits, background jobs, idle user) routinely cross that cap, so
// rotate markdown windows well before it.
const STREAMING_WINDOW_MAX_AGE_MS = 5 * 60_000;

// Lark SDK logs API errors at error level even when the caller catches them.
// These specific codes are EXPECTED in our flow (wiki-node lookup that
// usually misses, fileComment.get that we deliberately let fall back to
// .list) and the surrounding noise is already covered by our own logs.
const SUPPRESSED_API_ERROR_CODES = new Set([
  131005, // wiki.space.getNode "not found" — the doc isn't a wiki node
  1069307, // drive.fileComment.get "not exist" — fall back to .list
  1069302, // drive.fileCommentReply.create — whole-doc comments don't accept replies; fall back to fileComment.create
]);

function buildQuietLogger(): {
  error: (...m: unknown[]) => void;
  warn: (...m: unknown[]) => void;
  info: (...m: unknown[]) => void;
  debug: (...m: unknown[]) => void;
  trace: (...m: unknown[]) => void;
} {
  // Match either `{ code: <feishu-code> }` (the response data SDK logs as
  // its second arg) or an AxiosError where the feishu code lives at
  // `err.response.data.code` (which the SDK logs raw).
  const codeFromObj = (m: unknown): number | undefined => {
    if (!m || typeof m !== 'object') return undefined;
    const top = (m as { code?: unknown }).code;
    if (typeof top === 'number') return top;
    const nested = (m as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
    return typeof nested === 'number' ? nested : undefined;
  };
  const isSuppressed = (msg: unknown): boolean => {
    if (Array.isArray(msg)) return msg.some(isSuppressed);
    const code = codeFromObj(msg);
    return code !== undefined && SUPPRESSED_API_ERROR_CODES.has(code);
  };
  return {
    error: (...args: unknown[]) => {
      if (args.some(isSuppressed)) return;
      log.warn('sdk', 'error', { args: stringifyArgs(args) });
    },
    warn: (...args: unknown[]) => log.warn('sdk', 'warn', { args: stringifyArgs(args) }),
    info: (...args: unknown[]) => log.info('sdk', 'info', { args: stringifyArgs(args) }),
    debug: () => {},
    trace: () => {},
  };
}

function stringifyArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === 'string') return a;
      try {
        return JSON.stringify(a);
      } catch {
        return String(a);
      }
    })
    .join(' ');
}

export interface BridgeChannel {
  channel: LarkChannel;
  disconnect(): Promise<void>;
}

export interface StartChannelDeps {
  cfg: AppConfig;
  agent: AgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  controls: Controls;
}

export async function startChannel(deps: StartChannelDeps): Promise<BridgeChannel> {
  const { cfg, agent, sessions, workspaces, controls } = deps;
  const activeRuns = new ActiveRuns();
  // ChatModeCache stays per-bridge-instance — invalidated on restart along
  // with everything else. Topic-mode chats only need one chat.get() call ever.
  const chatModeCache = new ChatModeCache();
  // Concurrency cap — reads `preferences.maxConcurrentRuns` on each acquire,
  // so /config bumps take effect for the next run.
  const pool = new ProcessPool(() => getMaxConcurrentRuns(controls.cfg));
  const routerStateDir = getRouterStateDir(cfg);
  const deduper = new EventDeduper(join(routerStateDir, 'lark-events.json'));
  await deduper.load();
  const workingReactions = new Map<string, { reactionId: string; scope: string }>();

  // Apply network-layer overrides (HTTP timeout + proxy from env). Idempotent;
  // safe to call on every startChannel (used by /account change hot-reload too).
  const netOverrides = configureNetwork();

  // Resolve the App Secret to plaintext. The config field can be a literal
  // string, a "${VAR}" template, or a {source, id} SecretRef referencing
  // the encrypted keystore / env / file / exec provider. Re-resolved on
  // every startChannel so /account change picks up new secrets.
  const appSecret = await resolveAppSecret(cfg);

  const opts: LarkChannelOptions = {
    appId: cfg.accounts.app.id,
    appSecret,
    domain: cfg.accounts.app.tenant === 'lark' ? Domain.Lark : Domain.Feishu,
    source: 'feishu-omp-bridge',
    loggerLevel: LoggerLevel.info,
    logger: buildQuietLogger(),
    policy: {
      dmMode: 'open',
      requireMention: false,
      respondToMentionAll: false,
    },
    // Disable per-chat serialization so we can implement our own
    // debounce + run-chain policy (see pending-queue + runChain below).
    safety: {
      chatQueue: { enabled: false },
    },
    // Attach raw Feishu event body to normalized events so we can read fields
    // the normalizer drops (e.g. action.form_value on CardKit 2.0 form submits).
    includeRawEvent: true,
    outbound: {
      streamThrottleMs: 400,
    },
    // SDK 1.65.0-alpha.3+ knobs.
    wsConfig: {
      // 3s liveness watchdog: if no inbound message arrives within 3s after
      // the last ping, SDK presumes connection dead and forces a reconnect.
      pingTimeout: 3,
    },
    // 8s handshake timeout (replaces hardcoded 15s). Fast-fail + fast-retry
    // beats slow-fail in unstable networks.
    handshakeTimeoutMs: 8_000,
    // Optional WS-layer proxy agent (only when HTTPS_PROXY / HTTP_PROXY env set).
    ...(netOverrides.agent ? { agent: netOverrides.agent } : {}),
  };

  const channel = createLarkChannel(opts);
  const media = new MediaCache(channel);

  // Pending → run handoff: while a run is active on a chat, block its pending
  // queue so messages keep accumulating without flushing. When the run ends,
  // unblock arms a fresh quiet-window timer. Net effect: at most one run per
  // chat in flight, and everything sent during a run merges into the next
  // batch (only flushed once 600ms of silence has passed *after* the run).
  const pending = new PendingQueue(DEBOUNCE_MS, (scope, batch) => {
    const firstMsg = batch[0];
    if (!firstMsg) return;
    pending.block(scope);
    void withTrace({ chatId: firstMsg.chatId }, async () => {
      log.info('flush', 'start', { scope, batchSize: batch.length });
      const release = await pool.acquire();
      try {
        const mode = await chatModeCache.resolve(channel, firstMsg.chatId);
        await runAgentBatch({
          channel,
          agent,
          sessions,
          workspaces,
          activeRuns,
          media,
          batch,
          controls,
          scope,
          mode,
          workingReactions,
        });
      } catch (err) {
        log.fail('flush', err);
        await clearWorkingReactions(channel, workingReactions, scope);
      } finally {
        release();
        pending.unblock(scope);
        log.info('flush', 'end');
      }
    });
  }, join(routerStateDir, 'lark-queue.json'));
  await pending.load();

  // Counter for stdout reconnect escalation; reset on `reconnected`.
  let consecutiveReconnects = 0;

  channel.on({
    message: async (msg) => {
      await withTrace({ chatId: msg.chatId, msgId: msg.messageId }, () =>
        intakeMessage({
          channel,
          agent,
          sessions,
          workspaces,
          activeRuns,
          media,
          pending,
          msg,
          controls,
          chatModeCache,
          deduper,
          workingReactions,
        }),
      ).catch((err) => log.fail('intake', err));
    },
    reject: (evt) => {
      log.info('intake', 'reject', { chatId: evt.chatId, reason: evt.reason });
    },
    cardAction: async (evt) => {
      await withTrace({ chatId: evt.chatId, msgId: evt.messageId }, async () => {
        await handleCardAction({
          channel,
          evt,
          sessions,
          workspaces,
          activeRuns,
          agent,
          controls,
          pending,
          chatModeCache,
        });
      }).catch((err) => log.fail('cardAction', err));
    },
    comment: async (evt) => {
      await withTrace({ chatId: 'comment' }, async () => {
        await handleCommentMention({ channel, evt, agent, sessions, workspaces }).catch((err) =>
          log.fail('comment', err),
        );
      }).catch((err) => log.fail('comment', err));
    },
    reconnecting: () => {
      consecutiveReconnects++;
      log.warn('ws', 'reconnecting', { consecutive: consecutiveReconnects });
      // Stdout escalation — surface jitter that's hidden in the file log.
      if (consecutiveReconnects === 3) {
        console.error('⚠️ Reconnected 3 times consecutively. The network may be unstable.');
      } else if (consecutiveReconnects === 10) {
        console.error('❌ Reconnected 10 times consecutively. Send /reconnect in Lark or restart the bot.');
      }
    },
    reconnected: () => {
      if (consecutiveReconnects > 1) {
        log.info('ws', 'recovered', { afterAttempts: consecutiveReconnects });
      } else {
        log.info('ws', 'reconnected');
      }
      consecutiveReconnects = 0;
    },
    // Classify common WS errors into the `network` phase so /doctor and grep
    // can find them without scanning generic `ws.fail` entries.
    error: (err) => {
      const msg = err?.message ?? String(err);
      if (/ENOTFOUND|getaddrinfo/.test(msg)) {
        log.fail('network', err, { kind: 'dns', code: err.code });
      } else if (/handshake|did not complete/.test(msg)) {
        log.fail('network', err, { kind: 'handshake-timeout', code: err.code });
      } else if (/timeout/i.test(msg)) {
        log.fail('network', err, { kind: 'timeout', code: err.code });
      } else {
        log.fail('ws', err, { code: err.code });
      }
    },
  });

  await channel.connect();
  pending.start();

  const identity = channel.botIdentity;
  log.info('ws', 'connected', {
    bot: identity?.name ?? 'unknown',
    openId: identity?.openId ?? '-',
    agent: `${agent.displayName} (${agent.id})`,
    appId: cfg.accounts.app.id,
    procId: controls.processId,
  });
  console.log('Listening for messages. Press Ctrl+C to stop.\n');

  // App-level keepalive: 15s probe + wake-up detection + HTTP reachability.
  // Defense-in-depth — the SDK's pingTimeout watchdog handles half-dead WS,
  // this catches anything that the SDK misses (silent state stuck, etc.).
  const probeDomain =
    cfg.accounts.app.tenant === 'lark'
      ? 'https://open.larksuite.com'
      : 'https://open.feishu.cn';
  const keepalive = startKeepalive({
    channel,
    domain: probeDomain,
    forceReconnect: () => controls.restart(),
  });

  return {
    channel,
    disconnect: async () => {
      keepalive.stop();
      await pending.close();
      await channel.disconnect();
      await activeRuns.stopAll();
      await Promise.allSettled([
        sessions.flush(),
        workspaces.flush(),
        deduper.flush(),
      ]);
    },
  };
}

interface IntakeDeps {
  channel: LarkChannel;
  agent: AgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  media: MediaCache;
  pending: PendingQueue;
  deduper: EventDeduper;
  workingReactions: Map<string, { reactionId: string; scope: string }>;
  msg: NormalizedMessage;
  controls: Controls;
  chatModeCache: ChatModeCache;
}

async function intakeMessage(deps: IntakeDeps): Promise<void> {
  const {
    channel,
    agent,
    sessions,
    workspaces,
    activeRuns,
    media,
    pending,
    deduper,
    workingReactions,
    msg,
    controls,
    chatModeCache,
  } = deps;
  const preview = msg.content.length > 80 ? `${msg.content.slice(0, 80)}…` : msg.content;
  // Resolve scope (and underlying chat mode) once at intake — every
  // downstream consumer keys off these.
  const chatMode = await chatModeCache.resolve(channel, msg.chatId);
  const scope = await scopeForMessage(channel, msg, chatModeCache);
  log.info('intake', 'enter', {
    scope,
    chatType: msg.chatType,
    chatMode,
    sender: msg.senderId,
    preview,
    resources: msg.resources.length,
  });

  // Access control. Silent drop — replying would reveal the bot to
  // unauthorized users and let them spam the chat with denial messages.
  // Operator-defined lists; both empty = allow all (back-compat).
  if (!isUserAllowed(controls.cfg, msg.senderId)) {
    log.info('intake', 'skip-not-allowed-user', {
      scope,
      sender: msg.senderId.slice(-6),
    });
    return;
  }
  // `allowedChats` is intentionally a group-only gate. p2p chat_ids are
  // generated per-user-pair and can't be hijacked by an unauthorized
  // sender, so the user allowlist above is already authoritative for DMs.
  // Restricting p2p by chat_id would also create a chicken-and-egg lockout
  // hazard (the operator must know the chat_id before they ever DM the bot).
  if (msg.chatType !== 'p2p' && !isChatAllowed(controls.cfg, msg.chatId)) {
    log.info('intake', 'skip-not-allowed-chat', {
      scope,
      chatId: msg.chatId.slice(-6),
    });
    return;
  }

  const eventKey = eventKeyForMessage(msg);
  if (!deduper.accept(eventKey)) {
    log.info('intake', 'skip-duplicate', { scope, eventKey });
    return;
  }

  // Top-level group posts need an explicit @mention or configured routing
  // prefix. Once a thread exists, every reply resumes that thread without
  // another mention. Unknown threads are allowed and bootstrap from the root.
  const isThreadReply = Boolean(msg.threadId);
  const hasCommandPrefix = getCommandPrefixes(controls.cfg).some((prefix) => {
    const content = msg.content.trimStart();
    return content === prefix || content.startsWith(`${prefix} `);
  });
  if (
    msg.chatType !== 'p2p' &&
    getRequireMentionInGroup(controls.cfg) &&
    !msg.mentionedBot &&
    !isThreadReply &&
    !hasCommandPrefix
  ) {
    log.info('intake', 'skip-no-mention-or-prefix', { scope, chatType: msg.chatType });
    return;
  }

  const routedMsg: NormalizedMessage = msg.mentionedBot
    ? { ...msg, content: stripLeadingBotMention(msg.content, channel.botIdentity?.name) }
    : msg;

  const handled = await tryHandleCommand({
    channel,
    msg: routedMsg,
    scope,
    chatMode,
    sessions,
    workspaces,
    agent,
    activeRuns,
    pending,
    controls,
  });
  if (handled) {
    const dropped = pending.cancel(scope);
    await clearWorkingReactions(channel, workingReactions, scope);
    log.info('intake', 'command', { scope, droppedPending: dropped.length });
    return;
  }

  const reactionId = await addWorkingReaction(channel, routedMsg.messageId);
  if (reactionId) workingReactions.set(routedMsg.messageId, { reactionId, scope });

  if (await submitToActiveRun({ channel, activeRuns, media, msg: routedMsg, scope })) {
    log.info('intake', 'submitted-active-run', { scope });
    return;
  }

  const size = pending.push(scope, routedMsg);
  log.info('intake', 'queued', { scope, queueSize: size, debounceMs: DEBOUNCE_MS });
}

async function submitToActiveRun(deps: {
  channel: LarkChannel;
  activeRuns: ActiveRuns;
  media: MediaCache;
  msg: NormalizedMessage;
  scope: string;
}): Promise<boolean> {
  const { channel, activeRuns, media, msg, scope } = deps;
  if (!activeRuns.has(scope)) return false;
  const resources = msg.resources.map((resource) => ({ messageId: msg.messageId, resource }));
  const attachments = await media.resolve(msg.chatId, resources);
  const imagePaths = attachments.filter((attachment) => attachment.kind === 'image').map((attachment) => attachment.path);
  const quotes: QuotedContext[] = [];
  if (msg.replyToMessageId) {
    const quote = await fetchQuotedContext(channel, msg.replyToMessageId);
    if (quote) quotes.push(quote);
  }
  const prompt = buildPrompt([msg], attachments, quotes);
  const trimmed = msg.content.trimStart();
  const kind = trimmed.startsWith('!') ? 'steer' : 'follow_up';
  const submitted = await activeRuns.submitPrompt(scope, kind, prompt, imagePaths);
  // The follow-up turn's answer must land in a NEW reply window threaded to
  // this message, not appended to the previous reply. Queue it so that
  // window's reply targets this message.
  if (submitted) activeRuns.queueReplyTarget(scope, msg.messageId);
  return submitted;
}

interface RunBatchDeps {
  channel: LarkChannel;
  agent: AgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  media: MediaCache;
  batch: NormalizedMessage[];
  controls: Controls;
  scope: string;
  mode: ChatMode;
  workingReactions: Map<string, { reactionId: string; scope: string }>;
}

interface AgentStreamHooks {
  onUiRequest(request: AgentUiRequest): Promise<void>;
  onUiCancel(targetId: string): Promise<void>;
}

export async function runAgentBatch(deps: RunBatchDeps): Promise<void> {
  const {
    channel,
    agent,
    sessions,
    workspaces,
    activeRuns,
    media,
    batch,
    controls,
    scope,
    mode,
    workingReactions,
  } = deps;
  if (batch.length === 0) return;
  const firstMsg = batch[0];
  const lastMsg = batch[batch.length - 1];
  if (!firstMsg || !lastMsg) return;

  const selectedModel = getOmpModel(controls.cfg);
  const sessionAgentId = isAgyModel(selectedModel) ? 'agy' : 'omp';
  const forceApproval =
    sessionAgentId === 'agy'
      ? resolveAgyForceApproval(lastMsg.content, isAdmin(controls.cfg, lastMsg.senderId))
      : { prompt: lastMsg.content, requested: false, forceApproved: false };
  const promptBatch = forceApproval.requested
    ? [...batch.slice(0, -1), { ...lastMsg, content: forceApproval.prompt }]
    : batch;
  const promptLastMsg = promptBatch[promptBatch.length - 1] ?? lastMsg;
  if (forceApproval.requested) {
    log.info('agent', 'agy-inline-force-approval', {
      allowed: forceApproval.forceApproved,
      sender: lastMsg.senderId.slice(-6),
    });
  }

  const chatId = firstMsg.chatId;
  const threadId = firstMsg.threadId;

  const resourceItems = batch.flatMap((m) =>
    m.resources.map((r) => ({ messageId: m.messageId, resource: r })),
  );
  const attachments = await media.resolve(chatId, resourceItems);
  if (attachments.length > 0) {
    log.info('media', 'resolved', { count: attachments.length });
  }
  const imagePaths = attachments
    .filter((attachment) => attachment.kind === 'image')
    .map((attachment) => attachment.path);

  // Collect any reply-quote targets in the batch. Dedup so the same target
  // quoted by multiple messages in one batch only fetches once. Filter out
  // ids that are themselves in the batch — those are already in the prompt.
  const batchIds = new Set(batch.map((m) => m.messageId));
  const quoteTargets = [
    ...new Set(
      batch
        .map((m) => m.replyToMessageId)
        .filter((id): id is string => Boolean(id) && !batchIds.has(id!)),
    ),
  ];
  if (!sessions.getRaw(scope)?.sessionId && threadId && !quoteTargets.includes(threadId)) {
    quoteTargets.unshift(threadId);
  }
  const quotes: QuotedContext[] = [];
  for (const targetId of quoteTargets) {
    const q = await fetchQuotedContext(channel, targetId);
    if (q) {
      quotes.push(q);
      log.info('quote', 'fetched', {
        messageId: targetId,
        type: q.rawContentType,
        contentChars: q.content.length,
      });
    }
  }

  const prompt = buildPrompt(promptBatch, attachments, quotes);
  log.info('prompt', 'built', { promptChars: prompt.length, quotes: quotes.length });

  const cwd = workspaces.cwdFor(scope) ?? workspaces.cwdFor(chatId) ?? homedir();
  const resumeFrom = sessions.resumeFor(scope, cwd, sessionAgentId);
  if (resumeFrom) {
    log.info('session', 'resume', { sessionId: resumeFrom, cwd, agent: sessionAgentId });
  } else {
    const stale = sessions.getRaw(scope);
    if (stale && stale.cwd !== cwd) {
      log.info('session', 'stale-cleared', { staleCwd: stale.cwd, newCwd: cwd });
      sessions.clear(scope);
    } else {
      log.info('session', 'fresh', { cwd, agent: sessionAgentId });
    }
  }

  const feishuHost = createFeishuHostIntegration(channel, {
    scope,
    chatId,
    threadId,
    replyToMessageId: lastMsg.messageId,
    cwd,
  });

  const runAgent =
    sessionAgentId === 'agy'
      ? new AgyAdapter({
          binary: getAgyBinary(controls.cfg),
          workspaceDirs: getWorkspaceDirs(controls.cfg),
          forceApproved: getAgyForceApproved(controls.cfg) || forceApproval.forceApproved,
        })
      : agent;
  const run = runAgent.run({
    prompt,
    sessionId: resumeFrom,
    cwd,
    model: sessionAgentId === 'agy' ? agyModelId(selectedModel!) : selectedModel,
    imagePaths,
    stopGraceMs: getAgentStopGraceMs(controls.cfg),
    hostTools: feishuHost.tools,
    hostUriSchemes: feishuHost.uriSchemes,
  });
  const handle = activeRuns.register(scope, run);

  // Resolve idle-timeout for this run: scope override (on SessionEntry) wins
  // over global default (preferences). 0 / undefined = no watchdog.
  const scopeOverride = sessions.getIdleTimeoutMinutes(scope);
  const idleTimeoutMs =
    scopeOverride !== undefined
      ? scopeOverride > 0
        ? scopeOverride * 60_000
        : undefined
      : getRunIdleTimeoutMs(controls.cfg);
  if (idleTimeoutMs) {
    log.info('flush', 'idle-watchdog', { idleTimeoutMs });
  }

  const replyMode = getMessageReplyMode(controls.cfg);
  log.info('flush', 'reply-mode', { mode: replyMode });

  // Re-read prefs on every flush so toggling /config mid-stream takes
  // effect immediately. Cheap object lookups, no allocation when on.
  const filterForPrefs = (state: RunState): RunState => {
    if (getShowToolCalls(controls.cfg)) return state;
    return { ...state, blocks: state.blocks.filter((b) => b.kind !== 'tool') };
  };
  const runInitialState: RunState = {
    ...initialState,
    taskTitle: taskTitleFromMessage(promptLastMsg),
  };

  // Per-user-message reply windows. The whole run still flows through ONE
  // agent process — no interrupt — but when a follow-up prompt is queued
  // (`pendingReplyTargets`), the current streaming card is finalized and the
  // follow-up's answer opens a fresh one, threaded to the follow-up message
  // instead of appending to the previous reply.
  const threadOpts = mode !== 'p2p' ? { replyInThread: true } : {};

  interface StreamCtrl {
    setContent(content: string): Promise<void>;
    update(card: object): Promise<void>;
  }

  interface StreamWindow {
    /** Resolves once the SDK hands over the live stream controller. */
    ctrl: Promise<StreamCtrl>;
    /** Resolves when the window's card has been finalized. */
    done: Promise<{ messageId: string }>;
    /** End the producer so the SDK finalizes (completes) this window. */
    finish: () => void;
    /** True once any content has been painted into the window. */
    painted: boolean;
    /** Original message this window's reply threads to — kept across
     * time-based rotation so rollover cards form one continuous reply. */
    replyTo: string;
  }

  const openWindow = (replyTo: string, initialCard: object): StreamWindow => {
    let finish!: () => void;
    let resolveCtrl!: (ctrl: StreamCtrl) => void;
    let rejectCtrl!: (err: unknown) => void;
    const ctrlGate = new Promise<StreamCtrl>((res, rej) => {
      resolveCtrl = res;
      rejectCtrl = rej;
    });
    const gate = new Promise<void>((res) => {
      finish = res;
    });
    const done = (async () => {
      try {
        if (replyMode === 'card') {
          return await channel.stream(
            chatId,
            {
              card: {
                initial: initialCard,
                producer: async (ctrl) => {
                  resolveCtrl(ctrl as unknown as StreamCtrl);
                  await gate;
                },
              },
            },
            { replyTo, ...threadOpts },
          );
        }
        return await channel.stream(
          chatId,
          {
            markdown: async (ctrl) => {
              resolveCtrl(ctrl as unknown as StreamCtrl);
              await gate;
            },
          },
          { replyTo, ...threadOpts },
        );
      } catch (err) {
        rejectCtrl(err);
        throw err;
      }
    })();
    // Observe rejection so a window abandoned after a flush error doesn't
    // surface as an unhandled promise rejection.
    done.catch(() => {
      /* observed */
    });
    windowOpenedAt = Date.now();
    return { ctrl: ctrlGate, done, finish, painted: false, replyTo };
  };

  // Merge the per-window content (current turn's blocks/reasoning) with the
  // live run status (footer / terminal / ui) for rendering.
  const renderWindowState = (view: RunState, live: RunState): RunState => ({
    ...view,
    footer: live.footer,
    terminal: live.terminal,
    ui: live.ui,
    errorMsg: live.errorMsg,
    idleTimeoutMinutes: live.idleTimeoutMinutes,
    model: live.model,
    usage: live.usage,
    contextUsage: live.contextUsage,
    elapsedMs: live.elapsedMs,
    activity: live.activity,
    todo: live.todo,
    taskTitle: live.taskTitle,
    collaborators: live.collaborators,
  });

  let window: StreamWindow | undefined;
  let windowFailed = false;
  let windowOpenedAt = 0;
  // End a window the same way the final flush does: release the producer,
  // wait for the SDK to complete the card, and recall it if it never
  // received content. Used by finalizeWindow and time-based rotation.
  const finishSeg = async (seg: StreamWindow): Promise<void> => {
    seg.finish();
    const { messageId } = await seg.done;
    if (!seg.painted) {
      // The window was opened (eager placeholder) but never received any
      // content — e.g. the run was interrupted before the first token.
      // Completing it would surface a "(no content)" card; recall it.
      log.info('window', 'recall-unpainted', { messageId });
      await channel.recallMessage(messageId);
    }
  };

  const flushView = async (view: RunState, live: RunState): Promise<void> => {
    if (windowFailed) return;
    const rendered = renderWindowState(view, live);
    if (!window) {
      // Only ever open a window once there is content to show. Opening one
      // early risks a "(no content)" card when it is finalized.
      const hasContent = view.blocks.length > 0 || view.reasoning.content.length > 0;
      if (!hasContent) return;
      const replyTo = handle.pendingReplyTargets.shift() ?? lastMsg.messageId;
      window = openWindow(
        replyTo,
        renderCard({ ...rendered, blocks: [], reasoning: { content: '', active: false } }, scope),
      );
    } else if (replyMode === 'markdown' && Date.now() - windowOpenedAt > STREAMING_WINDOW_MAX_AGE_MS) {
      // Over-age streaming card: CardKit closed it ~10 min after creation and
      // later updates are silently dropped, so a long run would freeze the
      // card and lose its final answer. Finalize it and continue in a fresh
      // window threaded to the same original message.
      const seg = window;
      window = undefined;
      try {
        await finishSeg(seg);
      } catch (err) {
        log.fail('window', err, { step: 'rotate-finalize' });
      }
      log.info('window', 'rotated', { ageMs: Date.now() - windowOpenedAt });
      window = openWindow(seg.replyTo, renderCard(runInitialState, scope));
    }
    try {
      const ctrl = await window.ctrl;
      if (replyMode === 'card') {
        await ctrl.update(renderCard(filterForPrefs(rendered), scope));
      } else {
        await ctrl.setContent(renderText(filterForPrefs(rendered)));
      }
      window.painted = true;
    } catch (err) {
      windowFailed = true;
      log.fail('window', err);
    }
  };

  const finalizeWindow = async (): Promise<void> => {
    const seg = window;
    window = undefined;
    if (!seg) return;
    try {
      await finishSeg(seg);
    } catch (err) {
      windowFailed = true;
      log.fail('window', err);
    }
  };

  let uiCard: { messageId: string; requestId: string; title: string } | undefined;
  const uiHooks: AgentStreamHooks = {
    async onUiRequest(request) {
      if (request.method === 'confirm' && request.inline === true && replyMode === 'card') return;
      try {
        const messageId = await upsertManagedCard(
          channel,
          chatId,
          uiCard?.messageId,
          renderOmpUiRequestCard(request, scope),
          lastMsg.messageId,
          mode !== 'p2p',
        );
        uiCard = { messageId, requestId: request.id, title: request.title };
      } catch (err) {
        log.fail('omp-ui', err, { scope, requestId: request.id, method: request.method });
      }
    },
    async onUiCancel(targetId) {
      if (!uiCard || uiCard.requestId !== targetId) return;
      try {
        await updateManagedCard(channel, uiCard.messageId, renderOmpUiResultCard(uiCard.title, 'cancelled'));
      } catch (err) {
        log.fail('omp-ui', err, { scope, requestId: targetId, step: 'cancel-update' });
      }
    },
  };

  try {
    if (replyMode === 'card' || replyMode === 'markdown') {
      // Eager window 1 — the placeholder card shows before the first token,
      // matching the pre-window streaming behavior. If the run ends before
      // anything was painted, finalizeWindow recalls it instead of surfacing
      // a "(no content)" card.
      window = openWindow(lastMsg.messageId, renderCard(runInitialState, scope));
      try {
        // Never run an agent without a visible progress/control surface. A
        // failed initial send otherwise leaves approvals hidden and blocks
        // every later message queued for this thread.
        await window.ctrl;
      } catch (err) {
        await run.stop().catch((stopErr) => log.fail('agent', stopErr, { step: 'initial-card-failure-stop' }));
        throw err;
      }
      await processAgentStream(
        handle,
        sessions,
        scope,
        cwd,
        sessionAgentId,
        idleTimeoutMs,
        flushView,
        runInitialState,
        uiHooks,
        finalizeWindow,
      );
      // Close the last window (no-op if the final follow-up boundary did).
      await finalizeWindow();
    } else {
      // text mode: drain the agent stream without sending anything during
      // the run, then post the final rendered text once as a plain markdown
      // (msg_type=post) message — no card, no streaming, no typewriter.
      let finalState: RunState = runInitialState;
      await processAgentStream(handle, sessions, scope, cwd, sessionAgentId, idleTimeoutMs, async (_view, live) => {
        finalState = live;
      }, runInitialState, uiHooks);
      const body = renderText(filterForPrefs(finalState));
      for (const chunk of chunkText(body)) {
        await channel.send(chatId, { markdown: chunk }, { replyTo: lastMsg.messageId, ...threadOpts });
      }
    }
  } catch (err) {
    log.fail('stream', err);
  } finally {
    activeRuns.unregister(scope, run);
    await clearWorkingReactions(channel, workingReactions, scope);
  }
}

/**
 * Drive the agent's event stream into a stateful RunState, calling `flush`
 * on every state transition.
 *
 * `flush` receives two states:
 *  - `view`: the current window's content (blocks + reasoning), reset when a
 *    new user prompt is pending (see `onBoundary`);
 *  - `live`: the authoritative run state (footer / terminal / ui / errors),
 *    shared across all windows of the run.
 * Window boundaries are driven by the caller via `onBoundary` (fired once a
 * follow-up prompt has been queued on the handle).
 */
async function processAgentStream(
  handle: RunHandle,
  sessions: SessionStore,
  scope: string,
  cwd: string,
  sessionAgentId: string,
  idleTimeoutMs: number | undefined,
  flush: (view: RunState, live: RunState) => Promise<void>,
  initial: RunState,
  hooks?: AgentStreamHooks,
  onBoundary?: () => Promise<void>,
): Promise<void> {
  const startedAt = Date.now();
  let state: RunState = { ...initial, elapsedMs: 0 };
  // Per-window render accumulation. Reset when a follow-up prompt is queued
  // so the follow-up's answer starts in a fresh window.
  let view: RunState = { ...initial, elapsedMs: 0 };

  // Idle watchdog: OMP going silent for `idleTimeoutMs` is treated as
  // "presumed hung", we stop() and surface a timeout marker on the card.
  //
  // BUT — OMP can legitimately be silent for a long time when it's
  // waiting on a long-running tool call (e.g. `lark-cli` printing an
  // OAuth URL and blocking until the user clicks authorize) or on an OMP
  // native UI prompt that the user must answer from a Feishu card.
  // Pause the watchdog while either a tool or UI request is in flight.
  //
  // The watchdog re-arms when:
  //  - a tool_result drains the in-flight set to zero, OR
  //  - any non-tool event arrives while the set is empty.
  let idleFired = false;
  let timer: NodeJS.Timeout | undefined;
  const inFlightTools = new Set<string>();
  const armOrPauseIdle = (): void => {
    if (!idleTimeoutMs) return;
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (inFlightTools.size > 0 || handle.pendingUiRequests.size > 0) return;
    timer = setTimeout(() => {
      idleFired = true;
      handle.interrupted = true;
      log.warn('agent', 'idle-timeout', { scope, idleTimeoutMs });
      void handle.run.stop().catch(() => {
        /* stop errors are non-fatal */
      });
    }, idleTimeoutMs);
  };
  handle.onUiSettled = armOrPauseIdle;
  armOrPauseIdle();

  try {
    for await (const evt of handle.run.events) {
      if (handle.interrupted) break;

      // Track tool/UI flight before re-arming the idle timer so the arm step
      // sees the correct set size. tool_use/ui_request open a window;
      // tool_result/ui response/cancel closes it.
      if (evt.type === 'tool_use') {
        inFlightTools.add(evt.id);
        log.info('agent', 'tool-in-flight', {
          tool: evt.name,
          inFlight: inFlightTools.size,
        });
      } else if (evt.type === 'tool_result') {
        inFlightTools.delete(evt.id);
        log.info('agent', 'tool-done', { inFlight: inFlightTools.size });
      } else if (evt.type === 'ui_request') {
        handle.pendingUiRequests.add(evt.request.id);
        log.info('agent', 'ui-in-flight', { method: evt.request.method, inFlight: handle.pendingUiRequests.size });
      } else if (evt.type === 'ui_cancel') {
        handle.pendingUiRequests.delete(evt.targetId);
        log.info('agent', 'ui-cancelled', { inFlight: handle.pendingUiRequests.size });
      }
      armOrPauseIdle();

      // New-user-prompt boundary: a follow-up was queued (submitToActiveRun
      // enqueues the reply target synchronously after the prompt write, so
      // the queue is non-empty before OMP can emit any event for the
      // follow-up turn). Finalize the current reply window and reset the
      // per-window view so this event starts the follow-up turn fresh.
      if (handle.pendingReplyTargets.length > 0) {
        view = { ...initial, elapsedMs: Date.now() - startedAt };
        await onBoundary?.();
      }

      if (evt.type === 'system' && evt.sessionId) {
        const effectiveCwd = evt.cwd ?? cwd;
        sessions.set(scope, evt.sessionId, effectiveCwd, sessionAgentId);
        log.info('session', 'set', { sessionId: evt.sessionId, agent: sessionAgentId });
      }
      if (evt.type === 'usage' && evt.costUsd !== undefined) {
        log.info('agent', 'usage', { costUsd: Number(evt.costUsd.toFixed(4)) });
      }
      if (evt.type === 'ui_request') {
        await hooks?.onUiRequest(evt.request);
      } else if (evt.type === 'ui_cancel') {
        await hooks?.onUiCancel(evt.targetId);
      }

      const prevTerminal = state.terminal;
      const prevFooter = state.footer;
      const elapsedMs = Date.now() - startedAt;
      state = { ...reduce(state, evt), elapsedMs };
      view = { ...reduce(view, evt), elapsedMs };
      if (state.footer !== prevFooter || state.terminal !== prevTerminal) {
        log.info('card', 'transition', { footer: state.footer, terminal: state.terminal });
      }
      await flush(view, state);
      // Stop iterating as soon as we have a terminal state. Some OMP
      // RPC runs may leave stdout open briefly after agent_end, which
      // would leave the for-await waiting forever otherwise.
      if (state.terminal !== 'running') break;
    }
  } finally {
    if (handle.onUiSettled === armOrPauseIdle) handle.onUiSettled = undefined;
    if (timer) clearTimeout(timer);
  }

  // If state already reached a terminal event (done/error/etc.) before the
  // watchdog or interrupt could land, don't clobber it — that real terminal
  // wins. This avoids "OMP finished but flush was slow → timer fired
  // mid-flush → user sees 'idle_timeout' on a successful run".
  const elapsedMs = Date.now() - startedAt;
  state = { ...state, elapsedMs };
  view = { ...view, elapsedMs };
  if (state.terminal === 'running') {
    if (idleFired) {
      state = markIdleTimeout(state, Math.round(idleTimeoutMs! / 60_000));
    } else if (handle.interrupted) {
      state = markInterrupted(state);
    } else {
      state = finalizeIfRunning(state);
    }
  }
  log.info('card', 'final', { terminal: state.terminal, interrupted: handle.interrupted });
  await flush(view, state);
    // Reap the subprocess. Two regimes:
  //  - Interrupted (user /stop, idle watchdog, disconnect): stop() was already
  //    fire-and-forgotten by whoever set handle.interrupted; this awaits it.
  //  - Natural done: agent_end can arrive before OMP has fully closed stdout.
  //    Wait it out so the run exits with
  //    code 0; only SIGTERM as a hung-process safety net.
  if (handle.interrupted) {
    await handle.run.stop();
  } else {
    const exited = await handle.run.waitForExit(POST_DONE_EXIT_GRACE_MS);
    if (!exited) {
      log.warn('agent', 'post-done-timeout', { graceMs: POST_DONE_EXIT_GRACE_MS });
      await handle.run.stop();
    }
  }
}

/**
 * How long to wait for OMP to close stdout after a terminal event before
 * forcing a SIGTERM. Empirically OMP's post-agent_end tail is well under a
 * second; 2s leaves headroom for slow flushes without making the user notice
 * a stall (the card has already rendered terminal state by this point).
 */
const POST_DONE_EXIT_GRACE_MS = 2000;

/**
 * For interactive-card messages the SDK flattens to text-bearing nodes or
 * the literal "[interactive card]" placeholder, losing v2 `user_dsl` and the
 * raw v1 JSON. Pull the raw webhook content (attached via `includeRawEvent`)
 * and feed it to `expandInteractiveCard` so direct-receive cards get the
 * same `<interactive_card>` injection that quoted cards already get.
 */
function expandedMessageContent(m: NormalizedMessage): string {
  if (m.rawContentType !== 'interactive') return m.content;
  const rawContent = (m.raw as { message?: { content?: unknown } } | undefined)
    ?.message?.content;
  if (typeof rawContent !== 'string') return m.content;
  return expandInteractiveCard(m.content, rawContent);
}

function taskTitleFromMessage(message: NormalizedMessage): string {
  const content = expandedMessageContent(message)
    .replace(/<at\b[^>]*>.*?<\/at>/gi, '')
    .trim();
  const firstLine = content.split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ').trim() || 'New request';
  return firstLine.length > 100 ? `${firstLine.slice(0, 100)}…` : firstLine;
}

const AGY_FORCE_APPROVED_SUFFIX = /(?:^|\s)--force-approved\s*$/;

export function resolveAgyForceApproval(
  content: string,
  admin: boolean,
): { prompt: string; requested: boolean; forceApproved: boolean } {
  if (!AGY_FORCE_APPROVED_SUFFIX.test(content)) {
    return { prompt: content, requested: false, forceApproved: false };
  }
  return {
    prompt: content.replace(AGY_FORCE_APPROVED_SUFFIX, '').trimEnd(),
    requested: true,
    forceApproved: admin,
  };
}

function buildPrompt(
  batch: NormalizedMessage[],
  attachments: LocalAttachment[],
  quotes: QuotedContext[] = [],
): string {
  const fileKeys = batch.flatMap((m) => m.resources.map((r) => r.fileKey));
  const texts = batch
    .map((m) => stripAttachmentRefs(expandedMessageContent(m), fileKeys).trim())
    .filter(Boolean);
  const ctxHeader = buildBridgeContextHeader(batch);
  const quoteBlock = renderQuotedBlock(quotes);

  // Order: <bridge_context> (metadata) → <quoted_message>(s) (what user is
  // pointing at) → user text + attachments (what they're asking).
  const prefixParts = [ctxHeader, quoteBlock].filter(Boolean);
  const prefix = prefixParts.length > 0 ? `${prefixParts.join('\n\n')}\n\n` : '';

  if (attachments.length === 0) {
    return `${prefix}${texts.join('\n\n')}`;
  }

  const attachLines = attachments.map((a) => {
    const label =
      a.kind === 'image'
        ? 'image'
        : a.kind === 'audio'
          ? 'audio'
          : a.kind === 'video'
            ? 'video'
            : 'file';
    const name = a.originalName ? ` (${a.originalName})` : '';
    return `- ${a.path}${name} — ${label}`;
  });
  const userPart = texts.length > 0 ? texts.join('\n\n') : 'Please review the attachments below.';
  return `${prefix}${userPart}\n\nAttachments (local paths):\n${attachLines.join('\n')}`;
}

function buildBridgeContextHeader(batch: NormalizedMessage[]): string {
  const m = batch[0];
  if (!m) return '';
  const lines = [
    '<bridge_context>',
    `chat_id: ${m.chatId}`,
    `chat_type: ${m.chatType}`,
    `sender_id: ${m.senderId}`,
  ];
  if (m.senderName) lines.push(`sender_name: ${m.senderName}`);
  if (m.threadId) lines.push(`thread_id: ${m.threadId}`);
  lines.push('</bridge_context>');
  return lines.join('\n');
}

function stripAttachmentRefs(text: string, fileKeys: string[]): string {
  if (!text || fileKeys.length === 0) return text;
  let out = text;
  for (const key of fileKeys) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${escaped}\\)`, 'g'), '');
  }
  return out.replace(/\n{3,}/g, '\n\n');
}

export function stripLeadingBotMention(content: string, botName?: string): string {
  let cleaned = content.replace(
    /^\s*(?:<at\b[^>]*>.*?<\/at>|@_user_\d+)\s*/i,
    '',
  );
  if (botName) {
    const escapedName = botName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`^\\s*@${escapedName}\\s*`, 'i'), '');
  }
  return cleaned.trimStart();
}

export function chunkText(content: string, maxChars = 12_000): string[] {
  if (!content.trim()) return [];
  const chunks: string[] = [];
  for (let offset = 0; offset < content.length; offset += maxChars) {
    chunks.push(content.slice(offset, offset + maxChars));
  }
  return chunks;
}

async function clearWorkingReactions(
  channel: LarkChannel,
  reactions: Map<string, { reactionId: string; scope: string }>,
  scope: string,
): Promise<void> {
  const removals: Promise<void>[] = [];
  for (const [messageId, entry] of reactions) {
    if (entry.scope !== scope) continue;
    reactions.delete(messageId);
    removals.push(removeReaction(channel, messageId, entry.reactionId));
  }
  await Promise.allSettled(removals);
}

