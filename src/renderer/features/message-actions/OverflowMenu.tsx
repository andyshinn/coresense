import type { ReactNode } from 'react';
import type { Message } from '../../../shared/types';
import type { BlockSenderDialogPrefill } from '../../components/BlockSenderDialog';
import { DropdownMenuEntries, restoreFocusUnlessMoved } from '../../components/menuEntries';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../../components/ui/dropdown-menu';
import { useStore } from '../../lib/store';
import { buildMessageMenuItems } from './menuItems';

interface Props {
  message: Message;
  isSelf: boolean;
  senderName: string | undefined;
  onBlock: (prefill: BlockSenderDialogPrefill) => void;
  onResend?: (m: Message) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

/** The action bar's "…" dropdown. Renders the same MenuEntry[] the
 *  right-click menu does — two renderers, one item list. */
export function OverflowMenu({ message, isSelf, senderName, onBlock, onResend, open, onOpenChange, children }: Props) {
  return (
    // Non-modal, like the Popover it replaced: a modal menu blocks pointer
    // events on the page, so the first click on the composer (or anywhere)
    // would only dismiss the menu.
    <DropdownMenu open={open} onOpenChange={onOpenChange} modal={false}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="end"
        sideOffset={8}
        className="w-[216px] border-cs-border-strong"
        onCloseAutoFocus={restoreFocusUnlessMoved}
      >
        <OverflowItems message={message} isSelf={isSelf} senderName={senderName} onBlock={onBlock} onResend={onResend} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Mounted only while the menu is open — every message row carries a closed
 *  OverflowMenu, so the item list (and its store subscriptions) stays lazy. */
function OverflowItems({
  message,
  isSelf,
  senderName,
  onBlock,
  onResend,
}: Pick<Props, 'message' | 'isSelf' | 'senderName' | 'onBlock' | 'onResend'>) {
  const setActiveKey = useStore((s) => s.setActiveKey);
  const setPendingDeleteMessageId = useStore((s) => s.setPendingDeleteMessageId);

  const items = buildMessageMenuItems({
    message,
    isSelf,
    senderName,
    onViewContact: (key) => setActiveKey(key),
    onBlock,
    onDelete: (m) => setPendingDeleteMessageId(m.id),
    onResend,
  });

  return <DropdownMenuEntries items={items} />;
}
