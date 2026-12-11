import { BellOff, Copy, Megaphone, PinIcon, PinOff, Star, StarOff, Trash } from 'lucide-react';
import type { ReactElement } from 'react';
import { isFullPubkeyHex } from '../../../shared/pubkey';
import type { Contact } from '../../../shared/types';
import { ContextMenuEntries, EntryContextMenu, type MenuEntry, menuItem, menuSeparator } from '../../components/menuEntries';
import { api } from '../../lib/api';
import { useApiClient } from '../../lib/apiClientContext';
import { copyToClipboard } from '../../lib/clipboard';
import { notify } from '../../lib/notify';
import { useStore } from '../../lib/store';

/** Right-click menu wrapped around a contact row — open/pin/radio-favourite/mute + copy key + self-advert + remove. */
export function ContactContextMenu({
  contact,
  children,
}: {
  contact: Contact;
  /** The row element the menu opens on (Radix merges its handlers onto it). */
  children: ReactElement;
}) {
  return <EntryContextMenu content={<ContactMenuItems contact={contact} />}>{children}</EntryContextMenu>;
}

/** Mounted only while the menu is open, so its hooks cost nothing per row. */
function ContactMenuItems({ contact }: { contact: Contact }) {
  const isPinned = useStore((s) => s.ui.pinned.includes(contact.key));
  const onTogglePin = useStore((s) => s.togglePin);
  const client = useApiClient();
  const transport = useStore((s) => s.transportState);
  const connected = transport === 'connected';
  const setActiveKey = useStore((s) => s.setActiveKey);

  const items: MenuEntry[] = [
    menuItem('Open', () => setActiveKey(contact.key)),
    menuItem(isPinned ? 'Unpin' : 'Pin to top', () => onTogglePin(contact.key), {
      icon: isPinned ? PinOff : PinIcon,
    }),
    // The radio-level favourite (firmware flag bit 0), distinct from the
    // app-local pin above. Writes the radio, so it needs a live connection
    // and a full pubkey (a prefix-only DM sender has no radio record);
    // the lib re-emits the contact list on success, which updates the row.
    menuItem(
      contact.favourite ? 'Remove radio favourite' : 'Favourite on radio',
      async () => {
        if (!client) return;
        const next = !contact.favourite;
        try {
          await api.setFavourite(client, contact.publicKeyHex, next);
          notify.success(next ? `Favourited "${contact.name}" on radio` : `Removed "${contact.name}" radio favourite`);
        } catch (err) {
          notify.failure('Favourite', err);
        }
      },
      {
        icon: contact.favourite ? StarOff : Star,
        disabled: !connected || !client || !isFullPubkeyHex(contact.publicKeyHex),
      },
    ),
    menuItem(
      contact.muted ? 'Unmute' : 'Mute',
      async () => {
        if (!client) return;
        try {
          await api.putContact(client, { ...contact, muted: !contact.muted });
        } catch (err) {
          notify.failure('Mute toggle', err);
        }
      },
      { icon: BellOff, disabled: !client },
    ),
    menuSeparator,
    menuItem('Copy public key', () => copyToClipboard(contact.publicKeyHex, () => notify.success('Public key copied')), {
      icon: Copy,
    }),
    menuItem(
      'Send self-advert',
      async () => {
        if (!client) return;
        try {
          await api.sendAdvert(client);
          notify.success('Self-advert sent');
        } catch (err) {
          notify.failure('Advert', err);
        }
      },
      { icon: Megaphone, disabled: !connected || !client },
    ),
    menuSeparator,
    menuItem(
      'Remove (clears history)',
      async () => {
        if (!client) return;
        try {
          await api.deleteContact(client, contact.key);
          notify.success(`Removed "${contact.name}"`);
        } catch (err) {
          notify.failure('Remove', err);
        }
      },
      { icon: Trash, danger: true, disabled: !client },
    ),
  ];

  return <ContextMenuEntries items={items} />;
}
