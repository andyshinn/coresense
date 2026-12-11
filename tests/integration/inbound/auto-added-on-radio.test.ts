import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { discoveredStore } from '../../../src/main/storage/discoveredContacts';
import { contactSyncFrame, newAdvertFrame, pushAdvert } from '../../support/companionFrames';
import { makeTestSession } from '../../support/session-harness';

const ADDED = 'a1'.repeat(32); // the radio auto-added this one
const REFUSED = 'b2'.repeat(32); // the radio refused this one

// PUSH_ADVERT carries only the pubkey; RESP_CONTACT is the stored record the
// library fetches back; PUSH_NEW_ADVERT means the radio REFUSED to store the
// node (see tests/support/companionFrames.ts).

const settleRefresh = () => new Promise((r) => setTimeout(r, 80)); // 50ms debounce + slack

describe('a contact the radio auto-added lands on-radio immediately', () => {
  it('writes on_radio=1 for the PUSH_ADVERT → RESP_CONTACT round trip', async () => {
    const { receive, sentWithCode } = makeTestSession();

    receive(pushAdvert(ADDED));
    await settleRefresh();

    // The library re-fetches the full record, because the push carries only the
    // pubkey. That reply is the moment the contact exists for us.
    const asked = sentWithCode(Protocol.CMD.GET_CONTACT_BY_KEY).some((f) => f.subarray(1, 33).toString('hex') === ADDED);
    expect(asked).toBe(true);

    receive(contactSyncFrame(ADDED, 'Auto Added'));

    // The library's `contacts` snapshot lands one emit before `contactObserved`,
    // so the holder already knows this is on the radio when the row is created.
    // Deriving membership from the (not yet existing) row wrote 0 here, which
    // put the newest auto-added contact in the Contact Manager's Discovered tab
    // while the same contact sat in the main contact list.
    expect(discoveredStore.get(ADDED)?.on_radio).toBe(1);
    expect(
      stateHolder()
        .getContacts()
        .map((c) => c.publicKeyHex),
    ).toContain(ADDED);
  });

  it('does not need a later, unrelated contact frame to correct the row', async () => {
    const { receive } = makeTestSession();

    receive(pushAdvert(ADDED));
    await settleRefresh();
    receive(contactSyncFrame(ADDED, 'First'));
    const beforeSecond = discoveredStore.get(ADDED)?.on_radio;

    // A second, unrelated auto-add used to be what finally flushed the first
    // one's flag through — and left ITS own row wrong in turn.
    const other = 'c3'.repeat(32);
    receive(pushAdvert(other));
    await settleRefresh();
    receive(contactSyncFrame(other, 'Second'));

    expect(beforeSecond).toBe(1);
    expect(discoveredStore.get(other)?.on_radio).toBe(1);
  });
});

describe('a PUSH_ADVERT is a live reception (#45)', () => {
  it('stamps last heard on a contact the radio has just auto-added', async () => {
    const { receive } = makeTestSession();
    const before = Date.now();

    receive(pushAdvert(ADDED));
    await settleRefresh();
    receive(contactSyncFrame(ADDED, 'Auto Added'));

    // 0x80 is the ONLY frame the firmware sends for an auto-added node, so if
    // it does not stamp last_heard_ms the column never moves in auto-add mode.
    expect(discoveredStore.get(ADDED)?.last_heard_ms).toBeGreaterThanOrEqual(before);
  });

  it('advances last heard when a stored contact advertises again, even with an old advert clock', async () => {
    const { receive, sentWithCode } = makeTestSession();
    // The node's own advert clock says a year ago. It is the sender's claim,
    // not a reception time, and must not stand in for one.
    const OLD_ADVERT_UNIX = Math.floor(Date.now() / 1000) - 365 * 24 * 3600;
    receive(contactSyncFrame(ADDED, 'Known', { lastAdvertUnix: OLD_ADVERT_UNIX }));
    // A GET_CONTACTS listing is not a reception.
    const afterSync = discoveredStore.get(ADDED)?.last_heard_ms;
    const lookupsBefore = sentWithCode(Protocol.CMD.GET_CONTACT_BY_KEY).length;
    const before = Date.now();

    receive(pushAdvert(ADDED));
    await settleRefresh();
    // The refresh lookup is what the reply below answers; without it the
    // record would be read as an unrelated frame.
    expect(sentWithCode(Protocol.CMD.GET_CONTACT_BY_KEY).length).toBe(lookupsBefore + 1);
    receive(contactSyncFrame(ADDED, 'Known', { lastAdvertUnix: OLD_ADVERT_UNIX }));

    expect(afterSync).toBe(0);
    expect(discoveredStore.get(ADDED)?.last_heard_ms).toBeGreaterThanOrEqual(before);
    // The library once stamped lastSeenMs on the push and then overwrote it
    // with the sender's clock when the lookup reply landed ~50 ms later.
    const contact = stateHolder()
      .getContacts()
      .find((c) => c.publicKeyHex === ADDED);
    expect(contact?.lastSeenMs).toBeGreaterThanOrEqual(before);
  });
});

describe('a contact the radio refused (PUSH_NEW_ADVERT)', () => {
  it('stays off-radio but still counts as heard', () => {
    const { receive } = makeTestSession();

    receive(newAdvertFrame(REFUSED, 'Refused'));

    const row = discoveredStore.get(REFUSED);
    // 0x8a means the radio would not store the node — it belongs in Discovered,
    // not On Radio.
    expect(row?.on_radio).toBe(0);
    // …but we demodulated a real advert, and the Discovered tab's "heard
    // within" filter and default sort are built on this column.
    expect(row?.last_heard_ms).toBeGreaterThan(0);
    expect(
      stateHolder()
        .getContacts()
        .map((c) => c.publicKeyHex),
    ).not.toContain(REFUSED);
  });
});
