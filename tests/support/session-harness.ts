import { Buffer } from 'node:buffer';
import { Protocol, Transports } from '@andyshinn/meshcore-ts';
import { setProtocolSession } from '../../src/main/protocol';
import { SessionAdapter } from '../../src/main/protocol/sessionAdapter';
import { transportManager } from '../../src/main/transport/manager';
import { deferTeardown } from './teardown';

export interface TestSession {
  adapter: SessionAdapter;
  transport: Transports.Loopback;
  /** Deliver one inbound companion frame (hex or Buffer) to the session. */
  receive(frame: Buffer | string): void;
  /** Every outbound frame whose code byte is `code` (use Protocol.CMD), in
   *  send order. */
  sentWithCode(code: number): Buffer[];
  /** Answer every later outbound frame whose code byte is in `codes` with
   *  RESP_OK, as a radio accepting it would. */
  ackCommands(...codes: number[]): void;
  /** Answer every later outbound frame whose code byte is in `codes` with
   *  RESP_ERR carrying `errCode`, as a radio refusing it would. */
  rejectCommands(errCode: number, ...codes: number[]): void;
  /** Acknowledge every later channel send. Since meshcore-ts 0.10.0
   *  sendChannelText resolves on the radio's RESP_OK rather than on the write,
   *  so a channel send over a silent loopback times out after 5 s. */
  ackChannelSends(): void;
}

export interface TestSessionOptions {
  /** Mark coresense's transportManager 'connected', so code paths that refuse
   *  without a radio (fetchAdvertPath, the advert sampler) run. The library
   *  transport is left idle, so no handshake fires. */
  connected?: boolean;
  /** Install the adapter as the module-level protocolSession(), which is the
   *  seam the API routes and state modules reach the radio through. */
  installAsProtocolSession?: boolean;
}

/** Construct a SessionAdapter over a LoopbackTransport, started but NOT connected
 *  (so the handshake doesn't fire). Inject frames with `receive()`; assert on the
 *  emit.* bus + holder + transport.sent.
 *
 *  The integration project's global afterEach stops the session (the library
 *  arms watchdog and resync timers on a live one), drops it from the
 *  protocolSession() seam and resets transportManager to 'idle', so tests need
 *  no teardown of their own. Stopping is idempotent: a test may stop it first. */
export function makeTestSession(opts: TestSessionOptions = {}): TestSession {
  const transport = new Transports.Loopback();
  const adapter = new SessionAdapter(transport);
  adapter.start();
  deferTeardown(async () => {
    adapter.stop();
    await handshakeSettled(adapter);
  });
  if (opts.connected) transportManager.setState('connected');
  if (opts.installAsProtocolSession) {
    setProtocolSession(adapter);
    deferTeardown(() => setProtocolSession(null));
  }
  return {
    adapter,
    transport,
    receive(frame) {
      const hex = typeof frame === 'string' ? frame : frame.toString('hex');
      transport.receiveHex(hex);
    },
    sentWithCode(code) {
      return transport.sent.filter((f) => f[0] === code).map((f) => Buffer.from(f));
    },
    ackCommands(...codes) {
      answer(codes, [Protocol.RESP.OK]);
    },
    rejectCommands(errCode, ...codes) {
      answer(codes, [Protocol.RESP.ERR, errCode]);
    },
    ackChannelSends() {
      answer([Protocol.CMD.SEND_CHAN_TXT_MSG], [Protocol.RESP.OK]);
    },
  };

  function answer(codes: number[], reply: number[]): void {
    const send = transport.send.bind(transport);
    transport.send = async (bytes: Uint8Array) => {
      await send(bytes);
      if (codes.includes(bytes[0])) transport.receiveHex(Buffer.from(reply).toString('hex'));
    };
  }
}

/** Wait for a handshake the stopped session was running to wind down.
 *
 *  stop() bumps the library's connection generation, but a handshake in flight
 *  only notices at its next step — after a write gap of real time — and then
 *  logs "handshake abandoned". Left alone, that log can land after the test
 *  file's worker has closed its RPC channel, which vitest reports as an
 *  unhandled EnvironmentTeardownError and fails the run.
 *
 *  meshcore-ts has no public handle on the handshake, so this reads the
 *  session's private sync lock, which the handshake holds until it returns.
 *  A handshake parked on a fake timer that the test has since uninstalled never
 *  returns (and so never logs), hence the bound — kept on the real clock. */
async function handshakeSettled(adapter: SessionAdapter): Promise<void> {
  // Private field: replace with the public idle API once
  // https://github.com/andyshinn/meshcore-ts/issues/158 ships.
  const { syncLock } = adapter.session as unknown as { syncLock: Promise<void> };
  let bound: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    syncLock,
    new Promise<void>((resolve) => (bound = realSetTimeout(resolve, HANDSHAKE_SETTLE_BOUND_MS))),
  ]);
  realClearTimeout(bound);
}

const HANDSHAKE_SETTLE_BOUND_MS = 1_000;

// Captured at import, before any test can install fake timers: the global
// teardown runs before anything restores real ones, so a bound on the test's
// clock would never fire for a test that leaves its fake clock paused.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
