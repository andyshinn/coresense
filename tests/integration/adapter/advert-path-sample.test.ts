import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it, vi } from 'vitest';
import { fetchAdvertPath } from '../../../src/main/state/advertPath';
import { discoveredStore } from '../../../src/main/storage/discoveredContacts';
import { transportManager } from '../../../src/main/transport/manager';
import { advertPathReply, contactSyncFrame, newAdvertFrame, OUT_PATH_UNKNOWN } from '../../support/companionFrames';
import { makeTestSession, type TestSession } from '../../support/session-harness';

// #45 item 7, the half that makes the column fill in on its own.
//
// The firmware's advert-path table is a 16-entry RAM ring, so asking about a
// contact the user happens to click on is usually a miss. The one moment an
// entry is guaranteed to exist is immediately after we hear that node's advert
// — so that is when we sample it. These tests drive real companion frames
// through the session to prove the command goes out (and, just as importantly,
// when it does not).

const PK = 'e7'.repeat(32);
const STRANGER = 'f8'.repeat(32);

// OUT_PATH_UNKNOWN: "this entry has no path", not a hop count. No path bytes
// follow it, so the frame is a valid six-byte reply.
const PATH_LEN_FLOOD = OUT_PATH_UNKNOWN;

const advertPathCommands = (s: TestSession) => s.sentWithCode(Protocol.CMD.GET_ADVERT_PATH);

function connected(): TestSession {
  // fetchAdvertPath refuses without a radio, and the sampler calls it through
  // the module-level session seam.
  return makeTestSession({ connected: true, installAsProtocolSession: true });
}

describe('advert-triggered advert-path sampling', () => {
  it('asks the radio for the advert path of a node whose advert just landed', async () => {
    const s = connected();
    s.receive(contactSyncFrame(PK, 'Erin'));

    s.receive(newAdvertFrame(PK, 'Erin'));

    await vi.waitFor(() => expect(advertPathCommands(s)).toHaveLength(1));
    // CMD_GET_ADVERT_PATH: [0x2a][reserved][32B pubkey].
    const cmd = advertPathCommands(s)[0];
    expect(cmd).toHaveLength(34);
    expect(cmd.subarray(2).toString('hex')).toBe(PK);
  });

  it('persists the reply as inbound hops, leaving the outbound route alone', async () => {
    const s = connected();
    s.receive(contactSyncFrame(PK, 'Erin'));
    s.receive(newAdvertFrame(PK, 'Erin'));
    await vi.waitFor(() => expect(advertPathCommands(s)).toHaveLength(1));

    s.receive(advertPathReply(1_760_000_000, 0x02, 'aabb'));

    await vi.waitFor(() => expect(discoveredStore.get(PK)?.observed_hops).toBe(2));
    expect(discoveredStore.get(PK)?.observed_path_hex).toBe('aabb');
    expect(discoveredStore.get(PK)?.observed_at_unix).toBe(1_760_000_000);
    // out_path_len is the LEARNED OUTBOUND route and is not ours to touch.
    expect(discoveredStore.get(PK)?.out_path_len).toBe(0xff);
  });

  // The two frames below are the pair this whole branch turns on. path_len 0x00
  // and path_len 0xFF both carry zero path bytes and both reach us as hops 0
  // with an empty path; only meshcore-ts 0.8.1's `flood` flag separates them.
  // One is the best answer the radio can give and the other is no answer at all,
  // so they are pinned side by side — a fix that keys on the empty path instead
  // of the flag passes one and fails the other.

  it('records a direct reception as 0 hops rather than as unmeasured', async () => {
    const s = connected();
    s.receive(contactSyncFrame(PK, 'Erin'));
    s.receive(newAdvertFrame(PK, 'Erin'));
    await vi.waitFor(() => expect(advertPathCommands(s)).toHaveLength(1));

    s.receive(advertPathReply(1_760_000_000, 0x00));

    await vi.waitFor(() => expect(discoveredStore.get(PK)?.observed_hops).toBe(0));
    // A real measurement, so the reception time lands with it. An empty path
    // here means "arrived with no relays", which is exactly why the sentinel
    // below must never be allowed to write one.
    expect(discoveredStore.get(PK)?.observed_path_hex).toBe('');
    expect(discoveredStore.get(PK)?.observed_at_unix).toBe(1_760_000_000);
  });

  // The sentinel means the ring HOLDS this node but cached no path for it.
  // Through 0.7.2 it failed the decoder's length guard and arrived as null, like
  // a miss; 0.8.0 decoded it as a bare `hops: 0`, and this module dutifully filed
  // "heard direct, 0 hops" against nodes it knows no path to — a lie that then
  // won the Hops column and outlived the query in sqlite.
  it('does not record the no-path sentinel as a measurement', async () => {
    const s = connected();
    s.receive(contactSyncFrame(PK, 'Erin'));
    s.receive(newAdvertFrame(PK, 'Erin'));
    await vi.waitFor(() => expect(advertPathCommands(s)).toHaveLength(1));

    s.receive(advertPathReply(1_760_000_000, PATH_LEN_FLOOD));
    await new Promise((r) => setTimeout(r, 10));

    const row = discoveredStore.get(PK);
    expect(row?.observed_hops).toBe(-1); // the unmeasured default, untouched
    expect(row?.observed_path_hex).toBe('');
    expect(row?.observed_at_unix).toBe(0);
  });

  // A GET_CONTACTS walk is the radio listing what it stores, not a reception.
  // Sampling there would be one command per contact for an answer that is a miss
  // for all but the 16 most recently heard.
  it('does not sample on a contact-store resync', async () => {
    const s = connected();

    s.receive(contactSyncFrame(PK, 'Erin'));
    await new Promise((r) => setTimeout(r, 10));

    expect(advertPathCommands(s)).toHaveLength(0);
  });

  // The library resolves a contact key through the radio's contact map and
  // throws when it misses, so the pre-check is what keeps a brand-new advert
  // from a node we did not auto-add free.
  it('does not sample a node the radio does not store', async () => {
    const s = connected();

    s.receive(newAdvertFrame(STRANGER, 'Stranger'));
    await new Promise((r) => setTimeout(r, 10));

    expect(advertPathCommands(s)).toHaveLength(0);
    expect(discoveredStore.get(STRANGER)?.observed_hops).toBe(-1);
  });

  it('does not sample while the radio is detached', async () => {
    const s = makeTestSession({ installAsProtocolSession: true });
    transportManager.setState('idle');
    s.receive(contactSyncFrame(PK, 'Erin'));

    s.receive(newAdvertFrame(PK, 'Erin'));
    await new Promise((r) => setTimeout(r, 10));

    expect(advertPathCommands(s)).toHaveLength(0);
  });

  // A radio that never answers must not leave the sampler retrying: the cooldown
  // is armed before the round trip, not after it.
  it('does not re-ask on a second advert inside the cooldown', async () => {
    const s = connected();
    s.receive(contactSyncFrame(PK, 'Erin'));
    s.receive(newAdvertFrame(PK, 'Erin'));
    await vi.waitFor(() => expect(advertPathCommands(s)).toHaveLength(1));
    s.receive(advertPathReply(1_760_000_000, 0x01, 'aa'));
    await vi.waitFor(() => expect(discoveredStore.get(PK)?.observed_hops).toBe(1));

    s.receive(newAdvertFrame(PK, 'Erin'));
    await new Promise((r) => setTimeout(r, 10));

    expect(advertPathCommands(s)).toHaveLength(1);
  });

  // The rail asks when a contact is opened, and for most contacts the ring has
  // no entry: a confirmed miss. That miss must not hold off the advert sampler
  // for the cooldown. The advert that arrives next is exactly the moment the
  // ring is guaranteed to hold the node, and it is the only automatic trigger.
  // Skipping it leaves Hops empty until another advert after the cooldown.
  it('re-asks on an advert that lands inside the cooldown after a confirmed miss', async () => {
    const s = connected();
    s.receive(contactSyncFrame(PK, 'Erin'));
    s.rejectCommands(Protocol.ERR_CODE.NOT_FOUND, Protocol.CMD.GET_ADVERT_PATH);
    const miss = await fetchAdvertPath(PK);
    expect(miss).toEqual({ status: 'notCached', fromCache: false });

    s.receive(newAdvertFrame(PK, 'Erin'));

    await vi.waitFor(() => expect(advertPathCommands(s)).toHaveLength(2));
  });

  // The bypass is spent by the advert that uses it. A radio that misses even
  // right after an advert must not get one command per advert after that.
  it('does not re-ask on every advert when the radio misses even after one', async () => {
    const s = connected();
    s.receive(contactSyncFrame(PK, 'Erin'));
    s.rejectCommands(Protocol.ERR_CODE.NOT_FOUND, Protocol.CMD.GET_ADVERT_PATH);
    await fetchAdvertPath(PK);
    s.receive(newAdvertFrame(PK, 'Erin'));
    await vi.waitFor(() => expect(advertPathCommands(s)).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 10));

    s.receive(newAdvertFrame(PK, 'Erin'));
    await new Promise((r) => setTimeout(r, 10));

    expect(advertPathCommands(s)).toHaveLength(2);
  });

  // A round trip the radio never answered is the case the cooldown exists for.
  // It must still hold off the sampler AFTER the request has settled as failed,
  // or a dead link gets a command per advert.
  it('still waits out the cooldown after an ask that failed', async () => {
    const s = connected();
    s.receive(contactSyncFrame(PK, 'Erin'));
    const ask = vi.spyOn(s.adapter, 'getAdvertPath').mockRejectedValueOnce(new Error('timed out')).mockResolvedValue(null);
    const failed = await fetchAdvertPath(PK);
    expect(failed).toEqual({ status: 'failed', message: 'timed out' });

    s.receive(newAdvertFrame(PK, 'Erin'));
    await new Promise((r) => setTimeout(r, 10));

    expect(ask).toHaveBeenCalledTimes(1);
  });
});
