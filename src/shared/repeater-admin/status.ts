// Reading the status reply's counters the way the firmware means them.
// Renderer-safe: the bit values mirror meshcore-ts Protocol.ERR_EVENT (the
// renderer can't import the library), and a unit test pins them to it.

/** One `Error events` flag. Repeaters, room servers and sensors all report
 *  them (DIAG1: MyMeshRepeater.cpp:839, MyMeshRoomServer.cpp:454,
 *  SensorMesh.cpp:738). Flags latch: they stay set until the node reboots
 *  or an admin runs `clear stats` (Dispatcher.h ERR_EVENT_*). */
export interface ErrEventFlag {
  bit: number;
  /** Protocol.ERR_EVENT key. */
  key: 'FULL' | 'CAD_TIMEOUT' | 'STARTRX_TIMEOUT' | 'DIAG1';
  label: string;
  detail: string;
  /** First firmware that can set it. */
  since?: string;
}

export const ERR_EVENT_FLAGS: readonly ErrEventFlag[] = [
  {
    bit: 0x001,
    key: 'FULL',
    label: 'Packet pool full',
    detail: 'A packet failed to send because the node ran out of packet memory.',
  },
  {
    bit: 0x002,
    key: 'CAD_TIMEOUT',
    label: 'Sent into a busy channel',
    detail: 'The channel stayed busy past the wait limit, so a packet went out anyway.',
  },
  {
    bit: 0x004,
    key: 'STARTRX_TIMEOUT',
    label: 'Receiver stalled',
    detail: 'The radio was out of receive mode for more than 8 seconds.',
  },
  {
    bit: 0x100,
    key: 'DIAG1',
    label: 'Dropped a malformed message',
    detail:
      'The node dropped an incoming text or CLI command that was not valid UTF-8, had a control character, or had non-zero padding (firmware 1.19+).',
    since: '1.19',
  },
];

export interface DecodedErrEvents {
  flags: ErrEventFlag[];
  /** Bits no known flag accounts for, so a newer firmware's flag still shows. */
  unknownBits: number;
}

export function decodeErrEvents(value: number): DecodedErrEvents {
  const flags = ERR_EVENT_FLAGS.filter((f) => (value & f.bit) !== 0);
  const known = ERR_EVENT_FLAGS.reduce((m, f) => m | f.bit, 0);
  return { flags, unknownBits: value & ~known & 0xffff };
}

/** The status reply carries `Direct dups` and `Flood dups` as 16 bits of a
 *  32-bit count. Firmware 1.19 saturates them at 65535; older firmware cuts the
 *  count to 16 bits, so it wraps (70 000 dups read as 4464). */
export const DUP_COUNTER_MAX = 0xffff;

export const DUP_COUNTER_FIELDS: ReadonlySet<string> = new Set(['Direct dups', 'Flood dups']);

export const ERR_EVENTS_FIELD = 'Error events';

/** How to show a dup counter: a full one reads as "65535+", since 1.19 stops
 *  there; the hint says what an older node does instead. */
export function formatDupCounter(value: number): { text: string; saturated: boolean; hint: string } {
  const saturated = value >= DUP_COUNTER_MAX;
  return {
    text: saturated ? `${DUP_COUNTER_MAX}+` : String(value),
    saturated,
    hint: saturated
      ? 'At least 65,535: firmware 1.19+ stops counting here.'
      : 'Before firmware 1.19 this counter wraps after 65,535, so a long-running node can show a low number.',
  };
}
