import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api';
import { type LivePacket, useStore } from '@/lib/store';
import { PacketLogSection } from '@/panels/settings/PacketLogSection';
import { getSectionHandle } from '@/panels/settings/sectionHandles';
import { normalizePacketLog } from '../../src/shared/packetLog';
import { DEFAULT_UI_STATE, PACKET_LOG_BOUNDS, type UiState } from '../../src/shared/types';
import { renderWithClient } from '../support/renderWithClient';

type PacketLogSettings = UiState['packetLog'];

// Main, as far as PUT /api/settings/packet-log goes: it holds the settings,
// applies a patch over them, normalises, and answers with the result. A gate
// holds the next answer back until released (or failed).
const main = {
  packetLog: DEFAULT_UI_STATE.packetLog,
  patches: [] as Partial<PacketLogSettings>[],
  gate: null as Promise<void> | null,
};
function holdNextSave() {
  let release = () => {};
  let fail = (_: Error) => {};
  main.gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { release: () => act(async () => release()), fail: (err: Error) => act(async () => fail(err)) };
}

/** Another window saves `patch`: main applies it and broadcasts uiState. */
function remote(patch: Partial<PacketLogSettings>) {
  main.packetLog = normalizePacketLog({ ...main.packetLog, ...patch });
  act(() => {
    useStore.getState().applyUiState({ ...useStore.getState().ui, packetLog: main.packetLog });
  });
}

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
  main.packetLog = DEFAULT_UI_STATE.packetLog;
  main.patches = [];
  main.gate = null;
  vi.spyOn(api, 'putPacketLogSettings').mockImplementation(async (_client, patch) => {
    main.patches.push(patch);
    const gate = main.gate;
    main.gate = null;
    if (gate) await gate;
    main.packetLog = normalizePacketLog({ ...main.packetLog, ...patch });
    return { ok: true, packetLog: main.packetLog };
  });
});

// NumberInput doesn't forward an aria-label and Row's label isn't
// programmatically associated with the control, so getByLabelText can't
// target it — Live buffer is the first spinbutton rendered, Stored history the second.
const liveInput = () => screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
const storedInput = () => screen.getAllByRole('spinbutton')[1] as HTMLInputElement;
const toggle = () => screen.getByRole('checkbox') as HTMLInputElement;
const saveButton = () => screen.getByText('Save') as HTMLButtonElement;
const held = () => useStore.getState().ui.packetLog;
/** Click Save and wait for it to finish. */
async function save() {
  fireEvent.click(saveButton());
  await screen.findByText('Save');
}
/** Start a save main answers only when told to. */
async function startHeldSave() {
  const answer = holdNextSave();
  fireEvent.click(saveButton());
  await screen.findByText('Saving…');
  return answer;
}
const render = () => renderWithClient(<PacketLogSection />);

describe('PacketLogSection', () => {
  it('does not commit half-typed values while the user is still typing', () => {
    const packets = Array.from({ length: 1000 }, (_, i) => packet(i));
    useStore.setState({ packets });
    render();

    // The first keystrokes of "5000" / "50000". Committing either would trim the
    // in-memory list to the 200 floor and hand main a 5-row prune target.
    fireEvent.change(liveInput(), { target: { value: '5' } });
    fireEvent.change(storedInput(), { target: { value: '5' } });

    const s = useStore.getState();
    expect(s.ui.packetLog).toEqual(DEFAULT_UI_STATE.packetLog);
    expect(s.packets).toHaveLength(1000);
    expect(liveInput().value).toBe('5');
    expect(main.patches).toEqual([]);
  });

  it('sends only the edited fields on Save and adopts what main answers', async () => {
    render();
    fireEvent.change(liveInput(), { target: { value: '500' } });
    fireEvent.change(storedInput(), { target: { value: '5000' } });
    await save();

    expect(main.patches).toEqual([{ liveBufferSize: 500, storedHistorySize: 5000 }]);
    expect(held()).toEqual({ ...DEFAULT_UI_STATE.packetLog, liveBufferSize: 500, storedHistorySize: 5000 });
  });

  it('shows the floored, clamped values main applied, and is clean afterwards', async () => {
    render();
    fireEvent.change(liveInput(), { target: { value: '5' } });
    fireEvent.change(storedInput(), { target: { value: String(PACKET_LOG_BOUNDS.storedHistorySize.max + 1_000_000) } });
    await save();

    expect(held()).toEqual({
      ...DEFAULT_UI_STATE.packetLog,
      liveBufferSize: PACKET_LOG_BOUNDS.liveBufferSize.min,
      storedHistorySize: PACKET_LOG_BOUNDS.storedHistorySize.max,
    });
    // The inputs show what was applied, and the section is clean — not stuck
    // "Unsaved" against a clamped value the draft never held.
    expect(liveInput().value).toBe(String(PACKET_LOG_BOUNDS.liveBufferSize.min));
    expect(storedInput().value).toBe(String(PACKET_LOG_BOUNDS.storedHistorySize.max));
    expect(screen.queryByText('Unsaved')).toBeNull();
    expect(saveButton().disabled).toBe(true);
  });

  it('cannot save without an API client', () => {
    renderWithClient(<PacketLogSection />, { client: null });
    fireEvent.click(toggle());
    expect(saveButton().disabled).toBe(true);
  });

  describe('Hide sensitive packets', () => {
    it('is off by default', () => {
      render();
      expect(screen.getByText('Hide sensitive packets')).toBeTruthy();
      expect(toggle().checked).toBe(false);
    });

    it('commits only on Save, like the rest of the section', async () => {
      render();
      fireEvent.click(toggle());

      expect(toggle().checked).toBe(true);
      expect(held().hideSensitive).toBe(false);
      expect(screen.getByText('Unsaved')).toBeTruthy();

      await save();
      expect(main.patches).toEqual([{ hideSensitive: true }]);
      expect(held()).toEqual({ ...DEFAULT_UI_STATE.packetLog, hideSensitive: true });
    });

    it('turns back off', async () => {
      remote({ hideSensitive: true });
      render();
      expect(toggle().checked).toBe(true);

      fireEvent.click(toggle());
      await save();
      expect(held().hideSensitive).toBe(false);
    });

    it('follows another client’s change while the section is clean', () => {
      render();
      remote({ hideSensitive: true });
      expect(toggle().checked).toBe(true);
    });

    it('is not turned back off by saving a retention edit made before another window turned it on', async () => {
      render();
      fireEvent.change(liveInput(), { target: { value: '500' } });
      remote({ hideSensitive: true });

      // The pending edit stays; the remote change shows.
      expect(liveInput().value).toBe('500');
      expect(toggle().checked).toBe(true);

      await save();
      expect(main.patches).toEqual([{ liveBufferSize: 500 }]);
      expect(held()).toEqual({ ...DEFAULT_UI_STATE.packetLog, liveBufferSize: 500, hideSensitive: true });
    });

    it('keeps a pending toggle while another window changes retention', async () => {
      render();
      fireEvent.click(toggle());
      remote({ storedHistorySize: 9_000 });

      expect(toggle().checked).toBe(true);
      expect(storedInput().value).toBe('9000');

      await save();
      expect(held()).toEqual({ ...DEFAULT_UI_STATE.packetLog, storedHistorySize: 9_000, hideSensitive: true });
    });

    it('reaches the store only once main has confirmed it', async () => {
      render();
      fireEvent.click(toggle());
      const answer = await startHeldSave();

      expect(held().hideSensitive).toBe(false);
      await answer.release();
      await screen.findByText('Save');
      expect(held().hideSensitive).toBe(true);
    });

    it('a failed save changes nothing, keeps the edit, and a retry sends it again', async () => {
      render();
      fireEvent.click(toggle());
      const answer = await startHeldSave();
      await answer.fail(new Error('offline'));
      await screen.findByText('Save');

      // Nothing main didn't confirm reached the store, which every later
      // ui-state write carries.
      expect(held()).toEqual(DEFAULT_UI_STATE.packetLog);
      expect(toggle().checked).toBe(true);
      expect(screen.getByText('Unsaved')).toBeTruthy();

      await save();
      expect(main.patches).toEqual([{ hideSensitive: true }, { hideSensitive: true }]);
      expect(held().hideSensitive).toBe(true);
      expect(screen.queryByText('Unsaved')).toBeNull();
    });

    it('Discard after a failed save drops the edit and leaves the store as main has it', async () => {
      remote({ hideSensitive: true });
      render();
      fireEvent.click(toggle()); // try to turn it off
      const answer = await startHeldSave();
      await answer.fail(new Error('offline'));
      await screen.findByText('Save');

      // What "Discard" in the unsaved-changes dialog runs.
      act(() => getSectionHandle('extra-packetlog')?.reset());

      expect(toggle().checked).toBe(true);
      expect(held().hideSensitive).toBe(true);
      await waitFor(() => expect(screen.queryByText('Unsaved')).toBeNull());
      // A later edit sends only itself; the discarded toggle is gone.
      fireEvent.change(liveInput(), { target: { value: '500' } });
      await save();
      expect(main.patches.at(-1)).toEqual({ liveBufferSize: 500 });
      expect(held()).toEqual({ ...DEFAULT_UI_STATE.packetLog, liveBufferSize: 500, hideSensitive: true });
    });

    it('a failed save keeps what another window saved meanwhile, even the same value', async () => {
      render();
      fireEvent.click(toggle());
      const answer = await startHeldSave();

      remote({ hideSensitive: true });
      await answer.fail(new Error('offline'));
      await screen.findByText('Save');

      expect(held().hideSensitive).toBe(true);
      expect(toggle().checked).toBe(true);
    });

    it('keeps an edit made while a save is in flight', async () => {
      render();
      fireEvent.change(liveInput(), { target: { value: '500' } });
      const answer = await startHeldSave();

      fireEvent.click(toggle());
      await answer.release();
      await screen.findByText('Save');

      expect(held()).toEqual({ ...DEFAULT_UI_STATE.packetLog, liveBufferSize: 500 });
      expect(toggle().checked).toBe(true);
      expect(screen.getByText('Unsaved')).toBeTruthy();

      await save();
      expect(main.patches).toEqual([{ liveBufferSize: 500 }, { hideSensitive: true }]);
      expect(held()).toEqual({ ...DEFAULT_UI_STATE.packetLog, liveBufferSize: 500, hideSensitive: true });
    });

    it('keeps a field changed again while its save was in flight', async () => {
      render();
      fireEvent.change(liveInput(), { target: { value: '500' } });
      const answer = await startHeldSave();

      fireEvent.change(liveInput(), { target: { value: '700' } });
      await answer.release();
      await screen.findByText('Save');

      expect(held().liveBufferSize).toBe(500);
      expect(liveInput().value).toBe('700');
      await save();
      expect(main.patches.at(-1)).toEqual({ liveBufferSize: 700 });
    });
  });
});
