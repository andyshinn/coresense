import {
  Ban,
  ChevronLeft,
  Download,
  type LucideIcon,
  Minus,
  Plus,
  RefreshCw,
  Settings,
  Star,
  Trash,
  Upload,
} from 'lucide-react';
import { useState } from 'react';
import { DAY_MS, WEEK_MS } from '../../../../shared/time';
import type { ContactKind } from '../../../../shared/types';
import { BlockSenderDialog } from '../../../components/BlockSenderDialog';
import { ConfirmDialog } from '../../../components/ConfirmDialog';
import { KeyValueRow } from '../../../components/ui/KeyValueRow';
import { useContactRefresh } from '../../../hooks/useContactRefresh';
import { api } from '../../../lib/api';
import { useApiClient } from '../../../lib/apiClientContext';
import { advertisedName, contactBlockRules, groupBlockRules } from '../../../lib/blockRuleGroups';
import { deriveContactView } from '../../../lib/contactManagerView';
import { notify } from '../../../lib/notify';
import { useStore } from '../../../lib/store';
import { ContactDetail } from './ContactDetail';

type Tone = 'danger' | 'accent' | undefined;

function RailActionButton({
  icon: Icon,
  label,
  sub,
  onClick,
  tone,
  disabled,
}: {
  icon: LucideIcon;
  label: string;
  sub?: string;
  onClick: () => void;
  tone?: Tone;
  disabled?: boolean;
}) {
  const iconTone = tone === 'danger' ? 'text-cs-danger' : tone === 'accent' ? 'text-cs-accent' : 'text-cs-text-muted';
  const labelTone = tone === 'danger' ? 'text-cs-danger' : 'text-cs-text';
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center gap-2.5 rounded-md border border-cs-border bg-cs-bg-2 px-2.5 py-2 text-xs hover:bg-cs-bg-3 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <Icon className={`size-4 shrink-0 ${iconTone}`} />
      <span className="flex min-w-0 flex-col text-left">
        <span className={labelTone}>{label}</span>
        {sub ? <span className="font-mono text-[9.5px] text-cs-text-dim">{sub}</span> : null}
      </span>
    </button>
  );
}

function SubHeader({ children }: { children: React.ReactNode }) {
  return <div className="font-mono text-[10px] uppercase tracking-wider text-cs-text-dim">{children}</div>;
}

function BulkActions() {
  const client = useApiClient();
  const selected = useStore((s) => s.contactManager.selected);
  const clearCmSelected = useStore((s) => s.clearCmSelected);
  const n = selected.length;

  async function run(fn: () => Promise<void>, successMsg: string) {
    if (!client) return;
    try {
      await fn();
      clearCmSelected();
      notify.success(successMsg);
    } catch (err) {
      notify.failure('Action', err);
    }
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <SubHeader>Selection</SubHeader>
        <span className="font-mono text-[9.5px] text-cs-text-dim">{n} selected</span>
      </div>
      <div className="space-y-1.5">
        <RailActionButton
          icon={Plus}
          label="Add to radio"
          sub={`${n} contact${n === 1 ? '' : 's'}`}
          tone="accent"
          disabled={!client}
          onClick={() =>
            run(
              async () => {
                if (!client) return;
                await Promise.all(selected.map((pk) => api.addToRadio(client, pk)));
              },
              `Added ${n} contact${n === 1 ? '' : 's'} to radio`,
            )
          }
        />
        <RailActionButton
          icon={Minus}
          label="Remove from radio"
          disabled={!client}
          onClick={() =>
            run(
              async () => {
                if (!client) return;
                await Promise.all(selected.map((pk) => api.removeFromRadio(client, pk)));
              },
              `Removed ${n} contact${n === 1 ? '' : 's'} from radio`,
            )
          }
        />
        <RailActionButton
          icon={Star}
          label="Favourite"
          sub="never auto-pruned"
          disabled={!client}
          onClick={() =>
            run(
              async () => {
                if (!client) return;
                await Promise.all(selected.map((pk) => api.setFavourite(client, pk, true)));
              },
              `Favourited ${n} contact${n === 1 ? '' : 's'}`,
            )
          }
        />
        <RailActionButton
          icon={Ban}
          label="Block selected"
          tone="danger"
          disabled={!client}
          onClick={() =>
            run(
              async () => {
                if (!client) return;
                // Names are read at click time rather than subscribed to: the
                // pool re-broadcasts on every advert.
                const { discovered, contacts } = useStore.getState();
                const nameOf = (pk: string) =>
                  advertisedName(contacts.find((c) => c.publicKeyHex === pk)) ??
                  advertisedName(discovered.find((d) => d.publicKeyHex === pk));
                const rules = selected.flatMap((pk) => contactBlockRules({ publicKeyHex: pk, name: nameOf(pk) }));
                await api.addBlockRules(client, rules);
              },
              `Blocked ${n} contact${n === 1 ? '' : 's'}`,
            )
          }
        />
      </div>
      <button type="button" onClick={clearCmSelected} className="text-[11px] text-cs-text-dim hover:text-cs-text">
        Clear selection
      </button>
    </div>
  );
}

const PRUNE_OPTIONS: Array<{ label: string; ms: number }> = [
  { label: '7 days', ms: WEEK_MS },
  { label: '1 month', ms: 30 * DAY_MS },
  { label: '3 months', ms: 90 * DAY_MS },
  { label: '6 months', ms: 180 * DAY_MS },
];

function ListActions() {
  const client = useApiClient();
  const discovered = useStore((s) => s.discovered);
  const cm = useStore((s) => s.contactManager);
  // One per blocked sender: a contact blocked from here is two linked rules.
  const blockRulesCount = useStore((s) => groupBlockRules(s.blockRules).length);
  const [showClear, setShowClear] = useState(false);
  const [showBlock, setShowBlock] = useState(false);
  const { refreshing, refresh: refreshFromRadio } = useContactRefresh();

  const view = deriveContactView(discovered, cm, Date.now());
  const rows = view.rows;
  const discoveredOnly = rows.filter((c) => !c.onRadio && !c.blocked);
  const onRadioRows = rows.filter((c) => c.onRadio);
  const clearCount = discovered.filter((d) => !d.onRadio).length;

  async function addAllFiltered() {
    if (!client) return;
    try {
      await Promise.all(discoveredOnly.map((c) => api.addToRadio(client, c.publicKeyHex)));
      notify.success(`Added ${discoveredOnly.length} contact${discoveredOnly.length === 1 ? '' : 's'} to radio`);
    } catch (err) {
      notify.failure('Action', err);
    }
  }

  async function removeAllFiltered() {
    if (!client) return;
    try {
      await Promise.all(onRadioRows.map((c) => api.removeFromRadio(client, c.publicKeyHex)));
      notify.success(`Removed ${onRadioRows.length} contact${onRadioRows.length === 1 ? '' : 's'} from radio`);
    } catch (err) {
      notify.failure('Action', err);
    }
  }

  async function prune(thresholdMs: number, label: string) {
    if (!client) return;
    const now = Date.now();
    const stale = discovered.filter(
      (d) => d.onRadio && !d.favourite && d.lastAdvertMs != null && now - d.lastAdvertMs > thresholdMs,
    );
    if (stale.length === 0) {
      notify.info(`No contacts older than ${label}`);
      return;
    }
    try {
      await Promise.all(stale.map((d) => api.removeFromRadio(client, d.publicKeyHex)));
      notify.success(`Pruned ${stale.length} contact${stale.length === 1 ? '' : 's'} older than ${label}`);
    } catch (err) {
      notify.failure('Prune', err);
    }
  }

  async function clearDiscovered() {
    if (!client) return;
    try {
      await api.clearDiscovered(client);
      notify.success(`Cleared ${clearCount} discovered contact${clearCount === 1 ? '' : 's'}`);
    } catch (err) {
      notify.failure('Clear', err);
    } finally {
      setShowClear(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <SubHeader>Quick actions</SubHeader>
          <span className="font-mono text-[9.5px] text-cs-text-dim">FILTERED · {rows.length} shown</span>
        </div>
        <div className="space-y-1.5">
          <RailActionButton
            icon={RefreshCw}
            label="Refresh from radio"
            sub={refreshing ? 'reading…' : 're-read contact store'}
            disabled={!client || refreshing}
            onClick={refreshFromRadio}
          />
          <RailActionButton
            icon={Plus}
            label="Add all filtered"
            sub={`${discoveredOnly.length} → radio`}
            tone="accent"
            disabled={!client}
            onClick={addAllFiltered}
          />
          <RailActionButton icon={Minus} label="Remove all filtered" disabled={!client} onClick={removeAllFiltered} />
        </div>
      </div>

      <div className="space-y-2">
        <SubHeader>Prune older than</SubHeader>
        <div className="grid grid-cols-2 gap-1.5">
          {PRUNE_OPTIONS.map((opt) => (
            <button
              key={opt.label}
              type="button"
              disabled={!client}
              onClick={() => prune(opt.ms, opt.label)}
              className="flex items-center gap-1.5 rounded-md border border-cs-border px-2 py-2 text-[11.5px] hover:border-cs-warn hover:bg-cs-bg-3 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Trash className="size-3.5 shrink-0 text-cs-text-muted" />
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-1.5 border-t border-cs-border pt-3">
        <div className="grid grid-cols-2 gap-1.5">
          <RailActionButton icon={Upload} label="Import" onClick={() => notify.info('Import JSON — coming soon')} />
          <RailActionButton icon={Download} label="Export" onClick={() => notify.info('Export JSON — coming soon')} />
        </div>
        <RailActionButton
          icon={Trash}
          label="Clear discovered list"
          sub="keeps on-radio contacts"
          tone="danger"
          disabled={!client}
          onClick={() => setShowClear(true)}
        />
      </div>

      <div className="border-t border-cs-border pt-3">
        <RailActionButton
          icon={Ban}
          label="Add block rule"
          sub={`${blockRulesCount} active`}
          tone="danger"
          disabled={!client}
          onClick={() => setShowBlock(true)}
        />
      </div>

      <ConfirmDialog
        open={showClear}
        title="Clear discovered list"
        description={`Delete ${clearCount} discovered-only contact${clearCount === 1 ? '' : 's'}? On-radio contacts are kept.`}
        confirmLabel={`Delete ${clearCount}`}
        tone="danger"
        onConfirm={clearDiscovered}
        onCancel={() => setShowClear(false)}
      />

      {showBlock && <BlockSenderDialog open prefill={{}} onClose={() => setShowBlock(false)} />}
    </div>
  );
}

/** Contextual right-rail body for the Contact Manager: bulk actions when rows
 *  are selected, the focused contact's detail when a single row is focused,
 *  otherwise list-wide actions. */
export function ContactManagerRailBody() {
  const selected = useStore((s) => s.contactManager.selected);
  const focusKey = useStore((s) => s.contactManager.focusKey);
  const setCmFocus = useStore((s) => s.setCmFocus);

  if (selected.length > 0) return <BulkActions />;
  if (focusKey) {
    return (
      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setCmFocus(null)}
          className="flex items-center gap-1 text-[11px] text-cs-text-dim hover:text-cs-text"
        >
          <ChevronLeft className="size-3.5" aria-hidden="true" />
          Back to list actions
        </button>
        <ContactDetail publicKeyHex={focusKey} />
      </div>
    );
  }
  return <ListActions />;
}

const AUTO_ADD_KINDS: Array<{ key: ContactKind; label: string }> = [
  { key: 'chat', label: 'Users' },
  { key: 'repeater', label: 'Repeaters' },
  { key: 'room', label: 'Rooms' },
  { key: 'sensor', label: 'Sensors' },
];

/** Read-only summary of the radio's auto-add (discovery) config, mirroring the
 *  Radio settings panel (same `autoAddConfig` store slice), plus a jump to edit
 *  it there. Shown as its own rail header so the current behaviour is visible
 *  without leaving the Contact Manager. */
export function DiscoverySettings() {
  const cfg = useStore((s) => s.autoAddConfig);
  const setActiveKey = useStore((s) => s.setActiveKey);

  const autoAddLabel =
    cfg.mode === 'all'
      ? 'All node types'
      : AUTO_ADD_KINDS.filter((k) => cfg[k.key])
          .map((k) => k.label)
          .join(', ') || 'None';

  return (
    <div className="space-y-2.5">
      <div className="space-y-1.5">
        <KeyValueRow label="Auto-add" value={autoAddLabel} />
        <KeyValueRow label="Overwrite oldest" value={cfg.overwriteOldest ? 'On' : 'Off'} />
        <KeyValueRow label="Max hops" value={cfg.radioMaxHops === 0 ? 'No limit' : String(cfg.radioMaxHops)} mono />
      </div>
      <RailActionButton
        icon={Settings}
        label="Auto-Add settings"
        sub="edit in Radio settings"
        onClick={() => setActiveKey('tool:settings:radio')}
      />
    </div>
  );
}
