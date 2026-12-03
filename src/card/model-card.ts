export interface SelectOption {
  value: string;
  label: string;
}

export interface ProviderFormOptions {
  currentModel?: string;
  currentProvider?: string;
  availableProviders: readonly SelectOption[];
  errorMessage?: string;
}

export interface ModelFormOptions {
  currentModel?: string;
  providerLabel: string;
  availableModels: readonly SelectOption[];
  errorMessage?: string;
}

export function providerFormCard(opts: ProviderFormOptions): object {
  const initialProvider =
    opts.currentProvider &&
    opts.availableProviders.some((provider) => provider.value === opts.currentProvider)
      ? opts.currentProvider
      : undefined;
  const elements: object[] = [{
    tag: 'markdown',
    content:
      '🤖 **Default model for all Lark sessions**\n\n' +
      `Current: \`${escapeCode(opts.currentModel ?? 'OMP default')}\`\n\n` +
      'Choose a provider. Its model list opens immediately.',
  }];
  if (opts.errorMessage) {
    elements.push({ tag: 'markdown', content: `⚠️ ${escapeMd(opts.errorMessage)}` });
  }
  elements.push(
    {
      tag: 'select_static',
      name: 'provider',
      placeholder: { tag: 'plain_text', content: 'Choose provider' },
      ...(initialProvider ? { initial_option: initialProvider } : {}),
      options: opts.availableProviders.map((provider) => ({
        text: { tag: 'plain_text', content: provider.label },
        value: provider.value,
      })),
    },
    {
      tag: 'button',
      name: 'model_cancel_btn',
      text: { tag: 'plain_text', content: 'Cancel' },
      behaviors: [{ type: 'callback', value: { cmd: 'model.cancel' } }],
    },
  );
  return {
    schema: '2.0',
    config: { summary: { content: 'Choose model provider' } },
    body: { elements },
  };
}

export function modelFormCard(opts: ModelFormOptions): object {
  const initialModel =
    opts.currentModel && opts.availableModels.some((model) => model.value === opts.currentModel)
      ? opts.currentModel
      : undefined;
  return selectorCard({
    summary: `Choose ${opts.providerLabel} model`,
    intro:
      `🤖 **${escapeMd(opts.providerLabel)} models**\n\n` +
      `Current: \`${escapeCode(opts.currentModel ?? 'OMP default')}\`\n\n` +
      '_Changes apply to every direct chat and thread until you choose another model._',
    errorMessage: opts.errorMessage,
    formName: 'model_form',
    selectName: 'model',
    initialOption: initialModel,
    options: opts.availableModels,
    actions: [
      { label: 'Apply model', command: 'model.submit', primary: true, submit: true },
      { label: 'Back', command: 'model' },
      { label: 'Cancel', command: 'model.cancel' },
    ],
  });
}

interface SelectorCardOptions {
  summary: string;
  intro: string;
  errorMessage?: string;
  formName: string;
  selectName: string;
  initialOption?: string;
  options: readonly SelectOption[];
  actions: readonly {
    label: string;
    command: string;
    primary?: boolean;
    submit?: boolean;
  }[];
}

function selectorCard(opts: SelectorCardOptions): object {
  const elements: object[] = [{ tag: 'markdown', content: opts.intro }];
  if (opts.errorMessage) {
    elements.push({ tag: 'markdown', content: `⚠️ ${escapeMd(opts.errorMessage)}` });
  }
  elements.push({
    tag: 'form',
    name: opts.formName,
    elements: [
      {
        tag: 'select_static',
        name: opts.selectName,
        ...(opts.initialOption ? { initial_option: opts.initialOption } : {}),
        options: opts.options.map((option) => ({
          text: { tag: 'plain_text', content: option.label },
          value: option.value,
        })),
      },
      {
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: 'small',
        columns: opts.actions.map((action) => ({
          tag: 'column',
          width: 'auto',
          elements: [{
            tag: 'button',
            name: `${action.command.replace('.', '_')}_btn`,
            text: { tag: 'plain_text', content: action.label },
            ...(action.primary ? { type: 'primary' } : {}),
            ...(action.submit ? { form_action_type: 'submit' } : {}),
            behaviors: [{ type: 'callback', value: { cmd: action.command } }],
          }],
        })),
      },
    ],
  });
  return {
    schema: '2.0',
    config: { summary: { content: opts.summary } },
    body: { elements },
  };
}

export function modelSavedCard(model: string | undefined, interrupted: boolean): object {
  const selected = model ?? 'OMP default';
  return resultCard(
    'Global model updated',
    `✅ All Lark sessions will use \`${escapeCode(selected)}\` on their next turn.` +
      (interrupted ? '\n\nActive runs were stopped so the model change takes effect immediately.' : ''),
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
