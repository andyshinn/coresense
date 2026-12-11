import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Electron's built-in window state persistence (windowStatePersistence + name)
// owns the main window's bounds now; the old window-state.json is read once to
// seed it and then removed. See src/main/window/state.ts.

const electron = vi.hoisted(() => ({
  clearPersistedState: vi.fn(),
  displays: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
}));

vi.mock('electron', () => ({
  BrowserWindow: { clearPersistedState: electron.clearPersistedState },
  screen: { getAllDisplays: () => electron.displays },
}));

vi.mock('../../../src/main/log', () => ({ child: () => ({ warn: vi.fn(), info: vi.fn() }) }));

import { userDataDir } from '../../../src/main/runtime/userData';
import { MAIN_WINDOW_NAME, prepareMainWindowState } from '../../../src/main/window/state';

const legacyPath = () => join(userDataDir(), 'window-state.json');
const writeLegacy = (v: unknown) => writeFileSync(legacyPath(), JSON.stringify(v), 'utf8');

function fakeWindow() {
  return { maximize: vi.fn() };
}

beforeEach(() => {
  electron.clearPersistedState.mockReset();
  electron.displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
});

describe('prepareMainWindowState', () => {
  it('enables built-in persistence under a stable window name', () => {
    const { options } = prepareMainWindowState();
    expect(options.name).toBe(MAIN_WINDOW_NAME);
    expect(options.windowStatePersistence).toBe(true);
  });

  it('with no legacy file: default size, no position, leaves Electron state alone', () => {
    const { options, afterCreate } = prepareMainWindowState();
    expect(options).toMatchObject({ width: 1100, height: 720 });
    expect(options.x).toBeUndefined();
    expect(options.y).toBeUndefined();
    const win = fakeWindow();
    afterCreate(win as never);
    expect(win.maximize).not.toHaveBeenCalled();
    expect(electron.clearPersistedState).not.toHaveBeenCalled();
  });

  it('seeds the constructor bounds from the legacy file and removes it after create', () => {
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: false });
    const { options, afterCreate } = prepareMainWindowState();
    expect(options).toMatchObject({ x: 100, y: 80, width: 1300, height: 900 });
    // A legacy file is only ever written by a pre-migration build, so it is the
    // freshest record: drop any Electron entry so the seed isn't overridden.
    expect(electron.clearPersistedState).toHaveBeenCalledWith(MAIN_WINDOW_NAME);
    // Not removed until the window exists (and so has persisted the seed).
    expect(existsSync(legacyPath())).toBe(true);
    const win = fakeWindow();
    afterCreate(win as never);
    expect(win.maximize).not.toHaveBeenCalled();
    expect(existsSync(legacyPath())).toBe(false);
  });

  it('re-applies a legacy maximized flag after create (Electron then persists it)', () => {
    writeLegacy({ x: 10, y: 10, width: 1000, height: 700, maximized: true });
    const { afterCreate } = prepareMainWindowState();
    const win = fakeWindow();
    afterCreate(win as never);
    expect(win.maximize).toHaveBeenCalledTimes(1);
  });

  it('drops an off-screen legacy position but keeps the size', () => {
    writeLegacy({ x: 5000, y: 5000, width: 1200, height: 800, maximized: false });
    const { options } = prepareMainWindowState();
    expect(options).toMatchObject({ width: 1200, height: 800 });
    expect(options.x).toBeUndefined();
    expect(options.y).toBeUndefined();
  });

  it('keeps a legacy position that lands on a secondary display', () => {
    electron.displays = [
      { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
      { workArea: { x: -1440, y: 0, width: 1440, height: 900 } },
    ];
    writeLegacy({ x: -1300, y: 50, width: 1000, height: 700, maximized: false });
    expect(prepareMainWindowState().options).toMatchObject({ x: -1300, y: 50 });
  });

  it('treats garbage legacy fields as defaults and still retires the file', () => {
    writeLegacy({ x: 'nope', y: null, width: 'wide', height: 1e9, maximized: 'yes' });
    const { options, afterCreate } = prepareMainWindowState();
    expect(options).toMatchObject({ width: 1100, height: 8000 });
    expect(options.x).toBeUndefined();
    const win = fakeWindow();
    afterCreate(win as never);
    expect(win.maximize).not.toHaveBeenCalled();
    expect(existsSync(legacyPath())).toBe(false);
  });

  it('retires a corrupt legacy file without seeding from it', () => {
    writeFileSync(legacyPath(), '{nope', 'utf8');
    const { options, afterCreate } = prepareMainWindowState();
    expect(options).toMatchObject({ width: 1100, height: 720 });
    afterCreate(fakeWindow() as never);
    expect(existsSync(legacyPath())).toBe(false);
  });

  it('survives clearPersistedState throwing', () => {
    electron.clearPersistedState.mockImplementation(() => {
      throw new Error('boom');
    });
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: false });
    expect(prepareMainWindowState().options).toMatchObject({ x: 100, y: 80 });
  });
});
