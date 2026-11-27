import type { Block, RunState, ToolEntry, UiState } from './run-state';
import { runMetaText } from './run-meta';
import { toolHeaderText } from './tool-render';

/**
 * Render `RunState` as plain markdown text — used in `messageReply: 'text'`
 * mode where we stream a markdown message instead of a card.
 *
 * Differences vs `renderCard`:
 *   - No collapsible panels, no buttons (markdown messages have neither)
 *   - Tool calls collapse to a single short line each (no body)
 *   - No reasoning / thinking output (no place to fold it; would be noise)
 *   - Footer is appended inline at the bottom while running
 */
export function renderText(state: RunState): string {
  const parts: string[] = [];
  const headline = runHeadline(state);
  if (headline) parts.push(headline);

  if (state.activity) parts.push(`_⎋ ${state.activity.text}_`);
  if (state.todo) {
    parts.push(`> 📋 **Plan / TODO**\n>\n> ${truncate(state.todo, 1200).replace(/\n/g, '\n> ')}`);
  }

  const ui = renderUiContext(state.ui);
  if (ui) parts.push(ui);
  for (const block of state.blocks) {
    const piece = renderBlock(block);
    if (piece) parts.push(piece);
  }

  if (state.terminal === 'interrupted') {
    parts.push('_⏹ Interrupted_');
  } else if (state.terminal === 'idle_timeout') {
    const mins = state.idleTimeoutMinutes ?? 0;
    parts.push(`_⏱ Stopped after ${mins} minutes without a response_`);
  } else if (state.terminal === 'error' && state.errorMsg) {
    parts.push(`⚠️ Agent failed: ${state.errorMsg}`);
  } else if (state.terminal === 'running' && state.footer) {
    parts.push(footerLine(state.footer));
  }

  const meta = runMetaText(state);
  if (meta) parts.push(meta);

  return parts.join('\n\n');
}

function renderBlock(block: Block): string {
  if (block.kind === 'text') {
    return block.content.trim();
  }
  return toolLine(block.tool);
}

/**
 * One-line summary for a tool call:
 *   `> ⏳ **Bash** — git status`
 *   `> ✅ **Read** — ~/code/foo.ts`
 * Reuses `toolHeaderText` so the format matches the card mode header.
 */
function toolLine(tool: ToolEntry): string {
  return `> ${toolHeaderText(tool)}`;
}

function footerLine(status: 'thinking' | 'tool_running' | 'streaming' | 'waiting_input'): string {
  if (status === 'thinking') return '_🧠 Thinking…_';
  if (status === 'tool_running') return '_🧰 Running tools…_';
  if (status === 'waiting_input') return '_🧩 Waiting for input…_';
  return '_✍️ Responding…_';
}

function renderUiContext(ui: UiState): string {
  const lines: string[] = [];
  if (ui.title) lines.push(`- Title: ${ui.title}`);
  for (const [key, text] of Object.entries(ui.statuses)) lines.push(`- ${key}: ${text}`);
  for (const [key, widget] of Object.entries(ui.widgets)) {
    lines.push(`- ${key}: ${(widget.lines ?? []).join(' / ')}`);
  }
  if (ui.editorText) lines.push(`- Editor content: ${ui.editorText.slice(0, 300)}`);
  return lines.length > 0 ? `> 🧩 OMP status\n${lines.join('\n')}` : '';
}

function runHeadline(state: RunState): string {
  if (!state.taskTitle) return '';
  const collaborators = state.collaborators ? `👥 ${state.collaborators} · ` : '';
  return `${collaborators}🪽 **LARK:** ${state.taskTitle}`;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
