import type { LucideIcon } from 'lucide-react';
import { type ComponentType, type ReactElement, type ReactNode, useEffect, useRef } from 'react';
import { cn } from '../lib/utils';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from './ui/context-menu';
import { DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut } from './ui/dropdown-menu';

// A renderer-agnostic menu item list. Producers (menuItems.ts, the left-nav
// row menus) build a MenuEntry[]; the right-click menu and the action bar's
// "…" dropdown are two renderers over it, both on Radix's shared Menu primitive.

export interface MenuItemEntry {
  kind?: 'item';
  label: string;
  onClick: () => void;
  icon?: LucideIcon;
  disabled?: boolean;
  danger?: boolean;
  hint?: string;
  /** Optional test anchor forwarded as `data-testid` on the rendered menu item. */
  testid?: string;
}

export interface MenuSeparatorEntry {
  kind: 'separator';
}

export type MenuEntry = MenuItemEntry | MenuSeparatorEntry;

/** Builds a MenuItemEntry with sensible defaults. */
export function menuItem(
  label: string,
  onClick: () => void,
  extra: Partial<Omit<MenuItemEntry, 'label' | 'onClick' | 'kind'>> = {},
): MenuItemEntry {
  return { kind: 'item', label, onClick, ...extra };
}

export const menuSeparator: MenuSeparatorEntry = { kind: 'separator' };

/** The Item/Separator/Shortcut trio of one Radix menu flavour. */
interface MenuParts {
  Item: ComponentType<{
    disabled?: boolean;
    variant?: 'default' | 'destructive';
    className?: string;
    onSelect?: (e: Event) => void;
    'data-testid'?: string;
    children?: ReactNode;
  }>;
  Separator: ComponentType<object>;
  Shortcut: ComponentType<{ children?: ReactNode }>;
}

/** Visual density: `compact` is the right-click menu, `comfortable` the
 *  action bar's dropdown (bigger text and icons, as before the migration). */
export type MenuDensity = 'compact' | 'comfortable';

const ICON_SIZE: Record<MenuDensity, number> = { compact: 11, comfortable: 15 };
const ITEM_CLASS: Record<MenuDensity, string> = {
  compact: 'px-3',
  comfortable:
    'gap-2.5 text-[12.5px] text-cs-text [&_svg]:text-cs-text-muted data-[variant=destructive]:[&_svg]:text-cs-danger',
};

function renderMenuEntries(items: MenuEntry[], { Item, Separator, Shortcut }: MenuParts, density: MenuDensity) {
  return items.map((entry, i) => {
    if (entry.kind === 'separator') {
      // biome-ignore lint/suspicious/noArrayIndexKey: separators carry no identity
      return <Separator key={`sep-${i}`} />;
    }
    const Icon = entry.icon;
    return (
      <Item
        key={entry.label}
        disabled={entry.disabled}
        variant={entry.danger ? 'destructive' : 'default'}
        data-testid={entry.testid}
        // Radix closes the menu after onSelect returns.
        onSelect={() => entry.onClick()}
        className={ITEM_CLASS[density]}
      >
        {Icon && <Icon size={ICON_SIZE[density]} aria-hidden="true" />}
        <span className="flex-1 truncate">{entry.label}</span>
        {entry.hint && <Shortcut>{entry.hint}</Shortcut>}
      </Item>
    );
  });
}

const CONTEXT_PARTS: MenuParts = {
  Item: ContextMenuItem,
  Separator: ContextMenuSeparator,
  Shortcut: ContextMenuShortcut,
};
const DROPDOWN_PARTS: MenuParts = {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Shortcut: DropdownMenuShortcut,
};

/** `items` as ContextMenu items — render inside a `ContextMenuContent`. */
export function ContextMenuEntries({ items, density = 'compact' }: { items: MenuEntry[]; density?: MenuDensity }) {
  return <>{renderMenuEntries(items, CONTEXT_PARTS, density)}</>;
}

/** `items` as DropdownMenu items — render inside a `DropdownMenuContent`. */
export function DropdownMenuEntries({ items, density = 'comfortable' }: { items: MenuEntry[]; density?: MenuDensity }) {
  return <>{renderMenuEntries(items, DROPDOWN_PARTS, density)}</>;
}

/**
 * `onCloseAutoFocus` for menus whose items open another layer (a popover, a
 * dialog). Radix restores focus to the trigger once the menu has unmounted; if
 * an item already moved focus into something it opened, that restore would
 * yank focus back out — and a non-modal Popover dismisses itself on focus
 * leaving it. So restore only when focus has nowhere better to be.
 */
export function restoreFocusUnlessMoved(e: Event): void {
  const active = document.activeElement;
  if (active && active !== document.body) e.preventDefault();
}

/**
 * Right-click menu wrapped around a single trigger element (which must accept
 * a ref and spread props — Radix merges its handlers onto it via `asChild`).
 *
 * Pass `content` as an element (e.g. `<ChannelMenuItems …/>`): Radix only
 * mounts it while the menu is open, so whatever builds the items — and any
 * store/api hooks it needs — costs nothing on the closed rows of long lists.
 *
 * `onOpenChange` also reports `false` if the trigger unmounts while the menu
 * is open (a virtualized list recycling the row), which Radix itself wouldn't.
 */
export function EntryContextMenu({
  children,
  content,
  disabled,
  onOpenChange,
  className,
}: {
  children: ReactElement;
  content: ReactNode;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}) {
  const openRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  useEffect(
    () => () => {
      if (openRef.current) onOpenChangeRef.current?.(false);
    },
    [],
  );
  return (
    <ContextMenu
      // Non-modal, like a native context menu: a modal one sets
      // `pointer-events: none` on the page, so right-clicking another row while
      // a menu is open would only dismiss it instead of opening that row's.
      modal={false}
      onOpenChange={(open) => {
        openRef.current = open;
        onOpenChange?.(open);
      }}
    >
      <ContextMenuTrigger asChild disabled={disabled}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent className={cn(className)} onCloseAutoFocus={restoreFocusUnlessMoved}>
        {content}
      </ContextMenuContent>
    </ContextMenu>
  );
}
