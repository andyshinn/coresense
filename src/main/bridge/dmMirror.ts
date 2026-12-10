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
// acknowledged. A DM to a contact coresense hasn't synced yet (the client
// just added it) is kept, ack included, until a contact sync brings that
// contact in, and then shows where it was sent.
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

/** How long a mirrored DM waits for its ack (or its contact), and remembers
 *  its retries. */
const TRACK_MS = 10 * 60_000;
const TRACK_MAX = 200;

/** cmd=0x02 layout: [02][txt_type][attempt][ts 4B LE][pubkey prefix 6B][text…] */
const TEXT_AT = 13;

interface Mirrored {
  prefix: string;
  /** The client's own clock, seconds. */
  sentTs: number;
  body: string;
  /** When the radio accepted it: the row's place in the timeline. */
  acceptedAt: number;
  /** The row, once the contact is known. */
  id: string | null;
  acked: boolean;
  expiresAt: number;
}

export class BridgeDmMirror {
  /** By `${prefix}:${ts}:${text}`, so a retry maps onto its first row. */
  private readonly sends = new Map<string, Mirrored>();
  /** By expected-ack code (hex). */
  private readonly acks = new Map<string, Mirrored>();

  constructor(private readonly log: { debug: (msg: string) => void }) {}

  /** For a client's plain-text DM, the hook for the radio's reply to it. */
  onSend(payload: Buffer): ((reply: Buffer) => void) | null {
    if (payload[0] !== CMD.SEND_TXT_MSG || payload.length <= TEXT_AT || payload[1] !== TXT_TYPE.PLAIN) return null;
    const sentTs = payload.readUInt32LE(3);
    const prefix = payload.subarray(7, 13).toString('hex');
    const body = payload.subarray(TEXT_AT).toString('utf8');
    return (reply) => {
      if (reply[0] !== RESP.SENT || reply.length < 6) return;
      this.prune();
      const now = Date.now();
      const key = `${prefix}:${sentTs}:${body}`;
      let mirrored = this.sends.get(key);
      if (!mirrored) {
        mirrored = { prefix, sentTs, body, acceptedAt: now, id: null, acked: false, expiresAt: now + TRACK_MS };
        this.sends.set(key, mirrored);
        this.show(mirrored);
      }
      this.acks.set(reply.subarray(2, 6).toString('hex'), mirrored);
    };
  }

  /** Every frame from the radio: an ack for a mirrored DM marks it. */
  onFrame(frame: Buffer): void {
    if (frame[0] !== PUSH.SEND_CONFIRMED || frame.length < 5) return;
    const ack = frame.subarray(1, 5).toString('hex');
    const mirrored = this.acks.get(ack);
    if (!mirrored) return;
    this.acks.delete(ack);
    mirrored.acked = true;
    if (mirrored.id === null) return;
    stateHolder().setMessageState(mirrored.id, 'ack');
    emit.messageState(mirrored.id, 'ack');
  }

  /** coresense's contacts changed: show the DMs that were waiting for one. */
  onContacts(): void {
    this.prune();
    for (const mirrored of this.sends.values()) {
      if (mirrored.id === null) this.show(mirrored);
    }
  }

  private show(mirrored: Mirrored): void {
    const holder = stateHolder();
    const contact = holder.getContacts().find((c) => c.publicKeyHex.toLowerCase().startsWith(mirrored.prefix));
    if (!contact) {
      this.log.debug(`DM mirror waiting: no contact for prefix ${mirrored.prefix} yet`);
      return;
    }
    const id = `proxy-dm-${mirrored.acceptedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    mirrored.id = id;
    // No fromPublicKeyHex: the renderer reads its absence as "sent by this
    // radio". `ts` is when it entered our timeline; the client's own clock is
    // kept as `sentTs`, as for a client's mirrored channel post.
    holder.insertMessage({
      id,
      key: contact.key,
      ts: mirrored.acceptedAt,
      sentTs: mirrored.sentTs * 1000,
      body: mirrored.body,
      state: mirrored.acked ? 'ack' : 'sent',
    });
    emit.messages(contact.key, holder.getMessagesForKey(contact.key));
  }

  private prune(): void {
    const now = Date.now();
    for (const map of [this.sends, this.acks]) {
      for (const [key, mirrored] of map) if (mirrored.expiresAt <= now) map.delete(key);
      while (map.size > TRACK_MAX) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }
  }
}
