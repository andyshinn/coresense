import { fireEvent, render, screen } from '@testing-library/react';
import { flushSync } from 'react-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PacketLog } from '@/components/PacketLog';
import type { LivePacket } from '@/lib/store';
import { useStore } from '@/lib/store';
import { useDeselectOnOutsideClick } from '@/shell/useDeselectOnOutsideClick';

// Without layout the real list renders at most one row under jsdom; the recorder renders them all.
vi.mock('@virtuoso.dev/message-list', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@virtuoso.dev/message-list')>()),
  ...(await import('../support/messageListRecorder')),
}));

const pkt = (id: string, over: Partial<LivePacket> = {}): LivePacket => ({
  id,
  timestamp: Date.parse('2026-07-10T20:26:00Z'),
  transportType: 'ble',
  kind: 'mesh',
  hex: '88',
  bytes: [],
  payloadHex: '0a00cbe31122aabbccdd',
  payloadBytes: [],
  snr: 5,
  rssi: -70,
  ...over,
});

beforeEach(() => {
  useStore.setState({ selectedPacketId: null });
  useStore.getState().setPacketLogFilter({ source: 'both' });
});

describe('PacketLog list', () => {
  it('renders a row per packet and selects on click', () => {
    render(<PacketLog packets={[pkt('pkt-0'), pkt('pkt-1', { kind: 'companion', codeName: 'PUSH_ADVERT' })]} />);
    const rows = screen.getAllByTestId('packet-row');
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[0]);
    expect(useStore.getState().selectedPacketId).toBe('pkt-0');
  });

  it('ignores a click on a coalesced row whose packet the live buffer has evicted', () => {
    // The list shows a coalesced snapshot, so for up to one window a row can outlive
    // its packet. Selecting it would open an empty details rail with a dangling id.
    vi.useFakeTimers();
    try {
      const { rerender } = render(<PacketLog packets={[pkt('pkt-0'), pkt('pkt-1')]} />);
      rerender(<PacketLog packets={[pkt('pkt-0'), pkt('pkt-1'), pkt('pkt-2')]} />);
      // A full buffer trims its head: same length, so this waits for the window.
      rerender(<PacketLog packets={[pkt('pkt-1'), pkt('pkt-2'), pkt('pkt-3')]} />);
      const rows = screen.getAllByTestId('packet-row');
      expect(rows).toHaveLength(3); // still the pkt-0..pkt-2 snapshot
      fireEvent.click(rows[0]); // pkt-0, already evicted
      expect(useStore.getState().selectedPacketId).toBeNull();
      fireEvent.click(rows[1]); // pkt-1, still live
      expect(useStore.getState().selectedPacketId).toBe('pkt-1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters to RF only when source=rf', () => {
    useStore.getState().setPacketLogFilter({ source: 'rf' });
    render(<PacketLog packets={[pkt('pkt-0'), pkt('pkt-1', { kind: 'companion', codeName: 'PUSH_ADVERT' })]} />);
    expect(screen.getAllByTestId('packet-row')).toHaveLength(1);
  });

  it('filters to BLE (companion) only when source=ble', () => {
    useStore.getState().setPacketLogFilter({ source: 'ble' });
    render(<PacketLog packets={[pkt('pkt-0'), pkt('pkt-1', { kind: 'companion', codeName: 'PUSH_ADVERT' })]} />);
    const rows = screen.getAllByTestId('packet-row');
    expect(rows).toHaveLength(1);
    expect(screen.getByText('PUSH ADVERT')).toBeTruthy();
  });

  it('shows a humanized type name for a GroupText mesh packet', () => {
    render(<PacketLog packets={[pkt('pkt-0', { payloadHex: '1501782abbcc00112233' })]} />);
    expect(screen.getByText('Group Text')).toBeTruthy();
  });

  it('searches the displayed type, the kind and the raw frame hex', () => {
    const groupText = pkt('pkt-0', { payloadHex: '1501782abbcc00112233', hex: '8814b61501782abbcc00112233' });
    const advert = pkt('pkt-1', { kind: 'companion', codeName: 'PUSH_ADVERT', hex: '80deadbeef', payloadHex: 'deadbeef' });
    render(<PacketLog packets={[groupText, advert]} />);
    const search = screen.getByPlaceholderText(/filter by/i);
    for (const [query, id] of [
      ['group text', 'pkt-0'],
      ['push advert', 'pkt-1'],
      ['companion', 'pkt-1'],
      ['8814b6', 'pkt-0'],
    ] as const) {
      fireEvent.change(search, { target: { value: query } });
      const rows = screen.getAllByTestId('packet-row');
      expect(rows, query).toHaveLength(1);
      fireEvent.click(rows[0]);
      expect(useStore.getState().selectedPacketId, query).toBe(id);
      useStore.setState({ selectedPacketId: null });
    }
  });

  it('exposes the selected source filter to assistive tech', () => {
    useStore.getState().setPacketLogFilter({ source: 'rf' });
    render(<PacketLog packets={[pkt('pkt-0')]} />);
    expect(screen.getByRole('button', { name: 'RF' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Both' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('does not show a mesh-decode error in DETAILS for a companion row', () => {
    render(<PacketLog packets={[pkt('pkt-1', { kind: 'companion', codeName: 'PUSH_ADVERT', payloadHex: 'deadbeef' })]} />);
    expect(screen.queryByText(/too short|invalid|error/i)).toBeNull();
  });
});

function Harness() {
  useDeselectOnOutsideClick();
  return (
    <div>
      <button type="button" data-testid="packet-row" onClick={() => useStore.getState().setSelectedPacket('pkt-9')}>
        row
      </button>
      <button type="button" data-testid="outside">
        outside
      </button>
      {/* flushSync: a real browser commits a discrete click before it bubbles to document. */}
      <button type="button" data-testid="nav-away" onClick={() => flushSync(() => useStore.getState().setActiveKey('ch:x'))}>
        nav away
      </button>
      <button
        type="button"
        data-testid="nav-packetlog"
        onClick={() => flushSync(() => useStore.getState().setActiveKey('tool:packetlog'))}
      >
        nav to packet log
      </button>
    </div>
  );
}

describe('packet deselect-on-outside-click', () => {
  beforeEach(() => {
    useStore.getState().setActiveKey('tool:packetlog');
  });

  it('clears selectedPacketId when clicking outside', () => {
    useStore.getState().setSelectedPacket('pkt-1');
    render(<Harness />);
    fireEvent.click(screen.getByTestId('outside'));
    expect(useStore.getState().selectedPacketId).toBeNull();
  });

  it('keeps the selection through the nav click that leaves the Packet Log and the one that returns', () => {
    useStore.getState().setSelectedPacket('pkt-1');
    render(<Harness />);
    fireEvent.click(screen.getByTestId('nav-away'));
    expect(useStore.getState().selectedPacketId).toBe('pkt-1');
    fireEvent.click(screen.getByTestId('outside'));
    expect(useStore.getState().selectedPacketId).toBe('pkt-1');
    fireEvent.click(screen.getByTestId('nav-packetlog'));
    expect(useStore.getState().selectedPacketId).toBe('pkt-1');
  });

  it('keeps the selection when clicking a packet row', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTestId('packet-row'));
    expect(useStore.getState().selectedPacketId).toBe('pkt-9');
  });
});
