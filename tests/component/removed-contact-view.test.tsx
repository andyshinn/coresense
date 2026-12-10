import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact, DiscoveredContact, Message } from '../../src/shared/types';

// A DM whose contact was removed from the radio ("Remove from radio" keeps the
// history) opens read-only through MainPane, with a way to add the node back;
// once its contact returns, the normal DM view takes over.

const { getMessages, addToRadio } = vi.hoisted(() => ({
  getMessages: vi.fn(),
  addToRadio: vi.fn(),
}));

vi.mock('@/lib/notify', () => import('../support/notifyMock'));
vi.mock('@/lib/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/api')>()),
  api: { getMessages, addToRadio },
}));
vi.mock('@virtuoso.dev/message-list', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@virtuoso.dev/message-list')>()),
  ...(await import('../support/messageListRecorder')),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { useStore } from '@/lib/store';
import { MainPane } from '@/shell/MainPane';
import { TEST_CLIENT as client } from '../support/apiClient';
import { notify, resetNotifyMock } from '../support/notifyMock';
import { renderWithClient } from '../support/renderWithClient';

const PK = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const KEY = `c:${PK}` as const;

const history: Message[] = [
  { id: 'm1', key: KEY, fromPublicKeyHex: PK, body: 'keep this thread', ts: 1_000, state: 'received' },
  { id: 'm2', key: KEY, body: 'will do', ts: 2_000, state: 'ack' },
];

const discovered = (over: Partial<DiscoveredContact> = {}): DiscoveredContact => ({
  key: KEY,
  publicKeyHex: PK,
  name: 'Alice',
  kind: 'chat',
  firstHeardMs: 0,
  onRadio: false,
  favourite: false,
  blocked: false,
  ...over,
});

const alice: Contact = { key: KEY, publicKeyHex: PK, name: 'Alice', kind: 'chat' };

const mainPane = (opts: { client?: typeof client | null } = {}) =>
  renderWithClient(
    <TooltipProvider>
      <MainPane onScan={() => {}} onConnect={() => {}} onDisconnect={() => {}} renderPacketLog={() => null} />
    </TooltipProvider>,
    opts,
  );

// MainPane lazy-loads both views; load them up front so findBy's timeout isn't
// spent transforming modules under a parallel run.
beforeAll(async () => {
  await import('@/panels/RemovedContactView');
  await import('@/panels/DMView');
});

beforeEach(() => {
  getMessages.mockReset().mockResolvedValue(history);
  addToRadio.mockReset().mockResolvedValue({ ok: true });
  resetNotifyMock();
  useStore.setState({ contacts: [], discovered: [discovered()], transportState: 'connected' });
  useStore.getState().setActiveKey(KEY);
  // Seeded as well as fetched: the list stand-in renders the rows it mounts
  // with, and the fetch below only re-applies the same ones.
  useStore.getState().applyMessages(KEY, history);
});

describe('a removed contact’s conversation', () => {
  it('shows its history read-only, under the discovered name, with no composer', async () => {
    mainPane();

    const view = await screen.findByTestId('removed-contact-view');
    expect(screen.getByRole('heading', { name: 'Alice' })).toBeTruthy();
    expect(view.textContent).toContain('Not on radio');
    await screen.findByText('keep this thread');
    expect(screen.getByText('will do')).toBeTruthy();
    expect(getMessages).toHaveBeenCalledWith(client, KEY);
    // Nothing that sends: no composer, and no reply / react / re-send on rows.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /reply|react|re-send/i })).toBeNull();
    expect(screen.getByTestId('removed-contact-notice').textContent).toBe(
      "Alice isn't on your radio. Add it back to send messages; the history is kept either way.",
    );
  });

  it('offers no way to delete a kept message', async () => {
    mainPane();
    const row = await screen.findByText('keep this thread');

    fireEvent.contextMenu(row);

    expect(screen.getByRole('menu')).toBeTruthy();
    expect(screen.getByText('Copy text')).toBeTruthy();
    expect(screen.queryByTestId('delete-message-menu-item')).toBeNull();
    // Nor does a delete staged elsewhere (search stages one by id) open a confirm here.
    act(() => useStore.getState().setPendingDeleteMessageId('m1'));
    expect(screen.queryByTestId('delete-confirm-panel')).toBeNull();
  });

  it('falls back to the short key when the node isn’t in the discovered list, and offers no add', async () => {
    useStore.setState({ discovered: [] });
    mainPane();

    await screen.findByTestId('removed-contact-view');
    expect(screen.getByRole('heading', { name: 'a1b2c3…8f90' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /add to radio/i })).toBeNull();
    expect(screen.getByTestId('removed-contact-notice').textContent).toMatch(/once the radio hears its next advert/);
  });

  it('says so when a conversation has no kept messages', async () => {
    getMessages.mockResolvedValue([]);
    useStore.setState({ messagesByKey: {} });
    mainPane();

    expect(await screen.findByText('No messages kept for this contact.')).toBeTruthy();
    expect(screen.queryByText(/Send one to start/)).toBeNull();
  });

  it('offers no add for a blocked node', async () => {
    useStore.setState({ discovered: [discovered({ blocked: true })] });
    mainPane();

    await screen.findByTestId('removed-contact-view');
    expect(screen.queryByRole('button', { name: /add to radio/i })).toBeNull();
    expect(screen.getByTestId('removed-contact-notice').textContent).toMatch(/is blocked/);
  });

  it('disables the add while no radio is connected', async () => {
    useStore.setState({ transportState: 'idle' });
    mainPane();

    const add = (await screen.findByRole('button', { name: /add to radio/i })) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(add.title).toBe('Connect a radio to add this contact');
  });
});

describe('adding a removed contact back', () => {
  it('commits it to the radio, then opens the normal conversation once the contact returns', async () => {
    mainPane();
    const add = await screen.findByRole('button', { name: /add to radio/i });

    fireEvent.click(add);

    await waitFor(() => expect(addToRadio).toHaveBeenCalledWith(client, PK));
    await waitFor(() => expect(notify.success).toHaveBeenCalledWith('Added Alice to radio'));
    // Still read-only until the radio's contact list says otherwise.
    expect(screen.getByTestId('removed-contact-view')).toBeTruthy();

    // The radio stores it: main pushes the contact list and the discovered row.
    act(() => {
      useStore.setState({ discovered: [discovered({ onRadio: true })] });
      useStore.getState().applyContacts([alice]);
    });

    expect(await screen.findByRole('textbox')).toBeTruthy();
    expect(screen.queryByTestId('removed-contact-view')).toBeNull();
    expect(screen.getByText('keep this thread')).toBeTruthy();
    // The rows' send actions are back (and the read-only check above is real).
    expect(screen.getAllByRole('button', { name: 'Reply' }).length).toBeGreaterThan(0);
    // So is Delete (and the read-only check above is real too).
    fireEvent.contextMenu(screen.getByText('keep this thread'));
    expect(screen.getByTestId('delete-message-menu-item')).toBeTruthy();
  });

  it('says the add is in flight, and ignores a second click meanwhile', async () => {
    let finish: (v: { ok: true }) => void = () => {};
    addToRadio.mockReturnValue(new Promise((r) => (finish = r)));
    mainPane();
    const add = (await screen.findByRole('button', { name: /add to radio/i })) as HTMLButtonElement;

    fireEvent.click(add);
    fireEvent.click(add);

    expect(await screen.findByRole('button', { name: /adding/i })).toBeTruthy();
    expect(addToRadio).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true }));
    expect(await screen.findByRole('button', { name: /add to radio/i })).toBeTruthy();
  });

  it('reports a failed add and stays read-only', async () => {
    const err = new Error('contact table full');
    addToRadio.mockRejectedValue(err);
    mainPane();

    fireEvent.click(await screen.findByRole('button', { name: /add to radio/i }));

    await waitFor(() => expect(notify.failure).toHaveBeenCalledWith('Add', err));
    expect(notify.success).not.toHaveBeenCalled();
    expect(screen.getByTestId('removed-contact-view')).toBeTruthy();
  });

  it('links a differently-cased history to the returned contact instead of waiting forever', async () => {
    // An alias: the same node's DMs stored under an upper-case key. The radio
    // hands the contact back under the lower-case one, so no exact match comes.
    const upperKey = `c:${PK.toUpperCase()}` as const;
    useStore.getState().applyMessages(upperKey, [{ ...history[0], key: upperKey }]);
    useStore.getState().setActiveKey(upperKey);
    mainPane();
    fireEvent.click(await screen.findByRole('button', { name: /add to radio/i }));
    await waitFor(() => expect(addToRadio).toHaveBeenCalledWith(client, PK));

    act(() => {
      useStore.setState({ discovered: [discovered({ onRadio: true })] });
      useStore.getState().applyContacts([alice]);
    });

    expect(screen.getByTestId('removed-contact-view')).toBeTruthy();
    expect(screen.getByTestId('removed-contact-notice').textContent).toMatch(/differently-cased key/);
    expect(screen.queryByText('Not on radio')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /open conversation/i }));
    expect(useStore.getState().ui.activeKey).toBe(KEY);
    expect(await screen.findByRole('textbox')).toBeTruthy();
  });

  it('waits for the contact to sync once the radio already holds it', async () => {
    useStore.setState({ discovered: [discovered({ onRadio: true })] });
    mainPane();

    await screen.findByTestId('removed-contact-view');
    expect(screen.queryByRole('button', { name: /add to radio/i })).toBeNull();
    expect(screen.getByTestId('removed-contact-notice').textContent).toMatch(/waiting for its contact to sync/);
  });
});
