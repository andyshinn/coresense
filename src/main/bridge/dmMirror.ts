// A bridge client's DMs show in coresense.
//
// The user decided coresense shows what its radio sends on a bridge client's
// behalf: a client's channel posts already appear (drain.ts
// synthesizeChannelSend), and a client's DM appears in coresense's
// conversation with that contact as one of this radio's own outgoing rows (no
// sender key). It is recorded once the radio accepts it (RESP_SENT), so a
// send the radio refused leaves no row, and a client's retry of the same
// message (same timestamp and text) does not add another. The contact's ack
// (PUSH_SEND_CONFIRMED with RESP_SENT's expected-ack code) marks the row
// acknowledged.
//
// Only plain text: a repeater CLI command (TXT_TYPE_CLI_DATA) is not a
// message, and coresense doesn't mirror its own CLI traffic into the
// conversation either. Bridge clients are never sent coresense's own sends
// (user decision), nor each other's DMs.

import type { Buffer } from 'node:buffer';
import { Protocol } from '@andyshinn/meshcore-ts';
import { emit } from '../events/bus';
import { stateHolder } from '../state/holder';

const { CMD, RESP, PUSH, TXT_TYPE } = Protocol;

/** How long a mirrored DM waits for its ack, and remembers its retries. */
const TRACK_MS = 10 * 60_000;
const TRACK_MAX = 200;

/** cmd=0x02 layout: [02][txt_type][attempt][ts 4B LE][pubkey prefix 6B][text…] */
const TEXT_AT = 13;

interface Tracked {
  id: string;
  expiresAt: number;
}

export class BridgeDmMirror {
  /** By `${prefix}:${ts}:${text}`, so a retry maps onto its first row. */
  private readonly rows = new Map<string, Tracked>();
  /** By expected-ack code (hex). */
  private readonly acks = new Map<string, Tracked>();

  constructor(private readonly log: { debug: (msg: string) => void }) {}

  /** For a client's plain-text DM, the hook for the radio's reply to it. */
  onSend(payload: Buffer): ((reply: Buffer) => void) | null {
    if (payload[0] !== CMD.SEND_TXT_MSG || payload.length <= TEXT_AT || payload[1] !== TXT_TYPE.PLAIN) return null;
    const sentTs = payload.readUInt32LE(3);
    const prefix = payload.subarray(7, 13).toString('hex');
    const body = payload.subarray(TEXT_AT).toString('utf8');
    return (reply) => {
      if (reply[0] !== RESP.SENT || reply.length < 6) return;
      const id = this.record(prefix, sentTs, body);
      if (!id) return;
      this.prune();
      this.acks.set(reply.subarray(2, 6).toString('hex'), { id, expiresAt: Date.now() + TRACK_MS });
    };
  }

  /** Every frame from the radio: an ack for a mirrored DM marks its row. */
  onFrame(frame: Buffer): void {
    if (frame[0] !== PUSH.SEND_CONFIRMED || frame.length < 5) return;
    const ack = frame.subarray(1, 5).toString('hex');
    const tracked = this.acks.get(ack);
    if (!tracked) return;
    this.acks.delete(ack);
    stateHolder().setMessageState(tracked.id, 'ack');
    emit.messageState(tracked.id, 'ack');
  }

  private record(prefix: string, sentTs: number, body: string): string | null {
    const holder = stateHolder();
    const dedupe = `${prefix}:${sentTs}:${body}`;
    const existing = this.rows.get(dedupe);
    if (existing && existing.expiresAt > Date.now()) return existing.id;
    const contact = holder.getContacts().find((c) => c.publicKeyHex.toLowerCase().startsWith(prefix));
    if (!contact) {
      this.log.debug(`DM mirror skipped: no contact for prefix ${prefix}`);
      return null;
    }
    // One clock read, so the id and `ts` agree.
    const now = Date.now();
    const id = `proxy-dm-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // No fromPublicKeyHex: the renderer reads its absence as "sent by this
    // radio". `ts` is when it entered our timeline; the client's own clock is
    // kept as `sentTs`, as for a client's mirrored channel post.
    holder.insertMessage({ id, key: contact.key, ts: now, sentTs: sentTs * 1000, body, state: 'sent' });
    emit.messages(contact.key, holder.getMessagesForKey(contact.key));
    this.prune();
    this.rows.set(dedupe, { id, expiresAt: now + TRACK_MS });
    return id;
  }

  private prune(): void {
    const now = Date.now();
    for (const map of [this.rows, this.acks]) {
      for (const [key, tracked] of map) if (tracked.expiresAt <= now) map.delete(key);
      while (map.size > TRACK_MAX) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
  }
}
