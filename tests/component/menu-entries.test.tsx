import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Plus, Trash } from 'lucide-react';
import { describe, expect, test, vi } from 'vitest';
import {
  ContextMenuEntries,
  DropdownMenuEntries,
  EntryContextMenu,
  type MenuEntry,
  menuItem,
  menuSeparator,
  restoreFocusUnlessMoved,
} from '@/components/menuEntries';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

const items = (onAdd = () => {}, onDelete = () => {}): MenuEntry[] => [
  menuItem('Add', onAdd, { icon: Plus, hint: '⌘N' }),
  menuItem('Disabled thing', () => {}, { disabled: true }),
  menuSeparator,
  menuItem('Delete', onDelete, { icon: Trash, danger: true, testid: 'delete-item' }),
];

function RightClickable({
  onOpenChange,
  entries = items(),
}: {
  onOpenChange?: (o: boolean) => void;
  entries?: MenuEntry[];
}) {
  return (
    <EntryContextMenu content={<ContextMenuEntries items={entries} />} onOpenChange={onOpenChange}>
      <button type="button">row</button>
    </EntryContextMenu>
  );
}

describe('EntryContextMenu', () => {
  test('renders the entries as a real menu', () => {
    render(<RightClickable />);
    fireEvent.contextMenu(screen.getByText('row'));

    const menu = screen.getByRole('menu');
    expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(3);
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1);
    expect(screen.getByText('Disabled thing').closest('[role="menuitem"]')?.hasAttribute('data-disabled')).toBe(true);
    expect(screen.getByTestId('delete-item').getAttribute('data-variant')).toBe('destructive');
    expect(screen.getByText('⌘N')).toBeTruthy();
  });

  test('runs an item on select, then closes', () => {
    const onAdd = vi.fn();
    render(<RightClickable entries={items(onAdd)} />);
    fireEvent.contextMenu(screen.getByText('row'));
    fireEvent.click(screen.getByText('Add'));
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  test('arrow keys skip disabled items', async () => {
    render(<RightClickable />);
    fireEvent.contextMenu(screen.getByText('row'));
    const menu = screen.getByRole('menu');
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));

    fireEvent.keyDown(document.activeElement as Element, { key: 'Home' });
    expect(document.activeElement?.textContent).toContain('Add');
    // Radix's roving focus moves on the next tick.
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Delete'));
  });

  test('reports the menu open and closed', () => {
    const onOpenChange = vi.fn();
    render(<RightClickable onOpenChange={onOpenChange} />);
    fireEvent.contextMenu(screen.getByText('row'));
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  test('reports a close when the trigger unmounts with the menu open', () => {
    // A virtualized list can recycle the row under an open menu; Radix fires
    // no onOpenChange(false) for an unmounted root, which would leave the
    // list's "a menu is open" state stuck.
    const onOpenChange = vi.fn();
    const { unmount } = render(<RightClickable onOpenChange={onOpenChange} />);
    fireEvent.contextMenu(screen.getByText('row'));
    onOpenChange.mockClear();
    unmount();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('does not report a close on unmount when already closed', () => {
    const onOpenChange = vi.fn();
    const { unmount } = render(<RightClickable onOpenChange={onOpenChange} />);
    unmount();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  test('a disabled trigger opens no menu and leaves the native one alone', () => {
    render(
      <EntryContextMenu content={<ContextMenuEntries items={items()} />} disabled>
        <button type="button">row</button>
      </EntryContextMenu>,
    );
    // fireEvent returns false when the event was default-prevented.
    expect(fireEvent.contextMenu(screen.getByText('row'))).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('DropdownMenuEntries', () => {
  test('opens from the keyboard with focus on the first item', async () => {
    render(
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button">More</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuEntries items={items()} />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    fireEvent.keyDown(screen.getByText('More'), { key: 'ArrowDown' });
    expect(screen.getByRole('menu')).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Add'));
  });
});

describe('restoreFocusUnlessMoved', () => {
  test('lets Radix restore focus when nothing else holds it', () => {
    (document.activeElement as HTMLElement | null)?.blur();
    const e = new Event('focusout', { cancelable: true });
    restoreFocusUnlessMoved(e);
    expect(e.defaultPrevented).toBe(false);
  });

  test('keeps focus where an item moved it (e.g. a popover it opened)', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    const e = new Event('focusout', { cancelable: true });
    restoreFocusUnlessMoved(e);
    expect(e.defaultPrevented).toBe(true);
    input.remove();
  });
});

describe('menu content styles', () => {
  // jsdom runs no CSS animations, so Presence always unmounts at once here and
  // can't reproduce the real bug: with an exit animation, Chromium keeps the
  // closing menu mounted and focused, so Escape→Enter fires a dismissed item.
  test('has no exit animation, so a closed menu unmounts immediately', async () => {
    const { menuContentClass } = await import('@/components/ui/menu-styles');
    expect(menuContentClass).not.toMatch(/data-\[state=closed\]/);
  });
});
