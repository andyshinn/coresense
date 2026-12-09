import { Radio } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { truncatedDelta, WATCH_MAX_BYTES, watchSetBytes, watchSetProblem } from '../../../shared/telemetry/subscriptions';
import type { Contact, RepeaterAdminSession } from '../../../shared/types';
import { Checkbox } from '../../components/ui/checkbox';
import { Switch } from '../../components/ui/switch';
import { useNowTick } from '../../hooks/useNowTick';
import { type ApiClient, api } from '../../lib/api';
import { notify } from '../../lib/notify';
import { useStore } from '../../lib/store';
import { selectIsConnected } from '../../lib/store/connection';
import { useTelemetryRequests, useTelemetrySubscription } from '../../lib/telemetry';
import { cn } from '../../lib/utils';
import {
  liveStatusLine,
  MIN_COMPANION_VER_CODE,
  type StatusTone,
  unavailableLabel,
  type WatchRow,
  watchesFromRows,
  watchRows,
} from './liveStatus';
import { META, TelemetryButton } from './ui';

// Live updates for a repeater or sensor: a switch, the thresholds to watch and
// one status line. Deliberately minimal (the real design comes later): it
// reuses the telemetry kit and shadcn primitives and invents no pattern.

const TONE: Record<StatusTone, string> = {
  ok: 'text-cs-trend-up',
  warn: 'text-[rgb(var(--cs-hop-far))]',
  bad: 'text-cs-trend-down',
  off: 'text-cs-text-muted',
};

interface Props {
  contact: Contact;
  client: ApiClient | null;
  session: RepeaterAdminSession | null;
  onLogIn?: () => void;
}

export function LiveUpdates({ contact, client, session, onLogIn }: Props) {
  const sub = useTelemetrySubscription(contact.key);
  const requests = useTelemetryRequests(contact.key);
  const timeFormat = useStore((s) => s.appSettings.timeFormat);
  const verCode = useStore((s) => s.deviceInfo.firmwareVerCode);
  const connected = useStore(selectIsConnected);
  const now = useNowTick(15_000);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  const isSensor = contact.kind === 'sensor';
  // The node's own order matters (humidity hides what follows it), so offer
  // the readings of its newest reply.
  const latest = useMemo(() => requests.find((r) => r.outcome === 'ok' && r.readings.length > 0) ?? null, [requests]);
  const chosen = sub?.wanted ? sub.minDeltas : null;
  const baseRows = useMemo(() => watchRows(latest?.readings ?? null, isSensor, chosen), [latest, isSensor, chosen]);
  const [rows, setRows] = useState<WatchRow[]>(baseRows);
  // Re-seed the form from the node's data while it isn't being edited.
  useEffect(() => {
    if (!editing) setRows(baseRows);
  }, [baseRows, editing]);

  const watches = watchesFromRows(rows);
  const problem = watchSetProblem(watches);
  const bytes = watchSetBytes(watches);

  const companionTooOld = verCode > 0 && verCode < MIN_COMPANION_VER_CODE;
  const guest = session?.aclRole === 'guest';
  const wanted = sub?.wanted ?? false;
  const status = liveStatusLine(sub, timeFormat, now);
  const disabledReason = !client
    ? 'Not connected to the app'
    : companionTooOld
      ? 'Needs companion firmware v1.18 or later: older radios drop pushed telemetry'
      : null;

  const save = async () => {
    if (!client || problem) return;
    setSaving(true);
    try {
      await api.setTelemetrySubscription(client, contact.key, watches);
      setEditing(false);
    } catch (err) {
      notify.error(`Live updates failed: ${(err as Error).message}`, err);
    } finally {
      setSaving(false);
    }
  };

  const stop = async () => {
    if (!client) return;
    setSaving(true);
    try {
      await api.clearTelemetrySubscription(client, contact.key);
      setEditing(false);
    } catch (err) {
      notify.error(`Stopping live updates failed: ${(err as Error).message}`, err);
    } finally {
      setSaving(false);
    }
  };

  const onToggle = (on: boolean) => {
    if (on) setEditing(true);
    else if (wanted) void stop();
    else setEditing(false);
  };

  const setRow = (i: number, patch: Partial<WatchRow>) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <section aria-label="Live updates" className="flex flex-col gap-2 border-b border-cs-border px-3.5 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Radio aria-hidden="true" className="size-3.5 text-cs-text-muted" />
        <label htmlFor="live-updates-switch" className="text-[12px] font-medium text-cs-text">
          Live updates
        </label>
        <Switch
          id="live-updates-switch"
          size="sm"
          checked={wanted || editing}
          // Turning a saved subscription off stays possible on a radio too
          // old to start one, so the preference can always be removed.
          disabled={!client || saving || (!!disabledReason && !wanted)}
          onCheckedChange={onToggle}
          title={disabledReason ?? undefined}
        />
        <span data-testid="live-updates-status" className={cn(META, 'min-w-0 flex-1 truncate', TONE[status.tone])}>
          {disabledReason ?? status.text}
        </span>
        {wanted && !editing && (
          <TelemetryButton onClick={() => setEditing(true)} disabled={!!disabledReason || saving}>
            Thresholds
          </TelemetryButton>
        )}
        {sub?.wanted && sub.phase === 'waitingLogin' && onLogIn && connected && (
          <TelemetryButton onClick={onLogIn}>Log in</TelemetryButton>
        )}
      </div>

      {guest && (wanted || editing) && (
        <p className={cn(META, 'text-cs-text-muted')}>Guest logins can’t subscribe: log in as read-only or admin.</p>
      )}

      {editing && (
        <div className="flex flex-col gap-1.5">
          <p className={cn(META, 'text-cs-text-muted')}>
            The node checks once a minute and pushes when a ticked reading moves by more than its threshold. Thresholds are
            cut to the reading’s resolution. Repeaters need firmware 1.19, sensors 1.18.
          </p>
          <ul className="flex flex-col gap-1">
            {rows.map((r, i) => {
              const id = `watch-${r.candidate.channel}-${r.candidate.type}`;
              const unavailable = r.candidate.unavailable;
              const delta = Number(r.delta);
              const sent = r.checked && Number.isFinite(delta) ? truncatedDelta(r.candidate.type, delta) : null;
              return (
                <li key={id} className={cn('flex items-center gap-2', unavailable && 'opacity-60')}>
                  <Checkbox
                    id={id}
                    checked={r.checked}
                    disabled={!!unavailable}
                    onCheckedChange={(c) => setRow(i, { checked: c === true })}
                  />
                  <label htmlFor={id} className="min-w-0 flex-1 truncate text-[12px] text-cs-text">
                    {r.label}
                    {r.latest && <span className={cn(META, 'ml-2')}>{r.latest}</span>}
                    {unavailable && <span className={cn(META, 'ml-2')}>{unavailableLabel(unavailable)}</span>}
                  </label>
                  {!unavailable && (
                    <>
                      <span className={META}>more than</span>
                      <input
                        aria-label={`Threshold for ${r.label}`}
                        type="number"
                        min={0}
                        step="any"
                        value={r.delta}
                        disabled={!r.checked}
                        onChange={(e) => setRow(i, { delta: e.target.value })}
                        className="h-7 w-20 rounded-md border border-cs-border-strong bg-cs-bg-3 px-2 text-right font-mono text-[12px] text-cs-text disabled:opacity-50"
                      />
                      <span className={cn(META, 'w-8')}>{r.unit}</span>
                      {sent !== null && sent !== delta && (
                        <span className={META} title="The firmware truncates thresholds to the reading's resolution">
                          sent as {sent}
                        </span>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className={cn(META, problem && watches.length > 0 && 'text-cs-trend-down')}>
              {problem && watches.length > 0 ? problem : `${bytes}/${WATCH_MAX_BYTES} bytes`}
            </span>
            <span className="ml-auto flex gap-2">
              <TelemetryButton onClick={() => setEditing(false)} disabled={saving}>
                Cancel
              </TelemetryButton>
              <TelemetryButton
                variant="primary"
                onClick={() => void save()}
                disabled={!!problem || saving || !!disabledReason}
              >
                {wanted ? 'Update thresholds' : 'Start live updates'}
              </TelemetryButton>
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
