import type { MessageReplyMode } from '../config/schema';

export interface ConfigFormOpts {
  messageReply: MessageReplyMode;
  showToolCalls: boolean;
  maxConcurrentRuns: number;
  /** 0 means "disabled". */
  runIdleTimeoutMinutes: number;
  requireMentionInGroup: boolean;
  /** Comma-separated open_id allowlist; empty string = unrestricted. */
  allowedUsers: string;
  /** Comma-separated chat_id allowlist; empty string = unrestricted. */
  allowedChats: string;
  /** Comma-separated admin open_id list; empty string = no admin gating. */
  admins: string;
}

/** Form card for `/config`. */
export function configFormCard(opts: ConfigFormOpts): object {
  return {
    schema: '2.0',
    config: { summary: { content: 'Preferences' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '⚙️ **Preferences**\n\n' +
            'Adjust bot behavior. Submit changes to apply them **immediately** without restarting and save them to the active config file.'
        },
        { tag: 'hr' },
        {
          tag: 'form',
          name: 'config_form',
          elements: [
            {
              tag: 'markdown',
              content:
                '**Message response mode**\n' +
                '_Plain text: sends one non-streaming response after the agent finishes_\n' +
                '_Message card: lightweight streaming Markdown card with Lark typing animation_',
            },
            {
              tag: 'select_static',
              name: 'message_reply',
              // 'card' (interactive card) is hidden from the picker for now; existing
              // configs with `messageReply: 'card'` still work — showConfigForm
              // displays them as 'markdown' in the form, but submitting only
              // overwrites if the user actually picks something.
              initial_option: opts.messageReply === 'card' ? 'markdown' : opts.messageReply,
              options: [
                { text: { tag: 'plain_text', content: 'Plain text' }, value: 'text' },
                { text: { tag: 'plain_text', content: 'Message card (default)' }, value: 'markdown' },
              ],
            },
            {
              tag: 'markdown',
              content:
                '\n**Tool call display**\n' +
                '_Show: display commands, files read, and other agent activity_\n' +
                '_Hide: show only the agent final response and omit tool blocks_',
            },
            {
              tag: 'select_static',
              name: 'show_tool_calls',
              initial_option: opts.showToolCalls ? 'show' : 'hide',
              options: [
                { text: { tag: 'plain_text', content: 'Show (default)' }, value: 'show' },
                { text: { tag: 'plain_text', content: 'Hide' }, value: 'hide' },
              ],
            },
            {
              tag: 'markdown',
              content:
                '\n**Concurrency limit**\n' +
                '_Maximum agent processes running at once across all chats_\n' +
                '_Default 10; range 1–50. Excess requests queue in FIFO order_',
            },
            {
              tag: 'input',
              name: 'max_concurrent_runs',
              default_value: String(opts.maxConcurrentRuns),
              placeholder: { tag: 'plain_text', content: '10' },
              input_type: 'text',
            },
            {
              tag: 'markdown',
              content:
                '\n**Run idle timeout (minutes)**\n' +
                '_Stops an agent that produces no output for too long_\n' +
                '_0 = disabled (default); range 1–120. `/timeout` can override this per scope_',
            },
            {
              tag: 'input',
              name: 'run_idle_timeout_minutes',
              default_value: String(opts.runIdleTimeoutMinutes),
              placeholder: { tag: 'plain_text', content: '0' },
              input_type: 'text',
            },
            {
              tag: 'markdown',
              content:
                '\n**Require @mention in groups**\n' +
                '_Yes (default): group and topic messages only trigger a reply when the bot is mentioned_\n' +
                '_No: send every group message to the agent_\n' +
                '_Direct messages never require a mention; `@all` never triggers a reply_',
            },
            {
              tag: 'select_static',
              name: 'require_mention_in_group',
              initial_option: opts.requireMentionInGroup ? 'yes' : 'no',
              options: [
                { text: { tag: 'plain_text', content: 'Yes (default)' }, value: 'yes' },
                { text: { tag: 'plain_text', content: 'No' }, value: 'no' },
              ],
            },
            { tag: 'hr' },
            {
              tag: 'markdown',
              content:
                '🔒 **Access control**\n\n' +
                '_Control who can interact with the bot and run sensitive commands. Empty means unrestricted_',
            },
            {
              tag: 'markdown',
              content:
                '\n**User allowlist** (`allowedUsers`)\n' +
                '_Only listed open_ids can interact with the bot. Separate multiple values with commas. Empty means unrestricted_\n' +
                '_Find open_ids in the `senderId` field under `~/.feishu-omp-bridge/logs/*.log`_',
            },
            {
              tag: 'input',
              name: 'allowed_users',
              default_value: opts.allowedUsers,
              placeholder: { tag: 'plain_text', content: 'ou_xxx, ou_yyy (empty = unrestricted)' },
              input_type: 'text',
            },
            {
              tag: 'markdown',
              content:
                '\n**Group allowlist** (`allowedChats`)\n' +
                '_The bot only responds in listed group and topic chats. Separate multiple values with commas. Empty means all groups_\n' +
                '_⚠️ Direct messages are controlled by the user allowlist instead_',
            },
            {
              tag: 'input',
              name: 'allowed_chats',
              default_value: opts.allowedChats,
              placeholder: { tag: 'plain_text', content: 'oc_xxx, oc_yyy (empty = all groups)' },
              input_type: 'text',
            },
            {
              tag: 'markdown',
              content:
                '\n**Administrators** (`admins`)\n' +
                '_Only these open_ids can run: `/account` `/config` `/exit` `/reconnect` `/doctor` `/cd` `/ws`_\n' +
                '_Empty means every allowed user is an administrator. Include your own open_id when restricting this list or you will lock yourself out of `/config`_',
            },
            {
              tag: 'input',
              name: 'admins',
              default_value: opts.admins,
              placeholder: { tag: 'plain_text', content: 'ou_xxx, ou_yyy (empty = unrestricted)' },
              input_type: 'text',
            },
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
                      name: 'submit_btn',
                      text: { tag: 'plain_text', content: 'Submit' },
                      type: 'primary',
                      form_action_type: 'submit',
                      behaviors: [{ type: 'callback', value: { cmd: 'config.submit' } }],
                    },
                  ],
                },
                {
                  tag: 'column',
                  width: 'auto',
                  elements: [
                    {
                      tag: 'button',
                      name: 'cancel_btn',
                      text: { tag: 'plain_text', content: 'Cancel' },
                      behaviors: [{ type: 'callback', value: { cmd: 'config.cancel' } }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

export function configSavedCard(opts: ConfigFormOpts): object {
  const replyLabel =
    opts.messageReply === 'card'
      ? 'Interactive card'
      : opts.messageReply === 'markdown'
        ? 'Message card'
        : 'Plain text';
  const summarizeList = (raw: string): string => {
    const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
    return items.length === 0 ? '_(unrestricted)_' : `${items.length} item(s)`;
  };
  return {
    schema: '2.0',
    config: { summary: { content: 'Preferences saved' } },
    body: {
      elements: [
        {
          tag: 'markdown',
          content:
            '✅ **Preferences saved**\n\n' +
            `**Message response mode**: ${replyLabel}\n` +
            `**Tool call display**: \`${opts.showToolCalls ? 'show' : 'hide'}\`\n` +
            `**Concurrency limit**: \`${opts.maxConcurrentRuns}\`\n` +
            `**Run idle timeout**: \`${opts.runIdleTimeoutMinutes > 0 ? `${opts.runIdleTimeoutMinutes} minutes` : 'disabled'}\`\n` +
            `**Require @mention in groups**: \`${opts.requireMentionInGroup ? 'yes' : 'no'}\`\n\n` +
            '🔒 **Access control**\n' +
            `**User allowlist**: ${summarizeList(opts.allowedUsers)}\n` +
            `**Group allowlist**: ${summarizeList(opts.allowedChats)}\n` +
            `**Administrators**: ${summarizeList(opts.admins)}\n\n` +
            'Changes apply starting with the next message.',
        },
      ],
    },
  };
}

export function configCancelledCard(): object {
  return {
    schema: '2.0',
    config: { summary: { content: 'Cancelled' } },
    body: {
      elements: [{ tag: 'markdown', content: 'Cancelled. No changes were made.' }],
    },
  };
}
