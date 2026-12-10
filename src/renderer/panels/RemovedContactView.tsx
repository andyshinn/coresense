import { ArrowRight, Plus } from 'lucide-react';
import type { ContactKey } from '../../shared/conversationKey';
import { pubkeyFromKey } from '../../shared/conversationKey';
import { MessageList } from '../components/MessageList';
import { useBusyAction } from '../hooks/useBusyAction';
import { useConversationHistory } from '../hooks/useConversationHistory';
import { api } from '../lib/api';
import { useApiClient } from '../lib/apiClientContext';
import { CONTACT_ICON } from '../lib/conversationIcons';
import { notify } from '../lib/notify';
import { useStore } from '../lib/store';

// Same reasoning as DMView: a stable empty array keeps the selector's snapshot
// from changing every render when nothing is loaded yet.
const EMPTY_MESSAGES: never[] = [];

interface Props {
  /** A `c:<pubkey>` key with no contact behind it. */
  conversationKey: ContactKey;
}

/**
 * A DM conversation whose contact isn't on the radio any more: "Remove from
 * radio" keeps the history, and search still finds it by name. Shows that
 * history read-only — nothing here can send — under the best name we have,
 * with a way to add the node back. Once the radio stores it again the contact
 * reappears and MainPane swaps in the normal DMView.
 */
export function RemovedContactView({ conversationKey }: Props) {
  const client = useApiClient();
  const pk = pubkeyFromKey(conversationKey).toLowerCase();
  // The discovered pool keeps a removed node, with its last advertised name.
  // Selected as one row so other nodes' updates leave this view alone.
  const known = useStore((s) => s.discovered.find((d) => d.publicKeyHex.toLowerCase() === pk));
  const contacts = useStore((s) => s.contacts);
  // History stored under a differently-cased key (an alias PR #111's delete
  // also handles) never gets an exact-key contact, so the swap to DMView can't
  // happen. Point at the contact's own conversation instead.
  const contactKey = useStore((s) => s.contacts.find((c) => c.key.toLowerCase() === conversationKey.toLowerCase())?.key);
  const setActiveKey = useStore((s) => s.setActiveKey);
  const messages = useStore((s) => s.messagesByKey[conversationKey]) ?? EMPTY_MESSAGES;
  const selectedId = useStore((s) => s.selectedMessageId);
  const setSelectedMessage = useStore((s) => s.setSelectedMessage);
  const pendingJumpMid = useStore((s) => s.pendingJumpMid);
  const setPendingJump = useStore((s) => s.setPendingJump);
  const messageStyle = useStore((s) => s.appSettings.messageStyle);
  const toggleRightRail = useStore((s) => s.toggleRightRail);
  const rightOpen = useStore((s) => s.ui.rightOpen);
  const lastReadMs = useStore((s) => s.ui.lastReadByKey[conversationKey] ?? 0);
  const markRead = useStore((s) => s.markRead);
  const connected = useStore((s) => s.transportState === 'connected');

  useConversationHistory(conversationKey);

  const name = known?.name || `${pk.slice(0, 6)}…${pk.slice(-4)}`;
  const [addBack, adding] = useBusyAction(async () => {
    if (!client || !known) return;
    await api.addToRadio(client, known.publicKeyHex);
    notify.success(`Added ${name} to radio`);
  }, 'Add');

  // Adding needs the node's advert, which only the discovered pool holds, and
  // a blocked node is managed from the block list instead (as in the rail).
  const canAdd = contactKey == null && known != null && !known.onRadio && !known.blocked;
  const notice =
    contactKey != null
      ? `${name} is on your radio. These older messages are stored under a differently-cased key, so they stay read-only here.`
      : known == null
        ? `${name} isn't on your radio or in your discovered list. It can be added back once the radio hears its next advert.`
        : known.blocked
          ? `${name} is blocked. Unblock it to add it back to your radio.`
          : known.onRadio
            ? `${name} is back on your radio; waiting for its contact to sync.`
            : `${name} isn't on your radio. Add it back to send messages; the history is kept either way.`;

  const onSelectMessage = (id: string) => {
    setSelectedMessage(selectedId === id ? null : id);
    if (!rightOpen) toggleRightRail();
  };

  const Icon = CONTACT_ICON[known?.kind ?? 'chat'];

  return (
    <div data-testid="removed-contact-view" className="flex h-full flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b border-cs-border bg-cs-bg-2 px-4 py-2.5">
        <Icon size={14} aria-hidden="true" className="text-cs-text-muted" />
        <h2 className="truncate font-medium text-cs-text">{name}</h2>
        {contactKey == null && (
          <span className="shrink-0 rounded bg-cs-bg-3 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wider text-cs-text-dim">
            Not on radio
          </span>
        )}
        {contactKey != null && (
          <button
            type="button"
            onClick={() => setActiveKey(contactKey)}
            className="ml-auto flex shrink-0 items-center gap-1 rounded border border-cs-border bg-cs-bg-3 px-2 py-0.5 text-[11px] text-cs-text-muted transition-colors hover:bg-cs-accent-soft/30 hover:text-cs-text"
          >
            Open conversation
            <ArrowRight size={11} aria-hidden="true" />
          </button>
        )}
        {canAdd && (
          <button
            type="button"
            onClick={() => void addBack()}
            disabled={!connected || adding || !client}
            title={!connected ? 'Connect a radio to add this contact' : `Add ${name} back to the connected radio`}
            className="ml-auto flex shrink-0 items-center gap-1 rounded border border-cs-border bg-cs-bg-3 px-2 py-0.5 text-[11px] text-cs-text-muted transition-colors hover:bg-cs-accent-soft/30 hover:text-cs-text disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus size={11} aria-hidden="true" />
            {adding ? 'Adding…' : 'Add to radio'}
          </button>
        )}
      </header>

      <div className="flex-1 overflow-hidden">
        {/* Read-only: no reply / react / macro / resend (each sends), and no delete. */}
        <MessageList
          conversationKey={conversationKey}
          messages={messages}
          contacts={contacts}
          selectedId={selectedId}
          onSelect={onSelectMessage}
          style={messageStyle}
          lastReadMs={lastReadMs}
          onMarkRead={(ts) => markRead(conversationKey, ts)}
          jumpToId={pendingJumpMid}
          onJumpConsumed={() => setPendingJump(null)}
          emptyText="No messages kept for this contact."
          allowDelete={false}
        />
      </div>

      {/* Replaces the composer while the contact can't be messaged. */}
      <div
        data-testid="removed-contact-notice"
        className="shrink-0 border-t border-cs-border bg-cs-bg-2 px-4 py-2.5 text-[11px] italic text-cs-text-dim"
      >
        {notice}
      </div>
    </div>
  );
}
