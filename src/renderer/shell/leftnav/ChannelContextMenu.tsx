import { BellOff, Copy, Minus, PinIcon, PinOff, Plus, Trash } from 'lucide-react';
import type { ReactElement } from 'react';
import type { Channel } from '../../../shared/types';
import { ContextMenuEntries, EntryContextMenu, type MenuEntry, menuItem, menuSeparator } from '../../components/menuEntries';
import { api } from '../../lib/api';
import { useApiClient } from '../../lib/apiClientContext';
import { copyToClipboard } from '../../lib/clipboard';
import { notify } from '../../lib/notify';
import { useStore } from '../../lib/store';

/** Right-click menu wrapped around a channel row — pin/mute/copy + add/remove from device + delete. */
export function ChannelContextMenu({
  channel,
  onDevice,
  children,
}: {
  channel: Channel;
  onDevice: boolean;
  /** The row element the menu opens on (Radix merges its handlers onto it). */
  children: ReactElement;
}) {
  return (
    <EntryContextMenu content={<ChannelMenuItems channel={channel} onDevice={onDevice} />}>{children}</EntryContextMenu>
  );
}

/** Mounted only while the menu is open, so its hooks cost nothing per row. */
function ChannelMenuItems({ channel, onDevice }: { channel: Channel; onDevice: boolean }) {
  const isPinned = useStore((s) => s.ui.pinned.includes(channel.key));
  const onTogglePin = useStore((s) => s.togglePin);
  const client = useApiClient();
  const transport = useStore((s) => s.transportState);
  const connected = transport === 'connected';

  const items: MenuEntry[] = [
    menuItem(isPinned ? 'Unpin' : 'Pin to top', () => onTogglePin(channel.key), {
      icon: isPinned ? PinOff : PinIcon,
      testid: 'pin-toggle-menu-item',
    }),
    menuItem(
      channel.muted ? 'Unmute' : 'Mute',
      async () => {
        if (!client) return;
        try {
          await api.putChannel(client, { ...channel, muted: !channel.muted });
        } catch (err) {
          notify.failure('Mute toggle', err);
        }
      },
      { icon: BellOff, disabled: !client },
    ),
    menuItem('Copy name', () => copyToClipboard(channel.name, () => notify.success('Copied')), {
      icon: Copy,
    }),
    menuSeparator,
    onDevice
      ? menuItem(
          'Remove from device',
          async () => {
            if (!client) return;
            try {
              await api.removeChannelFromDevice(client, channel.key);
              notify.success(`Removed "${channel.name}" from device`);
            } catch (err) {
              notify.failure('Remove', err);
            }
          },
          { icon: Minus, disabled: !connected || !client },
        )
      : menuItem(
          'Add to device',
          async () => {
            if (!client) return;
            try {
              const res = await api.pushChannelToDevice(client, channel.key);
              notify.success(`Added "${channel.name}" to device (slot ${res.idx})`);
            } catch (err) {
              notify.failure('Add', err);
            }
          },
          { icon: Plus, disabled: !connected || !client },
        ),
    menuSeparator,
    menuItem(
      'Delete from app (clears history)',
      async () => {
        if (!client) return;
        try {
          await api.deleteChannel(client, channel.key);
          notify.success(`Deleted "${channel.name}" from app`);
        } catch (err) {
          notify.failure('Delete', err);
        }
      },
      { icon: Trash, danger: true, disabled: !client },
    ),
  ];

  return <ContextMenuEntries items={items} />;
}
