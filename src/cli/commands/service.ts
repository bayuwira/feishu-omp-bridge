import { resolve } from 'node:path';
import { OmpAdapter } from '../../agent';
import { isComplete } from '../../config/schema';
import { loadConfig } from '../../config/store';
import { daemonStderrPath, daemonStdoutPath } from '../../daemon/paths';
import {
  getServiceAdapter,
  type ServiceAdapter,
  type ServiceResultLike,
} from '../../daemon/service-adapter';
import { readAndPrune, type ProcessEntry } from '../../runtime/registry';
import { preFlightChecks } from '../preflight';

export interface ServiceStartOptions {
  /** Config file to persist in the generated service command. */
  config?: string;
  /** Skip lark-cli auto-install + bind during `start`. */
  skipCheckLarkCli?: boolean;
}

/**
 * Resolve the adapter for the current platform, or exit with a helpful
 * message. All service-level commands gate on this.
 */
function requireAdapter(cmdName: string): ServiceAdapter {
  const adapter = getServiceAdapter();
  if (!adapter) {
    console.error(
      `${cmdName}: Background services are not supported on this system.`,
    );
    console.error('  Supported systems: macOS (launchd), Linux (systemd), Windows (Task Scheduler)');
    process.exit(1);
  }
  return adapter;
}

function serviceEntry(adapter: ServiceAdapter): ProcessEntry | undefined {
  const { pid } = adapter.parseStatus(adapter.describeStatus());
  const live = readAndPrune();
  if (pid) {
    const processId = Number(pid);
    return live.find((entry) => entry.pid === processId && Boolean(entry.botName));
  }
  return live.find((entry) => Boolean(entry.botName));
}

/**
 * Strip the misleading "Try re-running the command as root for richer
 * errors" line that launchctl always appends — it's incorrect for our
 * per-user LaunchAgents domain. Running as root targets a different
 * domain (system-wide) and won't even see our plist.
 */
function formatServiceStderr(stderr: string): string {
  return stderr
    .split('\n')
    .filter((line) => !/re-running the command as root/i.test(line))
    .join('\n')
    .trim();
}

/**
 * Map common failure patterns to actionable hints. Falls through to the raw
 * stderr (with platform-specific noise stripped) so power users can still see
 * the underlying problem.
 */
function printServiceFailure(verb: 'started' | 'restarted', stderr: string): void {
  const cleaned = formatServiceStderr(stderr);
  const action = verb === 'started' ? 'start' : 'restart';

  if (/bootstrap failed.*input\/output error/i.test(cleaned)) {
    console.error(`✗ Bot ${action} failed.`);
    console.error('');
    console.error('The previous bot instance may still be shutting down. Try one of these:');
    console.error('  1. Wait a few seconds, then run `start` again');
    console.error('  2. Or clear the service registration and start again:');
    console.error('       unregister');
    console.error('       start');
    console.error('');
    console.error('Original error:');
    console.error(`  ${cleaned}`);
    return;
  }

  console.error(`✗ Bot ${action} failed:`);
  console.error(cleaned);
}

async function ensureBridgeConfigured(configPath?: string): Promise<void> {
  const cfg = await loadConfig(configPath);
  if (!isComplete(cfg)) {
    console.error('Bot app credentials are not configured.');
    console.error('Run `run` to complete the registration wizard, then run `start` again.');
    process.exit(1);
  }
}

/**
 * Poll `~/.feishu-omp-bridge/processes.json` for a freshly-registered bridge
 * instance whose appId matches our config and whose `botName` is filled —
 * the latter only happens AFTER the WS handshake to Feishu succeeds, so
 * by the time we see it the daemon is genuinely online.
 *
 * `beforePids` is the set of pids already running before we kicked off
 * the start/restart; we exclude them so the previous daemon instance
 * (in restart scenarios, briefly) or a separate foreground `run` doesn't
 * get misreported as our newly-spawned one.
 */
async function waitForServiceConnect(
  beforePids: ReadonlySet<number>,
  timeoutMs = 30_000,
): Promise<ProcessEntry | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const live = readAndPrune();
    const fresh = live.find(
      (entry) => !beforePids.has(entry.pid) && Boolean(entry.botName),
    );
    if (fresh) return fresh;
    await new Promise((r) => setTimeout(r, 500));
  }
  return undefined;
}

/**
 * Snapshot current pids for this app + invoke the OS service action +
 * wait for a fresh registry entry, then print the same connection line
 * `run` uses. Used by both `start` and `restart`.
 */
async function reportConnectAfter(
  verb: 'started' | 'restarted',
  fn: () => ServiceResultLike,
): Promise<void> {
  const beforePids = new Set(readAndPrune().map((entry) => entry.pid));

  const r = await fn();
  if (!r.ok) {
    printServiceFailure(verb, r.stderr);
    process.exit(1);
  }

  const action = verb === 'started' ? 'Waiting for bot connection...' : 'Waiting for bot reconnection...';
  console.log(action);

  const entry = await waitForServiceConnect(beforePids);
  if (entry) {
    const agent = new OmpAdapter();
    const completed = verb === 'started' ? 'Started' : 'Restarted';
    console.log(
      `✓ ${completed}  bot: ${entry.botName} (${entry.appId})  agent: ${agent.displayName} (${agent.id})  process: ${entry.id}`,
    );
    return;
  }
  console.warn(`⚠ Command issued, but the bot did not connect within 30 seconds (${verb}).`);
  console.warn(`  View logs: tail -f ${daemonStderrPath()}`);
  console.warn(`             tail -f ${daemonStdoutPath()}`);
}

/**
 * `bridge start` — install (write file + reload) then start.
 *
 * Always re-installs so that `process.execPath` (current node binary)
 * and `process.env.PATH` reflect the user's current shell — important if
 * they've switched runtime versions or updated their PATH since last install.
 */
export async function runServiceStart(opts: ServiceStartOptions = {}): Promise<void> {
  const adapter = requireAdapter('start');
  const configPath = opts.config ? resolve(opts.config) : undefined;
  await ensureBridgeConfigured(configPath);
  // Run the same lark-cli check as `bridge run` BEFORE writing the
  // service file — the user is in a TTY here and can answer the install
  // prompt. The daemon's own preflight (when launchd / systemd spawns
  // it) will be non-TTY and would silently skip the install.
  await preFlightChecks({ skipCheckLarkCli: opts.skipCheckLarkCli });

  await adapter.install(configPath);

  // If already running, stop first so start operations don't race.
  if (adapter.isRunning()) {
    console.log('Found an existing bot instance; stopping it before restart...');
    const r = await adapter.stop();
    if (!r.ok) {
      console.warn(`⚠ Warning while stopping the previous instance; continuing restart:\n${formatServiceStderr(r.stderr)}`);
    }
    // Stop is async at the OS level (especially launchd) — wait until it
    // really takes effect before start, otherwise some platforms refuse.
    const ok = await adapter.waitUntilStopped();
    if (!ok) {
      console.error('✗ The previous bot instance did not stop completely. Try again later, or run:');
      console.error('  unregister  # Remove the service registration');
      console.error('  start       # Start it again');
      process.exit(1);
    }
  }

  await reportConnectAfter('started', adapter.start);
}

/**
 * `bridge stop` — stop AND prevent auto-restart on next boot.
 *
 * Uses stopAndDisableAutostart so the semantics match on both platforms:
 *  - launchd: bootout (removes from launchd; KeepAlive / RunAtLoad off)
 *  - systemd: `disable --now` (stop + remove autostart symlinks)
 *
 * If the user just wants to bounce the service (keep autostart),
 * `restart` is the right command.
 */
export async function runServiceStop(): Promise<void> {
  const adapter = requireAdapter('stop');
  if (!adapter.fileExists()) {
    console.log('The bot has never run as a background service; nothing to stop.');
    return;
  }
  if (!adapter.isRunning()) {
    console.log('The bot is not running in the background.');
    return;
  }

  // Snapshot bot info BEFORE stop so the success message can name
  // exactly which bot got stopped. Reading after would race the
  // unregisterSync the daemon fires on shutdown.
  const entry = serviceEntry(adapter);

  const r = await adapter.stopAndDisableAutostart();
  if (!r.ok) {
    console.error(`✗ Stop failed:\n${formatServiceStderr(r.stderr)}`);
    process.exit(1);
  }
  if (entry) {
    console.log(`✓ Bot ${entry.botName} (${entry.appId}) stopped`);
  } else {
    console.log('✓ Bot stopped');
  }
  console.log('  Run `start` to start it again');
}

/**
 * `bridge restart` — bounce the running daemon in place.
 *
 * If the service is not running (stopped or never started), behaves like
 * `start` and goes through the full install + start path.
 */
export async function runServiceRestart(): Promise<void> {
  const adapter = requireAdapter('restart');
  if (!adapter.fileExists()) {
    console.error('The bot has never run as a background service. Run `start` first.');
    process.exit(1);
  }
  if (adapter.isRunning()) {
    await reportConnectAfter('restarted', adapter.restart);
    return;
  }
  await reportConnectAfter('started', adapter.start);
}

/** `bridge status` — report whether the daemon is running, with pid + log paths. */
export async function runServiceStatus(): Promise<void> {
  const adapter = requireAdapter('status');
  if (!adapter.fileExists()) {
    console.log('The bot is not running in the background (it has never been started).');
    console.log('  Run `start` to start the bot');
    return;
  }
  if (!adapter.isRunning()) {
    console.log('The bot is not running in the background');
    console.log('  Run `start` to start it again');
    return;
  }

  const entry = serviceEntry(adapter);

  const { pid, lastExit } = adapter.parseStatus(adapter.describeStatus());

  if (entry) {
    console.log(`✓ Bot ${entry.botName} (${entry.appId}) is running in the background`);
  } else {
    console.log('✓ Bot is running in the background');
  }
  if (pid) console.log(`  Process ID: ${pid}`);
  console.log('  Logs:');
  console.log(`    ${daemonStdoutPath()}`);
  console.log(`    ${daemonStderrPath()}`);
  // -1 is launchd's "no meaningful exit recorded" marker; hide it.
  if (lastExit && lastExit !== '-1') console.log(`  Last exit code: ${lastExit}`);
}

/**
 * `bridge unregister` — stop, disable autostart, and remove the service
 * definition file.
 *
 * Idempotent. Leaves ~/.feishu-omp-bridge/ state untouched (keystore, sessions,
 * logs etc) — that's the user's data, not service-manager hooks.
 */
export async function runServiceUnregister(): Promise<void> {
  const adapter = requireAdapter('unregister');
  if (!adapter.fileExists()) {
    console.log('The bot has never run as a background service; nothing to remove.');
    return;
  }
  if (adapter.isRunning()) {
    const r = await adapter.stopAndDisableAutostart();
    if (!r.ok) {
      console.warn(`⚠ Warning while stopping the bot; continuing cleanup:\n${formatServiceStderr(r.stderr)}`);
    } else {
      console.log('✓ Stopped bot');
    }
  }
  await adapter.deleteFile();
  console.log('✓ Removed background service registration');
  console.log('  (Configuration, logs, and sessions remain in ~/.feishu-omp-bridge/)');
}
