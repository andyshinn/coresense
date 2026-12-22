import { useCallback, useEffect, useRef, useState } from 'react';
import { GPS_FIRST_FIX_TIMEOUT_MAX_SEC, GPS_PERIOD_MAX_SEC } from '../../../../shared/types';
import { NumberInput } from '../../../components/settings/Field';
import { Button } from '../../../components/ui/button';
import { KeyValueRow } from '../../../components/ui/KeyValueRow';
import {
  describeFixDetail,
  describeFixPosition,
  describeFixStats,
  describeStatus,
  type GpsReceiverView,
  preGateGpsReceiver,
  viewForError,
} from '../../../features/gps/receiver';
import { useValueDraft } from '../../../hooks/useValueDraft';
import { type ApiClient, api } from '../../../lib/api';
import { notify } from '../../../lib/notify';
import { useStore } from '../../../lib/store';

/** A number field with its own Set button: the CLI takes one value per call. */
function SecondsSetting({
  label,
  hint,
  value,
  max,
  disabled,
  onSet,
}: {
  label: string;
  hint: string;
  value: number;
  max: number;
  disabled: boolean;
  onSet: (seconds: number) => Promise<void>;
}) {
  const [draft, setDraft] = useValueDraft(value);
  const valid = Number.isInteger(draft) && draft >= 0 && draft <= max;
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <span className="min-w-0">
        <span className="block text-[10px] uppercase tracking-wider text-cs-text-muted">{label}</span>
        <span className="block text-[11px] text-cs-text-dim">{hint}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        <NumberInput value={draft} min={0} max={max} step={1} suffix="s" disabled={disabled} onChange={setDraft} />
        <Button
          variant="outline"
          size="xs"
          disabled={disabled || !valid || draft === value}
          onClick={() => void onSet(draft)}
        >
          Set
        </Button>
      </span>
    </div>
  );
}

/**
 * The radio's GPS receiver as its own CLI reports it (companion firmware
 * 1.19+): state, fix, period, first-fix timeout, time-to-first-fix stats and
 * the driver's diagnostics, with "get a fix now" and "sync clock". Read once
 * when shown and after each action; Refresh reads again. Minimal on purpose:
 * the real design comes later.
 */
export function GpsReceiverBlock({ client }: { client: ApiClient }) {
  const firmwareVerCode = useStore((s) => s.deviceInfo.firmwareVerCode);
  // Re-read when the switch flips, here or on the radio (the settings poll).
  const gpsEnabled = useStore((s) => s.gpsConfig.enabled);
  const [view, setView] = useState<GpsReceiverView>({ kind: 'loading' });
  const [diag, setDiag] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Drop a read that a newer one (or an unmount) has overtaken.
  const readSeq = useRef(0);

  const load = useCallback(async () => {
    const gate = preGateGpsReceiver(firmwareVerCode);
    const seq = ++readSeq.current;
    if (gate) {
      setView(gate);
      return;
    }
    try {
      const snapshot = await api.getGpsReceiver(client);
      if (seq === readSeq.current) setView({ kind: 'ready', snapshot });
    } catch (err) {
      if (seq === readSeq.current) setView(viewForError(err));
    }
  }, [client, firmwareVerCode]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: gpsEnabled is a re-read trigger, not an input
  useEffect(() => {
    void load();
    return () => {
      readSeq.current += 1;
    };
  }, [load, gpsEnabled]);

  /** Run one action, toast its outcome, then re-read. */
  const act = async (label: string, run: () => Promise<string | undefined>) => {
    setBusy(true);
    try {
      const done = await run();
      if (done) notify.success(done);
    } catch (err) {
      notify.failure(label, err);
    } finally {
      setBusy(false);
      void load();
    }
  };

  if (view.kind === 'loading') return <p className="text-[11px] text-cs-text-muted">Reading GPS receiver…</p>;
  if (view.kind === 'unsupported' || view.kind === 'noProvider') {
    return <p className="text-[11px] text-cs-text-muted">{view.message}</p>;
  }
  if (view.kind === 'error') {
    return (
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="text-cs-danger">GPS receiver: {view.message}</span>
        <Button variant="outline" size="xs" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    );
  }

  const { status, fix, firstFixTimeoutSec, fixStats } = view.snapshot;
  return (
    <div data-testid="gps-receiver" className="flex flex-col gap-1.5 border-t border-cs-border pt-2">
      <div className="flex items-center justify-between gap-2">
        <span className="label-caps text-cs-text-muted">GPS receiver</span>
        <span className="flex items-center gap-1.5">
          <Button
            variant="outline"
            size="xs"
            disabled={busy}
            title="Start an acquisition now (gps once)"
            onClick={() => void act('Get a fix', async () => `GPS: ${(await api.gpsOnce(client)).state}`)}
          >
            Get a fix now
          </Button>
          <Button
            variant="outline"
            size="xs"
            disabled={busy}
            title="Set the radio's clock from the next GPS time (gps sync)"
            onClick={() =>
              void act('Sync clock', async () => {
                await api.gpsSync(client);
                return 'Clock sync from GPS requested';
              })
            }
          >
            Sync clock
          </Button>
          <Button variant="ghost" size="xs" disabled={busy} onClick={() => void load()}>
            Refresh
          </Button>
        </span>
      </div>
      <KeyValueRow label="State" labelTone="muted" value={describeStatus(status)} />
      <KeyValueRow label="Fix" labelTone="muted" mono value={describeFixPosition(fix)} />
      <KeyValueRow label="Fix detail" labelTone="muted" value={describeFixDetail(fix)} />
      <KeyValueRow label="Time to fix" labelTone="muted" value={describeFixStats(fixStats)} />
      <SecondsSetting
        label="Update period"
        hint="0 = continuous. Setting it also turns GPS on."
        value={status.periodSec}
        max={GPS_PERIOD_MAX_SEC}
        disabled={busy}
        onSet={(seconds) =>
          act('Set GPS period', async () => {
            await api.setGpsPeriod(client, seconds);
            return 'GPS period set';
          })
        }
      />
      <SecondsSetting
        label="First-fix timeout"
        hint="How long a start waits for a fix. 0 = no limit."
        value={firstFixTimeoutSec}
        max={GPS_FIRST_FIX_TIMEOUT_MAX_SEC}
        disabled={busy}
        onSet={(seconds) =>
          act('Set first-fix timeout', async () => {
            await api.setGpsFirstFixTimeout(client, seconds);
            return 'First-fix timeout set';
          })
        }
      />
      <div className="flex items-start justify-between gap-2">
        <Button
          variant="ghost"
          size="xs"
          disabled={busy}
          onClick={() =>
            void api
              .getGpsDiag(client)
              .then((r) => setDiag(r.text))
              .catch((err) => notify.failure('GPS diagnostics', err))
          }
        >
          {diag === null ? 'Show diagnostics' : 'Refresh diagnostics'}
        </Button>
      </div>
      {diag !== null && (
        <pre className="whitespace-pre-wrap break-all rounded border border-cs-border bg-cs-bg px-2 py-1 font-mono text-[11px] text-cs-text-muted">
          {diag}
        </pre>
      )}
    </div>
  );
}
