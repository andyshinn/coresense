import { toHex } from '@andyshinn/meshcore-mock-radio';
import { createMockRadioTest, type MockRadioFixtures } from '@andyshinn/meshcore-mock-radio/vitest';
import { vi } from 'vitest';
import { adminSessions } from '../../src/main/bridge/adminSession';
import { emit } from '../../src/main/events/bus';
import { setProtocolSession } from '../../src/main/protocol';
import { SessionAdapter } from '../../src/main/protocol/sessionAdapter';
import { stateHolder } from '../../src/main/state/holder';
import { transportManager } from '../../src/main/transport/manager';
import { channelKey, contactKey } from '../../src/shared/conversationKey';
import type { Message } from '../../src/shared/types';
import { json, testRoutes } from './api';
import { deferTeardown } from './teardown';

/** The firmware profiles every mock-radio suite runs against. */
export const PROFILES = ['fw-1.19', 'fw-1.18', 'fw-1.17'] as const;
export type Profile = (typeof PROFILES)[number];

/** A clean, strong link — what a suite uses unless the link itself is the
 *  thing under test. */
export const DEFAULT_LINK = { snr: 8, rssi: -80 };

/** A `test` per firmware profile, with the mock's `world` / `radio` /
 *  `transport` fixtures on Vitest fake timers: advancing fake time moves the
 *  app's session, the radio and the simulated mesh together, and a failing
 *  test gets the decoded frame + on-air transcript appended to its error.
 *
 *  Use as `describe.each(PROFILES)('… (%s)', (profile) => { const test = mockRadioTest(profile); … })`. */
const tests = new Map<Profile, ReturnType<typeof createMockRadioTest>>();
export function mockRadioTest(profile: Profile) {
  let t = tests.get(profile);
  if (!t) {
    t = createMockRadioTest({
      clock: 'vitest',
      profile,
      radio: { name: 'Base', channels: ['Public'] },
      // The handshake alone is ~95 frames; keep a failure readable.
      transcript: { limit: 40 },
    });
    tests.set(profile, t);
  }
  return t;
}

type NodeLike = { publicKey: Uint8Array };

/** A contact key as a URL path segment. */
export function pathKey(node: NodeLike): string {
  return encodeURIComponent(keyOf(node));
}

/** `c:<pubkey>` for a mock node. */
export function keyOf(node: NodeLike): `c:${string}` {
  return contactKey(toHex(node.publicKey));
}

export interface MockApp {
  adapter: SessionAdapter;
  /** The /api Hono app, wired to this session through protocolSession(). */
  api: ReturnType<typeof testRoutes>;
  /** Advance fake time (app + mesh). */
  advance(ms: number): Promise<void>;
  /** What the app has stored for a conversation, in display order. */
  messages(key: string): Message[];
  channelMessages(name: string): Message[];
  dms(node: NodeLike): Message[];
  /** POST /api/messages/:key, as the renderer's composer does. */
  send(key: string, body: string): Promise<{ status: number; body: { ok?: boolean; id?: string; error?: string } }>;
  post(path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  put(path: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  get(path: string): Promise<{ status: number; body: unknown }>;
  del(path: string): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Run a request that waits on the radio or the mesh: advance fake time by
   *  `ms` (default 10 s), then return its answer. */
  settle<T>(request: Promise<T>, ms?: number): Promise<T>;
  /** Add a hashtag channel the way the UI does: store it, then push it to a
   *  free slot on the radio. */
  addChannel(name: string): Promise<void>;
}

/** Wire coresense's real main-process stack — SessionAdapter (a real
 *  MeshCoreSession), the state holder, sqlite stores and the /api routes — to
 *  a mock radio's in-process transport, and run the connect handshake.
 *
 *  The in-process transport is created already 'connected', so `start()` runs
 *  the handshake immediately; `transportManager` is flipped by hand because
 *  nothing here is a coresense ITransport announcing itself on the bus. */
export async function connectApp(
  transport: ConstructorParameters<typeof SessionAdapter>[0],
  opts: { settleMs?: number } = {},
): Promise<MockApp> {
  // The state holder is a process-wide singleton that outlives a test (only
  // sqlite and the settings files are per-test), so start from what a fresh
  // install has: nothing. Otherwise contacts and channels from the previous
  // test's mesh are still "known". The admin-session read-model is the same
  // kind of singleton; teardown below empties it, pass or fail.
  const holder = stateHolder();
  holder.setChannels([]);
  holder.setContacts([]);
  holder.setOwner(null);
  // Its coalesced persistence (contacts/channels JSON + the conversations
  // search index) may still hold a timer armed on the PREVIOUS test's fake
  // clock, which no longer exists: until something clears it, every
  // schedule() only marks itself pending and the index is never rebuilt.
  // Flushing clears that timer and writes the empty lists set just above.
  await holder.flushPersistence();

  const adapter = new SessionAdapter(transport);
  setProtocolSession(adapter);
  transportManager.setState('connected', 'mock-radio');
  adapter.start();
  deferTeardown(() => {
    adapter.stop();
    setProtocolSession(null);
    adminSessions.clearAll();
  });
  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  await advance(opts.settleMs ?? 5_000);

  const api = testRoutes();
  const call = async (method: 'POST' | 'PUT' | 'DELETE', path: string, body: unknown) => {
    const res = await api.request(path, json(method, body ?? {}));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const post: MockApp['post'] = (path, body) => call('POST', path, body);
  const messages = (key: string) => stateHolder().getMessagesForKey(key);
  return {
    adapter,
    api,
    advance,
    messages,
    channelMessages: (name) => messages(channelKey(name)),
    dms: (node) => messages(keyOf(node)),
    send: (key, body) => post(`/api/messages/${encodeURIComponent(key)}`, { body }),
    post,
    put: (path, body) => call('PUT', path, body),
    get: async (path) => {
      const res = await api.request(path);
      return { status: res.status, body: await res.json() };
    },
    del: (path) => call('DELETE', path, undefined),
    settle: async (request, ms = 10_000) => {
      await advance(ms);
      return request;
    },
    addChannel: async (name) => {
      const key = channelKey(name);
      const path = `/api/channels/${encodeURIComponent(key)}`;
      const stored = await call('PUT', path, { key, name, kind: 'hashtag' });
      if (stored.status !== 200) throw new Error(`PUT ${path} → ${stored.status} ${JSON.stringify(stored.body)}`);
      const pushed = await post(`${path}/push-to-device`);
      if (pushed.status !== 200) throw new Error(`push-to-device → ${pushed.status} ${JSON.stringify(pushed.body)}`);
    },
  };
}

/** Announce the mock link's state changes on coresense's bus, as coresense's
 *  own transports do: the bus first, with the device id, then the library
 *  (transport/ble.ts emits `transportState` and then calls the library's
 *  state callback). Without it nothing on the bus hears a mock disconnect, so
 *  whatever coresense hangs off that event (server.ts's onTransportState, the
 *  status route's lock hold) never runs. Call before `connectApp`: the session
 *  registers its state callback in `start()`, and this wraps that
 *  registration. Pair it with `bootTestServer()` to have server.ts's
 *  subscriber write transportManager. */
export function announceTransportState(transport: MockRadioFixtures['transport'], deviceId = 'mock-radio'): void {
  const register = transport.onStateChange.bind(transport);
  transport.onStateChange = (cb) =>
    register((state) => {
      emit.transportState(state, deviceId);
      cb(state);
    });
}

/** The fixtures a mock-radio test destructures. */
export type Mesh = Pick<MockRadioFixtures, 'world' | 'radio' | 'transport'>;

type World = MockRadioFixtures['world'];
type Repeater = ReturnType<World['repeater']>;

type Node = Parameters<World['link']>[0];

/** `count` repeaters in a line between `from` and `to`, every hop linked:
 *  from — R1 — R2 — … — to. With `count` 0 the two ends are linked directly.
 *  Returns the repeaters, nearest `from` first. */
export function repeaterChain(
  world: World,
  from: Node,
  to: Node,
  count: number,
  link: Parameters<World['link']>[2],
): Repeater[] {
  const chain: Repeater[] = [];
  let prev = from;
  for (let i = 1; i <= count; i++) {
    const r = world.repeater({ name: `Relay${i}` });
    world.link(prev, r, link);
    chain.push(r);
    prev = r;
  }
  world.link(prev, to, link);
  return chain;
}
