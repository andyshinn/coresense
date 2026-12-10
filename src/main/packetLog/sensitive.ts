// Which packets the Packet Log's "Hide sensitive packets" setting keeps out of
// the log. Three kinds:
//
//  - privateKey: RESP_PRIVATE_KEY, the radio's private key in the clear (the
//    reply to EXPORT_PRIVATE_KEY). It is never written to disk regardless of
//    this setting (packetStore.record); the setting also keeps it off screen.
//  - directMessage: a DM as the radio hands it over in plaintext
//    (RESP_CONTACT_MSG_RECV / _V3), and a TXT_MSG heard on air.
//  - privateChannel: anything on a channel the app classes as private (not the
//    Public channel, not a #hashtag): the radio's plaintext channel messages and
//    data (RESP_CHANNEL_MSG_RECV / _V3, RESP_CHANNEL_DATA_RECV), the
//    RESP_CHANNEL_INFO that carries the channel's secret, and a GRP_TXT /
//    GRP_DATA heard on air that is sealed with a private channel's secret.
//
// A channel message counts as private unless its slot is held by a channel the
// CONNECTED radio has confirmed (session device presence, cleared on every
// disconnect) and that channel is not private. Stored channels keep the slot
// idx of whichever radio last had them, so two can claim one slot, or a slot can
// point at another radio's channel: only presence says what the slot holds now.
// A slot nothing confirmed yet fails closed. A group packet heard on air counts as private only when it
// verifies against a private channel's secret: its 1-byte channel hash alone
// collides with Public's once in 256 private channels, and matching on the hash
// would then hide every Public post. A group packet on a channel the app does
// not have is someone else's traffic the app cannot read, and stays in the log.

import { createHash } from 'node:crypto';
import { Protocol } from '@andyshinn/meshcore-ts';
import type { Channel, ChannelKind, RawPacket } from '../../shared/types';

export type SensitivePacketKind = 'privateKey' | 'directMessage' | 'privateChannel';

const { RESP, PAYLOAD_TYPE } = Protocol;

/** Offset of the channel slot index in a frame's payload (the bytes after the
 *  code), per meshcore-ts's decoders: V1 is idx-first; V3 and CHANNEL_DATA_RECV
 *  lead with snr + 2 reserved bytes. */
const CHANNEL_IDX_OFFSET: Record<number, number> = {
  [RESP.CHANNEL_MSG_RECV]: 0,
  [RESP.CHANNEL_MSG_RECV_V3]: 3,
  [RESP.CHANNEL_DATA_RECV]: 3,
};

/** RESP_CHANNEL_INFO payload: idx(1) · name(32, NUL-padded) · secret(16). */
const CHANNEL_INFO_NAME = { start: 1, end: 33 } as const;
const CHANNEL_INFO_SECRET = { start: 33, end: 49 } as const;

/** The kind meshcore-ts gives a channel the radio reports (its applyChannelInfo),
 *  which is where every radio-synced Channel.kind comes from. */
export function channelKindForName(name: string): ChannelKind {
  if (name.startsWith('#')) return 'hashtag';
  return name === 'Public' ? 'public' : 'private';
}

/** First byte of sha256(secret): the channel hash a GRP_TXT/GRP_DATA carries. */
function channelHashOf(secretHex: string): number | null {
  const secret = Buffer.from(secretHex, 'hex');
  return secret.length ? createHash('sha256').update(secret).digest()[0] : null;
}

/** What the classifier needs to know about channels. */
export interface ChannelView {
  /** The app's channel list (stateHolder().getChannels()). */
  channels: readonly Channel[];
  /** Keys of the channels the connected radio has confirmed holding
   *  (SessionAdapter.getDevicePresence()). */
  onRadio: ReadonlySet<string>;
}

function companionKind(code: number, payload: readonly number[], view: ChannelView): SensitivePacketKind | null {
  if (code === RESP.PRIVATE_KEY) return 'privateKey';
  if (code === RESP.CONTACT_MSG_RECV || code === RESP.CONTACT_MSG_RECV_V3) return 'directMessage';
  if (code === RESP.CHANNEL_INFO) {
    const secret = payload.slice(CHANNEL_INFO_SECRET.start, CHANNEL_INFO_SECRET.end);
    // An empty slot (all-zero key) carries nothing secret.
    if (secret.every((b) => b === 0)) return null;
    const nameBytes = payload.slice(CHANNEL_INFO_NAME.start, CHANNEL_INFO_NAME.end);
    const nul = nameBytes.indexOf(0);
    const name = Buffer.from(nul === -1 ? nameBytes : nameBytes.slice(0, nul)).toString('utf8');
    return channelKindForName(name) === 'private' ? 'privateChannel' : null;
  }
  const offset = CHANNEL_IDX_OFFSET[code];
  if (offset === undefined) return null;
  const idx = payload[offset];
  const inSlot = view.channels.filter((c) => c.idx === idx && view.onRadio.has(c.key));
  return inSlot.length === 0 || inSlot.some((c) => c.kind === 'private') ? 'privateChannel' : null;
}

function meshKind(payload: readonly number[], channels: readonly Channel[]): SensitivePacketKind | null {
  const packet = Protocol.parseMeshPacket(Buffer.from(payload));
  if (!packet) return null;
  if (packet.payloadType === PAYLOAD_TYPE.TXT_MSG) return 'directMessage';
  if (packet.payloadType !== PAYLOAD_TYPE.GRP_TXT && packet.payloadType !== PAYLOAD_TYPE.GRP_DATA) return null;
  const hash = packet.payload[0];
  if (hash === undefined) return null;
  const macAndCipher = packet.payload.subarray(1);
  // decryptGrpTxt verifies the MAC first, the same check firmware uses to tell
  // two channels with one hash byte apart. GRP_DATA is sealed the same way.
  const isPrivate = channels.some(
    (c) =>
      c.kind === 'private' &&
      c.secretHex !== undefined &&
      channelHashOf(c.secretHex) === hash &&
      Protocol.decryptGrpTxt(c.secretHex, macAndCipher) !== null,
  );
  return isPrivate ? 'privateChannel' : null;
}

/** The sensitive kind `p` is, or null for a packet the log may always show. */
export function sensitivePacketKind(p: RawPacket, view: ChannelView): SensitivePacketKind | null {
  if (p.kind === 'companion') return p.code === undefined ? null : companionKind(p.code, p.payloadBytes, view);
  // Every known private secret, on the radio or not: a packet heard on air is
  // matched by its MAC, which no stale slot can confuse.
  return meshKind(p.payloadBytes, view.channels);
}
