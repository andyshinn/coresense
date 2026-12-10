import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionAdapter } from '../../../src/main/protocol/sessionAdapter';
import {
  isContactAutoRefreshRunning,
  refreshContacts,
  startContactAutoRefresh,
  stopContactAutoRefresh,
} from '../../../src/main/state/contactRefresh';
import { endContactWalk, noteContactWalkStreaming } from '../../../src/main/state/contactWalk';
import { stateHolder } from '../../../src/main/state/holder';
import { transportManager } from '../../../src/main/transport/manager';
import { DEFAULT_AUTO_ADD_CONFIG, DEFAULT_SYNC_PROGRESS, type SyncProgress } from '../../../src/shared/types';
import { installSessionStub } from '../../support/api';

const INTERVAL = 60_000;

type Contacts = Awaited<ReturnType<SessionAdapter['getContacts']>>;

function spySession(opts: { contacts?: () => Promise<Contacts>; phase?: SyncProgress['phase'] } = {}) {
  const getContacts = vi.fn(opts.contacts ?? (() => Promise.resolve([])));
  const getSyncProgress = vi.fn(() => ({ ...DEFAULT_SYNC_PROGRESS, phase: opts.phase ?? 'done' }));
  installSessionStub({ getContacts, getSyncProgress });
  return { getContacts };
}

function setAutoRefresh(on: boolean) {
  stateHolder().setAutoAddConfig({ ...DEFAULT_AUTO_ADD_CONFIG, autoRefreshContacts: on });
}

beforeEach(() => {
  vi.useFakeTimers();
  setAutoRefresh(true);
  transportManager.setState('connected');
});

afterEach(() => {
  stopContactAutoRefresh();
  endContactWalk();
  vi.useRealTimers();
});

// "Auto-refresh contacts" replaces a toggle (`pullToRefresh`) that had no
// implementation at all before #45 item 6 — it wrote a field nothing read. This
// is the behaviour it now buys, and why it is opt-in.
describe('contact auto-refresh', () => {
  // The old key defaulted to true and is persisted as true for everyone who
  // ever opened Settings. Inheriting it would have signed the entire installed
  // base up for a ~15-25s companion-link contact walk every 15 minutes that
  // nobody asked for, so the replacement starts off.
  it('is off by default — a background radio walk has to be opted into', async () => {
    expect(DEFAULT_AUTO_ADD_CONFIG.autoRefreshContacts).toBe(false);

    const { getContacts } = spySession();
    stateHolder().setAutoAddConfig({ ...DEFAULT_AUTO_ADD_CONFIG });
    startContactAutoRefresh(INTERVAL);

    await vi.advanceTimersByTimeAsync(INTERVAL * 5);
    expect(getContacts).not.toHaveBeenCalled();
  });

  it('re-reads the contact store once per interval while connected and enabled', async () => {
    const { getContacts } = spySession();
    startContactAutoRefresh(INTERVAL);

    // Nothing immediately: the connect that armed this just finished the
    // handshake's own full contact sync.
    expect(getContacts).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(getContacts).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(getContacts).toHaveBeenCalledTimes(2);
  });

  it('does nothing while the setting is off', async () => {
    const { getContacts } = spySession();
    setAutoRefresh(false);
    startContactAutoRefresh(INTERVAL);

    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(getContacts).not.toHaveBeenCalled();
  });

  it('picks the setting up live, without a reconnect', async () => {
    const { getContacts } = spySession();
    setAutoRefresh(false);
    startContactAutoRefresh(INTERVAL);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(getContacts).not.toHaveBeenCalled();

    setAutoRefresh(true);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(getContacts).toHaveBeenCalledTimes(1);
  });

  it('does not walk the radio while it is disconnected', async () => {
    const { getContacts } = spySession();
    startContactAutoRefresh(INTERVAL);
    transportManager.setState('idle');

    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(getContacts).not.toHaveBeenCalled();
  });

  it('stands down while the handshake is syncing the same stream', async () => {
    const { getContacts } = spySession({ phase: 'syncing' });
    startContactAutoRefresh(INTERVAL);

    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(getContacts).not.toHaveBeenCalled();
  });

  // withSyncLock queues rather than rejects, so a radio slower than the interval
  // would otherwise accumulate back-to-back walks and stop delivering messages.
  it('never stacks a second walk on top of one still in flight', async () => {
    let finish!: (v: Contacts) => void;
    let calls = 0;
    const { getContacts } = spySession({
      contacts: () => {
        calls += 1;
        // Only the FIRST walk hangs. Later ones settle, so the module's
        // in-flight flag can't stay latched past this test.
        return calls === 1 ? new Promise<Contacts>((r) => (finish = r)) : Promise.resolve([]);
      },
    });
    startContactAutoRefresh(INTERVAL);

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(getContacts).toHaveBeenCalledTimes(1);

    // Three more ticks pass while the first walk is still outstanding.
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(getContacts).toHaveBeenCalledTimes(1);

    finish([]);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(getContacts).toHaveBeenCalledTimes(2);
  });

  // A non-Error rejection used to surface as `message: undefined` in the
  // renderer's toast; errorMessage() gives it a readable string.
  it('reports a readable message when the walk rejects with a non-Error', async () => {
    spySession({ contacts: () => Promise.reject('link reset') });
    expect(await refreshContacts()).toEqual({ status: 'failed', message: 'link reset' });
  });

  it('keeps ticking after a failed walk rather than wedging', async () => {
    const { getContacts } = spySession({ contacts: () => Promise.reject(new Error('transport gone')) });
    startContactAutoRefresh(INTERVAL);

    await vi.advanceTimersByTimeAsync(INTERVAL);
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(getContacts).toHaveBeenCalledTimes(2);
  });

  // The tick and the manual button are two callers of one entry point, so the
  // in-flight flag has to be shared. It used to be private to this module, with
  // the route keeping none at all.
  it('stands down while a manual refresh is already walking', async () => {
    let finish!: (v: Contacts) => void;
    const { getContacts } = spySession({ contacts: () => new Promise<Contacts>((r) => (finish = r)) });

    const manual = refreshContacts();
    await vi.waitFor(() => expect(getContacts).toHaveBeenCalledTimes(1));
    startContactAutoRefresh(INTERVAL);

    await vi.advanceTimersByTimeAsync(INTERVAL * 2);
    expect(getContacts).toHaveBeenCalledTimes(1);

    finish([]);
    await manual;
  });

  // meshcore-ts 0.12.0: getContacts() resolving means the walk is over, so a
  // manual refresh after an automatic one is allowed straight away.
  it('lets a manual refresh run once the automatic walk has resolved', async () => {
    const { getContacts } = spySession({
      contacts: () => {
        noteContactWalkStreaming();
        return Promise.resolve([]);
      },
    });
    startContactAutoRefresh(INTERVAL);

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(getContacts).toHaveBeenCalledTimes(1);

    expect(await refreshContacts()).toEqual({ status: 'ok', count: 0 });
    expect(getContacts).toHaveBeenCalledTimes(2);
  });

  it('is idempotent to start and safe to stop twice', async () => {
    const { getContacts } = spySession();
    startContactAutoRefresh(INTERVAL);
    startContactAutoRefresh(INTERVAL);
    expect(isContactAutoRefreshRunning()).toBe(true);

    await vi.advanceTimersByTimeAsync(INTERVAL);
    // Two start calls must not mean two timers.
    expect(getContacts).toHaveBeenCalledTimes(1);

    stopContactAutoRefresh();
    stopContactAutoRefresh();
    expect(isContactAutoRefreshRunning()).toBe(false);

    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(getContacts).toHaveBeenCalledTimes(1);
  });
});
