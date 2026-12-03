import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { LarkChannel } from '@larksuiteoapi/node-sdk';
import {
  forgetManagedCard,
  scheduleManagedCardUpdate,
  sendManagedCard,
  updateManagedCard,
  upsertManagedCard,
} from './managed';

function makeChannel(updateResult: object = { code: 0 }): {
  channel: LarkChannel;
  create: Mock;
  reply: Mock;
  update: Mock;
} {
  const create = vi.fn().mockResolvedValue({ code: 0, data: { card_id: 'card-1' } });
  const reply = vi.fn().mockResolvedValue({ code: 0, data: { message_id: 'message-1' } });
  const update = vi.fn().mockResolvedValue(updateResult);
  const channel = {
    rawClient: {
      cardkit: { v1: { card: { create, update } } },
      im: { v1: { message: { reply, create: vi.fn() } } },
    },
  } as unknown as LarkChannel;
  return { channel, create, reply, update };
}

afterEach(() => {
  forgetManagedCard('message-1');
  vi.useRealTimers();
});

describe('managed CardKit lifecycle', () => {
  it('rejects CardKit business errors instead of treating a stale card as updated', async () => {
    const { channel } = makeChannel({ code: 200810, msg: 'card callback is in progress' });
    await sendManagedCard(channel, 'chat-1', { schema: '2.0' }, 'root-1', true);

    await expect(updateManagedCard(channel, 'message-1', { schema: '2.0' })).rejects.toThrow('200810');
  });

  it('reuses one managed message for sequential approval requests', async () => {
    const { channel, create, reply, update } = makeChannel();

    const messageId = await upsertManagedCard(channel, 'chat-1', undefined, { request: 1 }, 'root-1', true);
    const reusedMessageId = await upsertManagedCard(channel, 'chat-1', messageId, { request: 2 }, 'root-1', true);

    expect(reusedMessageId).toBe(messageId);
    expect(create).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('defers click-result updates until after the card callback returns', async () => {
    vi.useFakeTimers();
    const { channel, update } = makeChannel();
    await sendManagedCard(channel, 'chat-1', { schema: '2.0' }, 'root-1', true);

    scheduleManagedCardUpdate(channel, 'message-1', { status: 'approved' });
    expect(update).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('keeps navigation updates behind the client callback settle window', async () => {
    vi.useFakeTimers();
    const { channel, update } = makeChannel();
    await sendManagedCard(channel, 'chat-1', { schema: '2.0' }, 'root-1', true);

    scheduleManagedCardUpdate(channel, 'message-1', { step: 'models' }, 1_000);
    await vi.advanceTimersByTimeAsync(999);
    expect(update).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(update).toHaveBeenCalledTimes(1);
  });
});
