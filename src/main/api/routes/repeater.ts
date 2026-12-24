import { Errors, Protocol } from '@andyshinn/meshcore-ts';
import type { Context, Hono } from 'hono';
import type {
  ApiErrorBody,
  RepeaterAclResponse,
  RepeaterCliResponse,
  RepeaterLoginResponse,
  RepeaterNeighboursResponse,
  RepeaterOwnerResponse,
  RepeaterSavedPasswordResponse,
  RepeaterSessionResponse,
  RepeaterTraceResponse,
} from '../../../shared/api/contract';
import {
  repeaterCliBodySchema,
  repeaterLoginBodySchema,
  repeaterNeighboursBodySchema,
  repeaterTraceBodySchema,
} from '../../../shared/api/schemas';
import { errorMessage } from '../../../shared/errors';
import { adminSessions } from '../../bridge/adminSession';
import { bus } from '../../events/bus';
import { child } from '../../log';
import { protocolSession } from '../../protocol';
import {
  forgetPassword,
  getSavedPassword,
  hasSavedPassword,
  savedPasswordsAvailable,
  savePassword,
} from '../../repeater-admin/savedPasswords';
import { noteHeard } from '../../state/contactSync';
import {
  type MeshLockHolder,
  type MeshLockOwner,
  meshLockHolder,
  radioBusyBody,
  tryAcquireMeshLock,
  withMeshLock,
} from '../../telemetry/meshLock';
import { noteRepeaterLogin } from '../../telemetry/subscriptions';
import { readJson } from '../body';
import { fail503 } from '../errors';

const log = child('repeater-routes');

/** How long a status request holds the mesh lock while its reply is out. The
 *  library doesn't surface RESP_SENT's estimated timeout for status requests,
 *  so this is the telemetry fallback figure; a reply that lands later is
 *  still broadcast, it just no longer keeps other requests out. */
export const STATUS_LOCK_HOLD_MS = 15_000;

/** Bare lowercase 64-hex node key from a `c:`-prefixed or bare contact key. */
const bareNodeKey = (contactKey: string) => (contactKey.startsWith('c:') ? contactKey.slice(2) : contactKey).toLowerCase();

/** Keep the status request's lock until that node's status reply arrives, the
 *  hold deadline passes or the link drops, whichever comes first. */
function holdUntilStatusReply(nodeKey: string, release: () => void): void {
  const done = () => {
    clearTimeout(timer);
    bus.off('repeaterStatus', onStatus);
    bus.off('transportState', onTransport);
    release();
  };
  const onStatus = (snap: { contactKey: string }) => {
    if (bareNodeKey(snap.contactKey) === nodeKey) done();
  };
  const onTransport = (state: string) => {
    if (state !== 'connected') done();
  };
  const timer = setTimeout(done, STATUS_LOCK_HOLD_MS);
  timer.unref?.();
  bus.on('repeaterStatus', onStatus);
  bus.on('transportState', onTransport);
}

/** Run an awaited admin request under the radio-wide mesh lock
 *  (telemetry/meshLock.ts): the companion firmware keeps one pending request,
 *  so a second one would silently kill the reply the first is waiting for.
 *  Resolves the 409 `radio_busy` response when the lock is held, otherwise
 *  whatever `fn` returns. */
async function underMeshLock(
  c: Context,
  owner: MeshLockOwner,
  contactKey: string,
  fn: () => Promise<Response>,
): Promise<Response> {
  const res = await withMeshLock(owner, bareNodeKey(contactKey), fn);
  return res.busy ? c.json(radioBusyBody(res.busy), 409) : res.value;
}

export function registerRepeaterRoutes(api: Hono): void {
  // Repeater admin: request a status snapshot from a contact. Synchronous
  // response = "did the radio accept the write"; the snapshot itself arrives
  // as a separate WS push event after the mesh round-trip. It takes the mesh
  // lock like the awaited requests and keeps it past the 200 until the reply
  // or a deadline: the radio tracks one pending mesh request, so a telemetry
  // request sent in that window would silently cost this reply, and a status
  // request sent while telemetry is out would cost telemetry its reply (#78).
  // Telemetry lives in routes/telemetry.ts.
  api.post('/api/repeater/:key/status', async (c) => {
    const key = c.req.param('key');
    const nodeKey = bareNodeKey(key);
    const release = tryAcquireMeshLock('status', nodeKey);
    if (!release) return c.json(radioBusyBody(meshLockHolder() as MeshLockHolder), 409);
    const result = await protocolSession()
      .sendStatusReq(key)
      .catch((err: unknown) => ({ ok: false as const, error: errorMessage(err) }));
    if (!result.ok) {
      release();
      return c.json({ error: result.error }, 503);
    }
    holdUntilStatusReply(nodeKey, release);
    return c.json({ ok: true });
  });

  // Repeater admin: full session-bearing flow. Login/logout track state in the
  // adminSessions store; ACL / neighbours / owner-info / CLI awaits the mesh
  // round-trip and returns the parsed result inline (5-30s typical). Each of
  // those awaited requests holds the radio-wide mesh lock and answers 409
  // `radio_busy` while another one (telemetry included) holds it.
  api.get('/api/repeater/:key/session', (c) => {
    const key = c.req.param('key');
    return c.json({ session: adminSessions.getSession(key) } satisfies RepeaterSessionResponse);
  });

  api.post('/api/repeater/:key/login', async (c) => {
    const key = c.req.param('key');
    const body = await readJson(c, repeaterLoginBodySchema);
    let password: string;
    let passwordSaved: boolean | undefined;
    if ('useSaved' in body) {
      const saved = await getSavedPassword(key);
      if (saved === null) {
        return c.json(
          { error: 'No password is saved for this node', code: 'no_saved_password' } satisfies ApiErrorBody,
          404,
        );
      }
      password = saved;
    } else {
      password = body.password;
      // Saved on submit, whatever the login's outcome (a wrong password just
      // times out, so there's no reliable "it worked" to wait for).
      if (body.remember && password) {
        try {
          await savePassword(key, password);
          passwordSaved = true;
        } catch (err) {
          log.warn(`could not save the password for ${key}: ${errorMessage(err)}`);
          passwordSaved = false;
        }
      }
    }
    return underMeshLock(c, 'login', key, async () => {
      try {
        const result = await protocolSession().repeaterLogin(key, password);
        // Restores the node's live telemetry, if wanted; it queues for the
        // mesh lock this login still holds.
        noteRepeaterLogin(key);
        return c.json({
          ok: true,
          session: adminSessions.getSession(key),
          login: result,
          ...(passwordSaved === undefined ? {} : { passwordSaved }),
        } satisfies RepeaterLoginResponse);
      } catch (err) {
        // The companion matches a login reply by key prefix alone, so the
        // node's telemetry push (or its reply to a SUBSCRIBE) took its place.
        if (err instanceof Errors.TelemetryPushAsLoginError) {
          return c.json(
            {
              error: 'The node’s telemetry push answered the login: log in again',
              code: 'telemetry_push_as_login',
            } satisfies ApiErrorBody,
            409,
          );
        }
        return fail503(c, err);
      }
    });
  });

  // Remembered login password. Only presence is ever answered; the plaintext
  // stays in main (repeater-admin/savedPasswords.ts).
  api.get('/api/repeater/:key/saved-password', async (c) => {
    const key = c.req.param('key');
    const [saved, available] = await Promise.all([hasSavedPassword(key), savedPasswordsAvailable()]);
    return c.json({ saved, available } satisfies RepeaterSavedPasswordResponse);
  });

  api.delete('/api/repeater/:key/saved-password', async (c) => {
    const key = c.req.param('key');
    try {
      await forgetPassword(key);
    } catch (err) {
      return fail503(c, err);
    }
    return c.json({ saved: false, available: await savedPasswordsAvailable() } satisfies RepeaterSavedPasswordResponse);
  });

  api.post('/api/repeater/:key/logout', async (c) => {
    const key = c.req.param('key');
    try {
      await protocolSession().repeaterLogout(key);
      return c.json({ ok: true });
    } catch (err) {
      return fail503(c, err);
    }
  });

  api.post('/api/repeater/:key/acl', async (c) => {
    const key = c.req.param('key');
    return underMeshLock(c, 'acl', key, async () => {
      try {
        const entries = await protocolSession().repeaterRequestAcl(key);
        return c.json({ ok: true, entries } satisfies RepeaterAclResponse);
      } catch (err) {
        return fail503(c, err);
      }
    });
  });

  api.post('/api/repeater/:key/neighbours', async (c) => {
    const key = c.req.param('key');
    const body = await readJson(c, repeaterNeighboursBodySchema, { optional: true });
    return underMeshLock(c, 'neighbours', key, async () => {
      try {
        const page = await protocolSession().repeaterRequestNeighbours(key, body);
        return c.json({ ok: true, page } satisfies RepeaterNeighboursResponse);
      } catch (err) {
        return fail503(c, err);
      }
    });
  });

  api.post('/api/repeater/:key/owner', async (c) => {
    const key = c.req.param('key');
    return underMeshLock(c, 'owner', key, async () => {
      try {
        const info = await protocolSession().repeaterRequestOwnerInfo(key);
        return c.json({ ok: true, info } satisfies RepeaterOwnerResponse);
      } catch (err) {
        return fail503(c, err);
      }
    });
  });

  api.post('/api/repeater/:key/cli', async (c) => {
    const key = c.req.param('key');
    const body = await readJson(c, repeaterCliBodySchema);
    // Defaults to a reply-expecting send; only an explicit false opts out.
    const expectReply = body.expectReply !== false;
    // A v1.19 node drops a CLI text holding a control character without a
    // reply, and meshcore-ts 0.12.0 refuses it before writing; say so up front
    // rather than as a transport failure, and without taking the mesh lock.
    const refused = Protocol.refusedTextError(body.command, 'CLI command');
    if (refused) return c.json({ error: refused, code: 'text_refused' } satisfies ApiErrorBody, 422);
    return underMeshLock(c, 'cli', key, async () => {
      try {
        // Forward the HTTP request's own AbortSignal: if the client aborts (repeater
        // switch / unmount), the library deletes its pendingCli entry rather than
        // holding it for the full CLI_REPLY_TIMEOUT_MS (§5.1, §7.1).
        const reply = await protocolSession().repeaterSendCli(key, body.command, {
          expectReply,
          signal: c.req.raw.signal,
        });
        if (!expectReply) return c.json({ ok: true, sent: true } satisfies RepeaterCliResponse, 202);
        // The reply packet came from this repeater — the lib correlates pending
        // CLI sends by the sender's pubkey prefix, so a resolved reply is a real
        // reception from `key` and not a guess (#45 item 9).
        noteHeard(key);
        return c.json({ ok: true, reply } satisfies RepeaterCliResponse, 200);
      } catch (err) {
        // Coerce defensively: a non-Error rejection (thrown string, or an object
        // without a string `.message`) would make `.includes(...)` throw and mask
        // the real failure as an opaque 500.
        const message = errorMessage(err);
        // Classified once, here, so the renderer switches on `code` alone. The
        // library only reports these as message text: a lapsed reply rejects with
        // `CLI command timed out after <ms>ms` (§7.1), and a newer command to the
        // same repeater rejects the older one with `superseded by newer CLI
        // command` (§5.4). Anything else is a transport-tier failure, including
        // the radio refusing the send itself (since meshcore-ts 0.12.0 a
        // ProtocolError at once, e.g. NOT_FOUND / TABLE_FULL, whose message
        // names the reason).
        if (message.includes('timed out after')) {
          return c.json({ error: message, code: 'cli_timeout' } satisfies ApiErrorBody, 504);
        }
        if (message.includes('superseded by newer CLI command')) {
          return c.json({ error: message, code: 'cli_superseded' } satisfies ApiErrorBody, 503);
        }
        return c.json({ error: message, code: 'transport' } satisfies ApiErrorBody, 503);
      }
    });
  });

  api.post('/api/repeater/:key/trace', async (c) => {
    const key = c.req.param('key');
    const body = await readJson(c, repeaterTraceBodySchema);
    const params = { tag: body.tag, authCode: body.authCode ?? 0, flags: body.flags, pathHex: body.pathHex };
    // Under the mesh lock although firmware keeps trace out of the pending
    // slot: its RESP_SENT can be swapped with a telemetry request's (see
    // telemetry/meshLock.ts).
    return underMeshLock(c, 'trace', key, async () => {
      try {
        const trace = await protocolSession().repeaterTracePath(params);
        // A returned trace means the node at the end of `pathHex` turned the
        // packet around. TRACE_DATA itself carries only per-hop HASHES, so the
        // identity comes from the caller's own `:key` — the contact it asked to
        // trace. Attribution is therefore only as good as that assertion, which
        // is why it lives here rather than in the decode path (#45 item 9).
        noteHeard(key);
        return c.json({ ok: true, trace } satisfies RepeaterTraceResponse);
      } catch (err) {
        return fail503(c, err);
      }
    });
  });
}
