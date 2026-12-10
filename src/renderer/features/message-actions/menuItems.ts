import { Copy, KeyRound, Radio, RotateCw, ShieldOff, Trash, User, Waypoints } from 'lucide-react';
import type { ContactKey } from '../../../shared/conversationKey';
import { contactKey } from '../../../shared/conversationKey';
import { parseSender } from '../../../shared/sender';
import type { Message } from '../../../shared/types';
import type { BlockSenderDialogPrefill } from '../../components/BlockSenderDialog';
import { type ContextMenuEntry, menuItem, menuSeparator } from '../../components/ContextMenu';
import { copyToClipboard } from '../../lib/clipboard';
import { notify } from '../../lib/notify';
import { formatAllPathsHeard, formatFirstPathHeard } from './paths';

export interface BuildMessageMenuOpts {
  message: Message;
  isSelf: boolean;
  senderName: string | undefined;
  onViewContact: (key: ContactKey) => void;
  onBlock: (prefill: BlockSenderDialogPrefill) => void;
  /** Omitted where kept history is read-only: no Delete item then. */
  onDelete?: (message: Message) => void;
  onResend?: (m: Message) => void;
}

/** Push `entry` only when the list doesn't already end with a separator, so a
 *  group whose items were all filtered out doesn't leave a double rule. */
function pushSeparator(items: ContextMenuEntry[]): void {
  if (items.length > 0 && items[items.length - 1].kind !== 'separator') items.push(menuSeparator);
}

/** The one item set behind both the right-click menu and the action-bar
 *  overflow menu. Two renderers, one list. */
export function buildMessageMenuItems({
  message,
  isSelf,
  senderName,
  onViewContact,
  onBlock,
  onDelete,
  onResend,
}: BuildMessageMenuOpts): ContextMenuEntry[] {
  const copy = (text: string, label: string) => copyToClipboard(text, () => notify.success(label));

  const items: ContextMenuEntry[] = [menuItem('Copy text', () => copy(message.body, 'Copied message text'), { icon: Copy })];

  const sender = parseSender(message.fromPublicKeyHex);
  const realPk = sender.kind === 'pubkey' ? sender.pk : undefined;
  const firstPath = formatFirstPathHeard(message);
  const allPaths = formatAllPathsHeard(message);

  if (realPk || firstPath || allPaths) pushSeparator(items);
  if (realPk) {
    items.push(menuItem('View contact', () => onViewContact(contactKey(realPk)), { icon: User }));
    items.push(menuItem('Copy public key', () => copy(realPk, 'Copied public key'), { icon: KeyRound }));
  }
  if (firstPath) {
    items.push(menuItem('Copy first path heard', () => copy(firstPath, 'Copied first path'), { icon: Waypoints }));
  }
  if (allPaths) {
    items.push(menuItem('Copy all paths heard', () => copy(allPaths, 'Copied all paths'), { icon: Radio }));
  }

  const canResend = message.state === 'failed' && onResend != null;
  if (canResend || !isSelf) pushSeparator(items);
  if (canResend && onResend) {
    items.push(menuItem('Re-send', () => onResend(message), { icon: RotateCw }));
  }
  if (!isSelf) {
    // Origin hop pk would carry an advert-resolved pubkey, but the current
    // path-build pipeline never populates it for channel messages — it's always
    // null. Treat it as the authoritative source if a future change wires it.
    const originHop = message.meta?.paths?.[0]?.hops.find((h) => h.kind === 'origin');
    const pubkey = realPk ?? originHop?.pk ?? undefined;
    // Prefix is the first 4 hex chars of the real pubkey. originHop.shortId
    // is a 2-char name-derived display label (NOT hex), so we don't use it as
    // a pubkey prefix — that would silently create rules like pattern='sr'
    // that match by name lookalike, which is misleading.
    const prefix = pubkey?.slice(0, 4);
    items.push(
      menuItem('Block sender…', () => onBlock({ pubkey, pubkeyPrefix: prefix, name: senderName || undefined }), {
        icon: ShieldOff,
      }),
    );
  }

  if (onDelete) {
    pushSeparator(items);
    items.push(
      menuItem('Delete message', () => onDelete(message), {
        icon: Trash,
        danger: true,
        testid: 'delete-message-menu-item',
      }),
    );
  }

  return items;
}
