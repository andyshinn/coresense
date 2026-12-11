import { ChevronRight, type LucideIcon } from 'lucide-react';
import { Collapsible } from 'radix-ui';
import type { ReactNode } from 'react';
import { EntryContextMenu } from '../../components/menuEntries';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../components/ui/sidebar';
import { cn } from '../../lib/utils';
import { UnreadChip } from './atoms';

/** Top-level menu row that opens a submenu with icon + label + rotating chevron and aggregate unread badge. */
export function ParentBranch({
  label,
  icon: Icon,
  open,
  onToggle,
  unreadTotal = 0,
  trailingAction,
  contextMenu,
  children,
}: {
  label: string;
  icon: LucideIcon;
  open: boolean;
  onToggle: () => void;
  unreadTotal?: number;
  /** Optional action rendered absolute-positioned right of the button — typically wraps a PopoverTrigger via SidebarMenuAction asChild. */
  trailingAction?: ReactNode;
  /** Right-click menu on the branch row: `content` is the items element (see
   *  EntryContextMenu); `disabled` lets the native menu through instead. */
  contextMenu?: { content: ReactNode; disabled?: boolean };
  children: ReactNode;
}) {
  // In icon-collapsed mode the submenu is hidden via CSS, so a normal
  // Collapsible-toggle click does nothing visible. Treat the click as
  // "expand the sidebar and ensure this branch is open" instead — the user's
  // intent (see this group's contents) is the same either way.
  const { state, setOpen } = useSidebar();
  const handleClick = () => {
    if (state === 'collapsed') {
      setOpen(true);
      if (!open) onToggle();
      return;
    }
    onToggle();
  };
  const button = (
    <SidebarMenuButton tooltip={label} onClick={handleClick}>
      <Icon />
      <span>{label}</span>
      {unreadTotal > 0 && <UnreadChip count={unreadTotal} className="ml-auto" />}
      <ChevronRight
        className={cn(
          'transition-transform duration-200 group-data-[state=open]/collapsible:rotate-90',
          unreadTotal > 0 ? '' : 'ml-auto',
        )}
      />
    </SidebarMenuButton>
  );
  return (
    <Collapsible.Root open={open} className="group/collapsible" asChild>
      <SidebarMenuItem>
        {contextMenu ? (
          <EntryContextMenu content={contextMenu.content} disabled={contextMenu.disabled}>
            {button}
          </EntryContextMenu>
        ) : (
          button
        )}
        {trailingAction}
        <Collapsible.Content>{children}</Collapsible.Content>
      </SidebarMenuItem>
    </Collapsible.Root>
  );
}
