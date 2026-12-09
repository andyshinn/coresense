// What a remote node (repeater, room server, sensor) answers, and to which
// login role. Pure and renderer-safe: the admin panel gates its tabs and
// actions on this, and the login card explains it.
//
// Authority: the request and CLI handlers at v1.19.0 (docs/firmware/
// MyMeshRepeater.cpp, MyMeshRoomServer.cpp, SensorMesh.cpp; roles in
// ClientACL.h). A node answers nothing to a sender it has no login for, and a
// request it refuses gets no reply at all — so a gated action would only ever
// time out. That silence is why gating happens here, before anything is sent.

import type { CliNodeKind } from '../repeater-cli/catalog';
import type { ContactKind, RepeaterAclRole } from '../types';

export type AdminNodeKind = CliNodeKind;

/** The admin panel's per-node features, one per request family. */
export type AdminFeature = 'status' | 'telemetry' | 'acl' | 'neighbours' | 'owner' | 'cli';

export function adminNodeKind(kind: ContactKind): AdminNodeKind | null {
  return kind === 'repeater' || kind === 'room' || kind === 'sensor' ? kind : null;
}

const KIND_LABEL: Record<AdminNodeKind, string> = {
  repeater: 'Repeaters',
  room: 'Room servers',
  sensor: 'Sensors',
};

/** Features each firmware has a handler for at all. Anything else is never
 *  answered, whatever the role:
 *  - room server: no GET_NEIGHBOURS, no owner-info request
 *    (MyMeshRoomServer.cpp handleRequest answers status, telemetry, ACL);
 *  - sensor: no GET_STATUS, no GET_NEIGHBOURS, no owner info
 *    (SensorMesh.cpp handleRequest answers telemetry, avg/min/max, ACL,
 *    subscribe). */
const ANSWERS: Record<AdminNodeKind, ReadonlySet<AdminFeature>> = {
  repeater: new Set(['status', 'telemetry', 'acl', 'neighbours', 'owner', 'cli']),
  room: new Set(['status', 'telemetry', 'acl', 'cli']),
  sensor: new Set(['telemetry', 'acl', 'cli']),
};

const NOT_ANSWERED: Record<AdminFeature, string> = {
  status: 'don’t answer status requests',
  telemetry: 'don’t answer telemetry requests',
  acl: 'don’t answer ACL requests',
  neighbours: 'don’t keep a neighbour list',
  owner: 'don’t answer owner-info requests',
  cli: 'have no remote CLI',
};

const ROLE_RANK: Record<RepeaterAclRole, number> = { guest: 0, readOnly: 1, readWrite: 2, admin: 3 };

/** Lowest role the firmware serves each feature to. ACL and CLI check
 *  `isAdmin()` on every kind; status, telemetry and neighbours serve any
 *  logged-in client; owner info is an anonymous request. */
const MIN_ROLE: Record<AdminFeature, RepeaterAclRole | null> = {
  status: 'guest',
  telemetry: 'guest',
  neighbours: 'guest',
  owner: null,
  acl: 'admin',
  cli: 'admin',
};

export const ROLE_LABEL: Record<RepeaterAclRole, string> = {
  guest: 'Guest',
  readOnly: 'Read-only',
  readWrite: 'Read-write',
  admin: 'Admin',
};

export function roleAtLeast(role: RepeaterAclRole, min: RepeaterAclRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[min];
}

export interface FeatureAccess {
  /** The node has a handler for it at all. False hides the feature. */
  answered: boolean;
  /** This login may use it now. */
  allowed: boolean;
  /** Why not, in a sentence the UI can show as-is; null when allowed. */
  reason: string | null;
}

/** Whether `feature` works on a `kind` node for a session with `role` (null:
 *  not logged in). Not being logged in only blocks the admin features here;
 *  the guest-level tabs keep their own "log in first" handling. */
export function featureAccess(kind: AdminNodeKind, role: RepeaterAclRole | null, feature: AdminFeature): FeatureAccess {
  if (!ANSWERS[kind].has(feature)) {
    return { answered: false, allowed: false, reason: `${KIND_LABEL[kind]} ${NOT_ANSWERED[feature]}.` };
  }
  const min = MIN_ROLE[feature];
  if (min !== 'admin') return { answered: true, allowed: true, reason: null };
  if (role === null) return { answered: true, allowed: false, reason: 'Needs an admin login.' };
  if (!roleAtLeast(role, min)) {
    return { answered: true, allowed: false, reason: `Needs an admin login — this one is ${ROLE_LABEL[role]}.` };
  }
  return { answered: true, allowed: true, reason: null };
}

/** How much a telemetry reply carries for this login:
 *  - `base`: battery voltage (and MCU temperature) only — a guest login;
 *  - `full`: every sensor the node's telemetry permissions allow;
 *  - `fullMaybeNoLocation`: a sensor's read-only/read-write login. A sensor
 *    withholds location from a login made with its shared read-only password
 *    (`shared_login`), but not from a client saved in its ACL with that role,
 *    and the login reply doesn't say which this is (SensorMesh.cpp:216-219). */
export type TelemetryScope = 'base' | 'full' | 'fullMaybeNoLocation';

export function telemetryScope(kind: AdminNodeKind, role: RepeaterAclRole): TelemetryScope {
  if (role === 'guest') return 'base';
  if (kind === 'sensor' && role !== 'admin') return 'fullMaybeNoLocation';
  return 'full';
}

/** One line per thing this login can and can't do on this node, for the login
 *  card. Order: most to least privileged. */
export function describeAccess(kind: AdminNodeKind, role: RepeaterAclRole): string[] {
  const out: string[] = [];
  const scope = telemetryScope(kind, role);
  out.push(
    scope === 'base'
      ? 'Telemetry: battery only (guest logins get base telemetry)'
      : scope === 'fullMaybeNoLocation'
        ? 'Telemetry: full, but no location if you logged in with the shared read-only password'
        : 'Telemetry: full',
  );
  if (kind === 'sensor') {
    out.push(
      roleAtLeast(role, 'readOnly') ? 'History (min/avg/max): yes' : 'History (min/avg/max): needs read-only or higher',
    );
  }
  if (kind !== 'room') {
    out.push(
      roleAtLeast(role, 'readOnly')
        ? 'Telemetry subscriptions: yes (repeaters need firmware 1.19, sensors 1.18)'
        : 'Telemetry subscriptions: needs read-only or higher',
    );
  }
  if (kind === 'room') {
    out.push(roleAtLeast(role, 'readWrite') ? 'Posting: yes' : 'Posting: no — guests can only read posts');
  }
  out.push(role === 'admin' ? 'CLI and ACL: yes' : 'CLI and ACL: admin only');
  return out;
}
