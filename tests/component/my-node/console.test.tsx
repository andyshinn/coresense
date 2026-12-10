import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// My node's console drawer: the ⌃` toggle, the resizable top edge, and lines
// run through the command registry with their outcomes and per-radio history.

const { api } = vi.hoisted(() => ({
  api: {
    sendAdvert: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
    putDeviceIdentity: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
    putDeviceRadio: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
    getDeviceStats: vi.fn(() => new Promise(() => {})),
    getDeviceClock: vi.fn(async () => ({ epochSecs: 0 })),
    runDeviceCli: vi.fn(async (..._args: unknown[]) => ({ reply: 'Unknown command' })),
    rebootDevice: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
  },
}));
vi.mock('../../../src/renderer/lib/api', async (orig) => ({
  ...(await orig<typeof import('../../../src/renderer/lib/api')>()),
  api,
}));

import { nodeConsoleHistory } from '../../../src/renderer/features/node-console/useNodeConsole';
import { ApiError } from '../../../src/renderer/lib/api';
import { dispatchShortcut } from '../../../src/renderer/lib/shortcut-dispatch';
import { useStore } from '../../../src/renderer/lib/store';
import { normalizeNodeConsole } from '../../../src/renderer/lib/store/ui';
import { NodeConsole } from '../../../src/renderer/panels/my-node/NodeConsole';
import { NODE_CONSOLE_HEIGHT } from '../../../src/shared/types';
import { renderWithClient } from '../../support/renderWithClient';
import { OWN, seedRadio } from '../my-radio/helpers';

const OTHER = 'cd'.repeat(32);

function setConsole(open: boolean, height: number = NODE_CONSOLE_HEIGHT.default) {
  useStore.setState((s) => ({ ui: { ...s.ui, nodeConsole: { open, height } } }));
}

function renderConsole(ownerKey: string | null = OWN, connected = true) {
  return renderWithClient(<NodeConsole ownerKey={ownerKey} connected={connected} />);
}

function run(line: string) {
  const input = screen.getByRole('combobox', { name: 'Node console command' });
  fireEvent.change(input, { target: { value: line, selectionStart: line.length } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

function keydown(init: KeyboardEventInit) {
  return new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
}

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(api)) fn.mockClear();
  seedRadio();
  useStore.getState().setActiveKey('tool:node');
  setConsole(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('toggling the console', () => {
  it('⌃` opens and closes it on My node', () => {
    renderConsole();
    const toggle = screen.getByRole('button', { name: 'Expand console' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    act(() => {
      expect(dispatchShortcut(keydown({ key: '`', ctrlKey: true }))).toBe(true);
    });
    expect(useStore.getState().ui.nodeConsole.open).toBe(true);
    expect(screen.getByRole('button', { name: 'Collapse console' }).getAttribute('aria-expanded')).toBe('true');
    // Opening puts the caret on the prompt.
    expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Node console command' }));

    act(() => {
      dispatchShortcut(keydown({ key: '`', ctrlKey: true }));
    });
    expect(useStore.getState().ui.nodeConsole.open).toBe(false);
    // Focus doesn't fall to the page when the prompt it was on goes away.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Expand console' }));
  });

  it('leaves ⌘` (window cycling) and other pages alone', () => {
    expect(dispatchShortcut(keydown({ key: '`', metaKey: true }))).toBe(false);
    useStore.getState().setActiveKey('tool:packetlog');
    expect(dispatchShortcut(keydown({ key: '`', ctrlKey: true }))).toBe(false);
    expect(useStore.getState().ui.nodeConsole.open).toBe(false);
  });

  it('opens from its buttons, and keeps a half-typed line while collapsed', () => {
    setConsole(true);
    renderConsole();
    const input = screen.getByRole('combobox', { name: 'Node console command' });
    fireEvent.change(input, { target: { value: 'get ra', selectionStart: 6 } });

    fireEvent.click(screen.getByRole('button', { name: 'Collapse console' }));
    expect(input.closest('[hidden]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Expand console\. Last result/ }));
    expect((screen.getByRole('combobox', { name: 'Node console command' }) as HTMLInputElement).value).toBe('get ra');
  });
});

describe('resizing', () => {
  let frames: FrameRequestCallback[] = [];

  beforeEach(() => {
    frames = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id: number) => {
      frames[id - 1] = () => {};
    });
  });

  function flush() {
    const queued = frames;
    frames = [];
    act(() => {
      for (const cb of queued) cb(0);
    });
  }

  it('grows as the top edge is dragged up, within the bounds', () => {
    setConsole(true, 300);
    renderConsole();
    const handle = screen.getByTestId('node-console-resize');

    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 500 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 440 });
    flush();
    expect(useStore.getState().ui.nodeConsole.height).toBe(360);
    expect(screen.getByTestId('node-console').style.height).toBe('360px');

    fireEvent.pointerMove(handle, { pointerId: 1, clientY: -5000 });
    flush();
    expect(useStore.getState().ui.nodeConsole.height).toBe(NODE_CONSOLE_HEIGHT.max);

    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 5000 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 5000 });
    expect(useStore.getState().ui.nodeConsole.height).toBe(NODE_CONSOLE_HEIGHT.min);
  });

  it('never draws or drags past three quarters of the page', () => {
    // A 600 px page: the drawer may take 450 px of it.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    setConsole(true, 600);
    renderConsole();
    const drawer = screen.getByTestId('node-console');
    const handle = screen.getByRole('separator', { name: 'Resize console' });
    // A height saved in a taller window is drawn at the cap, and the drag starts there.
    expect(drawer.style.height).toBe('450px');
    expect(handle.getAttribute('aria-valuenow')).toBe('450');
    expect(handle.getAttribute('aria-valuemax')).toBe('450');

    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 500 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 490 });
    flush();
    expect(useStore.getState().ui.nodeConsole.height).toBe(450);
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 490 });

    // No dead zone: the first move down shrinks it at once.
    fireEvent.pointerDown(handle, { pointerId: 2, clientY: 500 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientY: 520 });
    fireEvent.pointerUp(handle, { pointerId: 2, clientY: 520 });
    expect(useStore.getState().ui.nodeConsole.height).toBe(430);
  });

  it('resizes from the keyboard, within the bounds', () => {
    setConsole(true, 300);
    renderConsole();
    const handle = screen.getByRole('separator', { name: 'Resize console' });
    expect(handle.getAttribute('aria-orientation')).toBe('horizontal');
    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(useStore.getState().ui.nodeConsole.height).toBe(316);
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(useStore.getState().ui.nodeConsole.height).toBe(284);
    act(() => setConsole(true, NODE_CONSOLE_HEIGHT.min));
    fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize console' }), { key: 'ArrowDown' });
    expect(useStore.getState().ui.nodeConsole.height).toBe(NODE_CONSOLE_HEIGHT.min);
  });

  it('clamps a stored height, whoever wrote it', () => {
    useStore.getState().setNodeConsoleHeight(5000);
    expect(useStore.getState().ui.nodeConsole.height).toBe(NODE_CONSOLE_HEIGHT.max);
    useStore.getState().setNodeConsoleHeight(12);
    expect(useStore.getState().ui.nodeConsole.height).toBe(NODE_CONSOLE_HEIGHT.min);
    // A hand-edited ui-state.json, or an older main without the field.
    expect(normalizeNodeConsole({ open: 'yes', height: 'tall' })).toEqual({
      open: false,
      height: NODE_CONSOLE_HEIGHT.default,
    });
    expect(normalizeNodeConsole(undefined)).toEqual({ open: false, height: NODE_CONSOLE_HEIGHT.default });
  });
});

describe('running lines', () => {
  beforeEach(() => setConsole(true));

  it('prints an unknown command with a suggestion, marked refused', async () => {
    renderConsole();
    run('stat');
    expect(await screen.findByText('Unknown command: stat — did you mean stats?')).toBeTruthy();
    // `!`: nothing reached the radio. The echo stays in its normal colour.
    const echo = screen.getByTestId('cli-echo');
    expect(echo.textContent).toBe('stat');
    expect(echo.className).not.toMatch(/text-cs-danger/);
    expect(screen.getByText('!')).toBeTruthy();
  });

  it('prints a radio-side failure as "<Action> failed: <reason>", marked failed', async () => {
    api.sendAdvert.mockRejectedValueOnce(new Error('table full'));
    renderConsole();
    run('advert flood');
    expect(await screen.findByText('Self-advert failed: table full')).toBeTruthy();
    expect(screen.getByTestId('cli-echo').className).toMatch(/text-cs-danger/);
    expect(screen.getByText('✕')).toBeTruthy();
  });

  it('runs a command and shows its result in the collapsed bar', async () => {
    renderConsole();
    run('advert zerohop');
    expect(await screen.findByText('Self-advert sent · zero-hop')).toBeTruthy();
    expect(api.sendAdvert).toHaveBeenCalledWith(expect.anything(), false);

    fireEvent.click(screen.getByRole('button', { name: 'Collapse console' }));
    expect(screen.getByTestId('console-last-result').textContent).toBe('›advert zerohop✓Self-advert sent · zero-hop');
  });

  it('runs lines one at a time, in order', async () => {
    let release: () => void = () => {};
    api.sendAdvert.mockImplementationOnce(() => new Promise((r) => (release = () => r({ ok: true }))));
    renderConsole();
    run('advert flood');
    run('advert zerohop');
    await waitFor(() => expect(api.sendAdvert).toHaveBeenCalledTimes(1));
    expect(screen.getByText('1 queued')).toBeTruthy();
    await act(async () => release());
    await waitFor(() => expect(api.sendAdvert).toHaveBeenCalledTimes(2));
    expect(api.sendAdvert.mock.calls.map((c) => c[1])).toEqual([true, false]);
  });

  it('Clear empties the transcript', async () => {
    renderConsole();
    run('help');
    expect(await screen.findByText(/^ver — /)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByText(/^ver — /)).toBeNull();
  });

  it('holds lines while disconnected, and says why', () => {
    renderConsole(OWN, false);
    expect(screen.getByText('Connect a radio to use the console.')).toBeTruthy();
    run('help');
    expect(screen.queryByTestId('cli-echo')).toBeNull();
  });
});

describe('history', () => {
  beforeEach(() => setConsole(true));

  it('is kept per radio, under coresense.console.history.<pubkey>', async () => {
    const first = renderConsole(OWN);
    run('advert zerohop');
    await screen.findByText('Self-advert sent · zero-hop');
    await waitFor(() =>
      expect(nodeConsoleHistory.load(OWN)).toEqual([expect.objectContaining({ text: 'advert zerohop', status: 'ok' })]),
    );
    expect(localStorage.getItem(`coresense.console.history.${OWN}`)).toContain('advert zerohop');
    // The repeater CLI's ring for the same key is untouched.
    expect(localStorage.getItem(`coresense.cli.history.${OWN}`)).toBeNull();
    first.unmount();

    // Another radio starts with nothing to recall.
    const second = renderConsole(OTHER);
    const input = screen.getByRole('combobox', { name: 'Node console command' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect((input as HTMLInputElement).value).toBe('');
    second.unmount();

    // The first radio's line comes back with ↑.
    renderConsole(OWN);
    const again = screen.getByRole('combobox', { name: 'Node console command' });
    fireEvent.keyDown(again, { key: 'ArrowUp' });
    expect((again as HTMLInputElement).value).toBe('advert zerohop');
  });

  it('settles a line that finishes after the page has gone', async () => {
    let release: () => void = () => {};
    api.sendAdvert.mockImplementationOnce(() => new Promise((r) => (release = () => r({ ok: true }))));
    const view = renderConsole(OWN);
    run('advert flood');
    await waitFor(() => expect(api.sendAdvert).toHaveBeenCalledTimes(1));
    expect(nodeConsoleHistory.load(OWN)).toEqual([expect.objectContaining({ text: 'advert flood', status: 'sent' })]);

    view.unmount();
    await act(async () => release());
    await waitFor(() =>
      expect(nodeConsoleHistory.load(OWN)).toEqual([expect.objectContaining({ text: 'advert flood', status: 'ok' })]),
    );
  });

  it('records a failure as an error', async () => {
    renderConsole(OWN);
    run('stat');
    await screen.findByText(/Unknown command: stat/);
    await waitFor(() => expect(nodeConsoleHistory.load(OWN)).toEqual([expect.objectContaining({ status: 'error' })]));
  });
});

describe('the radio CLI', () => {
  const setFirmware = (firmwareVersion: string, firmwareVerCode: number) =>
    useStore.setState((s) => ({ deviceInfo: { ...s.deviceInfo, firmwareVersion, firmwareVerCode } }));

  it('runs a radio CLI line on 1.18 and prints the reply', async () => {
    setFirmware('v1.18.0', 14);
    api.runDeviceCli.mockResolvedValueOnce({ reply: '> -5' });
    setConsole(true);
    renderConsole();
    run('get tz.offset');
    expect(await screen.findByText('> -5')).toBeTruthy();
    expect(api.runDeviceCli).toHaveBeenCalledWith(expect.anything(), 'get tz.offset');
  });

  it('asks before a destructive command', async () => {
    setFirmware('v1.18.0', 14);
    setConsole(true);
    renderConsole();
    run('poweroff');
    // The shared confirm bar holds the line; nothing is sent yet.
    expect(await screen.findByRole('button', { name: 'Hold to send' })).toBeTruthy();
    expect(screen.getByText(/goes dark without replying/)).toBeTruthy();
    expect(api.runDeviceCli).not.toHaveBeenCalled();
  });

  it('keeps a credential out of history and the transcript', async () => {
    setFirmware('v1.19.0', 14);
    api.runDeviceCli.mockResolvedValueOnce({ reply: 'OK' });
    setConsole(true);
    renderConsole();
    run('set wifi.pwd hunter2');
    expect(await screen.findByText('OK')).toBeTruthy();
    expect(api.runDeviceCli).toHaveBeenCalledWith(expect.anything(), 'set wifi.pwd hunter2');
    expect(screen.getByText('set wifi.pwd ••••••')).toBeTruthy();
    expect(screen.queryByText(/hunter2/)).toBeNull();
    expect(localStorage.getItem(`coresense.console.history.${OWN}`) ?? '').not.toContain('hunter2');
  });

  it('a poweroff that times out is sent, not confirmed', async () => {
    setFirmware('v1.19.0', 14);
    api.runDeviceCli.mockRejectedValueOnce(new ApiError('no reply', 504, 'cli_timeout'));
    setConsole(true);
    renderConsole();
    run('poweroff');
    fireEvent.mouseDown(await screen.findByRole('button', { name: 'Hold to send' }));
    expect(await screen.findByText(/sent · no reply expected/i, undefined, { timeout: 3_000 })).toBeTruthy();
    await waitFor(() =>
      expect(nodeConsoleHistory.load(OWN)).toEqual([expect.objectContaining({ text: 'poweroff', status: 'sent' })]),
    );
  });

  it('masks a PIN the radio echoes back', async () => {
    setFirmware('v1.19.0', 14);
    api.runDeviceCli.mockResolvedValueOnce({ reply: 'OK - PIN set to 482913' });
    setConsole(true);
    renderConsole();
    run('set pin 482913');
    // A danger command: hold to send (900 ms).
    fireEvent.mouseDown(await screen.findByRole('button', { name: 'Hold to send' }));
    expect(await screen.findByText('OK - PIN set to ••••••', undefined, { timeout: 3_000 })).toBeTruthy();
    expect(api.runDeviceCli).toHaveBeenCalledWith(expect.anything(), 'set pin 482913');
    expect(screen.queryByText(/482913/)).toBeNull();
  });

  it('says the CLI needs 1.18 on an older radio', async () => {
    setFirmware('v1.17.1', 13);
    setConsole(true);
    renderConsole();
    expect(screen.getByText(/needs companion firmware 1\.18 or later \(this radio runs v1\.17\.1\)/)).toBeTruthy();
    run('get tz.offset');
    expect(await screen.findByText(/Radio CLI failed: The radio's own CLI needs companion firmware 1\.18/)).toBeTruthy();
    expect(api.runDeviceCli).not.toHaveBeenCalled();
  });
});
