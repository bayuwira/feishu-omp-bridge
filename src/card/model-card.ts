export interface ModelOption {
  value: string;
  label: string;
}

export interface ModelFormOptions {
  currentModel?: string;
  scopeOverride: boolean;
  availableModels: readonly ModelOption[];
  errorMessage?: string;
}

export function modelFormCard(opts: ModelFormOptions): object {
  const current = opts.currentModel ?? 'OMP default';
  const initialModel =
    opts.scopeOverride && opts.currentModel && opts.availableModels.some((model) => model.value === opts.currentModel)
      ? opts.currentModel
      : 'default';
  const elements: object[] = [
    {
      tag: 'markdown',
      content:
        '🤖 **Model for this Lark session**\n\n' +
        `Current: \`${escapeCode(current)}\`\n\n` +
        (opts.scopeOverride
          ? '_This session has its own model override._'
          : '_This session currently inherits the gateway or OMP default._'),
    },
  ];
  if (opts.errorMessage) {
    elements.push({ tag: 'markdown', content: `⚠️ ${escapeMd(opts.errorMessage)}` });
  }
  elements.push({
    tag: 'form',
    name: 'model_form',
    elements: [
      {
        tag: 'select_static',
        name: 'model',
        initial_option: initialModel,
        options: [
          { text: { tag: 'plain_text', content: 'OMP default (inherit)' }, value: 'default' },
          ...opts.availableModels.map((model) => ({
            text: { tag: 'plain_text', content: model.label },
            value: model.value,
          })),
        ],
      },
      {
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: 'small',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              name: 'submit_btn',
              text: { tag: 'plain_text', content: 'Apply model' },
              type: 'primary',
              form_action_type: 'submit',
              behaviors: [{ type: 'callback', value: { cmd: 'model.submit' } }],
            }],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [{
              tag: 'button',
              name: 'cancel_btn',
              text: { tag: 'plain_text', content: 'Cancel' },
              behaviors: [{ type: 'callback', value: { cmd: 'model.cancel' } }],
            }],
          },
        ],
      },
    ],
  });

  return {
    schema: '2.0',
    config: { summary: { content: 'Choose agent model' } },
    body: { elements },
  };
}

export function modelSavedCard(model: string | undefined, interrupted: boolean): object {
  const selected = model ?? 'OMP default';
  return resultCard(
    'Model updated',
    `✅ This Lark session will use \`${escapeCode(selected)}\` on its next turn.` +
      (interrupted ? '\n\nThe active run was stopped. Use **Continue** or send the next message to resume with this model.' : ''),
  );
}

export function modelFailureCard(message: string): object {
  return resultCard('Model not changed', `⚠️ ${escapeMd(message)}`);
}

function resultCard(summary: string, content: string): object {
  return {
    schema: '2.0',
    config: { summary: { content: summary } },
    body: { elements: [{ tag: 'markdown', content }] },
  };
}

function escapeMd(value: string): string {
  return value.replace(/([*_`\\])/g, '\\$1');
}

function escapeCode(value: string): string {
  return value.replace(/`/g, "'");
}
