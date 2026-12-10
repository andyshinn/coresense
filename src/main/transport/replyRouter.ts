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
//   than position. A RESP_CONTACT that could be either a streamed record or
//   the reply to its owner's CMD_GET_CONTACT_BY_KEY is taken as the stream's,
//   so the lookup keeps its place (until its own reply or its clock runs
//   out) rather than letting the turn go while a reply is still due.
//   CMD_APP_START stops a running stream without its END.
// - CMD_REBOOT / CMD_FACTORY_RESET get no reply (the radio goes away).
// - The self-telemetry request (CMD_SEND_TELEMETRY_REQ with no pubkey) is
//   answered with PUSH_TELEMETRY_RESPONSE, the only push that is a reply.
//
// Pushes (0x80 and up) are everyone's, except a PUSH_BINARY_RESPONSE echoing
// a RESP_SENT tag, which goes to that request's owner (and see claim()). A reply with no
// command waiting is everyone's too, as before (fail open).
//
// Firmware can drop a reply (its outgoing queue full), and a lost reply would
// shift every later one onto the wrong command. So the owners take turns
// (takeTurn): a write waits while anyone else is still owed a reply (see
// blockers() for the one exception, a running contacts stream), and only
// one owner's commands are ever outstanding — a lost reply can then cost only
// its own owner, as it would without the bridge. An unanswered command gives
// up its place after REPLY_TTL_MS. A write that can't get its turn in time is
// refused (LinkBusyError), never sent late or alongside another owner's.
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

/** How long a command waits for its reply, once its write completed, before
 *  giving up its place in the order (the radio dropped it), and so about the
 *  longest another owner's write waits for its turn. Firmware answers at once;
 *  this stays under the library's own 5 s request timeouts, so a reply the
 *  radio dropped for a bridge client doesn't also time out coresense's next
 *  command. The clock restarts while the owner's replies keep coming (a
 *  contacts stream, a pipelined handshake). */
export const REPLY_TTL_MS = 4_000;
/** The clock for a command whose write hasn't completed yet. Transports bound
 *  their own writes well inside it (BLE 15 s, the hub 20 s). */
const WRITE_GRACE_MS = 30_000;
/** The longest coresense's write waits for its turn before it is refused:
 *  inside the library's shortest reply wait (2 s, an ack-only command such as
 *  CMD_SET_CHANNEL), so a command whose waiter already gave up is never sent. */
export const APP_TURN_WAIT_MS = 1_500;
/** The longest a bridge client's command waits for its turn before the hub
 *  drops it. */
export const CLIENT_TURN_WAIT_MS = 10_000;
/** How long a RESP_SENT's tag is remembered, to give the PUSH_BINARY_RESPONSE
 *  that echoes it to whoever sent the request. */
const TAG_TTL_MS = 60_000;
const TAG_MAX = 64;

/** takeTurn() gave up: another owner was still owed a reply. Nothing was
 *  written. */
export class LinkBusyError extends Error {
  constructor() {
    super('radio link busy: another client is still owed a reply');
    this.name = 'LinkBusyError';
  }
}

/** Replies that carry a message popped off the radio's queue. coresense
 *  records every message whoever popped it, so these are never withheld. */
const MESSAGE_REPLIES: ReadonlySet<number> = new Set([
  RESP.CONTACT_MSG_RECV,
  RESP.CHANNEL_MSG_RECV,
  RESP.CONTACT_MSG_RECV_V3,
  RESP.CHANNEL_MSG_RECV_V3,
  RESP.CHANNEL_DATA_RECV,
]);

/** Requests whose RESP_SENT tag a PUSH_BINARY_RESPONSE echoes. Other
 *  RESP_SENTs carry an ack code or another request's tag, which must not
 *  claim a binary reply. */
const BINARY_REPLY_CMDS: ReadonlySet<number> = new Set([CMD.SEND_BINARY_REQ, CMD.SEND_ANON_REQ]);

type ReplyShape = 'single' | 'contacts' | 'selfTelemetry';

interface Expectation {
  owner: string;
  cmd: number;
  shape: ReplyShape;
  /** A contacts stream whose RESP_CONTACTS_START has arrived. */
  started: boolean;
  /** The write completed: the reply clock is running. */
  written: boolean;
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

/** Whether `code` can be the reply (by position) to `e`'s command. Only
 *  the commands whose reply types matter here are narrowed; anything else
 *  takes whatever comes. */
function canAnswer(e: Expectation, code: number | undefined): boolean {
  // A contacts request not yet started is answered RESP_CONTACTS_START
  // (matched on its own) or refused; a self-telemetry request is answered
  // with a push, or refused by firmware that can't.
  if (e.shape === 'contacts' || e.shape === 'selfTelemetry') return code === RESP.ERR;
  if (e.cmd === CMD.GET_CONTACT_BY_KEY) return code === RESP.CONTACT || code === RESP.ERR;
  return true;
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
  /** RESP_SENT tag (hex) → the owner whose request it answered. */
  private tags = new Map<string, { owner: string; expiresAt: number }>();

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
      written: false,
      expiresAt: this.now() + WRITE_GRACE_MS,
      onReply,
    };
    this.expectations.push(entry);
    return entry;
  }

  /** The noted command's write completed: start its reply clock. */
  written(noted: NotedCommand | null): void {
    const entry = noted as Expectation | null;
    if (!entry || !this.expectations.includes(entry)) return;
    entry.written = true;
    entry.expiresAt = this.now() + REPLY_TTL_MS;
    this.wake();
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

  /** Give the push route() just found to be everyone's to `owner` instead:
   *  a mesh request's reply push (bridge/meshRequests.ts says whose). */
  claim(packet: RawPacket, owner: string): void {
    if (packet !== this.lastPacket) return;
    this.lastOwner = owner;
    this.withheld = owner !== APP_OWNER ? Buffer.from(packet.bytes) : null;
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

  /** The noted commands a write of `frame` by `owner` must wait out:
   *  - every other owner's, except a running contacts stream: its records
   *    are told apart by code, so a command whose reply can't be mistaken for
   *    one (anything but a contacts request or APP_START, which stops the
   *    stream) can go out meanwhile;
   *  - for a bridge client's CMD_GET_CONTACT_BY_KEY, any contacts stream, its
   *    own included: the lookup's RESP_CONTACT can't be told from a streamed
   *    record, and a lookup left waiting would take the reply of the client's
   *    next command (and that command's reply hooks with it). coresense's own
   *    lookups aren't held: its replies have no hooks, so a mix-up within its
   *    own commands costs nothing here. */
  private blockers(owner: string, frame: Uint8Array): Expectation[] {
    this.prune();
    const cmd = frame[0];
    const streamSafe = cmd !== CMD.GET_CONTACTS && cmd !== CMD.GET_CONTACT_BY_KEY && cmd !== CMD.APP_START;
    const lookupWaitsForStreams = owner !== APP_OWNER && cmd === CMD.GET_CONTACT_BY_KEY;
    return this.expectations.filter((e) => {
      if (lookupWaitsForStreams && e.shape === 'contacts') return true;
      if (e.owner === owner) return false;
      return !(streamSafe && e.shape === 'contacts' && e.started);
    });
  }

  /** Wait until no owner other than `owner` waits for a reply, then run
   *  `write` in that same turn, so nobody else can write in between. Rejects
   *  with LinkBusyError, without running `write`, if that hasn't happened by
   *  `deadline` (epoch ms). Both sides of the link take turns through it, so
   *  replies owed to different owners are never outstanding at once: a reply
   *  the radio dropped can then only cost its own owner, never shift another
   *  owner's reply onto it. */
  async takeTurn<T>(owner: string, frame: Uint8Array, deadline: number, write: () => T): Promise<T> {
    for (;;) {
      const blockers = this.blockers(owner, frame);
      if (blockers.length === 0) break;
      if (this.now() >= deadline) throw new LinkBusyError();
      const nextExpiry = Math.min(...blockers.map((e) => e.expiresAt));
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
    return write();
  }

  /** Forget every noted command: the link went down or came back, and
   *  nothing written before it will be answered. */
  reset(): void {
    this.expectations = [];
    this.tags.clear();
    this.lastPacket = null;
    this.lastOwner = null;
    this.withheld = null;
    this.wake();
  }

  /** `transport` as coresense's session should see it: its writes take
   *  their turn and are noted as the app's, and replies routed to a bridge
   *  client never reach it. */
  appLink(transport: Ports.Transport): Ports.Transport {
    // Writes keep the session's order while they wait for their turn. With
    // nobody else owed a reply (always, without bridge clients) a write goes
    // straight through in the caller's turn, as it did before the bridge
    // shared the link.
    let queue: Promise<unknown> = Promise.resolve();
    let waiting = 0;
    const write = (bytes: Uint8Array) => {
      const noted = this.noteCommand(APP_OWNER, bytes);
      let sending: Promise<void>;
      try {
        sending = transport.send(bytes);
      } catch (err) {
        this.forget(noted);
        throw err;
      }
      return sending.then(
        () => this.written(noted),
        (err: unknown) => {
          this.forget(noted);
          throw err;
        },
      );
    };
    const link: Ports.Transport = {
      send: (bytes) => {
        if (waiting === 0 && this.blockers(APP_OWNER, bytes).length === 0) return write(bytes);
        waiting += 1;
        // The library started its reply wait when it called us.
        const deadline = this.now() + APP_TURN_WAIT_MS;
        // `turn` settles once the frame is handed to the transport, not once
        // it is written, so later frames can follow it as they always could.
        const turn = queue
          .then(() => this.takeTurn(APP_OWNER, bytes, deadline, () => ({ sent: write(bytes) })))
          .finally(() => {
            waiting -= 1;
          });
        queue = turn.catch(() => {});
        return turn.then(({ sent }) => sent);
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
      // Frames still waiting for their turn have not reached the transport.
      link.whenWritten = () => queue.then(() => whenWritten());
    }
    return link;
  }

  private classify(frame: Buffer): string | null {
    this.prune();
    const code = frame[0];
    if (code === undefined) return null;
    if (code === RESP.SELF_INFO && frame.length >= 10) this.selfPrefix = Buffer.from(frame.subarray(4, 10));
    if (code >= 0x80) {
      if (code === PUSH.BINARY_RESPONSE) {
        // Echoes its request's RESP_SENT tag; a node's unsolicited push
        // (telemetry subscriptions) carries none we handed out.
        if (frame.length < 6) return null;
        const tag = frame.subarray(2, 6).toString('hex');
        const sentBy = this.tags.get(tag);
        if (!sentBy || sentBy.expiresAt <= this.now()) return null;
        this.tags.delete(tag);
        return sentBy.owner;
      }
      if (code !== PUSH.TELEMETRY_RESPONSE) return null;
      // A self-telemetry reply carries this radio's own prefix; a remote
      // node's telemetry is everyone's, like any push.
      // Written in order like any reply: it answers the oldest command not
      // mid-stream (another owner's contacts stream may be running).
      const head = this.expectations.find((e) => !(e.shape === 'contacts' && e.started));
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

  /** The reply to the oldest command not mid-stream that can get a reply of
   *  this type. Firmware answers in order, so a command passed over for it
   *  already had its reply, somewhere else: a contact lookup whose RESP_CONTACT
   *  was taken as a streamed record (coresense's own lookups may overlap its
   *  own stream), or one the radio dropped. It is dropped, so it can't take a
   *  later command's reply — or keep the turn — in that command's place. */
  private answerHead(frame: Buffer): string | null {
    const code = frame[0];
    const waiting = this.expectations.filter((e) => !(e.shape === 'contacts' && e.started));
    const at = waiting.findIndex((e) => canAnswer(e, code));
    if (at < 0) return null;
    const entry = waiting[at];
    for (const stale of waiting.slice(0, at)) this.remove(stale);
    if (entry.cmd === CMD.APP_START) {
      // Firmware stops a running contacts stream on APP_START, without its
      // END_OF_CONTACTS; any stream written before it is over.
      const at = this.expectations.indexOf(entry);
      this.expectations = this.expectations.filter((e, i) => !(i < at && e.shape === 'contacts' && e.started));
    }
    return this.answer(entry, frame, true);
  }

  private answer(entry: Expectation, frame: Buffer, done: boolean): string {
    // The owner's replies are flowing: its later commands are queued behind
    // this one, not lost.
    const refreshed = this.now() + REPLY_TTL_MS;
    for (const e of this.expectations) {
      if (e.owner === entry.owner && e.written) e.expiresAt = Math.max(e.expiresAt, refreshed);
    }
    if (done) this.remove(entry);
    else entry.expiresAt = refreshed;
    if (frame[0] === RESP.SENT && frame.length >= 6 && BINARY_REPLY_CMDS.has(entry.cmd)) {
      this.rememberTag(frame.subarray(2, 6), entry.owner);
    }
    if (entry.onReply) {
      try {
        entry.onReply(frame);
      } catch {
        // A reply hook's failure is its own; routing goes on.
      }
    }
    return entry.owner;
  }

  private rememberTag(tag: Buffer, owner: string): void {
    const now = this.now();
    for (const [key, t] of this.tags) if (t.expiresAt <= now) this.tags.delete(key);
    this.tags.set(tag.toString('hex'), { owner, expiresAt: now + TAG_TTL_MS });
    while (this.tags.size > TAG_MAX) {
      const oldest = this.tags.keys().next().value;
      if (oldest === undefined) break;
      this.tags.delete(oldest);
    }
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
