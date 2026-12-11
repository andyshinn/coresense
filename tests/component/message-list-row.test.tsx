import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Item } from '@/components/messageListItems';
import type { Message } from '../../src/shared/types';

// The real list needs layout, so this stand-in just renders every seeded item
// through the ItemContent MessageList hands it, with the row context it builds.
// That is the hand-off under test: MessageList → ItemRow → MessageItem.
vi.mock('@virtuoso.dev/message-list', () => ({
  VirtuosoMessageListLicense: ({ children }: { children: React.ReactNode }) => children,
  VirtuosoMessageList: ({
    initialData,
    context,
    ItemContent,
  }: {
    initialData?: Item[];
    context: unknown;
    ItemContent: React.ComponentType<{ data: Item; index: number; context: unknown }>;
  }) => (
    <>
      {(initialData ?? []).map((data, index) => (
        <ItemContent key={data.kind === 'msg' ? data.m.id : data.id} data={data} index={index} context={context} />
      ))}
    </>
  ),
  scrollToBottomAlways: () => 'ALWAYS',
  scrollToBottomIfAtBottom: () => false,
}));

const { MessageList } = await import('@/components/MessageList');
const { TooltipProvider } = await import('@/components/ui/tooltip');
const { useStore } = await import('@/lib/store');
const { fmtMessageTime } = await import('@/lib/time');

// Today at 13:05, so the 12h and 24h renderings differ.
const now = new Date();
const TS = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 13, 5).getTime();
const message: Message = { id: 'm1', key: 'ch:x', fromPublicKeyHex: 'a3f9', body: 'hi', ts: TS, state: 'received' };

function renderList() {
  return render(
    <TooltipProvider>
      <MessageList
        conversationKey="ch:x"
        messages={[message]}
        contacts={[]}
        selectedId={null}
        onSelect={() => {}}
        style="rich"
        lastReadMs={0}
        onMarkRead={() => {}}
        onReact={() => {}}
      />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  useStore.setState((s) => ({ windowFocused: true, appSettings: { ...s.appSettings, timeFormat: '24h' } }));
});

describe('MessageList row hand-off', () => {
  // A dropped prop between the list's row context and MessageItem is exactly
  // the regression this threading invites — assert the flag survives it.
  it('suppresses the quick bar while the row context menu is open', async () => {
    renderList();
    expect(screen.getByTestId('message-quick-bar')).toBeTruthy();

    fireEvent.contextMenu(screen.getByText('hi'));
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(screen.queryByTestId('message-quick-bar')).toBeNull();

    // Radix dismisses on an Escape that reaches the document while the menu
    // (which takes focus on open) has it.
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByTestId('message-quick-bar')).toBeTruthy();
  });

  it('moves focus into the right-click menu and drives it from the keyboard', async () => {
    useStore.setState({ pendingDeleteMessageId: null });
    renderList();
    fireEvent.contextMenu(screen.getByText('hi'));
    const menu = screen.getByRole('menu');
    // Focus lands in the menu, so the keyboard reaches it straight away.
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));

    // Roving focus: End jumps to the last item (Delete message), Enter runs it.
    fireEvent.keyDown(document.activeElement as Element, { key: 'End' });
    expect(document.activeElement?.textContent).toBe('Delete message');
    fireEvent.keyDown(document.activeElement as Element, { key: 'Enter' });

    expect(useStore.getState().pendingDeleteMessageId).toBe('m1');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('renders the clock in the stored time format', () => {
    renderList();
    expect(screen.getByText(fmtMessageTime(TS, '24h'))).toBeTruthy();
    expect(screen.queryByText(fmtMessageTime(TS, '12h'))).toBeNull();
  });

  // Virtuoso 1.19+ queues a replace behind an in-flight scroll, so after a
  // conversation switch the list can still paint the previous conversation's
  // rows with the NEW conversation's callbacks. The stand-in above models that
  // exactly: it keeps rendering the mount-time items with the latest context.
  it('renders rows left over from the previous conversation inert', async () => {
    const failed: Message = { id: 'a1', key: 'dm:a', body: 'secret for A', ts: TS, state: 'failed' };
    const onResend = vi.fn();
    const onSelect = vi.fn();
    const props = {
      contacts: [],
      selectedId: null,
      onSelect,
      style: 'rich' as const,
      lastReadMs: 0,
      onMarkRead: () => {},
      onResend,
    };
    const { rerender } = render(
      <TooltipProvider>
        <MessageList conversationKey="dm:a" messages={[failed]} {...props} />
      </TooltipProvider>,
    );
    // Live in its own conversation: the row offers Re-send.
    fireEvent.contextMenu(screen.getByText('secret for A'));
    expect(screen.getByRole('menuitem', { name: /re-send/i })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();

    rerender(
      <TooltipProvider>
        <MessageList
          conversationKey="dm:b"
          messages={[{ id: 'b1', key: 'dm:b', body: 'for B', ts: TS, state: 'received' }]}
          {...props}
        />
      </TooltipProvider>,
    );
    const stale = screen.getByText('secret for A');
    fireEvent.contextMenu(stale);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.click(stale);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /re-send/i })).toBeNull();
    expect(onResend).not.toHaveBeenCalled();
  });
});
