import type { Buffer } from 'node:buffer';
import { type Models, Protocol } from '@andyshinn/meshcore-ts';
import type { RawPacket, TransportState } from '../../shared/types';
import { emit } from '../events/bus';
import { toRawPacket } from './rawPacket';

/**
 * The packet-bus tap every transport runs on each inbound radio frame, before
 * the session sees it: parse the frame and put it on the bus as a RawPacket
 * (the Packet Log, the bridge fan-out and the packet store all read from
 * there). Returns the parsed frame, or null for bytes that don't parse — those
 * emit nothing, and transports don't pass them on to the session either.
 */
export function tapInboundFrame(
  frame: Buffer,
  transportType: RawPacket['transportType'],
  timestamp: number = Date.now(),
): Protocol.ParsedFrame | null {
  const parsed = Protocol.parseCompanionFrame(frame);
  if (!parsed) return null;
  emit.packet(toRawPacket(frame, parsed, { timestamp, transportType }));
  return parsed;
}

/**
 * Announce a link state change: the app bus first, then the session's lib
 * Transport. The order matters — the server's transportState handler and the
 * status route's mesh-lock release learn about a drop from the bus event, and
 * must have it before meshcore-ts reacts to the lib state. Every transport
 * announces its connected/idle transitions through here.
 */
export function announceTransportState(
  state: TransportState,
  deviceId: string | undefined,
  lib: ((s: Models.TransportState) => void) | null,
): void {
  emit.transportState(state, deviceId);
  lib?.(state);
}
