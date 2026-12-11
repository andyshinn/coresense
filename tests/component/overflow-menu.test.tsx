import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { OverflowMenu } from '@/features/message-actions/OverflowMenu';
import { useStore } from '@/lib/store';
import type { Message } from '../../src/shared/types';

const message: Message = {
  id: 'm1',
  key: 'ch:x',
  fromPublicKeyHex: 'a3f9c1d8',
  body: 'hi',
  ts: 0,
  state: 'received',
  meta: {
    paths: [
      {
        id: 'p',
        hashMode: 1,
        finalSnr: 0,
        hops: [
          { kind: 'origin', shortId: 'a3' },
          { kind: 'sink', shortId: 'me' },
        ],
      },
    ],
  },
};

describe('OverflowMenu', () => {
  // Restore the clipboard we stub below so it doesn't leak into later tests.
  const originalClipboard = navigator.clipboard;
  afterEach(() => {
    Object.assign(navigator, { clipboard: originalClipboard });
  });

  test('copies the public key', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(
      <OverflowMenu message={message} isSelf={false} senderName="nate" onBlock={() => {}} open onOpenChange={() => {}}>
        <button type="button">⋯</button>
      </OverflowMenu>,
    );
    fireEvent.click(screen.getByText('Copy public key'));
    expect(writeText).toHaveBeenCalledWith('a3f9c1d8');
  });

  test('view contact routes to the sender', () => {
    render(
      <OverflowMenu message={message} isSelf={false} senderName="nate" onBlock={() => {}} open onOpenChange={() => {}}>
        <button type="button">⋯</button>
      </OverflowMenu>,
    );
    fireEvent.click(screen.getByText('View contact'));
    expect(useStore.getState().ui.activeKey).toBe('c:a3f9c1d8');
  });

  test('offers Delete message and stages it for confirmation', () => {
    useStore.setState({ pendingDeleteMessageId: null });
    render(
      <OverflowMenu message={message} isSelf={false} senderName="nate" onBlock={() => {}} open onOpenChange={() => {}}>
        <button type="button">⋯</button>
      </OverflowMenu>,
    );
    fireEvent.click(screen.getByText('Delete message'));
    expect(useStore.getState().pendingDeleteMessageId).toBe('m1');
  });

  test('no longer offers the retired Dismiss locally item', () => {
    render(
      <OverflowMenu message={message} isSelf={false} senderName="nate" onBlock={() => {}} open onOpenChange={() => {}}>
        <button type="button">⋯</button>
      </OverflowMenu>,
    );
    expect(screen.queryByText('Dismiss locally')).toBeNull();
  });

  test('is announced as a menu of menuitems, not a dialog of buttons', () => {
    render(
      <OverflowMenu message={message} isSelf={false} senderName="nate" onBlock={() => {}} open onOpenChange={() => {}}>
        <button type="button">⋯</button>
      </OverflowMenu>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    const menu = screen.getByRole('menu');
    expect(screen.getByText('Copy public key').closest('[role="menuitem"]')).toBeTruthy();
    expect(menu.querySelectorAll('[role="menuitem"]').length).toBeGreaterThan(3);
  });

  test('leaves the rest of the page clickable while open', () => {
    // A modal menu sets pointer-events: none on <body>, so the first click on
    // e.g. the composer would only dismiss the menu.
    render(
      <OverflowMenu message={message} isSelf={false} senderName="nate" onBlock={() => {}} open onOpenChange={() => {}}>
        <button type="button">⋯</button>
      </OverflowMenu>,
    );
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(document.body.style.pointerEvents).not.toBe('none');
  });

  test('closes after running an item', () => {
    const onOpenChange = vi.fn();
    render(
      <OverflowMenu message={message} isSelf={false} senderName="nate" onBlock={() => {}} open onOpenChange={onOpenChange}>
        <button type="button">⋯</button>
      </OverflowMenu>,
    );
    fireEvent.click(screen.getByText('View contact'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  test('omits Block sender on your own message', () => {
    const mine: Message = { id: 'm9', key: 'ch:x', body: 'yo', ts: 0, state: 'sent' };
    render(
      <OverflowMenu message={mine} isSelf senderName={undefined} onBlock={() => {}} open onOpenChange={() => {}}>
        <button type="button">⋯</button>
      </OverflowMenu>,
    );
    expect(screen.queryByText('Block sender…')).toBeNull();
    expect(screen.getByText('Delete message')).toBeTruthy();
  });
});
