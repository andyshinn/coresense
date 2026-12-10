// A bridge client's mesh requests take coresense's mesh lock.
//
// Companion firmware keeps ONE pending mesh request: a login, status,
// telemetry, binary, anonymous or path-discovery request clears the pending
// slot of whichever came before it (clearPendingReqs(), companion_radio
// MyMesh.cpp), so that one's reply is never pushed. coresense serialises its
// own such requests behind the mesh lock (telemetry/meshLock.ts); a bridge
// client's went straight to the radio, so a client logging in while
// coresense's login was in flight made coresense's time out with a 503.
//
// So the hub holds a client's mesh request until it gets the lock, and keeps
// the lock until the radio is done with the request: it answered RESP_ERR (no
// request went out), the request's reply was pushed, or the request's own
// timeout passed (RESP_SENT's est_timeout, bounded).

import { Buffer } from 'node:buffer';
import { Protocol } from '@andyshinn/meshcore-ts';
import { acquireMeshLock, meshLockHolder } from '../telemetry/meshLock';
import { APP_OWNER } from '../transport/replyRouter';

const { CMD, RESP, PUSH } = Protocol;

/** How long a client's request waits for the lock before it goes out anyway
 *  (and may cost whoever holds it their reply). Every holder releases on its
 *  own deadline well before this; it only stops a broken holder from wedging
 *  the bridge. */
export const LOCK_WAIT_MAX_MS = 60_000;
/** How long the lock waits for the radio's RESP_SENT / RESP_ERR. */
const SENT_WAIT_MS = 10_000;
/** After RESP_SENT: the firmware's own estimate of the round trip plus this
 *  slack, within [MIN_HOLD_MS, MAX_HOLD_MS]. */
const HOLD_SLACK_MS = 5_000;
const MIN_HOLD_MS = 5_000;
const MAX_HOLD_MS = 60_000;

interface MeshRequestSpec {
  /** The pushes that carry this request's reply. */
  replies: ReadonlySet<number>;
  /** Where the target's 32-byte pubkey starts in the command frame. */
  keyAt: number;
  /** The reply push echoes RESP_SENT's tag (PUSH_BINARY_RESPONSE), so a push
   *  for some other request (a telemetry subscription's) is told apart. The
   *  others carry the target's 6-byte pubkey prefix instead. */
  tagged: boolean;
}

/** Reply pushes that name their node: [code][reserved/perm][pubkey prefix 6B]. */
const PREFIXED_REPLIES: ReadonlySet<number> = new Set([
  PUSH.LOGIN_SUCCESS,
  PUSH.LOGIN_FAIL,
  PUSH.STATUS_RESPONSE,
  PUSH.TELEMETRY_RESPONSE,
  PUSH.PATH_DISCOVERY_RESPONSE,
]);
const PREFIX_AT = 2;
const PREFIX_LEN = 6;

const PUB_KEY_SIZE = 32;

/** The mesh request `frame` makes, or null when it makes none. Frame shapes
 *  are the ones firmware accepts as these requests (MyMesh.cpp). */
export function meshRequestSpec(frame: Uint8Array): MeshRequestSpec | null {
  const cmd = frame[0];
  const len = frame.length;
  switch (cmd) {
    case CMD.SEND_LOGIN:
      return len >= 1 + PUB_KEY_SIZE
        ? { replies: new Set([PUSH.LOGIN_SUCCESS, PUSH.LOGIN_FAIL]), keyAt: 1, tagged: false }
        : null;
    case CMD.SEND_STATUS_REQ:
      return len >= 1 + PUB_KEY_SIZE ? { replies: new Set([PUSH.STATUS_RESPONSE]), keyAt: 1, tagged: false } : null;
    case CMD.SEND_TELEMETRY_REQ:
      // The 4-byte form asks the radio itself: nothing goes on air.
      return len >= 4 + PUB_KEY_SIZE ? { replies: new Set([PUSH.TELEMETRY_RESPONSE]), keyAt: 4, tagged: false } : null;
    case CMD.SEND_BINARY_REQ:
      return len >= 2 + PUB_KEY_SIZE ? { replies: new Set([PUSH.BINARY_RESPONSE]), keyAt: 1, tagged: true } : null;
    case CMD.SEND_ANON_REQ:
      return len > 1 + PUB_KEY_SIZE ? { replies: new Set([PUSH.BINARY_RESPONSE]), keyAt: 1, tagged: true } : null;
    case CMD.SEND_PATH_DISCOVERY_REQ:
      return frame[1] === 0 && len >= 2 + PUB_KEY_SIZE
        ? { replies: new Set([PUSH.PATH_DISCOVERY_RESPONSE]), keyAt: 2, tagged: false }
        : null;
    default:
      return null;
  }
}

/** A client's mesh request holding the lock. */
export interface MeshRequestHold {
  /** The request's command is being written now. */
  writing(): void;
  /** The radio's reply (RESP_SENT or RESP_ERR) to the request's command. */
  onReply(frame: Buffer): void;
  /** Give the lock up now (the write failed). */
  release(): void;
}

interface Held {
  /** The client the request is for. */
  owner: string;
  spec: MeshRequestSpec;
  /** The target's pubkey prefix, as its reply push carries it. */
  prefix: Buffer;
  release: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** RESP_SENT arrived: the request is on air and its reply is due. */
  sent: boolean;
  tag: Buffer | null;
}

export class BridgeMeshRequests {
  private held: Held | null = null;
  private closed = false;

  constructor(private readonly log: { warn: (msg: string) => void }) {}

  /** For a mesh request, wait for the mesh lock and hold it for the request;
   *  null for any other frame (or when the wait gave up). */
  async acquire(frame: Uint8Array, owner: string): Promise<MeshRequestHold | null> {
    const spec = meshRequestSpec(frame);
    if (!spec || this.closed) return null;
    const key = Buffer.from(frame.subarray(spec.keyAt, spec.keyAt + PUB_KEY_SIZE));
    const nodeKey = key.toString('hex');
    const giveUp = new AbortController();
    const waitTimer = setTimeout(() => giveUp.abort(new Error('timed out')), LOCK_WAIT_MAX_MS);
    let release: () => void;
    try {
      release = await acquireMeshLock('bridge', nodeKey, giveUp.signal);
    } catch {
      this.log.warn(`mesh lock not free after ${LOCK_WAIT_MAX_MS}ms; sending a client's mesh request anyway`);
      return null;
    } finally {
      clearTimeout(waitTimer);
    }
    if (this.closed) {
      release();
      return null;
    }
    const held: Held = {
      owner,
      spec,
      prefix: key.subarray(0, PREFIX_LEN),
      release,
      timer: undefined,
      sent: false,
      tag: null,
    };
    this.held = held;
    return {
      writing: () => {
        clearTimeout(held.timer);
        held.timer = setTimeout(() => this.end(held), SENT_WAIT_MS);
      },
      onReply: (reply) => {
        if (reply[0] !== RESP.SENT || reply.length < 10) {
          this.end(held);
          return;
        }
        held.sent = true;
        held.tag = Buffer.from(reply.subarray(2, 6));
        const estimate = reply.readUInt32LE(6);
        clearTimeout(held.timer);
        held.timer = setTimeout(
          () => this.end(held),
          Math.min(MAX_HOLD_MS, Math.max(MIN_HOLD_MS, estimate + HOLD_SLACK_MS)),
        );
      },
      release: () => this.end(held),
    };
  }

  /** Whose mesh request `frame` is the reply push to: the client holding the
   *  lock for it, coresense when coresense holds the lock for that node, or
   *  null (everyone's). Pushes are fanned out to every client, and a client's
   *  session matches e.g. a login reply by the repeater's prefix alone, so
   *  coresense's login to a repeater must not answer a client's login to it
   *  that is still waiting for the lock. Ask before onFrame(), which may end
   *  the hold. */
  pushOwner(frame: Buffer): string | null {
    const held = this.held;
    if (held && this.isReplyTo(held, frame)) return held.owner;
    const code = frame[0] ?? -1;
    if (!PREFIXED_REPLIES.has(code) || frame.length < PREFIX_AT + PREFIX_LEN) return null;
    const holder = meshLockHolder();
    if (!holder || holder.owner === 'bridge' || !holder.nodeKey) return null;
    const prefix = frame.subarray(PREFIX_AT, PREFIX_AT + PREFIX_LEN).toString('hex');
    return holder.nodeKey.toLowerCase().startsWith(prefix) ? APP_OWNER : null;
  }

  /** Every frame from the radio: the held request's reply push ends it. */
  onFrame(frame: Buffer): void {
    const held = this.held;
    if (held && this.isReplyTo(held, frame)) this.end(held);
  }

  private isReplyTo(held: Held, frame: Buffer): boolean {
    if (!held.sent || !held.spec.replies.has(frame[0] ?? -1)) return false;
    if (held.spec.tagged) return frame.length >= 6 && held.tag !== null && held.tag.equals(frame.subarray(2, 6));
    // Another node's push of the same kind (coresense reading the radio's own
    // telemetry, say) is not this request's reply.
    return frame.length >= PREFIX_AT + PREFIX_LEN && held.prefix.equals(frame.subarray(PREFIX_AT, PREFIX_AT + PREFIX_LEN));
  }

  /** The link went away (nothing pending survives it) or the bridge closed. */
  reset(): void {
    if (this.held) this.end(this.held);
  }

  close(): void {
    this.closed = true;
    this.reset();
  }

  private end(held: Held): void {
    clearTimeout(held.timer);
    if (this.held === held) this.held = null;
    held.release();
  }
}
