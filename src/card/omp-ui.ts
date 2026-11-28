import type { AgentUiRequest, AgentUiResponse } from '../agent/types';

export const OMP_UI_MARKER = '__omp_ui';
export const OMP_UI_VALUE_FIELD = 'omp_ui_value';

export function isOmpUiPayload(payload: Record<string, unknown>): boolean {
  return payload[OMP_UI_MARKER] === true;
}

export function ompUiRequestId(payload: Record<string, unknown>): string | undefined {
  return typeof payload.requestId === 'string' ? payload.requestId : undefined;
}

export function ompUiTitle(payload: Record<string, unknown>): string {
  return typeof payload.title === 'string' && payload.title.trim() ? payload.title : 'OMP interaction';
}

export function responseFromOmpUiAction(
  payload: Record<string, unknown>,
  formValue: Record<string, unknown> | undefined,
): AgentUiResponse | undefined {
  const action = typeof payload.action === 'string' ? payload.action : '';
  const method = typeof payload.method === 'string' ? payload.method : '';

  if (action === 'cancel') return { cancelled: true };
  if (method === 'confirm' && action === 'confirm') return { confirmed: true };
  if (method === 'confirm' && action === 'deny') return { confirmed: false };

  if (action === 'submit') {
    const raw = formValue?.[OMP_UI_VALUE_FIELD] ?? payload.value;
    return { value: normalizeFormValue(raw) };
  }
  return undefined;
}

export function renderOmpUiRequestCard(request: AgentUiRequest, scope?: string): object {
  return shell('Waiting for agent interaction', renderOmpUiRequestElements(request, scope));
}

export function renderOmpUiRequestElements(request: AgentUiRequest, scope?: string): object[] {
  const elements: object[] = [
    markdown(`🧩 **${escapeMd(request.title)}**`),
    markdown(introText(request)),
  ];

  const timeout = 'timeout' in request ? request.timeout : undefined;
  if (timeout !== undefined && timeout > 0) {
    elements.push(markdown(`_This request expires in ${Math.ceil(timeout / 1000)} seconds_`));
  }

  if (request.method === 'confirm') {
    elements.push(markdown(request.message));
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: 'small',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            button(request.confirmLabel ?? 'Confirm', 'primary', callbackValue(request, 'confirm', scope)),
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            button(request.denyLabel ?? 'No', 'default', callbackValue(request, 'deny', scope)),
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            button('Cancel', 'danger', callbackValue(request, 'cancel', scope)),
          ],
        },
      ],
    });
  } else if (request.method === 'select') {
    elements.push(form(request, [
      {
        tag: 'select_static',
        name: OMP_UI_VALUE_FIELD,
        options: request.options.map((option) => ({
          text: { tag: 'plain_text', content: option },
          value: option,
        })),
      },
    ], scope));
  } else if (request.method === 'input') {
    elements.push(form(request, [
      {
        tag: 'input',
        name: OMP_UI_VALUE_FIELD,
        placeholder: { tag: 'plain_text', content: request.placeholder ?? 'Enter a value' },
        input_type: 'text',
      },
    ], scope));
  } else {
    elements.push(form(request, [
      {
        tag: 'input',
        name: OMP_UI_VALUE_FIELD,
        default_value: request.prefill ?? '',
        placeholder: { tag: 'plain_text', content: request.promptStyle ? 'Enter the prompt to send to OMP' : 'Enter a value' },
        input_type: 'multiline_text',
      },
    ], scope));
  }

  return elements;
}

export function renderOmpUiResultCard(
  title: string,
  status: 'submitted' | 'approved' | 'rejected' | 'cancelled' | 'unavailable',
): object {
  const text =
    status === 'approved'
      ? '✅ Approved and saved. The agent is continuing automatically.'
      : status === 'rejected'
        ? 'Rejected. Nothing was added to the whitelist.'
        : status === 'submitted'
          ? '✅ Submitted to the agent.'
          : status === 'cancelled'
            ? 'Cancelled. The agent will handle this as a cancellation.'
            : '⚠️ The current agent run has ended, so this interaction is no longer available.';
  return shell('Agent interaction completed', [markdown(`🧩 **${escapeMd(title)}**`), markdown(text)]);
}

function form(request: AgentUiRequest, elements: object[], scope?: string): object {
  return {
    tag: 'form',
    name: `omp_ui_${request.id}`,
    elements: [
      ...elements,
      {
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: 'small',
        columns: [
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: 'Submit' },
                type: 'primary',
                form_action_type: 'submit',
                behaviors: [{ type: 'callback', value: callbackValue(request, 'submit', scope) }],
              },
            ],
          },
          {
            tag: 'column',
            width: 'auto',
            elements: [
              {
                tag: 'button',
                text: { tag: 'plain_text', content: 'Cancel' },
                type: 'danger',
                behaviors: [{ type: 'callback', value: callbackValue(request, 'cancel', scope) }],
              },
            ],
          },
        ],
      },
    ],
  };
}

function shell(summary: string, elements: object[]): object {
  return {
    schema: '2.0',
    config: { summary: { content: summary } },
    body: { elements },
  };
}

function markdown(content: string): object {
  return { tag: 'markdown', content };
}

function button(text: string, type: 'primary' | 'default' | 'danger', value: object): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    behaviors: [{ type: 'callback', value }],
  };
}

function callbackValue(request: AgentUiRequest, action: string, scope?: string): object {
  return {
    [OMP_UI_MARKER]: true,
    requestId: request.id,
    method: request.method,
    title: request.title,
    action,
    ...(request.method === 'confirm' && request.adminOnly === true ? { adminOnly: true } : {}),
    ...(request.method === 'confirm' && request.inline === true ? { inline: true } : {}),
    ...(scope ? { scope } : {}),
  };
}

function introText(request: AgentUiRequest): string {
  switch (request.method) {
    case 'select':
      return 'The agent needs you to select an option.';
    case 'confirm':
      return 'The agent needs you to confirm whether to continue.';
    case 'input':
      return 'The agent needs text input.';
    case 'editor':
      return request.promptStyle ? 'The agent needs you to edit the outgoing prompt.' : 'The agent needs multiline text input.';
  }
}

function normalizeFormValue(value: unknown): string {
  if (Array.isArray(value)) return value.length > 0 ? String(value[0] ?? '') : '';
  if (value === undefined || value === null) return '';
  return String(value);
}

function escapeMd(s: string): string {
  return s.replace(/([*_`\\])/g, '\\$1');
}
