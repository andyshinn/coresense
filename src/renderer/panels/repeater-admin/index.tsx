import {
  Activity,
  ListTree,
  LogIn,
  LogOut,
  MessageSquare,
  Radio,
  ShieldCheck,
  Spline,
  SquareTerminal,
  ThermometerSun,
  Users,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { type AdminFeature, adminNodeKind, featureAccess } from '../../../shared/repeater-admin/access';
import type { Contact, RepeaterAdminSession } from '../../../shared/types';
import { RssiChip } from '../../components/RssiChip';
import { api } from '../../lib/api';
import { useApiClient } from '../../lib/apiClientContext';
import { notify } from '../../lib/notify';
import { type RepeaterAdminTab, selectIsConnected, useStore } from '../../lib/store';
import { AclTab } from './AclTab';
import { ACL_ROLE_LABEL } from './aclRole';
import { CliTab } from './CliTab';
import { loadPendingReboot, savePendingReboot } from './cli/lib/persistence';
import { clearIfHeard, EMPTY_REBOOT, RebootHeaderChip, type RebootPendingState, RebootTabDot } from './cli/RebootPending';
import { LoginTab } from './LoginTab';
import { NeighboursTab } from './NeighboursTab';
import { OwnerTab } from './OwnerTab';
import { PathTab } from './PathTab';
import { StatusTab } from './StatusTab';
import { TelemetryTab } from './TelemetryTab';

type TabId = RepeaterAdminTab;

interface Props {
  contact: Contact;
}

const TABS: Array<{
  id: TabId;
  label: string;
  icon: typeof Radio;
  /** The request family behind the tab. The tab is hidden on a node kind whose
   *  firmware never answers it, and disabled when the session's role can't use
   *  it (shared/repeater-admin/access.ts). Absent: always available. */
  feature?: AdminFeature;
  /** Show the role gate as a disabled tab. The CLI tab stays open instead: its
   *  prompt explains the gate and links to the login. */
  disableWhenDenied?: boolean;
}> = [
  { id: 'login', label: 'Login', icon: LogIn },
  { id: 'path', label: 'Path', icon: Spline },
  { id: 'status', label: 'Status', icon: Activity, feature: 'status' },
  { id: 'telemetry', label: 'Telemetry', icon: ThermometerSun, feature: 'telemetry' },
  { id: 'acl', label: 'ACL', icon: ShieldCheck, feature: 'acl', disableWhenDenied: true },
  { id: 'neighbours', label: 'Neighbours', icon: Users, feature: 'neighbours' },
  { id: 'owner', label: 'Owner', icon: ListTree, feature: 'owner' },
  { id: 'cli', label: 'CLI', icon: SquareTerminal, feature: 'cli' },
];

export function RepeaterAdmin({ contact }: Props) {
  const client = useApiClient();
  const [tab, setTab] = useState<TabId>('login');
  const pendingTab = useStore((s) => s.repeaterAdminTab);
  const setRepeaterAdminTab = useStore((s) => s.setRepeaterAdminTab);
  const setRepeaterAdminActiveTab = useStore((s) => s.setRepeaterAdminActiveTab);

  // Publish the open tab so the right rail can show the Neighbours list section
  // when this panel is on the Neighbours tab. Clear it when the panel unmounts.
  useEffect(() => {
    setRepeaterAdminActiveTab(tab);
    return () => setRepeaterAdminActiveTab(null);
  }, [tab, setRepeaterAdminActiveTab]);

  // Apply a deep-link target requested by the contact-detail panel, then clear
  // it so a later manual tab change isn't reverted. Runs whether the panel was
  // just mounted (navigated in) or was already showing this repeater.
  useEffect(() => {
    if (pendingTab) {
      setTab(pendingTab);
      setRepeaterAdminTab(null);
    }
  }, [pendingTab, setRepeaterAdminTab]);
  const [session, setLocalSession] = useState<RepeaterAdminSession | null>(null);
  const bumpSessionRev = useStore((s) => s.bumpRepeaterAdminSessionRev);
  // Every session change goes through here so the rail's Telemetry login hint,
  // which can't see this local state, re-reads it (store.repeaterAdminSessionRev).
  const setSession = useCallback(
    (next: RepeaterAdminSession | null) => {
      setLocalSession(next);
      bumpSessionRev();
    },
    [bumpSessionRev],
  );
  const [sessionChecked, setSessionChecked] = useState(false);
  const [pending, setPendingState] = useState<RebootPendingState>(EMPTY_REBOOT);

  // Load per-repeater reboot-pending on mount / contact change, and clear it if
  // the node has been heard since the reboot was sent (the only real evidence).
  useEffect(() => {
    const loaded = clearIfHeard(loadPendingReboot(contact.publicKeyHex), contact.lastSeenMs);
    setPendingState(loaded);
    savePendingReboot(contact.publicKeyHex, loaded);
  }, [contact.publicKeyHex, contact.lastSeenMs]);

  const setPending = useCallback(
    (next: RebootPendingState) => {
      setPendingState(next);
      savePendingReboot(contact.publicKeyHex, next);
    },
    [contact.publicKeyHex],
  );

  // Entering the CLI tab re-surfaces the tier-one strip: a dismissed
  // reboot-pending demotes to the header chip / tab dot everywhere else, but
  // opening the tab itself is an implicit "show me" that should undo the
  // dismissal.
  useEffect(() => {
    if (tab === 'cli' && pending.dismissed && pending.settings.length > 0) {
      setPending({ ...pending, dismissed: false });
    }
  }, [tab, pending, setPending]);

  // Fetch existing session on mount + when the contact changes — admin auth
  // can persist across panel switches as long as the radio stays connected.
  // Re-read whenever the link comes up or goes down too: main ends every admin
  // session with the link that authenticated it (#72), and login/logout are
  // the only other things that move this state, so nothing else would tell
  // the panel it is no longer logged in.
  const connected = useStore(selectIsConnected);
  // biome-ignore lint/correctness/useExhaustiveDependencies: connected only triggers a re-read
  useEffect(() => {
    setSessionChecked(false);
    if (!client) {
      setSession(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const res = await api.repeaterSession(client, contact.key);
        if (!cancelled) {
          setSession(res.session);
          setSessionChecked(true);
        }
      } catch {
        // non-fatal
        if (!cancelled) setSessionChecked(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, contact.key, setSession, connected]);

  const isAdmin = session?.role === 'admin';
  const nodeKind = adminNodeKind(contact.kind) ?? 'repeater';
  const tabs = TABS.map((t) => {
    const access = t.feature ? featureAccess(nodeKind, session?.role ?? null, t.feature) : null;
    return {
      ...t,
      hidden: access ? !access.answered : false,
      disabled: !!(access && t.disableWhenDenied && !access.allowed),
      reason: access?.reason ?? null,
    };
  }).filter((t) => !t.hidden);
  const setRoomAdminKey = useStore((s) => s.setRoomAdminKey);

  // A deep link (or a tab kept across a contact switch) can name a tab this
  // kind of node doesn't have — e.g. Neighbours on a sensor. Fall back to Login.
  const tabShown = tabs.some((t) => t.id === tab);
  useEffect(() => {
    if (!tabShown) setTab('login');
  }, [tabShown]);

  const onLogout = async () => {
    if (!client) return;
    try {
      await api.repeaterLogout(client, contact.key);
      setSession(null);
      notify.success('Logged out');
    } catch (err) {
      notify.failure('Logout', err);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b border-cs-border bg-cs-bg-2 px-4 py-2.5">
        <Radio size={14} aria-hidden="true" className="text-cs-text-muted" />
        <div className="flex flex-col">
          <h2 className="font-medium leading-tight text-cs-text">{contact.name}</h2>
          <span className="font-mono text-[10px] text-cs-text-dim">
            {contact.kind}
            {session ? ` · ${ACL_ROLE_LABEL[session.role]} (${session.mode})` : ''}
          </span>
        </div>
        {contact.rssi != null && <RssiChip rssi={contact.rssi} hops={contact.hops} className="ml-3" />}
        {pending.settings.length > 0 && pending.dismissed ? (
          <RebootHeaderChip
            count={pending.settings.length}
            onClick={() => {
              setTab('cli');
              setPending({ ...pending, dismissed: false });
            }}
          />
        ) : null}
        {contact.kind === 'room' && (
          // A room is a chat surface first; this panel is opened from the
          // contact card's Remote mgmt and closes back to the conversation.
          <button
            type="button"
            onClick={() => setRoomAdminKey(null)}
            className="ml-auto flex items-center gap-1 rounded border border-cs-border bg-cs-bg-3 px-2 py-0.5 text-[11px] text-cs-text-muted transition-colors hover:bg-cs-accent-soft/30 hover:text-cs-text"
            title="Back to the room's posts"
          >
            <MessageSquare size={11} aria-hidden="true" />
            <span className="hidden md:inline">Posts</span>
          </button>
        )}
        {session && (
          <button
            type="button"
            onClick={onLogout}
            className={`${contact.kind === 'room' ? '' : 'ml-auto '}flex items-center gap-1 rounded border border-cs-border bg-cs-bg-3 px-2 py-0.5 text-[11px] text-cs-text-muted transition-colors hover:bg-cs-accent-soft/30 hover:text-cs-text`}
            title="Logout"
          >
            <LogOut size={11} aria-hidden="true" />
            <span className="hidden md:inline">Logout</span>
          </button>
        )}
      </header>

      <nav className="flex shrink-0 gap-0.5 border-b border-cs-border bg-cs-bg-2 px-2">
        {tabs.map((t) => {
          const Icon = t.icon;
          const disabled = t.disabled;
          const active = tab === t.id;
          return (
            <button
              type="button"
              key={t.id}
              disabled={disabled}
              onClick={() => setTab(t.id)}
              title={disabled && t.reason ? `${t.label} — ${t.reason}` : t.label}
              className={`flex items-center gap-1 px-2 py-1.5 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                active ? 'border-b border-cs-accent text-cs-text' : 'text-cs-text-muted hover:text-cs-text'
              }`}
            >
              <Icon size={11} aria-hidden="true" />
              <span className="hidden md:inline">{t.label}</span>
              {t.id === 'cli' && pending.settings.length > 0 && pending.dismissed ? <RebootTabDot /> : null}
            </button>
          );
        })}
      </nav>

      {/* Key the tab body on the contact so switching repeaters remounts the
          active tab and drops any locally-held fetch state (owner info, ACL,
          CLI history). Otherwise the same tab instance is reused across
          repeaters and shows the previous one's data. Tab selection + session
          live in the parent and survive the switch. */}
      <div key={contact.key} className="flex-1 overflow-hidden">
        {tab === 'login' && <LoginTab contact={contact} session={session} onSession={setSession} />}
        {tab === 'path' && <PathTab contact={contact} />}
        {tab === 'status' && <StatusTab contact={contact} />}
        {tab === 'telemetry' && <TelemetryTab contact={contact} client={client} session={session} />}
        {tab === 'acl' && <AclTab contact={contact} disabled={!isAdmin} />}
        {tab === 'neighbours' && <NeighboursTab contact={contact} />}
        {tab === 'owner' && <OwnerTab contact={contact} />}
        {tab === 'cli' && (
          <CliTab
            contact={contact}
            session={session}
            sessionChecked={sessionChecked}
            pending={pending}
            onPending={setPending}
          />
        )}
      </div>
    </div>
  );
}
