import { createHash } from 'node:crypto';
import { Features } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { openDb } from '../../../src/main/storage/db';
import { messagesStore } from '../../../src/main/storage/messages';
import type { Message } from '../../../src/shared/types';
import { testRoutes } from '../../support/api';
import { captureBus } from '../../support/bus';
import { channelMsgV3 } from '../../support/companionFrames';
import { makeTestSession } from '../../support/session-harness';

// Deterministic channel id, exactly the shape @andyshinn/meshcore-ts mints:
// chmsg2-<channel.key>-<timestampUnix>-<sha1("<sender>: <body>")[0:12]>. Two
// flood receipts of one packet produce this same id, which is why a deleted
// row can come back.
const CHANNEL_MID = 'chmsg2-ch:General-1700000000-abc123def456';

const channelMsg = (): Message => ({
  id: CHANNEL_MID,
  key: 'ch:General',
  ts: 1_700_000_000_000,
  body: 'anyone near the north ridge repeater',
  state: 'received',
  fromPublicKeyHex: 'name:nate',
});

describe('deleted messages do not come back', () => {
  it('drops a re-heard channel packet whose id was deleted', () => {
    const holder = stateHolder();
    holder.recordLibMessage(channelMsg());
    expect(messagesStore.findById(CHANNEL_MID)).not.toBeNull();

    expect(holder.removeMessages('ch:General', [CHANNEL_MID])).toEqual([CHANNEL_MID]);
    expect(messagesStore.findById(CHANNEL_MID)).toBeNull();

    // Same packet, second flood path — the library re-emits messageUpserted
    // with the identical deterministic id.
    holder.recordLibMessage(channelMsg());
    expect(messagesStore.findById(CHANNEL_MID)).toBeNull();
  });

  it('still records a genuinely new message after a delete', () => {
    const holder = stateHolder();
    holder.recordLibMessage(channelMsg());
    holder.removeMessages('ch:General', [CHANNEL_MID]);
    holder.recordLibMessage({ ...channelMsg(), id: 'radio-xyz-000001', body: 'different' });
    expect(messagesStore.findById('radio-xyz-000001')).not.toBeNull();
  });

  it('removeMessages returns [] for an unknown id', () => {
    expect(stateHolder().removeMessages('ch:General', ['ghost'])).toEqual([]);
  });
});

// meshcore-ts 0.12.0 can suppress ids itself (session.state.removeMessage /
// suppressMessageIds), so a re-delivered deleted message is neither stored by
// the library nor announced on messageUpserted. These drive the real frames.
describe('deleted messages stay deleted inside the library', () => {
  const TS = 1_700_000_000;
  const text = 'nate: anyone near the north ridge repeater';
  const id = Features.channelMessageId('ch:General', TS, text);

  function session() {
    const s = makeTestSession({ installAsProtocolSession: true });
    s.adapter.session.markChannelPresent({ key: 'ch:General', name: 'General', kind: 'public', idx: 0 });
    return s;
  }

  it('seeds suppression from stored tombstones when the session starts', () => {
    openDb().prepare('INSERT INTO deleted_messages (mid, ts) VALUES (?, ?)').run(id, 1);
    const s = session();
    const upserts = captureBus('messages');

    s.receive(channelMsgV3(0, TS, text));

    expect(s.adapter.session.state.isMessageSuppressed(id)).toBe(true);
    expect(s.adapter.session.state.getMessage(id)).toBeUndefined();
    expect(messagesStore.findById(id)).toBeNull();
    expect(upserts.calls).toEqual([]);
  });

  it('deleting through the API drops the row from the library and suppresses its id', async () => {
    const s = session();
    s.receive(channelMsgV3(0, TS, text));
    expect(messagesStore.findById(id)).not.toBeNull();

    const res = await testRoutes().request(`/api/messages/${encodeURIComponent('ch:General')}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    expect(s.adapter.session.state.getMessage(id)).toBeUndefined();

    const upserts = captureBus('messages');
    s.receive(channelMsgV3(0, TS, text));

    expect(s.adapter.session.state.isMessageSuppressed(id)).toBe(true);
    expect(messagesStore.findById(id)).toBeNull();
    expect(upserts.calls).toEqual([]);
  });

  it('a pre-0.12 tombstone also drops the library copy and suppresses the new id', () => {
    // Deleted under the id meshcore-ts <= 0.11 minted: sha1 of the body alone.
    const legacy = `chmsg-ch:General-${TS}-${createHashHex('anyone near the north ridge repeater')}`;
    openDb().prepare('INSERT INTO deleted_messages (mid, ts) VALUES (?, ?)').run(legacy, 1);
    const s = session();

    s.receive(channelMsgV3(0, TS, text));

    expect(messagesStore.findById(id)).toBeNull();
    expect(s.adapter.session.state.getMessage(id)).toBeUndefined();
    expect(s.adapter.session.state.isMessageSuppressed(id)).toBe(true);
  });
});

function createHashHex(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 12);
}
