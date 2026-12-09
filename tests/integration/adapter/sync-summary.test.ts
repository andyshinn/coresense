import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it, vi } from 'vitest';
import { flushContactSyncEmits } from '../../../src/main/state/contactSync';
import { isContactWalkInFlight } from '../../../src/main/state/contactWalk';
import { stateHolder } from '../../../src/main/state/holder';
import { captureBus } from '../../support/bus';
import { contactsSync, u32Frame } from '../../support/companionFrames';
import { makeTestSession } from '../../support/session-harness';

// meshcore-ts 0.7.0 reports how many RESP_CONTACT records the radio actually
// delivered. Comparing that against what we persisted is the only end-to-end
// answer to "did we load them all?" — the coalesced broadcasts deliberately no
// longer fire once per contact, so emit counts can't answer it.

const { RESP } = Protocol;

describe('contact sync summary', () => {
  it('reports the radio-delivered count and the count we stored', async () => {
    const { receive } = makeTestSession();
    const N = 25;

    const summaries = captureBus('contactSyncSummary');

    for (const frame of contactsSync(N)) receive(frame);
    await flushContactSyncEmits();

    expect(summaries.values).toHaveLength(1);
    expect(summaries.values[0].delivered).toBe(N);
    expect(summaries.values[0].stored).toBe(N);
    expect(summaries.values[0].complete).toBe(true);
    expect(stateHolder().getContacts()).toHaveLength(N);
  });

  // CONTACTS_START claims 5 and END_OF_CONTACTS follows with no RESP_CONTACT.
  // Through meshcore-ts 0.11 the lib took that END at its word and reported a
  // complete walk of 0. Since 0.12.0 an END short of the declared count is held
  // for 1 s (it may be a stale END from an earlier walk) and, when nothing
  // follows, ends the walk INCOMPLETE: no `contactsSynced`, so coresense must
  // report no summary and must not reconcile on_radio against an empty list.
  it('reports no summary for a walk short of its declared count', async () => {
    vi.useFakeTimers();
    try {
      const { receive } = makeTestSession();
      const summaries = captureBus('contactSyncSummary');

      receive(u32Frame(RESP.CONTACTS_START, 5));
      receive(u32Frame(RESP.END_OF_CONTACTS, 0));
      await vi.advanceTimersByTimeAsync(1_500);
      await flushContactSyncEmits();

      expect(summaries.values).toHaveLength(0);
      // ...but the walk is over, so Refresh must not stay "already syncing"
      // until the 120 s stale timer.
      expect(isContactWalkInFlight()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // A handshake walk that goes quiet mid-list (5 declared, 4 sent, no END) is
  // ended by the library's 10 s watchdog, which settles nothing: the
  // handshake leaves 'syncing' with the counters still at 4/5. That edge must
  // release the guard rather than re-arm it, or Refresh says "already
  // syncing" for 120 s. The snapshots below are the ones handshakeInner and
  // contactsSync emit for that run (meshcore-ts 0.12.0).
  it('frees Refresh when a handshake walk the watchdog ended leaves the counters short', () => {
    const { adapter } = makeTestSession();
    const ev = adapter.session.events;
    const channels = { done: 8, total: 8 };

    ev.emit('syncProgress', { phase: 'syncing', channels: { done: 0, total: 8 }, contacts: { done: 0, total: 0 } });
    ev.emit('syncProgress', { phase: 'syncing', channels, contacts: { done: 0, total: 5 } });
    ev.emit('syncProgress', { phase: 'syncing', channels, contacts: { done: 4, total: 5 } });
    expect(isContactWalkInFlight()).toBe(true);

    ev.emit('syncProgress', { phase: 'done', channels, contacts: { done: 4, total: 5 } });
    expect(isContactWalkInFlight()).toBe(false);
  });
});

