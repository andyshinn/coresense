// Shared look for context-menu.tsx and dropdown-menu.tsx: Radix builds both
// on one Menu primitive, and they should look like one menu too. Themed to the
// cs-* tokens rather than shadcn's popover/accent variables.

/** Gap kept between a menu and the window edge (Radix `collisionPadding`). */
export const MENU_COLLISION_PADDING = 8;

// Open animation only. An exit animation keeps Radix's Presence mounting the
// closing content — with focus still on an item — so Enter (or a fast double
// Enter) during the fade would fire an item of a menu the user already
// dismissed. Without one, the content unmounts the instant the menu closes.
export const menuContentClass =
  'z-50 min-w-44 overflow-x-hidden overflow-y-auto rounded-md border border-cs-border bg-cs-bg-2 p-1 text-xs text-cs-text-muted shadow-lg outline-hidden data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95';

export const menuItemClass =
  'relative flex w-full cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-left outline-hidden select-none focus:bg-cs-bg-3 focus:text-cs-text data-[disabled]:pointer-events-none data-[disabled]:text-cs-text-dim data-[disabled]:opacity-60 data-[inset]:pl-7 data-[variant=destructive]:text-cs-danger data-[variant=destructive]:focus:bg-cs-danger/10 data-[variant=destructive]:focus:text-cs-danger [&_svg]:pointer-events-none [&_svg]:shrink-0';

export const menuLabelClass = 'px-2 py-1.5 text-[11px] font-medium text-cs-text-dim data-[inset]:pl-7';

export const menuSeparatorClass = '-mx-1 my-1 h-px bg-cs-border';

export const menuShortcutClass = 'ml-auto text-[10px] tracking-widest text-cs-text-dim';
