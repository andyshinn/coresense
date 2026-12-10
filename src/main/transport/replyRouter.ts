// Who a radio reply belongs to, on the one link coresense's session and the
// bridge's clients share.
//
// The companion protocol has no correlation id: a reply is matched to its
// command purely by order. Firmware handles one command frame at a time and
// answers it at once (companion_radio/MyMesh.cpp handleCmdFrame), so replies
// come back in the order the commands were written. Every reply frame (codes
// below 0x80) used to reach coresense's session AND every bridge client, and
// each of them took the first reply that fitted a command of its own — so a
// bridge client's RESP_SENT could resolve coresense's pending DM send, and
// coresense then showed a DM the contact never got as acknowledged.
//
// So every command written to the radio is noted here with its owner — 'app'
// for coresense's session, a BridgeClient id for a bridge client — and each
// reply is handed to the owner of the command it answers, by write order:
//
// - one reply frame per command, which is what firmware does, except:
// - CMD_GET_CONTACTS streams RESP_CONTACTS_START, one RESP_CONTACT per contact
//   and RESP_END_OF_CONTACTS. Firmware writes the contacts from its main loop,
//   between other commands' replies, so the stream is matched by code rather
//   than position. CMD_APP_START stops a running stream without its END.
// - CMD_REBOOT / CMD_FACTORY_RESET get no reply (the radio goes away).
// - The self-telemetry request (CMD_SEND_TELEMETRY_REQ with no pubkey) is
//   answered with PUSH_TELEMETRY_RESPONSE, the only push that is a reply.
//
// Pushes (0x80 and up) are everyone's. A reply with no command waiting is
// everyone's too, as before (fail open). An unanswered command (a frame the
// link lost) would shift every later reply onto the wrong owner, so a command
// gives up its place after REPLY_TTL_MS.
//
// Two consumers read one verdict per frame: the bridge hub (on the packet bus,
// which every transport publishes a frame on BEFORE handing it to the session)
// and coresense's session, through the transport `appLink` wraps. `route()`
// is idempotent per bus packet, and a reply it gives to a bridge client is
// marked withheld, so the session drops it when it arrives a moment later.
// The message-bearing replies to CMD_GET_NEXT_MSG are not withheld: whoever
// popped a message off the radio's queue, coresense shows it.

import { Buffer } from 'node:buffer';
import { type Ports, Protocol } from '@andyshinn/meshcore-ts';
import type { RawPacket } from '../../shared/types';

const { CMD, RESP, PUSH } = Protocol;

/** The owner of coresense's own session's commands. */
export const APP_OWNER = 'app';

/** How long a written command waits for its reply before giving up its place
 *  in the order. Firmware answers within milliseconds; the library's own
 *  request timeouts are 5 s. A contacts stream restarts the clock on every
 *  frame it gets. */
export const REPLY_TTL_MS = 10_000;

/** Replies that carry a message popped off the radio's queue. coresense
 *  records every message whoever popped it, so these are never withheld. */
const MESSAGE_REPLIES: ReadonlySet<number> = new Set([
  RESP.CONTACT_MSG_RECV,
  RESP.CHANNEL_MSG_RECV,
  RESP.CONTACT_MSG_RECV_V3,
  RESP.CHANNEL_MSG_RECV_V3,
  RESP.CHANNEL_DATA_RECV,
]);

type ReplyShape = 'single' | 'contacts' | 'selfTelemetry';

interface Expectation {
  owner: string;
  cmd: number;
  shape: ReplyShape;
  /** A contacts stream whose RESP_CONTACTS_START has arrived. */
  started: boolean;
  expiresAt: number;
  onReply?: (frame: Buffer) => void;
}

/** A noted command, for `forget` when its write fails. */
export type NotedCommand = object;

function isAscii(frame: Uint8Array, at: number, text: string): boolean {
  if (frame.length < at + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (frame[at + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** What firmware answers `frame` with, or null when it answers nothing. */
function shapeOf(frame: Uint8Array): ReplyShape | null {
  const cmd = frame[0];
  if (cmd === CMD.REBOOT && isAscii(frame, 1, 'reboot')) return null;
  if (cmd === CMD.FACTORY_RESET && isAscii(frame, 1, 'reset')) return null;
  if (cmd === CMD.GET_CONTACTS) return 'contacts';
  if (cmd === CMD.SEND_TELEMETRY_REQ && frame.length === 4) return 'selfTelemetry';
  return 'single';
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

export class ReplyRouter {
  private expectations: Expectation[] = [];
  private lastPacket: RawPacket | null = null;
  private lastOwner: string | null = null;
  private withheld: Buffer | null = null;
  /** The radio's own pubkey prefix (from RESP_SELF_INFO), to tell its own
   *  telemetry push from a remote node's. */
  private selfPrefix: Buffer | null = null;
  private waiters = new Set<() => void>();

  // Looked up per call (not bound once), so a faked clock applies.
  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Note a command about to be written for `owner`. Call it in the same turn
   *  as the write, so the noted order is the order the radio receives. */
  noteCommand(owner: string, frame: Uint8Array, onReply?: (frame: Buffer) => void): NotedCommand | null {
    this.prune();
    const shape = shapeOf(frame);
    if (frame.length === 0 || shape === null) return null;
    const entry: Expectation = {
      owner,
      cmd: frame[0],
      shape,
      started: false,
      expiresAt: this.now() + REPLY_TTL_MS,
      onReply,
    };
    this.expectations.push(entry);
    return entry;
  }

  /** Drop a noted command whose write failed: no reply is coming for it. */
  forget(noted: NotedCommand | null): void {
    if (!noted) return;
    this.remove(noted as Expectation);
  }

  /** The owner of the reply `packet` carries, or null when it is everyone's (a
   *  push, or a reply no command was waiting for). Idempotent per packet. */
  route(packet: RawPacket): string | null {
    if (packet === this.lastPacket) return this.lastOwner;
    const frame = Buffer.from(packet.bytes);
    const owner = this.classify(frame);
    this.lastPacket = packet;
    this.lastOwner = owner;
    this.withheld =
      owner !== null && owner !== APP_OWNER && !MESSAGE_REPLIES.has(frame[0] ?? -1) ? Buffer.from(frame) : null;
    return owner;
  }

  /** True (once) when `frame` is the reply route() just gave a bridge client:
   *  coresense's session must not take it as an answer to its own command. */
  takeWithheld(frame: Uint8Array): boolean {
    const withheld = this.withheld;
    this.withheld = null;
    return withheld !== null && sameBytes(withheld, frame);
  }

  /** Whether some owner other than `owner` still waits for a reply. */
  othersWaiting(owner: string): boolean {
    this.prune();
    return this.expectations.some((e) => e.owner !== owner);
  }

  /** Resolve once no owner other than `owner` waits for a reply, or after
   *  `maxWaitMs`. The bridge waits on it before writing a client's command, so
   *  a client's reply never lands between coresense's. */
  async whenOthersDone(owner: string, maxWaitMs: number): Promise<void> {
    const deadline = this.now() + maxWaitMs;
    while (this.othersWaiting(owner) && this.now() < deadline) {
      const nextExpiry = Math.min(...this.expectations.filter((e) => e.owner !== owner).map((e) => e.expiresAt));
      const waitMs = Math.max(1, Math.min(nextExpiry, deadline) - this.now());
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, waitMs);
        const waiters = this.waiters;
        function done() {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        }
        waiters.add(done);
      });
    }
  }

  /** Forget every noted command: the link went down or came back, and
   *  nothing written before it will be answered. */
  reset(): void {
    this.expectations = [];
    this.lastPacket = null;
    this.lastOwner = null;
    this.withheld = null;
    this.wake();
  }

  /** `transport` as coresense's session should see it: its writes are noted
   *  as the app's, and replies routed to a bridge client never reach it. */
  appLink(transport: Ports.Transport): Ports.Transport {
    const link: Ports.Transport = {
      send: (bytes) => {
        const noted = this.noteCommand(APP_OWNER, bytes);
        let sending: Promise<void>;
        try {
          sending = transport.send(bytes);
        } catch (err) {
          this.forget(noted);
          throw err;
        }
        return sending.catch((err: unknown) => {
          this.forget(noted);
          throw err;
        });
      },
      onData: (cb) =>
        transport.onData((chunk) => {
          if (this.takeWithheld(chunk)) return;
          cb(chunk);
        }),
      onStateChange: (cb) =>
        transport.onStateChange((state) => {
          this.reset();
          cb(state);
        }),
      getState: () => transport.getState(),
    };
    if (transport.whenWritten) {
      const whenWritten = transport.whenWritten.bind(transport);
      link.whenWritten = () => whenWritten();
    }
    return link;
  }

  private classify(frame: Buffer): string | null {
    this.prune();
    const code = frame[0];
    if (code === undefined) return null;
    if (code === RESP.SELF_INFO && frame.length >= 10) this.selfPrefix = Buffer.from(frame.subarray(4, 10));
    if (code >= 0x80) {
      if (code !== PUSH.TELEMETRY_RESPONSE) return null;
      // A self-telemetry reply carries this radio's own prefix; a remote
      // node's telemetry is everyone's, like any push.
      const head = this.expectations[0];
      if (head?.shape !== 'selfTelemetry') return null;
      const prefix = frame.subarray(2, 8);
      if (this.selfPrefix && !sameBytes(prefix, this.selfPrefix)) return null;
      return this.answer(head, frame, true);
    }

    if (code === RESP.CONTACTS_START) {
      const stream = this.expectations.find((e) => e.shape === 'contacts' && !e.started);
      if (!stream) return this.answerHead(frame);
      stream.started = true;
      return this.answer(stream, frame, false);
    }
    if (code === RESP.CONTACT) {
      const stream = this.expectations.find((e) => e.shape === 'contacts' && e.started);
      // Not streaming: the single reply to CMD_GET_CONTACT_BY_KEY.
      if (!stream) return this.answerHead(frame);
      return this.answer(stream, frame, false);
    }
    if (code === RESP.END_OF_CONTACTS) {
      const stream =
        this.expectations.find((e) => e.shape === 'contacts' && e.started) ??
        this.expectations.find((e) => e.shape === 'contacts');
      if (!stream) return null;
      return this.answer(stream, frame, true);
    }
    return this.answerHead(frame);
  }

  /** The reply to the oldest command not mid-stream. */
  private answerHead(frame: Buffer): string | null {
    const entry = this.expectations.find((e) => !(e.shape === 'contacts' && e.started));
    if (!entry) return null;
    if (entry.cmd === CMD.APP_START) {
      // Firmware stops a running contacts stream on APP_START, without its
      // END_OF_CONTACTS; any stream written before it is over.
      const at = this.expectations.indexOf(entry);
      this.expectations = this.expectations.filter((e, i) => !(i < at && e.shape === 'contacts' && e.started));
    }
    return this.answer(entry, frame, true);
  }

  private answer(entry: Expectation, frame: Buffer, done: boolean): string {
    if (done) this.remove(entry);
    else entry.expiresAt = this.now() + REPLY_TTL_MS;
    if (entry.onReply) {
      try {
        entry.onReply(frame);
      } catch {
        // A reply hook's failure is its own; routing goes on.
      }
    }
    return entry.owner;
  }

  private remove(entry: Expectation): void {
    const at = this.expectations.indexOf(entry);
    if (at < 0) return;
    this.expectations.splice(at, 1);
    this.wake();
  }

  private prune(): void {
    const now = this.now();
    const before = this.expectations.length;
    this.expectations = this.expectations.filter((e) => e.expiresAt > now);
    if (this.expectations.length !== before) this.wake();
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }
}

export const replyRouter = new ReplyRouter();
