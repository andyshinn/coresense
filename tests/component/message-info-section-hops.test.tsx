import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageInfoSection } from '@/shell/rightrail/sections/MessageInfo';
import type { Message } from '../../src/shared/types';

const base: Message = { id: 'm1', key: 'ch:x', fromPublicKeyHex: 'name:barry', body: 'hi', ts: 0, state: 'received' };

// #59: the right-rail Message info section reads the same hop count as the row
// chip, so a message we sent shows no Hops row there either.
describe('MessageInfoSection hops', () => {
  it('shows Hops for a received message', () => {
    render(<MessageInfoSection message={{ ...base, meta: { hops: 2 } }} />);
    expect(screen.getByText('Hops')).toBeTruthy();
  });

  it('omits Hops for a message we sent, even with relay echoes', () => {
    const sent: Message = {
      ...base,
      fromPublicKeyHex: undefined,
      state: 'heard',
      meta: {
        hops: 2,
        paths: [{ id: 'p', hashMode: 1, finalSnr: 0, hops: [{ kind: 'hop', shortId: 'a1' }] }],
      },
    };
    render(<MessageInfoSection message={sent} />);
    expect(screen.queryByText('Hops')).toBeNull();
  });
});
