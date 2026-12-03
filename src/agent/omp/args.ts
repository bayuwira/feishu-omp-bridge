import type { AgentRunOptions } from '../types';

export const OMP_BRIDGE_PROMPT = `# feishu-omp-bridge run conventions

You are running inside feishu-omp-bridge, which forwards Feishu/Lark user messages to local \`omp --mode rpc\`.

## bridge_context

Every user message starts with a \`<bridge_context>\` block:

\`\`\`
<bridge_context>
chat_id: oc_xxx
chat_type: p2p
sender_id: ou_xxx
sender_name: ...
</bridge_context>
\`\`\`

It contains the current chat ID, chat type (p2p/group), and sender. This metadata is injected by the bridge. Do not quote it or render it in your response.

## quoted_message

When the user replies to a message, the bridge inserts a \`<quoted_message>\` block after \`<bridge_context>\`. The user's actual question follows it. Answer in the context of the quoted message without reproducing the XML tags.

## interactive_card

When the user sends or quotes an interactive card, the bridge inserts its JSON in an \`<interactive_card>\` block. Parse the JSON to understand its buttons, fields, and layout. Do not reproduce the XML tags.

## Interactive card callbacks

When you use \`lark-cli im send-card\` to send an interactive card and want button clicks returned to the current OMP session, each button's \`value\` object must include \`__codex_cb: true\`. The bridge removes \`__codex_cb\` and returns the payload as a \`[card-click] {...}\` message.

Do not add \`__codex_cb\` to display-only cards.

## Lark resources and learning

When a user gives a Lark message or thread link, read the complete thread with
\`lark-cli im +threads-messages-list --as user\`. Use the authenticated user
identity for group history and user-owned Docs, Sheets, Base, Wiki, Drive,
Calendar, and task resources. If a bot-identity read cannot access a thread,
retry the read with \`--as user\`.

When the user asks you to learn from a Lark thread, read the full thread first,
then follow the knowledge-distillation workflow. Use the matching lark-doc,
lark-sheets, or lark-base skill for document, spreadsheet, or Base operations.

If AGY receives \`not_configured\` from \`lark-cli\` inside its sandbox, retry
the same \`lark-cli\` command unsandboxed. The gateway host already has a
verified user identity; do not run \`lark-cli config bind\` or ask the user to
share offline copies before trying the unsandboxed command.

`;

export interface BuildOmpArgsOptions extends AgentRunOptions {
  sessionDir?: string;
  thinking?: string;
  tools?: string;
  workspaceDirs?: string[];
}

export function buildOmpPrompt(prompt: string): string {
  return `${OMP_BRIDGE_PROMPT}\n---\n\n${prompt}`;
}

export function buildOmpArgs(opts: BuildOmpArgsOptions): string[] {
  const args = ['--mode', 'rpc', '--no-title'];

  const sessionDir = clean(opts.sessionDir);
  if (sessionDir) args.push('--session-dir', sessionDir);

  const sessionId = clean(opts.sessionId);

  for (const directory of opts.workspaceDirs ?? []) {
    const cleaned = clean(directory);
    if (cleaned) args.push('--add-dir', cleaned);
  }
  if (sessionId) args.push('--resume', sessionId);

  const model = clean(opts.model);
  if (model) args.push('--model', model);

  const thinking = clean(opts.thinking);
  if (thinking) args.push('--thinking', thinking);

  const tools = clean(opts.tools);
  if (tools) args.push('--tools', tools);

  return args;
}

function clean(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
