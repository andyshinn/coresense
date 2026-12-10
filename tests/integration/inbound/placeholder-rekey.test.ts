import { describe, expect, it } from 'vitest';
import { messagesStore } from '../../../src/main/storage/messages';
import { captureBus } from '../../support/bus';
import { contactMsgV3, contactSyncFrame, newAdvertFrame } from '../../support/companionFrames';
import { makeTestSession } from '../../support/session-harness';

// A DM from a sender the radio doesn't hold is filed under a placeholder,
// `c:<6-byte-prefix>`. Since meshcore-ts 0.11.0, once the real contact arrives
// the library moves those messages to `c:<fullPubKey>` and re-announces each
// row on messageUpserted. coresense's stored row must follow, and the
// renderer must be told the conversation moved.
const PK = `${'c0ffee'.repeat(10)}c0ff`;
const PREFIX = PK.slice(0, 12);

describe('placeholder-sender DMs follow the real contact', () => {
  it('moves the stored row and announces the re-key', () => {
    const s = makeTestSession();
    s.receive(contactMsgV3(PREFIX, 1_700_000_000, 'hello from a stranger'));
    const [stored] = messagesStore.byKey(`c:${PREFIX}`);
    expect(stored).toBeDefined();
    const rekeyed = captureBus('conversationRekeyed');

    s.receive(contactSyncFrame(PK, 'Stranger'));

    expect(messagesStore.byKey(`c:${PREFIX}`)).toEqual([]);
    const moved = messagesStore.findById(stored.id);
    expect(moved).toMatchObject({ key: `c:${PK}`, fromPublicKeyHex: PK, ts: stored.ts });
    expect(rekeyed.values).toEqual([{ from: `c:${PREFIX}`, to: `c:${PK}`, ids: [stored.id] }]);
  });

  it('announces nothing for an ordinary message', () => {
    const s = makeTestSession();
    const rekeyed = captureBus('conversationRekeyed');
    s.receive(contactSyncFrame(PK, 'Known'));
    s.receive(contactMsgV3(PREFIX, 1_700_000_001, 'hi'));
    s.receive(contactMsgV3(PREFIX, 1_700_000_001, 'hi')); // a retry, merged
    expect(rekeyed.calls).toEqual([]);
  });

  // The library only re-keys rows it holds in memory. A placeholder DM stored
  // by an earlier run of the app has to be moved from the database.
  it('moves rows an earlier run stored under the placeholder', () => {
    const earlier = makeTestSession();
    earlier.receive(contactMsgV3(PREFIX, 1_700_000_000, 'before the restart'));
    const [stored] = messagesStore.byKey(`c:${PREFIX}`);
    expect(stored).toBeDefined();

    makeTestSession().receive(newAdvertFrame(PK, 'Stranger')); // not on the radio
    expect(messagesStore.byKey(`c:${PREFIX}`).map((m) => m.id)).toEqual([stored.id]);

    const fresh = makeTestSession();
    const rekeyed = captureBus('conversationRekeyed');
    const snapshots = captureBus('messages');
    fresh.receive(contactSyncFrame(PK, 'Stranger'));

    expect(messagesStore.byKey(`c:${PREFIX}`)).toEqual([]);
    expect(messagesStore.findById(stored.id)).toMatchObject({ key: `c:${PK}`, fromPublicKeyHex: PK });
    expect(rekeyed.values).toEqual([{ from: `c:${PREFIX}`, to: `c:${PK}`, ids: [stored.id] }]);
    expect(snapshots.calls.some(([key]) => key === `c:${PK}`)).toBe(true);
  });
});
