import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { MessageItem } from '@/components/MessageItem';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { Message } from '../../src/shared/types';
import { renderWithClient } from '../support/renderWithClient';

const message: Message = { id: 'm1', key: 'ch:x', fromPublicKeyHex: 'a3f9', body: 'hi', ts: 0, state: 'received' };
const mine = (over: Partial<Message> = {}): Message => ({
  id: 'm2',
  key: 'ch:x',
  body: 'yo',
  ts: 0,
  state: 'sent',
  ...over,
});

describe('MessageItem quick bar', () => {
  test('interactive rows render the quick bar (Reply present for others)', () => {
    renderWithClient(
      <TooltipProvider>
        <MessageItem
          message={message}
          isSelf={false}
          style="rich"
          senderName="K5TH"
          timeFormat="24h"
          onSelect={() => {}}
          onReply={() => {}}
          onReact={() => {}}
          onMacro={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.getByRole('button', { name: 'Reply' })).toBeTruthy();
  });

  test('with a client provided, the macro cluster is reachable', () => {
    renderWithClient(
      <TooltipProvider>
        <MessageItem
          message={message}
          isSelf={false}
          style="rich"
          senderName="K5TH"
          timeFormat="24h"
          onSelect={() => {}}
          onReply={() => {}}
          onReact={() => {}}
          onMacro={vi.fn()}
        />
      </TooltipProvider>,
    );
    expect(screen.getByRole('button', { name: 'All macros' })).toBeTruthy();
  });

  test('without a client the macro cluster is omitted', () => {
    render(
      <TooltipProvider>
        <MessageItem
          message={message}
          isSelf={false}
          style="rich"
          senderName="K5TH"
          timeFormat="24h"
          onSelect={() => {}}
          onReply={() => {}}
          onReact={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByRole('button', { name: 'All macros' })).toBeNull();
  });

  test('non-interactive previews (no onSelect) render no quick bar', () => {
    render(<MessageItem message={message} isSelf={false} style="rich" senderName="K5TH" timeFormat="24h" />);
    expect(screen.queryByRole('button', { name: 'Reply' })).toBeNull();
  });

  // The bar is revealed by :hover, and the right-click that opens the menu
  // leaves the cursor inside the row — so without this the two overlap.
  test('the quick bar is gone while the row context menu is open', () => {
    const { rerender } = renderWithClient(
      <TooltipProvider>
        <MessageItem
          message={message}
          isSelf={false}
          style="rich"
          senderName="K5TH"
          timeFormat="24h"
          contextMenuOpen
          onSelect={() => {}}
          onReply={() => {}}
          onReact={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId('message-quick-bar')).toBeNull();

    // …and comes back when the menu closes, rather than being suppressed for
    // the rest of the row's life.
    rerender(
      <TooltipProvider>
        <MessageItem
          message={message}
          isSelf={false}
          style="rich"
          senderName="K5TH"
          timeFormat="24h"
          contextMenuOpen={false}
          onSelect={() => {}}
          onReply={() => {}}
          onReact={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.getByTestId('message-quick-bar')).toBeTruthy();
  });
});

// Re-send is the one item where the right-click/overflow gap costs a recovery
// action, so assert it survives the MessageItem → MessageQuickBar →
// OverflowMenu hand-off rather than only unit-testing buildMessageMenuItems.
// The "…" trigger is a Radix DropdownMenu trigger, which opens on a primary
// pointerdown (as a native menu button does), not on click.
const openMore = () => fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0 });

describe('MessageItem overflow menu: Re-send', () => {
  const renderOwn = (message: Message, onResend?: (m: Message) => void) =>
    renderWithClient(
      <TooltipProvider>
        <MessageItem
          message={message}
          isSelf
          style="rich"
          senderName=""
          timeFormat="24h"
          onSelect={() => {}}
          onReact={() => {}}
          onResend={onResend}
        />
      </TooltipProvider>,
    );

  test('a failed own message offers Re-send in the overflow menu', () => {
    const onResend = vi.fn();
    const failed = mine({ state: 'failed' });
    renderOwn(failed, onResend);
    openMore();
    fireEvent.click(screen.getByText('Re-send'));
    expect(onResend).toHaveBeenCalledWith(failed);
  });

  test('a delivered own message does not', () => {
    renderOwn(mine({ state: 'sent' }), vi.fn());
    openMore();
    expect(screen.getByText('Delete message')).toBeTruthy();
    expect(screen.queryByText('Re-send')).toBeNull();
  });

  test('without an onResend handler a failed message offers nothing to click', () => {
    renderOwn(mine({ state: 'failed' }));
    openMore();
    expect(screen.queryByText('Re-send')).toBeNull();
  });
});
