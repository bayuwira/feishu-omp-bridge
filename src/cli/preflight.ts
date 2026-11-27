import { spawn, spawnSync } from 'node:child_process';
import * as p from '@clack/prompts';

const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const BIND_TIMEOUT_MS = 30 * 1000;

const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';

const MANUAL_INSTALL_HINT = [
  'Manual installation:',
  `  ${BOLD}npm install -g @larksuite/cli${RESET}`,
  `  ${BOLD}lark-cli config bind --source lark-channel --identity bot-only${RESET}`,
  '',
  'Full documentation: https://github.com/larksuite/cli',
].join('\n');

export interface PreFlightOptions {
  /** Skip lark-cli auto-install + bind. */
  skipCheckLarkCli?: boolean;
  // Future: skipCheckXxx?: boolean;
}

export async function preFlightChecks(opts: PreFlightOptions): Promise<void> {
  await checkLarkCli(opts);
  // Future: await checkXxx(opts);
}

async function checkLarkCli(opts: PreFlightOptions): Promise<void> {
  if (opts.skipCheckLarkCli) return;
  if (isLarkCliInstalled()) return;

  console.log(
    [
      '',
      'ℹ️  lark-cli is not installed',
      '',
      'lark-cli gives OMP access to Lark tools:',
      '  • Send interactive cards and forms',
      '  • Query calendars, documents, tasks, OKRs, and attendance',
      '  • Use 200+ Lark API commands',
      '',
    ].join('\n'),
  );

  // Non-TTY (daemon / launchd / nohup / CI): don't auto-install — users
  // running headless typically don't expect a long network install to fire
  // under them. Print manual hint and continue startup.
  if (!process.stdin.isTTY) {
    console.log(`(Non-interactive mode; skipping automatic installation)\n\n${MANUAL_INSTALL_HINT}\n`);
    return;
  }

  p.intro('Setting up lark-cli');

  // Step 1: install
  const sInstall = p.spinner();
  sInstall.start('Installing lark-cli');
  const installResult = await runCapture(
    'npm',
    ['install', '-g', '@larksuite/cli'],
    INSTALL_TIMEOUT_MS,
  );
  if (!installResult.success || !isLarkCliInstalled()) {
    sInstall.error('Install failed');
    if (installResult.output.trim()) {
      console.error(installResult.output);
    }
    p.outro('lark-cli installation did not complete');
    printInstallFailedWarning();
    return;
  }
  sInstall.stop('Installed');

  // Step 2: bind
  const sBind = p.spinner();
  sBind.start('Binding to bridge credentials');
  const bindResult = await runCapture(
    'lark-cli',
    ['config', 'bind', '--source', 'lark-channel', '--identity', 'bot-only'],
    BIND_TIMEOUT_MS,
  );
  if (!bindResult.success) {
    sBind.error('Bind failed');
    if (bindResult.output.trim()) {
      console.log(bindResult.output);
    }
    p.outro('lark-cli is installed, but automatic binding failed');
    console.log(
      `Run this command manually:\n  ${BOLD}lark-cli config bind --source lark-channel --identity bot-only${RESET}\n`,
    );
    return;
  }
  sBind.stop('Bound');
  p.outro('Done');
}

function printInstallFailedWarning(): void {
  console.error(
    [
      '',
      `${BOLD}╔════════════════════════════════════════════════════════════════╗${RESET}`,
      `${BOLD}║  ⚠️  lark-cli automatic installation failed                    ║${RESET}`,
      `${BOLD}╚════════════════════════════════════════════════════════════════╝${RESET}`,
      '',
      'Possible causes: network failure, global npm permissions, or registry failure.',
      '',
      'The bridge will continue, but OMP Lark tools will be limited.',
      'Run these commands manually:',
      '',
      `  ${BOLD}npm install -g @larksuite/cli${RESET}`,
      `  ${BOLD}lark-cli config bind --source lark-channel --identity bot-only${RESET}`,
      '',
      'Full documentation: https://github.com/larksuite/cli',
      'You do not need to restart the bridge after installation.',
      '',
    ].join('\n'),
  );
}

function isLarkCliInstalled(): boolean {
  try {
    const result = spawnSync('lark-cli', ['--version'], {
      stdio: ['ignore', 'ignore', 'ignore'],
      shell: process.platform === 'win32',
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

interface RunResult {
  success: boolean;
  /** Captured stdout + stderr from the child. Useful only on failure. */
  output: string;
}

/**
 * Run a child process, capture stdout/stderr to a buffer (keeps the
 * surrounding clack spinner UI clean), enforce a timeout. Used for the
 * npm install and lark-cli bind steps in the preflight check.
 */
async function runCapture(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<RunResult> {
  const onWindows = process.platform === 'win32';
  let captured = '';
  let timedOut = false;

  const exitCode = await new Promise<number | null>((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: onWindows,
    });
    child.stdout?.on('data', (b: Buffer) => {
      captured += b.toString('utf8');
    });
    child.stderr?.on('data', (b: Buffer) => {
      captured += b.toString('utf8');
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  return { success: !timedOut && exitCode === 0, output: captured };
}
