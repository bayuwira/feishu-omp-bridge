import type { Block, FooterStatus, RunState, ToolEntry, UiState } from './run-state';
import { runMetaText } from './run-meta';
import { toolBodyMd, toolHeaderText } from './tool-render';
import { renderOmpUiRequestElements } from './omp-ui';

const REASONING_MAX = 1500;
const COLLAPSE_TOOL_THRESHOLD = 3;
const CARD_TABLE_LIMIT = 5;

interface ToolGroup {
  kind: 'tools';
  tools: ToolEntry[];
}
interface TextGroup {
  kind: 'text';
  content: string;
}
type Group = ToolGroup | TextGroup;

export function renderCard(state: RunState, scope?: string): object {
  const elements: object[] = [];
  const headline = runHeadline(state);
  if (headline) elements.push(noteMd(headline));

  if (state.activity) {
    elements.push(noteMd(`⎋ ${escapeInline(state.activity.text)}`));
  }
  if (state.todo) {
    elements.push(todoPanel(state.todo));
  }

  if (state.reasoning.content) {
    elements.push(reasoningPanel(state.reasoning.content, state.reasoning.active));
  }

  const ui = uiContextPanel(state.ui);
  if (ui) elements.push(ui);

  if (state.interaction) {
    if (state.interaction.status === 'pending') {
      elements.push(...renderOmpUiRequestElements(state.interaction.request, scope));
    } else {
      elements.push(noteMd(state.interaction.message ?? interactionResultText(state.interaction.status)));
    }
  }

  for (const group of groupBlocks(state.blocks)) {
    if (group.kind === 'text') {
      for (const chunk of markdownChunks(group.content)) {
        elements.push(markdown(chunk));
      }
    } else {
      elements.push(...renderToolGroup(group.tools, state.terminal !== 'running'));
    }
  }

  const meta = runMetaText(state);
  if (meta) elements.push(noteMd(meta));

  if (state.terminal === 'interrupted') {
    elements.push(noteMd('_⏹ Interrupted_'));
    elements.push(continueButton());
  } else if (state.terminal === 'idle_timeout') {
    const mins = state.idleTimeoutMinutes ?? 0;
    elements.push(noteMd(`_⏱ Stopped after ${mins} minutes without a response_`));
  } else if (state.terminal === 'error' && state.errorMsg) {
    elements.push(noteMd(`⚠️ Agent failed: ${state.errorMsg}`));
  } else if (state.terminal === 'done' && elements.length === 0) {
    elements.push(noteMd('_(No content returned)_'));
  }

  if (state.terminal === 'running') {
    if (state.footer) elements.push(footerStatus(state.footer));
    elements.push(stopButton());
  }

  limitMarkdownTables(elements, CARD_TABLE_LIMIT);

  return {
    schema: '2.0',
    config: {
      streaming_mode: state.terminal === 'running',
      summary: { content: summaryText(state) },
    },
    body: { elements },
  };
}

function* groupBlocks(blocks: Block[]): Generator<Group> {
  let toolBuf: ToolEntry[] = [];
  for (const b of blocks) {
    if (b.kind === 'tool') {
      toolBuf.push(b.tool);
    } else {
      if (toolBuf.length > 0) {
        yield { kind: 'tools', tools: toolBuf };
        toolBuf = [];
      }
      yield { kind: 'text', content: b.content };
    }
  }
  if (toolBuf.length > 0) yield { kind: 'tools', tools: toolBuf };
}

function renderToolGroup(tools: ToolEntry[], finalized: boolean): object[] {
  if (tools.length === 0) return [];
  if (tools.length < COLLAPSE_TOOL_THRESHOLD) {
    return tools.map((t) => toolPanel(t, false));
  }
  if (finalized) {
    return [collapsedToolSummary(tools, true)];
  }
  // Running: collapse prior tools, keep latest visible.
  const prior = tools.slice(0, -1);
  const latest = tools[tools.length - 1];
  const out: object[] = [];
  if (prior.length > 0) out.push(collapsedToolSummary(prior, false));
  if (latest) out.push(toolPanel(latest, true));
  return out;
}

function reasoningPanel(content: string, active: boolean): object {
  const title = active ? '🧠 **Thinking**' : '🧠 **Thinking complete — click to view**';
  return collapsiblePanel({
    title,
    expanded: active,
    border: 'grey',
    body: truncate(content, REASONING_MAX),
  });
}

function todoPanel(content: string): object {
  return collapsiblePanel({
    title: '📋 **Plan / TODO**',
    expanded: true,
    border: 'blue',
    body: `\`\`\`\n${truncate(content, 1800)}\n\`\`\``,
  });
}

function toolPanel(tool: ToolEntry, expanded: boolean): object {
  return collapsiblePanel({
    title: toolHeaderText(tool),
    expanded,
    border: tool.status === 'error' ? 'red' : 'grey',
    body: toolBodyMd(tool) || '_No output_',
  });
}

/**
 * Render N tool calls as a single collapsed panel. **Body content is dropped**
 * — only the per-tool header line (icon + name + short summary) is kept.
 *
 * Why no bodies: with full input/output panels nested, the serialized JSON
 * can easily exceed Feishu's per-element size limit (~30KB), causing 400
 * errors that abort the entire card stream. Tool details are still in the
 * file log; users who really need them can `/doctor` to inspect.
 *
 * The latest-running tool, when applicable, is rendered separately via
 * `toolPanel(latest, true)` so live observation isn't sacrificed.
 */
function collapsedToolSummary(tools: ToolEntry[], finalized: boolean): object {
  const suffix = finalized ? ' (finished)' : '';
  const title = `☕ **${tools.length} tool calls${suffix}**`;
  const headerList = tools.map((t) => `- ${toolHeaderText(t)}`).join('\n');
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: panelHeader(title),
    border: { color: 'blue', corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: [{ tag: 'markdown', content: headerList, text_size: 'notation' }],
  };
}

interface PanelOpts {
  title: string;
  expanded: boolean;
  border: 'grey' | 'red' | 'blue';
  body: string;
}

function collapsiblePanel(opts: PanelOpts): object {
  return {
    tag: 'collapsible_panel',
    expanded: opts.expanded,
    header: panelHeader(opts.title),
    border: { color: opts.border, corner_radius: '5px' },
    vertical_spacing: '8px',
    padding: '8px 8px 8px 8px',
    elements: [{ tag: 'markdown', content: opts.body, text_size: 'notation' }],
  };
}

function panelHeader(titleMd: string): object {
  return {
    title: { tag: 'markdown', content: titleMd },
    vertical_align: 'center',
    icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
    icon_position: 'follow_text',
    icon_expanded_angle: -180,
  };
}

function markdown(content: string): object {
  return { tag: 'markdown', content };
}

function noteMd(content: string): object {
  return { tag: 'markdown', content, text_size: 'notation' };
}

function stopButton(): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: '⏹ Stop' },
    type: 'danger',
    behaviors: [{ type: 'callback', value: { cmd: 'stop' } }],
  };
}

function continueButton(): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: '▶ Continue' },
    type: 'primary',
    behaviors: [{
      type: 'callback',
      value: {
        __codex_cb: true,
        action: 'continue',
        message: 'Continue from where you stopped.',
      },
    }],
  };
}

function footerStatus(status: Exclude<FooterStatus, null>): object {
  const text =
    status === 'thinking'
      ? '🧠 Thinking'
      : status === 'tool_running'
        ? '🧰 Running tools'
        : status === 'waiting_input'
          ? '🧩 Waiting for input'
          : '✍️ Responding';
  return noteMd(text);
}

function uiContextPanel(ui: UiState): object | undefined {
  const lines: string[] = [];
  if (ui.title) lines.push(`**Title**: ${ui.title}`);
  for (const [key, text] of Object.entries(ui.statuses)) {
    lines.push(`**${key}**: ${text}`);
  }
  for (const [key, widget] of Object.entries(ui.widgets)) {
    const placement = widget.placement ? `_${widget.placement}_` : '';
    lines.push(`**${key}** ${placement}\n${(widget.lines ?? []).join('\n')}`.trim());
  }
  if (ui.editorText) lines.push(`**Editor content**\n\`\`\`\n${truncate(ui.editorText, 1200)}\n\`\`\``);
  if (lines.length === 0) return undefined;
  return collapsiblePanel({
    title: '🧩 **OMP status / widgets**',
    expanded: true,
    border: 'blue',
    body: lines.join('\n\n'),
  });
}

function interactionResultText(status: Exclude<NonNullable<RunState['interaction']>['status'], 'pending'>): string {
  if (status === 'approved') return '✅ Approved. Continuing automatically.';
  if (status === 'rejected') return 'Rejected. Nothing was added to the whitelist.';
  if (status === 'cancelled') return 'Cancelled.';
  return '✅ Submitted to the agent.';
}

function summaryText(state: RunState): string {
  if (state.terminal === 'interrupted') return 'Interrupted';
  if (state.terminal === 'idle_timeout') return 'Timed out';
  if (state.terminal === 'error') return 'Error';
  if (state.terminal === 'done') return 'Done';
  if (state.footer === 'tool_running') return 'Running tools';
  if (state.footer === 'streaming') return 'Responding';
  if (state.footer === 'waiting_input') return 'Waiting for input';
  return 'Thinking';
}

function runHeadline(state: RunState): string {
  if (!state.taskTitle) return '';
  const collaborators = state.collaborators ? `👥 ${state.collaborators} · ` : '';
  return `${collaborators}🪽 **LARK:** ${escapeInline(state.taskTitle)}`;
}

function escapeInline(value: string): string {
  return value.replace(/([*_`\\])/g, '\\$1');
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function markdownChunks(content: string, maxChars = 12_000): string[] {
  if (!content.trim()) return [];
  const chunks: string[] = [];
  for (let offset = 0; offset < content.length; offset += maxChars) {
    chunks.push(content.slice(offset, offset + maxChars));
  }
  return chunks;
}

function limitMarkdownTables(value: unknown, maxTables: number): void {
  let remaining = maxTables;

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!node || typeof node !== 'object') return;

    const record = node as Record<string, unknown>;
    if (record.tag === 'markdown' && typeof record.content === 'string') {
      const limited = escapeExcessMarkdownTables(record.content, remaining);
      record.content = limited.content;
      remaining = limited.remaining;
    }
    for (const [key, child] of Object.entries(record)) {
      if (record.tag === 'markdown' && key === 'content') continue;
      visit(child);
    }
  };

  visit(value);
}

function escapeExcessMarkdownTables(
  content: string,
  initialRemaining: number,
): { content: string; remaining: number } {
  const lines = content.split('\n');
  let remaining = initialRemaining;
  let fence: '`' | '~' | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fenceMarker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1]?.[0] as '`' | '~' | undefined;
    if (fenceMarker) {
      if (!fence) fence = fenceMarker;
      else if (fence === fenceMarker) fence = undefined;
      continue;
    }
    if (fence || index + 1 >= lines.length) continue;

    const columns = markdownTableCellCount(line);
    if (columns === 0 || !isMarkdownTableSeparator(lines[index + 1]!, columns)) continue;
    if (remaining > 0) {
      remaining -= 1;
      continue;
    }

    let end = index + 2;
    while (end < lines.length && markdownTableCellCount(lines[end]!) > 0) end += 1;
    for (let tableLine = index; tableLine < end; tableLine += 1) {
      lines[tableLine] = lines[tableLine]!.replaceAll('|', '\\|');
    }
    index = end - 1;
  }

  return { content: lines.join('\n'), remaining };
}

function markdownTableCellCount(line: string): number {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return 0;
  const bounded = trimmed.startsWith('|') && trimmed.endsWith('|');
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = inner.split('|');
  return cells.length > 1 || bounded ? cells.length : 0;
}

function isMarkdownTableSeparator(line: string, columns: number): boolean {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = trimmed.split('|');
  return cells.length === columns && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}
