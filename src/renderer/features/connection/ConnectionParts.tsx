// The radio-connection controls, lifted out of the old Radio Connection panel
// (BleConnect.tsx) so My Node can compose them into its connection card.
// Scanning, connecting and disconnecting still go through App.tsx's handlers.

import { Bluetooth, LoaderCircle, Radio, Search, Wifi } from 'lucide-react';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { formatHostPort, formatTcpDeviceId, MESHCORE_TCP_DEFAULT_PORT, parseHostPort } from '../../../shared/tcpTarget';
import type { BleDevice, Owner, TransportState, WifiRadio } from '../../../shared/types';
import { RssiChip } from '../../components/RssiChip';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { api } from '../../lib/api';
import { useApiClient } from '../../lib/apiClientContext';
import { loadLastDevice, loadLastTcpTarget, saveLastDevice } from '../../lib/lastDevice';
import { notify } from '../../lib/notify';
import { cn } from '../../lib/utils';

export type TransportKind = 'ble' | 'serial' | 'tcp';

const TRANSPORTS: { id: TransportKind; label: string; icon: typeof Bluetooth; disabled?: boolean }[] = [
  { id: 'ble', label: 'BLE', icon: Bluetooth },
  { id: 'serial', label: 'Serial', icon: Radio, disabled: true },
  { id: 'tcp', label: 'WiFi·TCP', icon: Wifi },
];

/** BLE / Serial / WiFi·TCP picker in the rail recipe: a bg-3 track with the
 *  selected segment on bg and accent. Serial isn't built yet. */
export function TransportTabs({ value, onChange }: { value: TransportKind; onChange: (v: TransportKind) => void }) {
  return (
    <div role="tablist" aria-label="Connection type" className="flex gap-0.5 rounded-md bg-cs-bg-3 p-0.5">
      {TRANSPORTS.map((t) => {
        const active = value === t.id;
        const Icon = t.icon;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={t.disabled}
            title={t.disabled ? `${t.label} is coming in a later release` : undefined}
            onClick={() => onChange(t.id)}
            className={cn(
              'flex flex-1 items-center justify-center gap-1.5 rounded px-2 py-1 text-[12px] font-medium transition-colors focus-visible:outline-1 focus-visible:outline-cs-accent',
              active ? 'bg-cs-bg text-cs-accent' : 'text-cs-text-muted hover:text-cs-text',
              t.disabled && 'cursor-not-allowed opacity-50 hover:text-cs-text-muted',
            )}
          >
            <Icon aria-hidden="true" className="size-3" />
            {t.label}
          </button>
        );
      })}
    </div>
  );
}

const STATUS: Record<TransportState, { label: string; dot: string }> = {
  idle: { label: 'Not connected', dot: 'bg-cs-text-dim' },
  scanning: { label: 'Scanning for radios…', dot: 'bg-cs-warn motion-safe:animate-pulse' },
  connecting: { label: 'Connecting…', dot: 'bg-cs-accent motion-safe:animate-pulse' },
  connected: { label: 'Connected', dot: 'bg-cs-online' },
  error: { label: 'Connection error', dot: 'bg-cs-danger' },
};

export function ConnectionStatus({ state }: { state: TransportState }) {
  const s = STATUS[state];
  return (
    <div className="flex items-center gap-2 text-[12px] text-cs-text-muted" role="status">
      <span aria-hidden="true" className={cn('size-2 rounded-full', s.dot)} />
      {s.label}
    </div>
  );
}

export function ScanButton({ state, busy, onScan }: { state: TransportState; busy: boolean; onScan: () => void }) {
  const scanning = state === 'scanning';
  return (
    <Button
      variant="outline"
      size="sm"
      className="w-full"
      onClick={onScan}
      disabled={busy || scanning || state === 'connecting'}
    >
      {scanning ? (
        <LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" />
      ) : (
        <Bluetooth aria-hidden="true" />
      )}
      {scanning ? 'Scanning…' : 'Scan for radios'}
    </Button>
  );
}

/** Radios found by the last scan, strongest first. Empty renders nothing. */
export function DeviceList({
  devices,
  state,
  busy,
  onConnect,
}: {
  devices: BleDevice[];
  state: TransportState;
  busy: boolean;
  onConnect: (id: string) => void;
}) {
  if (devices.length === 0) return null;
  const sorted = [...devices].sort((a, b) => b.rssi - a.rssi);
  return (
    <ul aria-label="Radios found" className="divide-y divide-cs-border overflow-y-auto rounded-md border border-cs-border">
      {sorted.map((d) => (
        <li key={d.id} className="flex items-center justify-between gap-3 px-3 py-2">
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-[13px] text-cs-text">{d.name ?? '(unnamed)'}</span>
            <div className="flex items-center gap-2 font-mono text-[10px] text-cs-text-muted">
              <span className="truncate">{d.id}</span>
              <RssiChip rssi={d.rssi} />
            </div>
          </div>
          <Button
            variant="outline"
            size="xs"
            onClick={() => onConnect(d.id)}
            disabled={busy || state === 'connecting'}
            aria-label={`Connect to ${d.name ?? d.id}`}
          >
            Connect
          </Button>
        </li>
      ))}
    </ul>
  );
}

/** Remember the radio we just connected to, for the footer's reconnect and
 *  the disconnected card's Remembered row. */
export function useRememberLastDevice(
  state: TransportState,
  connectedDeviceId: string | undefined,
  devices: BleDevice[],
  owner: Owner | null,
): void {
  // The store keeps the last radio's owner until the new radio reports its
  // own, so an owner names a radio only if it arrived during that radio's
  // link. At mount, the owner already there is credited to a live link only.
  const ownerOf = useRef<{ owner: Owner | null; deviceId: string | undefined } | null>(null);
  useEffect(() => {
    if (ownerOf.current === null) {
      ownerOf.current = { owner, deviceId: state === 'connected' ? connectedDeviceId : undefined };
    } else if (ownerOf.current.owner !== owner) {
      ownerOf.current = { owner, deviceId: connectedDeviceId };
    }
    if (state !== 'connected' || !connectedDeviceId) return;
    // A WiFi radio never shows in the BLE scan list, so its name is the node
    // name it reported; until that arrives, keep what was remembered for the
    // same radio — never another radio's name.
    const match = devices.find((d) => d.id === connectedDeviceId);
    const ownerName = ownerOf.current.deviceId === connectedDeviceId ? (owner?.name ?? null) : null;
    const last = loadLastDevice();
    const kept = last?.id === connectedDeviceId ? last.name : null;
    saveLastDevice({ id: connectedDeviceId, name: match?.name ?? ownerName ?? kept });
  }, [state, connectedDeviceId, devices, owner]);
}

/** The WiFi·TCP tab: dial a WiFi companion radio by address, or pick one that
 *  answered an mDNS browse. Connects through the same onConnect as a BLE
 *  radio, with a `tcp:host:port` device id. */
export function WifiConnectForm({
  state,
  busy,
  onConnect,
}: {
  state: TransportState;
  busy: boolean;
  onConnect: (deviceId: string) => void;
}) {
  const client = useApiClient();
  const inputId = useId();
  const errorId = useId();
  const [address, setAddress] = useState(() => {
    const last = loadLastTcpTarget();
    return last ? formatHostPort(last) : '';
  });
  const [invalid, setInvalid] = useState(false);
  const [searching, setSearching] = useState(false);
  const [found, setFound] = useState<WifiRadio[] | null>(null);
  const blocked = busy || state === 'connecting';

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const target = parseHostPort(address);
    if (!target) {
      setInvalid(true);
      return;
    }
    onConnect(formatTcpDeviceId(target));
  };

  const search = async () => {
    if (!client) return;
    setSearching(true);
    try {
      setFound((await api.discoverWifiRadios(client)).radios);
    } catch (err) {
      notify.failure('Find WiFi radios', err);
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <form onSubmit={submit} className="flex flex-col gap-1">
        <label htmlFor={inputId} className="label-caps text-cs-text-muted">
          Radio address
        </label>
        <div className="flex gap-2">
          <Input
            id={inputId}
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setInvalid(false);
            }}
            placeholder={`192.168.1.50:${MESHCORE_TCP_DEFAULT_PORT}`}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            className="h-8 font-mono text-[12px]"
          />
          <Button type="submit" size="sm" disabled={blocked || address.trim() === ''}>
            Connect
          </Button>
        </div>
        {invalid ? (
          <span id={errorId} role="alert" className="text-[11px] text-cs-danger">
            Enter a host or IP, optionally with :port
          </span>
        ) : (
          <span className="text-[11px] text-cs-text-muted">Port {MESHCORE_TCP_DEFAULT_PORT} unless you add one.</span>
        )}
      </form>
      <Button variant="outline" size="sm" className="w-full" onClick={search} disabled={!client || searching || blocked}>
        {searching ? <LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" /> : <Search aria-hidden="true" />}
        {searching ? 'Searching…' : 'Find on network'}
      </Button>
      {found !== null && found.length === 0 && (
        <p className="text-[12px] text-cs-text-muted">
          No WiFi radios answered. Not every firmware build announces itself; enter its address instead.
        </p>
      )}
      {found !== null && found.length > 0 && (
        <ul
          aria-label="WiFi radios found"
          className="divide-y divide-cs-border overflow-y-auto rounded-md border border-cs-border"
        >
          {found.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-[13px] text-cs-text">{r.name}</span>
                <span className="truncate font-mono text-[10px] text-cs-text-muted">
                  {formatHostPort(r)}
                  {r.firmwareVersion ? ` · ${r.firmwareVersion}` : ''}
                </span>
              </div>
              <Button
                variant="outline"
                size="xs"
                onClick={() => onConnect(r.id)}
                disabled={blocked}
                aria-label={`Connect to ${r.name}`}
              >
                Connect
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
