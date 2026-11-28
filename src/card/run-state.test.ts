import { describe, expect, it } from 'vitest';
import { initialState, reduce } from './run-state';

describe('run-state OMP UI integration', () => {
  it('pauses the footer while waiting for native UI input', () => {
    const state = reduce(initialState, {
      type: 'ui_request',
      request: { id: 'ui-1', method: 'input', title: 'Need input', placeholder: 'value' },
    });

    expect(state.footer).toBe('waiting_input');
    expect(state.blocks.at(-1)).toEqual({
      kind: 'text',
      content: '🧩 OMP needs input: **Need input**\n\nComplete the interactive card that was sent separately.',
      streaming: false,
    });
  });

  it('keeps inline approvals in one mutable run-card slot', () => {
    const waiting = reduce(initialState, {
      type: 'ui_request',
      request: {
        id: 'approval-1',
        method: 'confirm',
        title: 'AGY permission approval',
        message: 'Allow read_file(README.md)',
        inline: true,
      },
    });
    const approved = reduce(waiting, {
      type: 'ui_resolved',
      targetId: 'approval-1',
      status: 'approved',
      message: 'AGY permission saved. Continuing automatically.',
    });

    expect(waiting.blocks).toEqual([]);
    expect(waiting.interaction).toMatchObject({ request: { id: 'approval-1' }, status: 'pending' });
    expect(approved.blocks).toEqual([]);
    expect(approved.interaction).toMatchObject({ request: { id: 'approval-1' }, status: 'approved' });
    expect(approved.footer).toBe('thinking');
  });

  it('tracks mutable status and widget updates', () => {
    const withStatus = reduce(initialState, {
      type: 'ui_status',
      status: { key: 'extension', text: 'working' },
    });
    const withWidget = reduce(withStatus, {
      type: 'ui_widget',
      widget: { key: 'todo', lines: ['a', 'b'], placement: 'belowEditor' },
    });
    const cleared = reduce(withWidget, {
      type: 'ui_status',
      status: { key: 'extension', text: undefined },
    });

    expect(withWidget.ui.statuses).toEqual({ extension: 'working' });
    expect(withWidget.ui.widgets.todo).toEqual({ key: 'todo', lines: ['a', 'b'], placement: 'belowEditor' });
    expect(cleared.ui.statuses).toEqual({});
  });

  it('appends partial tool updates before final result', () => {
    const started = reduce(initialState, {
      type: 'tool_use',
      id: 'tool-1',
      name: 'bash',
      input: { command: 'pwd' },
    });
    const updated = reduce(started, { type: 'tool_update', id: 'tool-1', output: 'working' });
    const done = reduce(updated, { type: 'tool_result', id: 'tool-1', output: 'done', isError: false });

    expect(updated.blocks[0]).toMatchObject({ kind: 'tool', tool: { output: 'working', status: 'running' } });
    expect(done.blocks[0]).toMatchObject({ kind: 'tool', tool: { output: 'done', status: 'done' } });
  });

  it('tracks the active model and cumulative usage', () => {
    const withModel = reduce(initialState, { type: 'system', model: 'openai/gpt-5.6-sol' });
    const firstTurn = reduce(withModel, {
      type: 'usage',
      inputTokens: 100,
      outputTokens: 25,
      costUsd: 0.01,
    });
    const secondTurn = reduce(firstTurn, {
      type: 'usage',
      inputTokens: 40,
      outputTokens: 10,
      costUsd: 0.005,
    });

    expect(secondTurn.model).toBe('openai/gpt-5.6-sol');
    expect(secondTurn.usage).toEqual({
      inputTokens: 140,
      outputTokens: 35,
      costUsd: 0.015,
    });
  });

  it('restores TODO phases and tracks active collaborators', () => {
    const restored = reduce(initialState, {
      type: 'system',
      todoPhases: [{
        name: 'Lark controls',
        tasks: [
          { content: 'Show model', status: 'completed' },
          { content: 'Test callbacks', status: 'in_progress' },
        ],
      }],
    });
    const delegated = reduce(restored, {
      type: 'tool_use',
      id: 'task-1',
      name: 'task',
      input: { tasks: [{ task: 'A' }, { task: 'B' }] },
    });
    const completed = reduce(delegated, {
      type: 'tool_result',
      id: 'task-1',
      output: 'done',
      isError: false,
    });

    expect(restored.todo).toBe('Lark controls\n[x] Show model\n[>] Test callbacks');
    expect(delegated.collaborators).toBe(2);
    expect(completed.collaborators).toBeUndefined();
  });
});
