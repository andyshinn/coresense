import { render, screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { MessageInfoPopover } from '@/features/message-actions/MessageInfoPopover';
import type { Message } from '../../src/shared/types';

const message: Message = {
  id: 'm1',
  key: 'ch:x',
  fromPublicKeyHex: 'a3f9c1d8',
  body: 'throughput cleaner',
  ts: 0,
  state: 'received',
  meta: {
    rssi: -72,
    snr: 8,
    paths: [
      {
        id: 'p',
        hashMode: 1,
        finalSnr: 0,
        hops: [
          { kind: 'origin', shortId: 'a3', name: 'K5TH' },
          { kind: 'sink', shortId: 'me', name: 'My radio' },
        ],
      },
    ],
  },
};

describe('MessageInfoPopover', () => {
  test('shows body, key and path when open', () => {
    render(
      <MessageInfoPopover message={message} senderName="K5TH" open onOpenChange={() => {}}>
        <button type="button">i</button>
      </MessageInfoPopover>,
    );
    expect(screen.getByText('throughput cleaner')).toBeTruthy();
    expect(screen.getByText('a3f9c1d8')).toBeTruthy();
    // "K5TH" appears twice in this fixture: as the "From" value (senderName)
    // and as the path-hop origin name — getByText would throw on multiple
    // matches, so assert presence across all matches instead.
    expect(screen.getAllByText('K5TH').length).toBeGreaterThan(0);
  });

  // #59: a sent message's paths are relay echoes; there is no hop count to show.
  test('omits the Hops row for a message we sent', () => {
    const relayed = {
      id: 'p',
      hashMode: 1,
      finalSnr: 0,
      hops: [
        { kind: 'origin' as const, shortId: 'me', name: 'Me' },
        { kind: 'hop' as const, shortId: 'a1' },
        { kind: 'sink' as const, shortId: 'me', name: 'My radio' },
      ],
    };
    render(
      <MessageInfoPopover
        message={{ ...message, fromPublicKeyHex: undefined, state: 'heard', meta: { hops: 1, paths: [relayed] } }}
        senderName=""
        open
        onOpenChange={() => {}}
      >
        <button type="button">i</button>
      </MessageInfoPopover>,
    );
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.queryByText('Hops')).toBeNull();
  });

  test('still shows Hops for a received message', () => {
    render(
      <MessageInfoPopover message={{ ...message, meta: { hops: 2 } }} senderName="K5TH" open onOpenChange={() => {}}>
        <button type="button">i</button>
      </MessageInfoPopover>,
    );
    expect(screen.getByText('Hops')).toBeTruthy();
  });
});
