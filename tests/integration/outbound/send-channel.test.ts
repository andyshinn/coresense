import { Buffer } from 'node:buffer';
import { Protocol } from '@andyshinn/meshcore-ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSender } from '../../../src/main/messaging/sendMessage';
import { stateHolder } from '../../../src/main/state/holder';
import type { Channel } from '../../../src/shared/types';
import { makeTestSession, type TestSession } from '../../support/session-harness';

const channel: Channel = {
  key: 'ch:Outbound',
  name: 'Outbound',
  kind: 'public',
  idx: 5,
  secretHex: '00112233445566778899aabbccddeeff',
};

describe('outbound channel send', () => {
  it('encodes the channel-text frame and writes it to the transport', async () => {
    const { adapter, transport, ackChannelSends } = makeTestSession();
    ackChannelSends();
    // Seed the lib's channel store so sendChannelText resolves the slot index.
    adapter.session.state.setChannels([channel]);

    const result = await adapter.sendChannelText('ch:Outbound', 'hi there');
    expect(result.ok).toBe(true);

    expect(transport.sent).toHaveLength(1);
    const frame = Buffer.from(transport.sent[0]);
    expect(frame[0]).toBe(Protocol.CMD.SEND_CHAN_TXT_MSG);
    expect(frame[1]).toBe(0); // flags
    expect(frame[2]).toBe(5); // channel idx
    // bytes 3..6 are the LE timestamp (non-deterministic); body follows at 7.
    expect(frame.subarray(7).toString('utf8')).toBe('hi there');
  });

  it('fails cleanly when the channel slot is unknown', async () => {
    const { adapter } = makeTestSession();
    adapter.session.state.setChannels([{ ...channel, key: 'ch:NoSlot', idx: undefined }]);
    const result = await adapter.sendChannelText('ch:NoSlot', 'hi');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no slot index/i);
  });
});

// The real send path (createSender, as POST /api/messages and notification
// replies use it) over the real library: since meshcore-ts 0.10.0 a channel
// post the radio refuses or never answers must end up 'failed', not 'sent'.
describe('outbound channel send → message row state', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function senderOver(session: TestSession) {
    const holder = stateHolder();
    let n = 0;
    const send = createSender({
      getSession: () => session.adapter,
      getHolder: () => holder,
      emitMessages: () => {},
      emitMessageState: () => {},
      now: () => Date.now(),
      genId: () => `local-test-${++n}`,
    });
    const stateOf = (id: string) => holder.getMessagesForKey(channel.key).find((m) => m.id === id)?.state;
    return { send, stateOf };
  }

  it('marks the row sent when the radio accepts the post', async () => {
    const session = makeTestSession();
    session.ackChannelSends();
    session.adapter.session.state.setChannels([channel]);
    const { send, stateOf } = senderOver(session);

    const result = await send(channel.key, 'accepted');

    expect(result.ok).toBe(true);
    expect(stateOf('local-test-1')).toBe('sent');
  });

  it('marks the row failed when the radio answers RESP_ERR', async () => {
    const session = makeTestSession();
    session.rejectCommands(Protocol.ERR_CODE.TABLE_FULL, Protocol.CMD.SEND_CHAN_TXT_MSG);
    session.adapter.session.state.setChannels([channel]);
    const { send, stateOf } = senderOver(session);

    const result = await send(channel.key, 'refused');

    expect(result.ok).toBe(false);
    expect(session.sentWithCode(Protocol.CMD.SEND_CHAN_TXT_MSG)).toHaveLength(1);
    expect(stateOf('local-test-1')).toBe('failed');
  });

  it('marks the row failed when the radio never answers', async () => {
    vi.useFakeTimers();
    const session = makeTestSession();
    session.adapter.session.state.setChannels([channel]);
    const { send, stateOf } = senderOver(session);

    const pending = send(channel.key, 'unanswered');
    // Still waiting just short of the library's 5 s answer timeout.
    await vi.advanceTimersByTimeAsync(4_000);
    expect(stateOf('local-test-1')).toBe('sending');
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(stateOf('local-test-1')).toBe('failed');
  });
});
