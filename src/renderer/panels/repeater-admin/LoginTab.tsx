import { useEffect, useState } from 'react';
import type { RepeaterSavedPasswordResponse } from '../../../shared/api/contract';
import { formatHops } from '../../../shared/contacts/discovered';
import { adminNodeKind, BLANK_LOGIN, describeAccess } from '../../../shared/repeater-admin/access';
import type { Contact, RepeaterAdminSession } from '../../../shared/types';
import { RelativeTime } from '../../components/RelativeTime';
import { useBusyAction } from '../../hooks/useBusyAction';
import { api } from '../../lib/api';
import { useApiClient } from '../../lib/apiClientContext';
import { notify } from '../../lib/notify';
import { RADIO_BUSY_HINT, useRadioBusy } from '../../lib/telemetry';
import { ACL_ROLE_LABEL, formatPermissions } from './aclRole';

interface Props {
  contact: Contact;
  session: RepeaterAdminSession | null;
  onSession: (s: RepeaterAdminSession | null) => void;
}

/** The reach suffix from the contact's path state — matches meshcore_py's
 *  effective ("Direct / Flood / N hops"). Keyed off `contact.hops` (the value
 *  meshcore-ts derives from out_path): undefined = out_path unknown (0xFF) →
 *  Flood, 0 = a known direct route → Direct, N ≥ 1 → N hops.
 *
 *  Shares the app-wide formatter so the wording can't drift from the Contact
 *  Manager's; `direct` is overridden because this label follows meshcore_py's
 *  vocabulary, where a known 0-hop route reads "Direct" rather than "0 hops". */
function deriveReach(contact: Contact): string {
  if (contact.preferDirect) return 'Direct';
  return formatHops(contact.hops, { direct: 'Direct' });
}

/** Live login-button label. What a blank password does depends on the node
 *  kind (BLANK_LOGIN); on a repeater it's a guest login — on a flood-routed
 *  contact that's the bootstrap that installs the out_path and adds us to the
 *  repeater's ACL. */
function deriveLoginLabel(contact: Contact, blank: boolean): string {
  const kind = adminNodeKind(contact.kind) ?? 'repeater';
  return `${blank ? BLANK_LOGIN[kind].button : 'Log In'} · ${deriveReach(contact)}`;
}

const LOOKUP_FAILED: RepeaterSavedPasswordResponse = { saved: false, available: false };

export function LoginTab({ contact, session, onSession }: Props) {
  const client = useApiClient();
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  // Whether main holds a saved password for this node (never the password
  // itself) and whether OS encryption is there to save one. Null until known;
  // a failed lookup reads as "nothing saved, can't save".
  const [saved, setSaved] = useState<RepeaterSavedPasswordResponse | null>(null);
  const lookupPending = saved === null;
  const locked = saved?.saved === true;
  // A telemetry request holds the radio; a login now would kill its reply.
  const radioBusy = useRadioBusy();

  useEffect(() => {
    if (!client) return;
    let live = true;
    api.repeaterSavedPassword(client, contact.key).then(
      (res) => live && setSaved(res),
      () => live && setSaved(LOOKUP_FAILED),
    );
    return () => {
      live = false;
    };
  }, [client, contact.key]);

  const [login, busy] = useBusyAction(async () => {
    // Until the lookup answers we can't tell a saved-password login from a
    // blank (guest / saved-ACL) one.
    if (!client || radioBusy || lookupPending) return;
    const saving = !locked && remember && password.length > 0;
    let result: Awaited<ReturnType<typeof api.repeaterLogin>>;
    try {
      result = await api.repeaterLogin(client, contact.key, locked ? null : password, { remember: saving });
    } finally {
      // The password is saved on submit, even when the login itself fails.
      if (saving) {
        setPassword('');
        setRemember(false);
        void api.repeaterSavedPassword(client, contact.key).then(setSaved, () => {});
      }
    }
    if (result.passwordSaved === false) notify.error('Could not save the password: OS encryption is unavailable');
    onSession(result.session);
    const via =
      result.login.effective === 'direct'
        ? 'direct'
        : result.login.effective === 'path'
          ? `${Math.max(1, Math.floor((contact.outPathHex ?? '').length / 2 / (contact.outPathHashSize ?? 2)))} hop`
          : 'flood';
    const role = result.session?.role ?? result.login.role;
    notify.success(`Logged in as ${ACL_ROLE_LABEL[role]} · ${via}`);
    setPassword('');
  }, 'Login');

  const [forget, forgetting] = useBusyAction(async () => {
    if (!client) return;
    setSaved(await api.forgetRepeaterPassword(client, contact.key));
  }, 'Forget password');

  const kind = adminNodeKind(contact.kind);
  const access = session && kind ? describeAccess(kind, session.role) : [];

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void login();
  };

  return (
    <div className="flex h-full flex-col gap-4 overflow-auto p-4">
      {session && (
        <section className="rounded border border-cs-border bg-cs-bg-2 p-3 text-[12px]">
          <header className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-cs-text-muted">
            Active session
          </header>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5">
            <dt className="text-cs-text-muted">Role</dt>
            <dd className="text-cs-text">{ACL_ROLE_LABEL[session.role]}</dd>
            <dt className="text-cs-text-muted">Mode</dt>
            <dd className="font-mono text-cs-text">{session.mode}</dd>
            <dt className="text-cs-text-muted">Permissions</dt>
            <dd className="font-mono text-cs-text">{formatPermissions(session.permissionsBits)}</dd>
            {session.aclPermissionsBits !== null && (
              <>
                {/* The raw byte stays visible because it is the only place
                    reserved bits above the 2-bit role mask show up; the decoded
                    role is what the repeater actually enforces. */}
                <dt className="text-cs-text-muted">ACL perms</dt>
                <dd className="font-mono text-cs-text">
                  {formatPermissions(session.aclPermissionsBits)}
                  {session.aclRole !== null && (
                    <span className="ml-2 font-sans text-cs-text-muted">{ACL_ROLE_LABEL[session.aclRole]}</span>
                  )}
                </dd>
              </>
            )}
            {session.firmwareVerLevel !== null && (
              <>
                <dt className="text-cs-text-muted">Firmware ver</dt>
                <dd className="font-mono text-cs-text">{session.firmwareVerLevel}</dd>
              </>
            )}
            <dt className="text-cs-text-muted">Since</dt>
            <dd className="font-mono text-cs-text">
              <RelativeTime ts={session.loggedInAt} />
            </dd>
          </dl>
          {access.length > 0 && (
            <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] text-cs-text-muted">
              {access.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      <form onSubmit={onSubmit} className="flex flex-col gap-2">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-cs-text-muted">
          {session ? 'Re-authenticate' : 'Login'}
        </h3>

        <input
          type="password"
          aria-label="Password"
          value={locked ? '' : password}
          onChange={(e) => {
            setPassword(e.target.value);
            if (!e.target.value) setRemember(false);
          }}
          disabled={locked}
          placeholder={locked ? 'Password saved' : BLANK_LOGIN[adminNodeKind(contact.kind) ?? 'repeater'].placeholder}
          className="rounded border border-cs-border bg-cs-bg-2 px-2 py-1 font-mono text-[12px] text-cs-text disabled:cursor-not-allowed disabled:opacity-60"
        />

        {locked ? (
          <button
            type="button"
            onClick={() => void forget()}
            disabled={!client || forgetting || busy}
            className="self-start text-[11px] text-cs-text-muted underline hover:text-cs-text disabled:cursor-not-allowed disabled:opacity-50"
          >
            Forget saved password
          </button>
        ) : (
          saved?.available && (
            <label className="flex items-center gap-1.5 self-start text-[11px] text-cs-text-muted">
              <input
                type="checkbox"
                checked={remember}
                disabled={password.length === 0}
                onChange={(e) => setRemember(e.target.checked)}
              />
              Remember password
            </label>
          )
        )}

        <button
          type="submit"
          disabled={!client || busy || radioBusy || lookupPending}
          title={radioBusy ? RADIO_BUSY_HINT : undefined}
          className="self-start rounded border border-cs-border bg-cs-accent-soft/30 px-3 py-1 text-[12px] text-cs-text transition-colors hover:bg-cs-accent-soft/50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? 'Logging in…' : deriveLoginLabel(contact, !locked && password.length === 0)}
        </button>
      </form>

      <p className="max-w-prose text-[11px] text-cs-text-dim">
        Login always goes out as CMD_SEND_LOGIN — the radio routes it Direct when this contact has an out_path and Floods it
        when it doesn't, so a flood-routed repeater's reply installs the multi-hop path and adds us to its ACL.{' '}
        {BLANK_LOGIN[adminNodeKind(contact.kind) ?? 'repeater'].explain} A 1.19 repeater or sensor's read-only password gives
        full telemetry and subscriptions; a room's password lets you post. Only the admin password unlocks the CLI and the
        ACL.
      </p>
    </div>
  );
}
