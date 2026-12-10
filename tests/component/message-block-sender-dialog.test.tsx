import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { notify } from '../support/notifyMock';
import { renderWithClient } from '../support/renderWithClient';

const addBlockRules = vi.fn();
vi.mock('@/lib/api', () => ({ api: { addBlockRules: (...a: unknown[]) => addBlockRules(...a) } }));
vi.mock('@/lib/notify', () => import('../support/notifyMock'));

const { BlockSenderDialog } = await import('@/components/BlockSenderDialog');

beforeEach(() => {
  addBlockRules.mockReset().mockResolvedValue(undefined);
  vi.clearAllMocks();
});

describe('BlockSenderDialog', () => {
  it('turns each checked prefill identifier into one rule, in table order', async () => {
    const onClose = vi.fn();
    renderWithClient(<BlockSenderDialog open prefill={{ name: 'Bob', pubkey: 'aa11' }} onClose={onClose} />);

    // Key prefix wasn't prefilled, so its row is disabled and contributes nothing.
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes.slice(0, 3).map((b) => b.getAttribute('data-state'))).toEqual(['checked', 'unchecked', 'checked']);
    expect(boxes[1].hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Block' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    const rules = addBlockRules.mock.calls[0][1] as Array<{ type: string; pattern: string; enabled: boolean }>;
    expect(rules.map((r) => [r.type, r.pattern, r.enabled])).toEqual([
      ['pubkey', 'aa11', true],
      ['name', 'Bob', true],
    ]);
    expect(notify.success).toHaveBeenCalledWith('Added 2 block rules');
  });

  it('unchecking an identifier drops its rule', async () => {
    const onClose = vi.fn();
    renderWithClient(<BlockSenderDialog open prefill={{ name: 'Bob', pubkey: 'aa11' }} onClose={onClose} />);
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Block' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect((addBlockRules.mock.calls[0][1] as Array<{ type: string }>).map((r) => r.type)).toEqual(['name']);
  });

  // One sender blocked by several identifiers is one block: Settings → Blocked
  // senders lists the group as one row and disables / unblocks it as one.
  it('links the rules of one submit into a single group', async () => {
    const onClose = vi.fn();
    renderWithClient(<BlockSenderDialog open prefill={{ name: 'Bob', pubkey: 'aa11' }} onClose={onClose} />);
    fireEvent.click(screen.getAllByRole('checkbox')[3]); // + the regex row, prefilled from the name

    fireEvent.click(screen.getByRole('button', { name: 'Block' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    const rules = addBlockRules.mock.calls[0][1] as Array<{ type: string; groupId?: string }>;
    expect(rules.map((r) => r.type)).toEqual(['pubkey', 'name', 'nameRegex']);
    expect(rules[0].groupId).toMatch(/^sender:./);
    expect(rules.map((r) => r.groupId)).toEqual([rules[0].groupId, rules[0].groupId, rules[0].groupId]);
  });

  // crypto.randomUUID exists only in secure contexts; the UI is also served
  // over plain http to LAN browsers, where calling it would throw.
  it('links a group without crypto.randomUUID (plain-http LAN browsers)', async () => {
    const randomUUID = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new TypeError('crypto.randomUUID is not a function');
    });
    try {
      const onClose = vi.fn();
      renderWithClient(<BlockSenderDialog open prefill={{ name: 'Bob', pubkey: 'aa11' }} onClose={onClose} />);

      fireEvent.click(screen.getByRole('button', { name: 'Block' }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());

      const rules = addBlockRules.mock.calls[0][1] as Array<{ groupId?: string }>;
      expect(rules.map((r) => r.groupId)).toEqual([expect.stringMatching(/^sender:[0-9a-f]{32}$/), rules[0].groupId]);
      expect(randomUUID).not.toHaveBeenCalled();
    } finally {
      randomUUID.mockRestore();
    }
  });

  it('gives each submit its own group', async () => {
    for (let i = 0; i < 2; i++) {
      const onClose = vi.fn();
      const { unmount } = renderWithClient(
        <BlockSenderDialog open prefill={{ name: 'Bob', pubkey: 'aa11' }} onClose={onClose} />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Block' }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      unmount();
    }

    const [first, second] = addBlockRules.mock.calls.map((c) => (c[1] as Array<{ groupId?: string }>)[0].groupId);
    expect(first).toEqual(expect.any(String));
    expect(second).not.toBe(first);
  });

  it('leaves a lone rule standalone', async () => {
    const onClose = vi.fn();
    renderWithClient(<BlockSenderDialog open prefill={{ name: 'Bob', pubkey: 'aa11' }} onClose={onClose} />);
    fireEvent.click(screen.getAllByRole('checkbox')[0]);

    fireEvent.click(screen.getByRole('button', { name: 'Block' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());

    expect((addBlockRules.mock.calls[0][1] as Array<{ groupId?: string }>)[0]).not.toHaveProperty('groupId');
  });

  it('reports a failed submit through notify.failure', async () => {
    const err = new Error('boom');
    addBlockRules.mockRejectedValue(err);
    renderWithClient(<BlockSenderDialog open prefill={{ name: 'Bob' }} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Block' }));
    await waitFor(() => expect(notify.failure).toHaveBeenCalledWith('Block', err));
  });

  // Uses the danger token like the rest of the app, not a raw Tailwind red.
  it('flags an invalid regex in the danger colour', () => {
    renderWithClient(<BlockSenderDialog open prefill={{}} onClose={() => {}} />);
    fireEvent.click(screen.getAllByRole('checkbox')[3]);
    fireEvent.change(screen.getByPlaceholderText('^Bob.*$'), { target: { value: '(' } });
    expect(screen.getByText('Invalid regex').className).toContain('text-cs-danger');
  });
});
