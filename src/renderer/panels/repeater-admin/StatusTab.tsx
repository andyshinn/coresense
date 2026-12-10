import {
  DUP_COUNTER_FIELDS,
  decodeErrEvents,
  ERR_EVENTS_FIELD,
  formatDupCounter,
} from '../../../shared/repeater-admin/status';
import type { Contact, RepeaterStatusSnapshot } from '../../../shared/types';
import { RelativeTime } from '../../components/RelativeTime';
import { useBusyAction } from '../../hooks/useBusyAction';
import { api } from '../../lib/api';
import { useApiClient } from '../../lib/apiClientContext';
import { notify } from '../../lib/notify';
import { useStore } from '../../lib/store';
import { TabToolbar } from './TabToolbar';

interface Props {
  contact: Contact;
}

export function StatusTab({ contact }: Props) {
  const client = useApiClient();
  const status = useStore((s) => s.repeaterStatusByKey[contact.key]);
  const isRoom = contact.kind === 'room';
  // A room server sends its post and push counts (two u16) where a repeater
  // sends RX airtime (MyMeshRoomServer.cpp:40); the library decodes every
  // status as a repeater's, so that field is wrong for a room. Leave it out
  // until meshcore-ts decodes the room layout.
  const fields = status ? (isRoom ? status.fields.filter((f) => !ROOM_MISDECODED.has(f.name)) : status.fields) : [];
  const [onRefresh, busy] = useBusyAction(async () => {
    if (!client) return;
    await api.repeaterStatus(client, contact.key);
    notify.success('Status requested');
  }, 'Status request');

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-4">
      <TabToolbar
        title={contact.kind === 'room' ? 'Room server status' : 'Repeater status'}
        label="Request status"
        busyLabel="Requesting…"
        busy={busy}
        disabled={!client}
        onClick={onRefresh}
      />

      {!status && (
        <p className="text-[12px] text-cs-text-dim">
          No snapshot yet. Press <em>Request status</em> — the mesh round-trip usually takes a few seconds.
        </p>
      )}

      {status && (
        <section className="rounded border border-cs-border bg-cs-bg-2 p-3 text-[12px]">
          <header className="mb-2 flex items-baseline justify-between">
            <span className="font-mono text-[10px] text-cs-text-dim">
              received <RelativeTime ts={status.receivedAt} />
            </span>
          </header>
          {fields.length === 0 ? (
            <pre className="font-mono text-[10px] text-cs-text-dim">{status.payloadHex || '(empty)'}</pre>
          ) : (
            <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5">
              {fields.map((f) => (
                <div key={f.name} className="contents">
                  <dt className="text-cs-text-muted">{f.name}</dt>
                  <StatusValue field={f} />
                </div>
              ))}
            </dl>
          )}
          {isRoom && status.fields.some((f) => ROOM_MISDECODED.has(f.name)) && (
            <p className="mt-2 text-[10px] text-cs-text-dim">
              This room server also sent its post and push counts; CoreSense can’t show them yet (they’re in the raw payload
              below).
            </p>
          )}
          <details className="mt-3">
            <summary className="cursor-pointer text-[10px] text-cs-text-dim">raw payload</summary>
            <pre className="mt-1 break-all font-mono text-[10px] text-cs-text-dim">{status.payloadHex}</pre>
          </details>
        </section>
      )}
    </div>
  );
}

type StatusField = RepeaterStatusSnapshot['fields'][number];

/** Repeater-only status fields that sit where a room server's tail differs. */
const ROOM_MISDECODED: ReadonlySet<string> = new Set(['RX airtime', 'RX errors']);

/** One status value. `Error events` is a bit set, shown as the flags it
 *  carries; the dup counters are 16-bit and saturate (1.19) or wrap (older). */
function StatusValue({ field }: { field: StatusField }) {
  if (field.name === ERR_EVENTS_FIELD && typeof field.value === 'number') {
    const { flags, unknownBits } = decodeErrEvents(field.value);
    if (flags.length === 0 && unknownBits === 0) return <dd className="text-cs-text">none</dd>;
    return (
      <dd className="text-cs-text">
        <ul className="space-y-0.5">
          {flags.map((f) => (
            <li key={f.key} title={f.detail} className="text-cs-warn">
              {f.label}
            </li>
          ))}
          {unknownBits !== 0 && (
            <li className="font-mono text-cs-text-muted">other: 0x{unknownBits.toString(16).padStart(4, '0')}</li>
          )}
        </ul>
        <span className="text-[10px] text-cs-text-dim">
          Stays set until a reboot or <code className="font-mono">clear stats</code>.
        </span>
      </dd>
    );
  }
  if (DUP_COUNTER_FIELDS.has(field.name) && typeof field.value === 'number') {
    const dup = formatDupCounter(field.value);
    return (
      <dd className="font-mono text-cs-text" title={dup.hint}>
        {dup.text}
      </dd>
    );
  }
  return (
    <dd className="font-mono text-cs-text">
      {field.value}
      {field.unit ? ` ${field.unit}` : ''}
    </dd>
  );
}
