import type { AgentEvent, AgentUiRequest, AgentUiResolutionStatus, AgentUiWidget } from '../agent/types';

export type ToolStatus = 'running' | 'done' | 'error';

export interface ToolEntry {
  id: string;
  name: string;
  input: unknown;
  status: ToolStatus;
  output?: string;
}

export type Block =
  | { kind: 'text'; content: string; streaming: boolean }
  | { kind: 'tool'; tool: ToolEntry };

export interface UiState {
  title?: string;
  statuses: Record<string, string>;
  widgets: Record<string, AgentUiWidget>;
  editorText?: string;
}

export type FooterStatus = 'thinking' | 'tool_running' | 'streaming' | 'waiting_input' | null;
export type Terminal = 'running' | 'done' | 'interrupted' | 'error' | 'idle_timeout';

export interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface RunState {
  blocks: Block[];
  reasoning: { content: string; active: boolean };
  footer: FooterStatus;
  terminal: Terminal;
  ui: UiState;
  interaction?: {
    request: AgentUiRequest;
    status: 'pending' | AgentUiResolutionStatus;
    message?: string;
  };
  errorMsg?: string;
  /** Set when terminal === 'idle_timeout' — how long OMP was idle before
   * the watchdog gave up (so the message can say "N 分钟无响应"). */
  idleTimeoutMinutes?: number;
  model?: string;
  usage?: RunUsage;
  contextUsage?: { tokens: number; contextWindow: number; percent: number };
  elapsedMs?: number;
  activity?: { toolId: string; text: string };
  todo?: string;
  taskTitle?: string;
  collaborators?: number;
}

export const initialState: RunState = {
  blocks: [],
  reasoning: { content: '', active: false },
  footer: 'thinking',
  terminal: 'running',
  ui: { statuses: {}, widgets: {} },
};

function closeStreamingText(blocks: Block[]): Block[] {
  return blocks.map((b) =>
    b.kind === 'text' && b.streaming ? { ...b, streaming: false } : b,
  );
}

export function reduce(state: RunState, evt: AgentEvent): RunState {
  switch (evt.type) {
    case 'system': {
      const todo = evt.todoPhases?.length ? renderTodoPhases(evt.todoPhases) : state.todo;
      if (!evt.model && todo === state.todo && !evt.contextUsage) return state;
      return {
        ...state,
        ...(evt.model ? { model: evt.model } : {}),
        ...(todo ? { todo } : {}),
        ...(evt.contextUsage ? { contextUsage: evt.contextUsage } : {}),
      };
    }


    case 'usage':
      if (
        evt.inputTokens === undefined &&
        evt.outputTokens === undefined &&
        evt.costUsd === undefined
      ) {
        return state;
      }
      return {
        ...state,
        usage: {
          inputTokens: sumMetric(state.usage?.inputTokens, evt.inputTokens),
          outputTokens: sumMetric(state.usage?.outputTokens, evt.outputTokens),
          costUsd: sumMetric(state.usage?.costUsd, evt.costUsd),
        },
      };

    case 'text': {
      const last = state.blocks[state.blocks.length - 1];
      if (last && last.kind === 'text' && last.streaming) {
        const next: Block = { ...last, content: last.content + evt.delta };
        return {
          ...state,
          blocks: [...state.blocks.slice(0, -1), next],
          reasoning: { ...state.reasoning, active: false },
          footer: 'streaming',
        };
      }
      return {
        ...state,
        blocks: [...state.blocks, { kind: 'text', content: evt.delta, streaming: true }],
        reasoning: { ...state.reasoning, active: false },
        footer: 'streaming',
      };
    }

    case 'thinking': {
      return {
        ...state,
        reasoning: { content: state.reasoning.content + evt.delta, active: true },
        footer: 'thinking',
      };
    }

    case 'tool_use': {
      const tool: ToolEntry = {
        id: evt.id,
        name: evt.name,
        input: evt.input,
        status: 'running',
      };
      const intent = inputIntent(evt.input);
      const collaborators = taskCollaborators(evt.name, evt.input);
      return {
        ...state,
        blocks: [...closeStreamingText(state.blocks), { kind: 'tool', tool }],
        reasoning: { ...state.reasoning, active: false },
        footer: 'tool_running',
        activity: intent ? { toolId: evt.id, text: intent } : undefined,
        ...(collaborators !== undefined ? { collaborators } : {}),
      };
    }

    case 'tool_result': {
      const completedTool = state.blocks.find(
        (block): block is Extract<Block, { kind: 'tool' }> =>
          block.kind === 'tool' && block.tool.id === evt.id,
      )?.tool;
      const blocks = state.blocks.map((b) => {
        if (b.kind !== 'tool' || b.tool.id !== evt.id) return b;
        return {
          ...b,
          tool: {
            ...b.tool,
            status: evt.isError ? ('error' as const) : ('done' as const),
            output: evt.output,
          },
        };
      });
      return {
        ...state,
        blocks,
        activity: state.activity?.toolId === evt.id ? undefined : state.activity,
        todo: completedTool?.name.toLowerCase() === 'todo' && evt.output ? evt.output : state.todo,
        collaborators: completedTool?.name.toLowerCase() === 'task' ? undefined : state.collaborators,
      };
    }

    case 'tool_update': {
      const blocks = state.blocks.map((b) => {
        if (b.kind !== 'tool' || b.tool.id !== evt.id) return b;
        const output = b.tool.output ? `${b.tool.output}\n${evt.output}` : evt.output;
        return { ...b, tool: { ...b.tool, output } };
      });
      return { ...state, blocks };
    }


    case 'ui_request': {
      if (evt.request.method === 'confirm' && evt.request.inline === true) {
        return {
          ...state,
          interaction: { request: evt.request, status: 'pending' },
          footer: 'waiting_input',
        };
      }
      return {
        ...state,
        blocks: [
          ...closeStreamingText(state.blocks),
          {
            kind: 'text',
            content: `🧩 OMP needs input: **${evt.request.title}**\n\nComplete the interactive card that was sent separately.`,
            streaming: false,
          },
        ],
        footer: 'waiting_input',
      };
    }
    case 'ui_resolved': {
      if (state.interaction?.request.id !== evt.targetId) return state;
      return {
        ...state,
        interaction: {
          request: state.interaction.request,
          status: evt.status,
          ...(evt.message ? { message: evt.message } : {}),
        },
        footer: evt.status === 'approved' ? 'thinking' : null,
      };
    }

    case 'ui_cancel':
      return {
        ...state,
        blocks: [
          ...closeStreamingText(state.blocks),
          { kind: 'text', content: `🧩 OMP interaction cancelled: ${evt.targetId}`, streaming: false },
        ],
        footer: state.footer === 'waiting_input' ? null : state.footer,
      };

    case 'ui_notice':
      return {
        ...state,
        blocks: [...closeStreamingText(state.blocks), { kind: 'text', content: noticeText(evt), streaming: false }],
      };

    case 'ui_status':
      return { ...state, ui: { ...state.ui, statuses: updateStatus(state.ui.statuses, evt.status.key, evt.status.text) } };

    case 'ui_widget':
      return { ...state, ui: { ...state.ui, widgets: updateWidget(state.ui.widgets, evt.widget) } };

    case 'ui_title':
      return { ...state, ui: { ...state.ui, title: evt.title } };

    case 'ui_editor_text':
      return { ...state, ui: { ...state.ui, editorText: evt.text } };

    case 'ui_open_url':
      return {
        ...state,
        blocks: [
          ...closeStreamingText(state.blocks),
          {
            kind: 'text',
            content: `🔗 OMP requested to open a link: ${evt.url}${evt.instructions ? `\n\n${evt.instructions}` : ''}`,
            streaming: false,
          },
        ],
      };
    case 'error': {
      return { ...state, terminal: 'error', errorMsg: evt.message, footer: null };
    }

    case 'done': {
      return {
        ...state,
        blocks: closeStreamingText(state.blocks),
        reasoning: { ...state.reasoning, active: false },
        terminal: 'done',
        footer: null,
      };
    }

    default:
      return state;
  }
}

function sumMetric(current: number | undefined, next: number | undefined): number | undefined {
  if (current === undefined && next === undefined) return undefined;
  return (current ?? 0) + (next ?? 0);
}

function inputIntent(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const intent = (input as Record<string, unknown>).i;
  return typeof intent === 'string' ? intent.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
}

function taskCollaborators(name: string, input: unknown): number | undefined {
  if (name.toLowerCase() !== 'task' || !input || typeof input !== 'object') return undefined;
  const tasks = (input as Record<string, unknown>).tasks;
  return Array.isArray(tasks) && tasks.length > 0 ? tasks.length : undefined;
}

function renderTodoPhases(phases: NonNullable<Extract<AgentEvent, { type: 'system' }>['todoPhases']>): string {
  return phases
    .map((phase) => {
      const tasks = phase.tasks.map((task) => {
        const marker = task.status === 'completed' ? '[x]' : task.status === 'in_progress' ? '[>]' : '[ ]';
        return `${marker} ${task.content}`;
      });
      return [phase.name, ...tasks].join('\n');
    })
    .join('\n\n');
}

function noticeText(evt: Extract<AgentEvent, { type: 'ui_notice' }>): string {
  const icon = evt.level === 'error' ? '⚠️' : evt.level === 'warning' ? '⚠️' : 'ℹ️';
  return `${icon} ${evt.message}`;
}

function updateStatus(statuses: Record<string, string>, key: string, text: string | undefined): Record<string, string> {
  const next = { ...statuses };
  if (text === undefined || text === '') delete next[key];
  else next[key] = text;
  return next;
}

function updateWidget(widgets: Record<string, AgentUiWidget>, widget: AgentUiWidget): Record<string, AgentUiWidget> {
  const next = { ...widgets };
  if (!widget.lines || widget.lines.length === 0) delete next[widget.key];
  else next[widget.key] = widget;
  return next;
}

export function markInterrupted(state: RunState): RunState {
  return {
    ...state,
    blocks: closeStreamingText(state.blocks),
    reasoning: { ...state.reasoning, active: false },
    terminal: 'interrupted',
    footer: null,
  };
}

export function markIdleTimeout(state: RunState, minutes: number): RunState {
  return {
    ...state,
    blocks: closeStreamingText(state.blocks),
    reasoning: { ...state.reasoning, active: false },
    terminal: 'idle_timeout',
    footer: null,
    idleTimeoutMinutes: minutes,
  };
}

export function finalizeIfRunning(state: RunState): RunState {
  if (state.terminal !== 'running') return state;
  return {
    ...state,
    blocks: closeStreamingText(state.blocks),
    reasoning: { ...state.reasoning, active: false },
    terminal: 'done',
    footer: null,
  };
}
