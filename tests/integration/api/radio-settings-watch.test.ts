import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { getApiKey } from '../../../src/main/api/middleware/auth';
import { RADIO_SETTINGS_POLL_MS, RadioSettingsWatch, radioSettingsWatch } from '../../../src/main/device/radioSettingsWatch';
import { commit } from '../../../src/main/state/commit';
import { stateHolder } from '../../../src/main/state/holder';
import { DEFAULT_DEVICE_CAPABILITIES, type WsClientMessage } from '../../../src/shared/types';
import { installSessionStub } from '../../support/api';
import { bootTestServer } from '../../support/server';

/** A session double whose watchRadioSettings counts live subscriptions. */
function watchingSession() {
  let live = 0;
  const watchRadioSettings = vi.fn((_opts?: { intervalMs?: number }) => {
    live += 1;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      live -= 1;
    };
    return stop;
  });
  return { watchRadioSettings, live: () => live };
}

describe('RadioSettingsWatch', () => {
  function harness(gps: boolean | undefined = undefined) {
    const session = watchingSession();
    const caps = { gps };
    const watch = new RadioSettingsWatch({ session: () => session, gpsCapability: () => caps.gps });
    return { watch, session, caps };
  }

  it('holds one subscription however many clients show a GPS control', () => {
    const { watch, session } = harness();

    watch.set('a', true);
    watch.set('b', true);
    watch.set('a', true);

    expect(session.watchRadioSettings).toHaveBeenCalledTimes(1);
    expect(session.watchRadioSettings).toHaveBeenCalledWith({ intervalMs: RADIO_SETTINGS_POLL_MS });
    expect(session.live()).toBe(1);
  });

  it('lets the subscription go only when the last client stops or leaves', () => {
    const { watch, session } = harness();
    watch.set('a', true);
    watch.set('b', true);

    watch.set('a', false);
    const afterOne = session.live();
    watch.release('b');

    expect([afterOne, session.live()]).toEqual([1, 0]);
    expect(watch.isWatching()).toBe(false);
  });

  it('does not poll a radio that reported no GPS module, and starts once it might have one', () => {
    const { watch, session, caps } = harness(false);

    watch.set('a', true);
    const whileFalse = session.live();
    caps.gps = undefined; // disconnected: the next radio is unknown
    watch.sync();

    expect([whileFalse, session.live()]).toEqual([0, 1]);
  });

  it('stops polling when the radio turns out to have no GPS module', () => {
    const { watch, session, caps } = harness();
    watch.set('a', true);

    caps.gps = false;
    watch.sync();

    expect(session.live()).toBe(0);
    expect(watch.holderCount()).toBe(1);
  });

  it('moves the subscription to a new session', () => {
    const first = watchingSession();
    const second = watchingSession();
    let current = first;
    const watch = new RadioSettingsWatch({ session: () => current, gpsCapability: () => undefined });
    watch.set('a', true);

    current = second;
    watch.sync();

    expect([first.live(), second.live()]).toEqual([0, 1]);
  });

  it('clear() drops every client and the subscription', () => {
    const { watch, session } = harness();
    watch.set('a', true);
    watch.set('b', true);

    watch.clear();

    expect([watch.holderCount(), session.live()]).toEqual([0, 0]);
  });

  it('follows deviceCapabilities commits through the app singleton', () => {
    const session = watchingSession();
    installSessionStub({ watchRadioSettings: session.watchRadioSettings });
    radioSettingsWatch().set('a', true);
    const before = session.live();

    commit.deviceCapabilities({ ...DEFAULT_DEVICE_CAPABILITIES, gps: false });
    const noModule = session.live();
    commit.deviceCapabilities({ ...DEFAULT_DEVICE_CAPABILITIES, gps: true });

    expect([before, noModule, session.live()]).toEqual([1, 0, 1]);
  });
});

describe('watchRadioSettings over the WebSocket', () => {
  const sockets: WebSocket[] = [];
  afterEach(() => {
    for (const s of sockets.splice(0)) s.terminate();
  });

  async function connect(port: number): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?key=${getApiKey()}`);
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return ws;
  }
  const send = (ws: WebSocket, msg: WsClientMessage | Record<string, unknown> | string) =>
    ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
  const watching = (on: boolean): WsClientMessage => ({ type: 'watchRadioSettings', payload: { watching: on } });

  function setup() {
    stateHolder().setDeviceCapabilities({ ...DEFAULT_DEVICE_CAPABILITIES });
    const session = watchingSession();
    installSessionStub({ watchRadioSettings: session.watchRadioSettings });
    return session;
  }

  it('polls while a client shows a GPS control and stops when it says it no longer does', async () => {
    const session = setup();
    const server = await bootTestServer();
    const ws = await connect(server.port);

    send(ws, watching(true));
    await vi.waitFor(() => expect(session.live()).toBe(1));
    send(ws, watching(false));

    await vi.waitFor(() => expect(session.live()).toBe(0));
  });

  it('releases a client when its socket closes (window closed)', async () => {
    const session = setup();
    const server = await bootTestServer();
    const a = await connect(server.port);
    const b = await connect(server.port);
    send(a, watching(true));
    send(b, watching(true));
    await vi.waitFor(() => expect(radioSettingsWatch().holderCount()).toBe(2));

    a.close();
    await vi.waitFor(() => expect(radioSettingsWatch().holderCount()).toBe(1));
    const withOneLeft = session.live();
    b.terminate();

    await vi.waitFor(() => expect(radioSettingsWatch().holderCount()).toBe(0));
    expect([withOneLeft, session.live()]).toEqual([1, 0]);
  });

  it('a reconnecting client starts from nothing and re-claims', async () => {
    const session = setup();
    const server = await bootTestServer();
    const first = await connect(server.port);
    send(first, watching(true));
    await vi.waitFor(() => expect(session.live()).toBe(1));

    first.terminate();
    await vi.waitFor(() => expect(session.live()).toBe(0));
    const second = await connect(server.port);
    send(second, watching(true));

    await vi.waitFor(() => expect(session.live()).toBe(1));
    expect(radioSettingsWatch().holderCount()).toBe(1);
  });

  it('ignores malformed and unknown messages without dropping the socket', async () => {
    const session = setup();
    const server = await bootTestServer();
    const ws = await connect(server.port);

    send(ws, 'not json');
    send(ws, { type: 'somethingElse', payload: {} });
    send(ws, { type: 'watchRadioSettings', payload: { watching: 'yes' } });
    send(ws, watching(true));

    await vi.waitFor(() => expect(session.live()).toBe(1));
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("gives every new socket the radio's current GPS capability and config", async () => {
    setup();
    stateHolder().setDeviceCapabilities({ ...DEFAULT_DEVICE_CAPABILITIES, gps: true });
    stateHolder().setGpsConfig({ enabled: true, intervalSec: 600 });
    const server = await bootTestServer();
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?key=${getApiKey()}`);
    sockets.push(ws);
    const received: Array<{ type: string; payload: unknown }> = [];
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));

    await vi.waitFor(() => expect(received.some((m) => m.type === 'gpsConfig')).toBe(true));

    expect(received).toContainEqual({
      type: 'deviceCapabilities',
      payload: { ...DEFAULT_DEVICE_CAPABILITIES, gps: true },
    });
    expect(received).toContainEqual({ type: 'gpsConfig', payload: { enabled: true, intervalSec: 600 } });
  });

  it('lets everything go when the server closes', async () => {
    const session = setup();
    const server = await bootTestServer();
    const ws = await connect(server.port);
    send(ws, watching(true));
    await vi.waitFor(() => expect(session.live()).toBe(1));

    await server.close();

    expect(session.live()).toBe(0);
    expect(radioSettingsWatch().holderCount()).toBe(0);
  });
});
