import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type LivePacket, useStore } from '@/lib/store';
import { PacketLogSection } from '@/panels/settings/PacketLogSection';
import { DEFAULT_UI_STATE, PACKET_LOG_BOUNDS } from '../../src/shared/types';

// Save waits for the ui-state write to land; the persistence hook isn't mounted
// here, so stand in for it. `flushes` records the packetLog each flush carries.
const persistence = vi.hoisted(() => ({
  flushes: [] as unknown[],
  gate: null as Promise<void> | null,
  /** Fail the next flush, as a strict flush does when its PUT failed. */
  failNext: false,
}));
vi.mock('@/app/useUiStatePersistence', async () => {
  const { useStore } = await import('@/lib/store');
  return {
    flushUiState: (opts?: { strict?: boolean }) => {
      persistence.flushes.push({ strict: opts?.strict, packetLog: useStore.getState().ui.packetLog });
      if (persistence.failNext) {
        persistence.failNext = false;
        return Promise.reject(new Error('offline'));
      }
      return persistence.gate ?? Promise.resolve();
    },
  };
});

const packet = (i: number): LivePacket => ({
  id: `pkt-${i}`,
  timestamp: i,
  transportType: 'ble',
  kind: 'mesh',
  hex: '00',
  bytes: [0],
  payloadHex: '00',
  payloadBytes: [0],
});

beforeEach(() => {
  useStore.setState({ ui: structuredClone(DEFAULT_UI_STATE), packets: [] });
  persistence.flushes = [];
  persistence.gate = null;
  persistence.failNext = false;
});

// NumberInput doesn't forward an aria-label and Row's label isn't
// programmatically associated with the control, so getByLabelText can't
// target it — Live buffer is the first spinbutton rendered, Stored history the second.
const liveInput = () => screen.getAllByRole('spinbutton')[0];
const storedInput = () => screen.getAllByRole('spinbutton')[1];
const saveButton = () => screen.getByText('Save');

describe('PacketLogSection', () => {
  it('does not commit half-typed values while the user is still typing', () => {
    const packets = Array.from({ length: 1000 }, (_, i) => packet(i));
    useStore.setState({ packets });
    render(<PacketLogSection />);

    // The first keystrokes of "5000" / "50000". Committing either would trim the
    // in-memory list to the 200 floor and hand main a 5-row prune target.
    fireEvent.change(liveInput(), { target: { value: '5' } });
    fireEvent.change(storedInput(), { target: { value: '5' } });

    const s = useStore.getState();
    expect(s.ui.packetLog).toEqual(DEFAULT_UI_STATE.packetLog);
    expect(s.packets).toHaveLength(1000);
    expect((liveInput() as HTMLInputElement).value).toBe('5');
  });

  it('commits both values on Save', () => {
    render(<PacketLogSection />);
    fireEvent.change(liveInput(), { target: { value: '500' } });
    fireEvent.change(storedInput(), { target: { value: '5000' } });
    fireEvent.click(saveButton());

    expect(useStore.getState().ui.packetLog).toEqual({ liveBufferSize: 500, storedHistorySize: 5000, hideSensitive: false });
  });

  it('floors fractional values on Save, the same way main normalises them', () => {
    render(<PacketLogSection />);
    fireEvent.change(liveInput(), { target: { value: '500.7' } });
    fireEvent.change(storedInput(), { target: { value: '5000.9' } });
    fireEvent.click(saveButton());

    // normalizePacketLog floors. This section used to Math.round (501 / 5001), a
    // different rule from the one main applies to persisted retention values.
    expect(useStore.getState().ui.packetLog).toEqual({ liveBufferSize: 500, storedHistorySize: 5000, hideSensitive: false });
    expect((liveInput() as HTMLInputElement).value).toBe('500');
  });

  it('clamps out-of-bounds values on Save', async () => {
    render(<PacketLogSection />);
    fireEvent.change(liveInput(), { target: { value: '5' } });
    fireEvent.change(storedInput(), { target: { value: String(PACKET_LOG_BOUNDS.storedHistorySize.max + 1_000_000) } });
    fireEvent.click(saveButton());

    expect(useStore.getState().ui.packetLog).toEqual({
      liveBufferSize: PACKET_LOG_BOUNDS.liveBufferSize.min,
      storedHistorySize: PACKET_LOG_BOUNDS.storedHistorySize.max,
      hideSensitive: false,
    });
    // The inputs show what was applied, and the section is clean — not stuck
    // "Unsaved" against a clamped value the draft never held.
    expect((liveInput() as HTMLInputElement).value).toBe(String(PACKET_LOG_BOUNDS.liveBufferSize.min));
    expect((storedInput() as HTMLInputElement).value).toBe(String(PACKET_LOG_BOUNDS.storedHistorySize.max));
    expect(screen.queryByText('Unsaved')).toBeNull();
    // save() clears its `saving` flag a microtask after onSave resolves.
    expect(((await screen.findByText('Save')) as HTMLButtonElement).disabled).toBe(true);
  });

  describe('Hide sensitive packets', () => {
    const toggle = () => screen.getByRole('checkbox') as HTMLInputElement;

    it('is off by default', () => {
      render(<PacketLogSection />);
      expect(screen.getByText('Hide sensitive packets')).toBeTruthy();
      expect(toggle().checked).toBe(false);
    });

    it('commits only on Save, like the rest of the section', () => {
      render(<PacketLogSection />);
      fireEvent.click(toggle());

      expect(toggle().checked).toBe(true);
      expect(useStore.getState().ui.packetLog.hideSensitive).toBe(false);
      expect(screen.getByText('Unsaved')).toBeTruthy();

      fireEvent.click(saveButton());
      expect(useStore.getState().ui.packetLog).toEqual({ ...DEFAULT_UI_STATE.packetLog, hideSensitive: true });
    });

    it('turns back off', () => {
      useStore.setState({
        ui: { ...structuredClone(DEFAULT_UI_STATE), packetLog: { ...DEFAULT_UI_STATE.packetLog, hideSensitive: true } },
      });
      render(<PacketLogSection />);
      expect(toggle().checked).toBe(true);

      fireEvent.click(toggle());
      fireEvent.click(saveButton());
      expect(useStore.getState().ui.packetLog.hideSensitive).toBe(false);
    });

    it('follows another client’s change while the section is clean', () => {
      render(<PacketLogSection />);
      act(() => {
        useStore.getState().applyUiState({
          ...DEFAULT_UI_STATE,
          packetLog: { ...DEFAULT_UI_STATE.packetLog, hideSensitive: true },
        });
      });
      expect(toggle().checked).toBe(true);
    });

    const remote = (packetLog: Partial<typeof DEFAULT_UI_STATE.packetLog>) =>
      act(() => {
        useStore.getState().applyUiState({
          ...DEFAULT_UI_STATE,
          packetLog: { ...useStore.getState().ui.packetLog, ...packetLog },
        });
      });

    it('is not turned back off by saving a retention edit made before another window turned it on', () => {
      render(<PacketLogSection />);
      fireEvent.change(liveInput(), { target: { value: '500' } });
      remote({ hideSensitive: true });

      // The pending edit stays; the remote change shows.
      expect((liveInput() as HTMLInputElement).value).toBe('500');
      expect(toggle().checked).toBe(true);

      fireEvent.click(saveButton());
      expect(useStore.getState().ui.packetLog).toEqual({
        ...DEFAULT_UI_STATE.packetLog,
        liveBufferSize: 500,
        hideSensitive: true,
      });
    });

    it('keeps a pending toggle while another window changes retention', () => {
      render(<PacketLogSection />);
      fireEvent.click(toggle());
      remote({ storedHistorySize: 9_000 });

      expect(toggle().checked).toBe(true);
      expect((storedInput() as HTMLInputElement).value).toBe('9000');

      fireEvent.click(saveButton());
      expect(useStore.getState().ui.packetLog).toEqual({
        ...DEFAULT_UI_STATE.packetLog,
        storedHistorySize: 9_000,
        hideSensitive: true,
      });
    });

    it('finishes saving only once the write to main has landed', async () => {
      let land = () => {};
      persistence.gate = new Promise<void>((resolve) => {
        land = resolve;
      });
      render(<PacketLogSection />);
      fireEvent.click(toggle());
      fireEvent.click(saveButton());

      // The flush carries the new setting, and Save stays busy until it lands.
      expect(persistence.flushes).toEqual([
        { strict: true, packetLog: { ...DEFAULT_UI_STATE.packetLog, hideSensitive: true } },
      ]);
      expect(await screen.findByText('Saving…')).toBeTruthy();
      await act(async () => land());
      expect(await screen.findByText('Save')).toBeTruthy();
    });

    it('when main never gets the setting, shows it off again and keeps the edit to retry', async () => {
      persistence.failNext = true;
      render(<PacketLogSection />);
      fireEvent.click(toggle());
      fireEvent.click(saveButton());

      // Back to what main is actually applying; the edit is still pending.
      await screen.findByText('Save');
      expect(useStore.getState().ui.packetLog.hideSensitive).toBe(false);
      expect(toggle().checked).toBe(true);
      expect(screen.getByText('Unsaved')).toBeTruthy();

      fireEvent.click(saveButton());
      await screen.findByText('Save');
      expect(useStore.getState().ui.packetLog.hideSensitive).toBe(true);
      expect(screen.queryByText('Unsaved')).toBeNull();
    });

    it('a failed save rolls back only its own fields, keeping a change another window made meanwhile', async () => {
      let fail = (_: Error) => {};
      persistence.gate = new Promise<void>((_, reject) => {
        fail = reject;
      });
      render(<PacketLogSection />);
      fireEvent.change(liveInput(), { target: { value: '500' } });
      fireEvent.click(saveButton());
      await screen.findByText('Saving…');

      // Another window turns privacy on while this save is in flight; then it fails.
      remote({ hideSensitive: true });
      await act(async () => fail(new Error('offline')));
      await screen.findByText('Save');

      expect(useStore.getState().ui.packetLog).toEqual({ ...DEFAULT_UI_STATE.packetLog, hideSensitive: true });
      expect(toggle().checked).toBe(true);
      expect((liveInput() as HTMLInputElement).value).toBe('500');
      expect(screen.getByText('Unsaved')).toBeTruthy();
    });
  });
});
