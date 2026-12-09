// Saving telemetry samples: the one path every saved sample takes, whether a
// request (telemetry/service.ts) or a subscription push
// (telemetry/subscriptions.ts). Kept free of the protocol layer so the push
// handler, which is wired from adapterEvents, doesn't close an import cycle
// (protocol → adapterEvents → here), as with state/advertPath.ts.

import { randomUUID } from 'node:crypto';
import { toSavedRequestDto } from '../../shared/telemetry/dto';
import {
  type SavedRequest,
  type SavedRequestDto,
  TELEM_PERM_BASE,
  TELEM_PERM_ENVIRONMENT,
  TELEM_PERM_LOCATION,
  type TelemetrySource,
} from '../../shared/telemetry/types';
import type { Contact, RepeaterAclRole } from '../../shared/types';
import { adminSessions } from '../bridge/adminSession';
import { emit } from '../events/bus';
import { child } from '../log';
import { noteHeard } from '../state/contactSync';
import { stateHolder } from '../state/holder';
import { telemetryStore } from '../storage/telemetry';
import { telemetryRetention } from './retention';

const log = child('telemetry');

export const ALL_PERMS = TELEM_PERM_BASE | TELEM_PERM_LOCATION | TELEM_PERM_ENVIRONMENT;

export type SaveResult = { status: 'saved'; request: SavedRequestDto };

export function findTelemetryContact(nodeKey: string): Contact | null {
  return (
    stateHolder()
      .getContacts()
      .find((c) => c.publicKeyHex.toLowerCase() === nodeKey) ?? null
  );
}

export function telemetrySourceFor(contact: Contact | null): TelemetrySource {
  return contact?.kind === 'chat' || !contact ? 'contact' : 'repeater';
}

/** The login role at request time, from the admin session the login route
 *  mirrored. The ACL byte is authoritative; a reply without one (older
 *  firmware) still proves admin through isAdmin. */
export function aclRoleFor(nodeKey: string): RepeaterAclRole | null {
  const s = adminSessions.getSession(`c:${nodeKey}`) ?? adminSessions.getSession(nodeKey);
  if (!s) return null;
  return s.aclRole ?? (s.role === 'admin' ? 'admin' : null);
}

/** B3: the reply carries no grant mask, so infer it. Repeaters and rooms
 *  answer guests with base only and every other role with everything; a
 *  sensor answers with everything; a chat contact's grants are unknowable. */
export function permsFor(contact: Contact | null, aclRole: RepeaterAclRole | null): number | null {
  if (contact?.kind === 'sensor') return ALL_PERMS;
  if (contact?.kind !== 'repeater' && contact?.kind !== 'room') return null;
  if (aclRole === null) return null;
  return aclRole === 'guest' ? TELEM_PERM_BASE : ALL_PERMS;
}

/** Persist (best-effort, like the packet log: a bad write must not lose the
 *  result the user is waiting for) and announce. */
export function saveTelemetry(req: SavedRequest): SaveResult {
  let pruned: string[] = [];
  try {
    pruned = telemetryStore.insert(req, telemetryRetention(stateHolder().getAppSettings()));
  } catch (err) {
    log.warn(`telemetry persist failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const request = toSavedRequestDto(req);
  emit.telemetrySaved({ request });
  if (pruned.length > 0) emit.telemetryDeleted({ nodeKey: req.nodeKey, ids: pruned });
  return { status: 'saved', request };
}

/**
 * Save one telemetry push from a subscribed node through the same store,
 * retention and `telemetrySaved` broadcast as a request, marked
 * `trigger: 'push'`. A push answers no request: it is stamped with its arrival
 * time and carries no round trip, hops or route. It holds the node's whole
 * reading whatever the login (simple_repeater queries its sensors with every
 * permission before comparing, MyMesh.cpp:1460-1466), hence the full grant.
 */
export function recordTelemetryPush(nodeKey: string, raw: Uint8Array, receivedAt: number): SavedRequestDto {
  const contact = findTelemetryContact(nodeKey);
  // A push is a reception from the node.
  noteHeard(`c:${nodeKey}`);
  return saveTelemetry({
    id: randomUUID(),
    nodeKey,
    source: telemetrySourceFor(contact),
    requestedAt: receivedAt,
    repliedAt: receivedAt,
    outcome: 'ok',
    roundTripMs: null,
    hops: null,
    route: null,
    aclRole: aclRoleFor(nodeKey),
    permsGranted: ALL_PERMS,
    raw,
    trigger: 'push',
  }).request;
}
