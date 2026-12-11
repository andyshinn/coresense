import { MessageSquare, Star, X } from 'lucide-react';
import { hasValidFix } from '../../../shared/geo';
import { abbreviatePubkey, isFullPubkeyHex } from '../../../shared/pubkey';
import type { Contact } from '../../../shared/types';
import { MARKER_TYPES, MarkerShape } from '../../components/map/markers/MarkerShape';
import { Button } from '../../components/ui/button';
import { api } from '../../lib/api';
import { useApiClient } from '../../lib/apiClientContext';
import { publish as publishMapBus } from '../../lib/map/bus';
import { notify } from '../../lib/notify';
import { useStore } from '../../lib/store';
import { fmtRelative } from '../../lib/time';

interface Props {
  contact: Contact;
}

export function NodeInfoCard({ contact }: Props) {
  const setSelectedContact = useStore((s) => s.setSelectedContact);
  const setActiveKey = useStore((s) => s.setActiveKey);
  const connected = useStore((s) => s.transportState === 'connected');
  const client = useApiClient();
  const favourite = contact.favourite === true;
  const meta = MARKER_TYPES[contact.kind];

  const onClose = () => setSelectedContact(null);
  const onMessage = () => {
    setActiveKey(contact.key);
  };
  const onTracePath = () => {
    if (hasValidFix(contact)) {
      publishMapBus({ kind: 'flyTo', lng: contact.gpsLon, lat: contact.gpsLat, zoom: 14 });
    }
  };
  // The star is the radio favourite (firmware flag bit 0) — the same flag the
  // map's "Favourites only" filter reads and the Contact Manager shows (#47).
  // The library re-emits the contact list on success, which refreshes this card.
  const onStar = async () => {
    if (!client) return;
    try {
      await api.setFavourite(client, contact.publicKeyHex, !favourite);
      notify.success(favourite ? `Removed "${contact.name}" radio favourite` : `Favourited "${contact.name}" on radio`);
    } catch (err) {
      notify.failure('Favourite', err);
    }
  };

  return (
    <div className="border-b border-cs-border px-3 pb-3 pt-3">
      <div className="mb-2 flex items-start gap-2.5">
        <MarkerShape type={contact.kind} size={22} ariaLabel={meta.label} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold leading-tight text-cs-text">{contact.name}</div>
          <div className="mt-0.5 font-mono text-[10px] uppercase tracking-wider" style={{ color: meta.color }}>
            {meta.label}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="rounded p-0.5 text-cs-text-dim hover:bg-cs-bg-3 hover:text-cs-text"
        >
          <X size={12} />
        </button>
      </div>

      <dl className="space-y-1.5 font-mono text-[11px]">
        <Field k="pubkey" v={abbreviatePubkey(contact.publicKeyHex, { head: 8, tail: 8 })} />
        <Field k="last seen" v={contact.lastSeenMs ? fmtRelative(contact.lastSeenMs) : '—'} />
        <Field k="lat,lon" v={hasValidFix(contact) ? `${contact.gpsLat.toFixed(5)}, ${contact.gpsLon.toFixed(5)}` : '—'} />
      </dl>

      <div className="mt-3 flex gap-1.5">
        <Button size="sm" onClick={onMessage} className="flex-1">
          <MessageSquare className="size-3.5" /> Message
        </Button>
        <Button size="sm" variant="outline" onClick={onTracePath} className="flex-1">
          Trace path
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={onStar}
          disabled={!connected || !client || !isFullPubkeyHex(contact.publicKeyHex)}
          aria-pressed={favourite}
          aria-label={favourite ? 'Remove radio favourite' : 'Favourite on radio'}
          title={favourite ? 'Remove radio favourite' : 'Favourite on radio'}
          className="px-2"
        >
          <Star className={favourite ? 'size-3.5 fill-cs-warn text-cs-warn' : 'size-3.5'} />
        </Button>
      </div>
    </div>
  );
}

function Field({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-[10px] uppercase tracking-wider text-cs-text-dim">{k}</dt>
      <dd className="min-w-0 truncate text-right font-mono text-[11px] text-cs-text">{v}</dd>
    </div>
  );
}
