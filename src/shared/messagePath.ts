// Hop-count + path-hash-mode derivation for a message, sourced from the FIRST
// observed path (messages can arrive via several flood routes).
//
// This lives in `shared` rather than the renderer because BOTH the message-row
// meta chip and the main-process macro context have to answer "how many hops?"
// the same way. They didn't: the chip derived the count from `meta.paths` while
// `{{ hops }}` read the bare `meta.hops` scalar, which nothing in the ingest
// path ever writes. A message rendered "2h" next to a macro that rendered "?".
// One definition, imported by both, is the fix — do not re-derive a hop count
// anywhere else.

import { parseSender } from './sender';
import type { Message, MessagePath } from './types';

export interface PathStats {
  /** Relay hop count, or null when unknown or not meaningful (a message we
   *  sent). 0 is a valid value (direct). */
  hops: number | null;
  /** Bytes per hop used in the path encoding (1/2/3), or null when unknown. */
  hashMode: number | null;
}

/**
 * The canonical relay count for one path: intermediate repeaters only. The
 * `origin` and `sink` pseudo-hops that bookend a path are the sender and our
 * own radio, so counting them would report every direct message as 2 hops.
 */
export function relayHopCount(path: MessagePath): number {
  return path.hops.filter((h) => h.kind === 'hop').length;
}

/**
 * Stats from the first path seen (`meta.paths[0]`). Falls back to the bare
 * `meta.hops` count (with an unknown hash mode) for messages that arrived
 * without a correlated mesh observation; meshcore-ts sets it from path_len on
 * flood arrivals (DMs, and channel messages since 0.11.0). A direct-routed
 * arrival (`meta.direct`) has no count, so it reads as unknown.
 *
 * A message we sent has no hop count at all (#59): it left our radio, so it
 * never travelled a route TO us. Its `meta.paths` are relay echoes — a
 * repeater's rebroadcast heard back — whose relay count says how far the echo
 * came, not how far the message went. `hops` is null for it; the echo's hash
 * mode is still a true property of the packet and is kept, and the ✓×N heard
 * counter reads `meta.paths.length`, not this.
 */
export function firstPathStats(message: Message): PathStats {
  const isSelf = parseSender(message.fromPublicKeyHex).kind === 'self';
  const path = message.meta?.paths?.[0];
  if (path) {
    return { hops: isSelf ? null : relayHopCount(path), hashMode: path.hashMode };
  }
  return { hops: isSelf ? null : (message.meta?.hops ?? null), hashMode: null };
}
