// Per-repeater admin auth read-model. The library owns the login round-trip
// and the tag/prefix correlation of mesh-side replies; SessionAdapter mirrors
// each login/logout result in here so the HTTP API can report who we are
// logged in to without reaching into the session.
//
// A login belongs to the link that carried it, so SessionAdapter empties the
// store whenever that link ends or a new one starts (the library's
// `transportState` edges) and when the session itself stops — the same points
// at which the library drops its own admin state (resetAdmin). Without that,
// GET /api/repeater/:key/session kept reporting "logged in" after the radio
// went away, and even after a different radio connected (#72).

import type { RepeaterAclRole } from '../../shared/types';

export type AdminMode = 'local' | 'remote';
/** The ACL role the login was granted (meshcore-ts LoginSuccess.role). */
export type AdminRole = RepeaterAclRole;

export interface AdminSessionState {
  contactKey: string;
  publicKeyHex: string;
  mode: AdminMode;
  role: AdminRole;
  permissionsBits: number;
  aclPermissionsBits: number | null;
  /** `aclPermissionsBits` decoded into a role name; null when the login reply
   *  carried no ACL byte. Decoded in the main process because the renderer
   *  cannot import meshcore-ts. */
  aclRole: RepeaterAclRole | null;
  firmwareVerLevel: number | null;
  loggedInAt: number;
}

export class AdminSessionStore {
  private readonly sessions = new Map<string, AdminSessionState>();

  getSession(contactKey: string): AdminSessionState | null {
    return this.sessions.get(contactKey) ?? null;
  }

  setSession(state: AdminSessionState): void {
    this.sessions.set(state.contactKey, state);
  }

  clearSession(contactKey: string): void {
    this.sessions.delete(contactKey);
  }

  clearAll(): void {
    this.sessions.clear();
  }
}

export const adminSessions = new AdminSessionStore();
