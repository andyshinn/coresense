import { createCipheriv, createHash, createHmac } from 'node:crypto';
import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { channelKindForName, sensitivePacketKind } from '../../../../src/main/packetLog/sensitive';
import { toRawPacket } from '../../../../src/main/transport/rawPacket';
import type { Channel, RawPacket } from '../../../../src/shared/types';
import { channelMsgV1, channelMsgV3, contactMsgV3 } from '../../../support/companionFrames';
import {
  ACK_HEX,
  ADVERT_HEX,
  GROUP_TEXT_ENCRYPTED_HEX,
  GROUP_TEXT_SECRET_HEX,
  TEXT_MESSAGE_HEX,
} from '../../../support/packetFixtures';

const PRIVATE_SECRET = '00112233445566778899aabbccddeeff';
const HASHTAG_SECRET = createHash('sha256').update('#test').digest().subarray(0, 16).toString('hex');
const hashOf = (secretHex: string) => createHash('sha256').update(Buffer.from(secretHex, 'hex')).digest()[0];

const CHANNELS: Channel[] = [
  { key: 'ch:Public', name: 'Public', kind: 'public', secretHex: GROUP_TEXT_SECRET_HEX, idx: 0 },
  { key: 'ch:#test', name: '#test', kind: 'hashtag', secretHex: HASHTAG_SECRET, idx: 1 },
  { key: 'ch:Team', name: 'Team', kind: 'private', secretHex: PRIVATE_SECRET, idx: 2 },
];

/** A frame as the packet tap puts it on the bus. */
function packet(frame: Buffer): RawPacket {
  const parsed = Protocol.parseCompanionFrame(frame);
  if (!parsed) throw new Error(`fixture does not parse: ${frame.toString('hex')}`);
  return toRawPacket(frame, parsed, { timestamp: 0, transportType: 'ble' });
}

/** A LOG_RX_DATA push carrying `meshHex` on air. */
const heard = (meshHex: string) => packet(Buffer.concat([Buffer.from([0x88, 0x28, 0xb0]), Buffer.from(meshHex, 'hex')]));

/** A flood GRP_TXT (or GRP_DATA) sealed with `secretHex` the way firmware
 *  does it: AES-128-ECB, then a 2-byte HMAC-SHA256 over the ciphertext. */
function groupPacket(secretHex: string, payloadType = 5): RawPacket {
  const secret = Buffer.from(secretHex, 'hex');
  const plain = Buffer.alloc(16);
  plain.write('\x00\x00\x00\x00\x00bob: hi', 'latin1');
  const cipher = createCipheriv('aes-128-ecb', secret, null).setAutoPadding(false);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const mac = createHmac('sha256', secret).update(ciphertext).digest().subarray(0, 2);
  const header = (payloadType << 2) | 1;
  return heard(Buffer.concat([Buffer.from([header, 0x00, hashOf(secretHex)]), mac, ciphertext]).toString('hex'));
}

function channelInfo(idx: number, name: string, secretHex: string): Buffer {
  const nameField = Buffer.alloc(32);
  nameField.write(name, 'utf8');
  return Buffer.concat([Buffer.from([18, idx]), nameField, Buffer.from(secretHex, 'hex')]);
}

function channelDataRecv(idx: number): Buffer {
  // code · snr · 2 reserved · idx · path len · data type (u16 LE) · data len · data
  return Buffer.from([27, 0x28, 0, 0, idx, 0, 0x01, 0x00, 2, 0xde, 0xad]);
}

/** Classify `p`; by default every channel in `channels` is confirmed on the radio. */
const kind = (p: RawPacket, channels = CHANNELS, onRadio = new Set(channels.map((c) => c.key))) =>
  sensitivePacketKind(p, { channels, onRadio });

describe('sensitivePacketKind', () => {
  it('flags the private-key reply', () => {
    const frame = Buffer.concat([Buffer.from([14]), Buffer.alloc(64, 0x42)]);
    expect(kind(packet(frame))).toBe('privateKey');
  });

  it('flags a DM, both as the radio hands it over and as a TXT_MSG heard on air', () => {
    expect(kind(packet(contactMsgV3('a1b2c3d4e5f6', 1_757_000_000, 'psst')))).toBe('directMessage');
    // RESP_CONTACT_MSG_RECV (v1) is V3 without the snr + 2 reserved bytes.
    const v1 = Buffer.concat([Buffer.from([7]), contactMsgV3('a1b2c3d4e5f6', 1, 'x').subarray(4)]);
    expect(kind(packet(v1))).toBe('directMessage');
    expect(kind(heard(TEXT_MESSAGE_HEX))).toBe('directMessage');
  });

  it('flags the radio’s messages and data on a private channel, and leaves Public and hashtag ones', () => {
    expect(kind(packet(channelMsgV3(2, 1, 'Bob: secret')))).toBe('privateChannel');
    expect(kind(packet(channelMsgV1(2, 1, 'Bob: secret')))).toBe('privateChannel');
    expect(kind(packet(channelDataRecv(2)))).toBe('privateChannel');

    expect(kind(packet(channelMsgV3(0, 1, 'Bob: hi')))).toBeNull();
    expect(kind(packet(channelMsgV1(1, 1, 'Bob: hi')))).toBeNull();
    expect(kind(packet(channelDataRecv(0)))).toBeNull();
  });

  it('treats a channel message on a slot the app does not know as private', () => {
    expect(kind(packet(channelMsgV3(7, 1, 'Bob: ?')))).toBe('privateChannel');
    expect(kind(packet(channelMsgV3(0, 1, 'Bob: ?')), [])).toBe('privateChannel');
  });

  it('trusts only the slots the connected radio has confirmed', () => {
    // #test was on slot 2 of the last radio; this one has Team there, and has
    // not reported the slot yet.
    const stale: Channel[] = [
      { key: 'ch:Public', name: 'Public', kind: 'public', secretHex: GROUP_TEXT_SECRET_HEX, idx: 0 },
      { key: 'ch:#test', name: '#test', kind: 'hashtag', secretHex: HASHTAG_SECRET, idx: 2 },
    ];
    expect(kind(packet(channelMsgV3(2, 1, 'Bob: secret')), stale, new Set(['ch:Public']))).toBe('privateChannel');
    // Once enumeration confirms Team in slot 2, #test's leftover idx can't make it look public.
    const confirmed: Channel[] = [...stale, { ...CHANNELS[2], idx: 2 }];
    expect(kind(packet(channelMsgV3(2, 1, 'Bob: secret')), confirmed, new Set(['ch:Public', 'ch:Team']))).toBe(
      'privateChannel',
    );
    // Confirmed public slots still show; nothing confirmed at all hides channel traffic.
    expect(kind(packet(channelMsgV3(0, 1, 'Bob: hi')), stale, new Set(['ch:Public']))).toBeNull();
    expect(kind(packet(channelMsgV3(0, 1, 'Bob: hi')), stale, new Set())).toBe('privateChannel');
  });

  it('matches on-air packets against every private secret, confirmed on the radio or not', () => {
    expect(kind(groupPacket(PRIVATE_SECRET), CHANNELS, new Set())).toBe('privateChannel');
  });

  it('flags the CHANNEL_INFO that carries a private channel’s secret, by the name the radio reports', () => {
    expect(kind(packet(channelInfo(2, 'Team', PRIVATE_SECRET)))).toBe('privateChannel');
    // Even before the app has the channel: CHANNEL_INFO is how it learns of it.
    expect(kind(packet(channelInfo(9, 'Other', PRIVATE_SECRET)), [])).toBe('privateChannel');
    expect(kind(packet(channelInfo(0, 'Public', GROUP_TEXT_SECRET_HEX)))).toBeNull();
    expect(kind(packet(channelInfo(1, '#test', HASHTAG_SECRET)))).toBeNull();
    // An empty slot: no secret to hide.
    expect(kind(packet(channelInfo(5, '', '00'.repeat(16))))).toBeNull();
  });

  it('flags group packets heard on air that are sealed with a private channel’s secret', () => {
    expect(kind(groupPacket(PRIVATE_SECRET))).toBe('privateChannel');
    expect(kind(groupPacket(PRIVATE_SECRET, 6))).toBe('privateChannel');
    expect(kind(groupPacket(GROUP_TEXT_SECRET_HEX))).toBeNull();
    expect(kind(heard(GROUP_TEXT_ENCRYPTED_HEX))).toBeNull();
    expect(kind(groupPacket(HASHTAG_SECRET))).toBeNull();
  });

  it('leaves a group packet on a channel the app does not have', () => {
    expect(kind(groupPacket('ab'.repeat(16)))).toBeNull();
  });

  it('tells a private channel from Public by the MAC when their hash bytes collide', () => {
    // Found by search: a private secret whose 1-byte hash is Public's.
    const clash = [...Array(10_000).keys()]
      .map((i) => createHash('sha256').update(`clash-${i}`).digest().subarray(0, 16).toString('hex'))
      .find((s) => hashOf(s) === hashOf(GROUP_TEXT_SECRET_HEX));
    if (!clash) throw new Error('no colliding secret found');
    const channels: Channel[] = [...CHANNELS, { key: 'ch:Clash', name: 'Clash', kind: 'private', secretHex: clash, idx: 3 }];
    expect(kind(heard(GROUP_TEXT_ENCRYPTED_HEX), channels)).toBeNull();
    expect(kind(groupPacket(GROUP_TEXT_SECRET_HEX), channels)).toBeNull();
    expect(kind(groupPacket(clash), channels)).toBe('privateChannel');
  });

  it('leaves a group packet with the private hash byte but a MAC that does not verify', () => {
    const forged = groupPacket(PRIVATE_SECRET);
    const bytes = [...forged.payloadBytes];
    bytes[3] ^= 0xff; // first MAC byte
    expect(kind({ ...forged, payloadBytes: bytes, payloadHex: Buffer.from(bytes).toString('hex') })).toBeNull();
  });

  it('leaves everything else', () => {
    expect(kind(heard(ADVERT_HEX))).toBeNull();
    expect(kind(heard(ACK_HEX))).toBeNull();
    expect(kind(packet(Buffer.from([5, ...new Array(57).fill(0)])))).toBeNull(); // RESP_SELF_INFO
    expect(kind(packet(Buffer.from([0x83])))).toBeNull(); // PUSH_MSG_WAITING
  });
});

describe('channelKindForName', () => {
  it('matches how meshcore-ts kinds a channel the radio reports', () => {
    expect(channelKindForName('Public')).toBe('public');
    expect(channelKindForName('#mesh')).toBe('hashtag');
    expect(channelKindForName('Team')).toBe('private');
    expect(channelKindForName('public')).toBe('private');
  });
});
