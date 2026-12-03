interface ButtonSpec {
  text: string;
  value: Record<string, unknown>;
  style?: 'primary' | 'danger' | 'default';
}

function button(spec: ButtonSpec): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: spec.text },
    type: spec.style ?? 'default',
    value: spec.value,
  };
}

function divMd(content: string): object {
  return { tag: 'div', text: { tag: 'lark_md', content } };
}

function actions(buttons: ButtonSpec[]): object {
  return { tag: 'action', actions: buttons.map(button) };
}

const HR: object = { tag: 'hr' };

function shell(title: string, elements: object[]): object {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: title } },
    elements,
  };
}

export function workspacesCard(current: string | undefined, named: Record<string, string>): object {
  const entries = Object.entries(named);
  const elements: object[] = [];

  elements.push(divMd(`Current cwd: \`${escapeCode(current ?? '(not set; using $HOME)')}\``));

  if (entries.length === 0) {
    elements.push(HR);
    elements.push(divMd('No named workspaces.'));
    elements.push(
      divMd('💡 Send `/ws save <name>` to save the current cwd as a named workspace'),
    );
  } else {
    elements.push(HR);
    entries.forEach(([name, path], i) => {
      const marker = path === current ? '  ← current' : '';
      elements.push(divMd(`**${escapeMd(name)}** → \`${escapeCode(path)}\`${marker}`));
      elements.push(
        actions([
          { text: 'Switch here', value: { cmd: 'ws.use', name }, style: 'primary' },
          { text: 'Delete', value: { cmd: 'ws.remove', name }, style: 'danger' },
        ]),
      );
      if (i < entries.length - 1) elements.push(HR);
    });
  }

  return shell('📂 Workspaces', elements);
}

export interface StatusInfo {
  cwd: string;
  sessionId?: string;
  sessionPath?: string;
  sessionMapPath?: string;
  sessionStale: boolean;
  agentName: string;
  /** Session scope (= chatId or chatId:threadId for native group threads). */
  scope: string;
  /** Chat mode — used to label scope. */
  chatMode: 'p2p' | 'group' | 'topic';
  threadScoped?: boolean;
  model?: string;
  forceApproved?: boolean;
  queueDepth?: number;
  linkedFiles?: string[];
}

export function statusCard(info: StatusInfo): object {
  const sessionLine = info.sessionId
    ? `\`${info.sessionId.slice(0, 8)}…\`${info.sessionStale ? ' ⚠️ belongs to another workspace or agent; the next message starts a new session' : ''}`
    : '(none)';
  const scopeLine = info.threadScoped
    ? `\`${escapeCode(info.scope)}\` _(thread-specific session)_`
    : `\`${escapeCode(info.scope)}\``;
  const lines = [
    `🧭 **scope**: ${scopeLine}`,
    `📁 **cwd**: \`${escapeCode(info.cwd)}\``,
    `🔗 **session**: ${sessionLine}`,
    `🗂 **session file**: ${info.sessionPath ? `\`${escapeCode(info.sessionPath)}\`` : '(not available)'}`,
    `🧾 **session map**: ${info.sessionMapPath ? `\`${escapeCode(info.sessionMapPath)}\`` : '(default)'}`,
    `⏳ **queue depth**: ${info.queueDepth ?? 0}`,
    `🤖 **agent**: ${escapeMd(info.agentName)}`,
    `🧠 **model**: \`${escapeCode(info.model ?? 'OMP default')}\``,
  ];
  if (info.forceApproved !== undefined) {
    lines.push(`🔓 **AGY force approval**: ${info.forceApproved ? 'enabled' : 'disabled'}`);
  }
  if (info.linkedFiles?.length) {
    lines.push(`📎 **linked project files**:\n${info.linkedFiles.map((file) => `- \`${escapeCode(file)}\``).join('\n')}`);
  } else {
    lines.push('📎 **linked project files**: none');
  }
  return shell('📊 Current status', [
    divMd(lines.join('\n')),
    HR,
    actions([
      { text: '🆕 New session', value: { cmd: 'new' }, style: 'primary' },
      { text: '🤖 Model', value: { cmd: 'model' } },
      { text: '📂 Workspaces', value: { cmd: 'ws.list' } },
      { text: '💡 Help', value: { cmd: 'help' } },
    ]),
  ]);
}

export function helpCard(): object {
  return shell('💡 Help', [
    divMd(
      [
        '**Commands**',
        '',
        '- `/new` `/reset` — clear the current chat session',
        '- `/compact` `/shake` — compact this thread’s OMP session',
        '- `/new chat [name]` — create a group with a new session and invite you',
        '- `/cd <path>` — change the working directory and reset the session',
        '- `/ws list|save <name>|use <name>|remove <name>` — manage workspaces',
        '- `/account` — view the current app; `/account change` replaces credentials and reconnects',
        '- `/config` — adjust response mode, tool display, access, and other preferences',
        '- `/status` — show current status',
        '- `/model [provider/model|agy|default] [--force-approved]` — set the model globally; force approval is AGY-only and administrator-only',
        '- `/agy allow <exact-rule>` — permanently approve the exact AGY action returned by the bot (admin only)',
        '- `/stop` — stop the active run; the run card also has a stop button',
        '- `/timeout [N|off|default]` — configure the current session idle timeout',
        '- `/ps` — list all local bot processes and identify the one replying',
        '- `/exit <id|#>` — stop a bot listed by `/ps`',
        '- `/reconnect` — reconnect the WebSocket',
        '- `/doctor [description]` — ask OMP to diagnose recent bridge logs',
        '- `/help` — show this help',
        '',
        'All other messages go directly to the selected agent.',
      ].join('\n'),
    ),
    HR,
    actions([
      { text: '📊 Status', value: { cmd: 'status' }, style: 'primary' },
      { text: '📂 Workspaces', value: { cmd: 'ws.list' } },
      { text: '🆕 New session', value: { cmd: 'new' } },
    ]),
  ]);
}

function escapeMd(s: string): string {
  return s.replace(/([*_`\\])/g, '\\$1');
}

function escapeCode(s: string): string {
  return s.replace(/`/g, "'");
}
