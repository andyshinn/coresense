import { describe, expect, it, vi } from 'vitest';
import { createSender } from '../../../src/main/messaging/sendMessage';
import { type ActionDeps, createNotificationActions } from '../../../src/main/notifications/actions';
import { DM_TEXT_BUDGET } from '../../../src/shared/messageBudget';
import type { Message, Owner } from '../../../src/shared/types';

/** Let the fire-and-forget DM send's promise chain run to the end. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(
  over: {
    channelOk?: boolean;
    channelHash?: number;
    timestampUnix?: number;
    dmResult?: { ok: boolean; error?: string };
    ownerName?: string | null;
  } = {},
) {
  const inserted: Message[] = [];
  const states: Array<{ id: string; state: string }> = [];
  const registered: unknown[] = [];
  const session = {
    sendChannelText: vi.fn(async () => ({
      ok: over.channelOk ?? true,
      channelHash: over.channelHash,
      timestampUnix: over.timestampUnix,
    })),
    sendDmTextWithRetry: vi.fn(async () => over.dmResult ?? { ok: true }),
    registerChannelSend: vi.fn((p: unknown) => registered.push(p)),
  };
  const holder = {
    insertMessage: (m: Message) => inserted.push(m),
    setMessageState: (id: string, state: string) => states.push({ id, state }),
    getMessagesForKey: () => inserted,
    getOwner: (): Owner | null =>
      over.ownerName == null ? null : { name: over.ownerName, publicKeyHex: 'ab'.repeat(32), publicKeyShort: 'abab' },
  };
  const emitMessageState = vi.fn();
  const logError = vi.fn();
  const send = createSender({
    getSession: () => session,
    getHolder: () => holder,
    emitMessages: vi.fn(),
    emitMessageState,
    now: () => 1000,
    genId: () => 'local-test',
    logError,
  });
  return { send, session, inserted, states, registered, emitMessageState, logError };
}

describe('createSender', () => {
  it('channel: inserts optimistically, sends, marks sent, registers the send', async () => {
    const h = harness({ channelOk: true, channelHash: 42, timestampUnix: 1_700_000_000 });
    const res = await h.send('ch:General', 'hi');
    expect(res).toEqual({ ok: true, id: 'local-test' });
    expect(h.inserted[0]).toMatchObject({ id: 'local-test', key: 'ch:General', body: 'hi', state: 'sending' });
    expect(h.session.sendChannelText).toHaveBeenCalledWith('ch:General', 'hi');
    expect(h.states).toContainEqual({ id: 'local-test', state: 'sent' });
    // timestampUnix is threaded straight through from sendChannelText so the
    // library's relay matcher can attribute a heard relay to this exact send.
    expect(h.registered).toEqual([{ messageId: 'local-test', channelHash: 42, timestampUnix: 1_700_000_000 }]);
  });

  it('channel failure marks failed and returns the error', async () => {
    const h = harness({ channelOk: false });
    const res = await h.send('ch:General', 'hi');
    expect(res.ok).toBe(false);
    expect(h.states).toContainEqual({ id: 'local-test', state: 'failed' });
  });

  it('DM: inserts optimistically and dispatches the retry send', async () => {
    const h = harness();
    const res = await h.send('c:abcd', 'yo');
    expect(res).toEqual({ ok: true, id: 'local-test' });
    expect(h.session.sendDmTextWithRetry).toHaveBeenCalledWith('c:abcd', 'yo', 'local-test');
  });

  it('DM: logs and marks failed when the background retry send rejects', async () => {
    const logError = vi.fn();
    const states: Array<{ id: string; state: string }> = [];
    const session = {
      sendChannelText: vi.fn(async () => ({ ok: true })),
      sendDmTextWithRetry: vi.fn(async () => {
        throw new Error('boom');
      }),
      registerChannelSend: vi.fn(),
    };
    const holder = {
      insertMessage: () => {},
      setMessageState: (id: string, state: string) => states.push({ id, state }),
      getMessagesForKey: () => [],
      getOwner: () => null,
    };
    const send = createSender({
      getSession: () => session,
      getHolder: () => holder,
      emitMessages: vi.fn(),
      emitMessageState: vi.fn(),
      now: () => 1000,
      genId: () => 'local-test',
      logError,
    });
    await send('c:abcd', 'yo');
    // The .catch runs a few microtasks after the fire-and-forget DM send settles.
    await settle();
    expect(states).toContainEqual({ id: 'local-test', state: 'failed' });
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('local-test'));
  });

  it('DM: logs and marks failed when the retry send resolves {ok:false}', async () => {
    // The lib resolves (rather than rejects) for an unknown contact or one
    // without a full 32B key, and emits no messageState of its own — so the
    // row would sit in 'sending' forever unless the sender fails it.
    const h = harness({ dmResult: { ok: false, error: 'unknown contact c:abcd' } });
    await h.send('c:abcd', 'yo');
    await settle();
    expect(h.states).toEqual([{ id: 'local-test', state: 'failed' }]);
    expect(h.emitMessageState).toHaveBeenCalledWith('local-test', 'failed');
    expect(h.logError).toHaveBeenCalledWith(expect.stringContaining('unknown contact c:abcd'));
  });

  it('DM: leaves the row alone when the retry send resolves ok', async () => {
    const h = harness();
    await h.send('c:abcd', 'yo');
    await settle();
    expect(h.states).toEqual([]);
  });

  describe('per-packet byte budget (#70)', () => {
    // Node name "Node" → "Node: " is 6 bytes of the channel's 160, leaving 154
    // (the figure meshcore-ts 0.10.0 reports for the same name).
    it('channel: sends text of exactly the budget', async () => {
      const h = harness({ ownerName: 'Node', channelOk: true });
      const res = await h.send('ch:General', 'x'.repeat(154));
      expect(res.ok).toBe(true);
      expect(h.session.sendChannelText).toHaveBeenCalledTimes(1);
    });

    it('channel: refuses one byte over, before recording or writing anything', async () => {
      const h = harness({ ownerName: 'Node' });
      const res = await h.send('ch:General', 'x'.repeat(155));
      expect(res).toEqual({
        ok: false,
        refused: 'too_long',
        error: 'message is 155 bytes; a channel post fits at most 154 bytes in one packet',
      });
      expect(h.session.sendChannelText).not.toHaveBeenCalled();
      expect(h.inserted).toEqual([]);
      expect(h.states).toEqual([]);
      expect(h.emitMessageState).not.toHaveBeenCalled();
    });

    it('channel: measures UTF-8 bytes, not characters', async () => {
      // 52 CJK chars = 156 bytes: under the old 132-char cap, over 154 bytes.
      const h = harness({ ownerName: 'Node' });
      const res = await h.send('ch:General', '漢'.repeat(52));
      expect(res.ok).toBe(false);
      expect(h.session.sendChannelText).not.toHaveBeenCalled();
    });

    it('channel: a longer node name shrinks the budget', async () => {
      const h = harness({ ownerName: 'A much longer node name' }); // 23 + 2 bytes of prefix
      expect((await h.send('ch:General', 'x'.repeat(135))).ok).toBe(true);
      expect((await h.send('ch:General', 'x'.repeat(136))).ok).toBe(false);
    });

    it('DM: refuses text over the DM budget without dispatching the retry send', async () => {
      const h = harness({ ownerName: 'Node' });
      const res = await h.send('c:abcd', 'x'.repeat(DM_TEXT_BUDGET + 1));
      expect(res).toMatchObject({ ok: false, refused: 'too_long' });
      expect(h.session.sendDmTextWithRetry).not.toHaveBeenCalled();
      expect(h.inserted).toEqual([]);
    });

    it('DM: sends text of exactly the DM budget', async () => {
      const h = harness({ ownerName: 'Node' });
      const res = await h.send('c:abcd', 'x'.repeat(DM_TEXT_BUDGET));
      expect(res.ok).toBe(true);
      expect(h.session.sendDmTextWithRetry).toHaveBeenCalledTimes(1);
    });

    it('DM: refuses a control character a v1.19 recipient would drop, before recording anything', async () => {
      const h = harness({ ownerName: 'Node' });
      const res = await h.send('c:abcd', 'colour \u001b[31mred');
      expect(res).toMatchObject({ ok: false, refused: 'control_char', error: expect.stringContaining('U+001B') });
      expect(h.session.sendDmTextWithRetry).not.toHaveBeenCalled();
      expect(h.inserted).toEqual([]);
    });

    it('DM: tab, LF and CR are allowed', async () => {
      const h = harness({ ownerName: 'Node' });
      expect((await h.send('c:abcd', 'a\tb\nc\rd')).ok).toBe(true);
    });

    it('channel: control characters are not refused (firmware does not check channel text)', async () => {
      const h = harness({ ownerName: 'Node' });
      expect((await h.send('ch:General', 'bell \u0007')).ok).toBe(true);
      expect(h.session.sendChannelText).toHaveBeenCalledTimes(1);
    });

    it('a notification inline reply goes through the same refusal', async () => {
      const h = harness({ ownerName: 'Node' });
      const actions = createNotificationActions({ sendMessage: h.send } as unknown as ActionDeps);
      await expect(actions.reply('ch:General', '🙂'.repeat(40))).rejects.toThrow(
        'message is 160 bytes; a channel post fits at most 154 bytes in one packet',
      );
      expect(h.session.sendChannelText).not.toHaveBeenCalled();
      expect(h.inserted).toEqual([]);
    });
  });
});
