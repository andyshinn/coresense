import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { putChannel, pushChannelToDevice, deleteChannel } = vi.hoisted(() => ({
  putChannel: vi.fn(),
  pushChannelToDevice: vi.fn(),
  deleteChannel: vi.fn(),
}));

vi.mock('@/lib/notify', () => import('../support/notifyMock'));
vi.mock('@/lib/api', () => ({ api: { putChannel, pushChannelToDevice, deleteChannel } }));

import { AddChannelPopover } from '@/components/AddChannelPopover';
import { useStore } from '@/lib/store';
import { TEST_CLIENT as client } from '../support/apiClient';
import { renderWithClient } from '../support/renderWithClient';

beforeEach(() => {
  for (const f of [putChannel, pushChannelToDevice, deleteChannel]) f.mockReset();
  useStore.setState({ channels: [], transportState: 'connected' });
});

// The rollback undoes only the PUT. A plain DELETE /api/channels/:key now
// clears the channel's history ("Delete from app"), which a failed add — common
// on a slow link, meshcore-ts#160 — must not do to posts already stored under
// that key.
describe('AddChannelPopover rollback', () => {
  it('forgets the channel but keeps its history when the radio push fails', async () => {
    putChannel.mockResolvedValue({ ok: true });
    pushChannelToDevice.mockRejectedValue(new Error('radio timed out'));
    deleteChannel.mockResolvedValue({ ok: true });
    renderWithClient(<AddChannelPopover onClose={() => {}} />);

    fireEvent.click(screen.getByText('Join hashtag channel'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '#ops' } });
    fireEvent.submit(screen.getByRole('textbox').closest('form') as HTMLFormElement);

    await waitFor(() => expect(deleteChannel).toHaveBeenCalledTimes(1));
    expect(deleteChannel).toHaveBeenCalledWith(client, 'ch:#ops', { keepHistory: true });
    await screen.findByText(/Couldn't push to device: radio timed out/);
  });
});
