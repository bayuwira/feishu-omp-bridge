import { describe, expect, it } from 'vitest';
import { renderCard } from './run-renderer';
import { renderText } from './text-renderer';
import { initialState, markInterrupted, reduce } from './run-state';

describe('Lark run observability', () => {
  it('shows the active model, elapsed time, cost, and current tool intent', () => {
    let state = reduce(initialState, { type: 'system', model: 'openai/gpt-5.6-sol' });
    state = reduce(state, { type: 'usage', inputTokens: 1200, outputTokens: 300, costUsd: 0.01234 });
    state = reduce(state, {
      type: 'tool_use',
      id: 'write-1',
      name: 'write',
      input: { i: 'Adding English Lark surface regressions', path: 'src/card/run-renderer.test.ts' },
    });
    state = {
      ...state,
      elapsedMs: 65_432,
      taskTitle: 'Improve Lark session progress and recovery',
      collaborators: 2,
      contextUsage: { tokens: 60_384, contextWindow: 272_000, percent: 22.2 },
    };

    const rendered = JSON.stringify(renderCard(state));
    expect(rendered).toContain('👥 2 · 🪽 **LARK:** Improve Lark session progress and recovery');
    expect(rendered).toContain('openai/gpt-5.6-sol');
    expect(rendered).toContain('1m 5s');
    expect(rendered).toContain('$0.0123');
    expect(rendered).toContain('⎋ Adding English Lark surface regressions');
    expect(rendered).toContain('◫ 77.8%/272K');
    expect(renderText(state)).toContain('⎋ Adding English Lark surface regressions');
    expect(renderText(state)).toContain('👥 2 · 🪽 **LARK:** Improve Lark session progress and recovery');
    expect(renderText(state)).toContain('openai/gpt-5.6-sol');
    expect(renderText(state)).toContain('1m 5s');
    expect(renderText(state)).toContain('$0.0123');
    expect(renderText(state)).toContain('◫ 77.8%/272K');
  });

  it('keeps the latest TODO state visible outside the collapsed tool history', () => {
    const started = reduce(initialState, {
      type: 'tool_use',
      id: 'todo-1',
      name: 'todo',
      input: { i: 'Updating progress', op: 'done', task: 'Trace event flow' },
    });
    const done = reduce(started, {
      type: 'tool_result',
      id: 'todo-1',
      output: 'Remaining items (2):\n- Show model\n- Show cost',
      isError: false,
    });

    const rendered = JSON.stringify(renderCard(done));
    expect(rendered).toContain('Plan / TODO');
    expect(rendered).toContain('Remaining items (2)');
    expect(rendered).toContain('Show model');
    expect(renderText(done)).toContain('Plan / TODO');
    expect(renderText(done)).toContain('Show model');
  });

  it('offers a continuation callback after an interrupted run', () => {
    const rendered = JSON.stringify(renderCard(markInterrupted(initialState)));

    expect(rendered).toContain('Continue');
    expect(rendered).toContain('__codex_cb');
    expect(rendered).toContain('Continue from where you stopped.');
  });

  it('marks AGY context budget as unavailable', () => {
    const state = reduce(initialState, { type: 'system', model: 'agy/gemini-4-hydrogen-high' });
    expect(JSON.stringify(renderCard(state))).toContain('◫ unavailable');
  });

  it('renders AGY approval controls and results inside the active run card', () => {
    const waiting = reduce(initialState, {
      type: 'ui_request',
      request: {
        id: 'approval-1',
        method: 'confirm',
        title: 'AGY permission approval',
        message: 'AGY needs this exact action:\\n```\\nread_file(README.md)\\n```',
        confirmLabel: 'Approve',
        denyLabel: 'Reject',
        adminOnly: true,
        inline: true,
      },
    });
    const waitingCard = JSON.stringify(renderCard(waiting, 'chat-1:thread-1'));

    expect(waitingCard).toContain('read_file(README.md)');
    expect(waitingCard).toContain('Approve');
    expect(waitingCard).toContain('Reject');
    expect(waitingCard).toContain('__omp_ui');
    expect(waitingCard).toContain('chat-1:thread-1');
    expect(waitingCard).not.toContain('sent separately');

    const approved = reduce(waiting, {
      type: 'ui_resolved',
      targetId: 'approval-1',
      status: 'approved',
      message: 'AGY permission saved. Continuing automatically.',
    });
    const approvedCard = JSON.stringify(renderCard(approved, 'chat-1:thread-1'));
    expect(approvedCard).toContain('AGY permission saved. Continuing automatically.');
    expect(approvedCard).not.toContain('\"action\":\"confirm\"');
  });

  it('keeps rendered cards within the Lark five-table limit', () => {
    const tables = Array.from(
      { length: 6 },
      (_, index) => `| Name | Value |\n| --- | --- |\n| row ${index + 1} | value ${index + 1} |`,
    ).join('\n\n');
    const state = reduce(initialState, { type: 'text', delta: tables });
    const rendered = JSON.stringify(renderCard(state));

    expect(rendered.match(/(?<!\\)\| --- (?<!\\)\| --- (?<!\\)\|/g) ?? []).toHaveLength(5);
    expect(rendered).toContain('\\\\| Name \\\\| Value \\\\|');
  });
});
