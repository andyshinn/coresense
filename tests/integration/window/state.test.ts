import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Electron's built-in window state persistence (windowStatePersistence + name)
// owns the main window's bounds now; the old window-state.json is read once to
// seed it and then removed. See src/main/window/state.ts.

const electron = vi.hoisted(() => ({
  clearPersistedState: vi.fn(),
  /** Electron keeps Local State in sessionData, NOT userData when unpackaged. */
  sessionDir: '',
  displays: [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }],
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name !== 'sessionData') throw new Error(`unexpected getPath(${name})`);
      return electron.sessionDir;
    },
  },
  BrowserWindow: { clearPersistedState: electron.clearPersistedState },
  screen: { getAllDisplays: () => electron.displays },
}));

vi.mock('../../../src/main/log', () => ({ child: () => ({ warn: vi.fn(), info: vi.fn() }) }));

import { userDataDir } from '../../../src/main/runtime/userData';
import { MAIN_WINDOW_NAME, prepareMainWindowState } from '../../../src/main/window/state';

const legacyPath = () => join(userDataDir(), 'window-state.json');
const markerPath = () => join(userDataDir(), 'window-state.migrated');
const writeLegacy = (v: unknown) => writeFileSync(legacyPath(), JSON.stringify(v), 'utf8');
/** What Chromium commits to disk once Electron has persisted the window. */
const writeLocalState = (windowStates: unknown = { main: { left: 0, top: 0, right: 1, bottom: 1 } }) =>
  writeFileSync(join(electron.sessionDir, 'Local State'), JSON.stringify({ windowStates }), 'utf8');

/** One app launch: prepare, construct (faked), afterCreate. */
function launch() {
  const setup = prepareMainWindowState();
  const win = fakeWindow();
  setup.afterCreate(win as never);
  return { ...setup, win };
}

function fakeWindow() {
  return { maximize: vi.fn() };
}

beforeEach(() => {
  electron.clearPersistedState.mockReset();
  electron.sessionDir = join(userDataDir(), 'session');
  mkdirSync(electron.sessionDir, { recursive: true });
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

  it('seeds the constructor bounds from the legacy file, keeping it until Local State has the entry', () => {
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: false });
    const { options, afterCreate } = prepareMainWindowState();
    expect(options).toMatchObject({ x: 100, y: 80, width: 1300, height: 900 });
    // A legacy file is only ever written by a pre-migration build, so it is the
    // freshest record: drop any Electron entry so the seed isn't overridden.
    expect(electron.clearPersistedState).toHaveBeenCalledWith(MAIN_WINDOW_NAME);
    const win = fakeWindow();
    afterCreate(win as never);
    expect(win.maximize).not.toHaveBeenCalled();
    // Chromium commits Local State lazily, so the legacy file must survive this
    // launch; a marker records which content was seeded.
    expect(existsSync(legacyPath())).toBe(true);
    expect(existsSync(markerPath())).toBe(true);
  });

  it('retires the legacy file on the next launch once Local State has the entry', () => {
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: true });
    launch();
    writeLocalState();
    electron.clearPersistedState.mockReset();

    const second = launch();
    // Electron's own state now wins: no seed, no clear, no re-maximize.
    expect(second.options.x).toBeUndefined();
    expect(second.options).toMatchObject({ width: 1100, height: 720 });
    expect(electron.clearPersistedState).not.toHaveBeenCalled();
    expect(second.win.maximize).not.toHaveBeenCalled();
    expect(existsSync(legacyPath())).toBe(false);
    expect(existsSync(markerPath())).toBe(false);
  });

  it('re-seeds when the first launch was killed before Local State reached disk', () => {
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: false });
    launch();
    // No Local State written: the app was force-quit inside Chromium's commit delay.
    const second = launch();
    expect(second.options).toMatchObject({ x: 100, y: 80, width: 1300, height: 900 });
    expect(existsSync(legacyPath())).toBe(true);
  });

  it('re-seeds when Local State on disk has no entry for the main window', () => {
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: false });
    launch();
    writeLocalState({ other: {} });
    expect(launch().options).toMatchObject({ x: 100, y: 80 });
  });

  it('does not clear newer Electron state while a migrated legacy file lingers', () => {
    // e.g. the first retire attempt failed: marker + Local State say migrated.
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: false });
    launch();
    writeLocalState();
    electron.clearPersistedState.mockReset();
    const second = prepareMainWindowState();
    expect(electron.clearPersistedState).not.toHaveBeenCalled();
    expect(second.options.x).toBeUndefined();
  });

  it('ignores a Local State file in userData (Electron reads sessionData)', () => {
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: false });
    launch();
    writeFileSync(
      join(userDataDir(), 'Local State'),
      JSON.stringify({ windowStates: { main: { left: 0, top: 0, right: 1, bottom: 1 } } }),
    );
    expect(launch().options).toMatchObject({ x: 100, y: 80 });
  });

  it('re-seeds when only the pre-migration Electron entry is on disk (killed before commit)', () => {
    // Downgrade left an Electron entry behind and a newer legacy file.
    writeLocalState({ main: { left: 5, top: 5, right: 805, bottom: 605 } });
    writeLegacy({ x: 200, y: 150, width: 1000, height: 700, maximized: false });
    launch();
    // Force-quit before Chromium committed: disk still holds the old entry.
    const second = launch();
    expect(second.options).toMatchObject({ x: 200, y: 150, width: 1000, height: 700 });
    expect(existsSync(legacyPath())).toBe(true);
    // Once a commit replaces it, the legacy file is retired.
    writeLocalState({ main: { left: 200, top: 150, right: 1200, bottom: 850 } });
    expect(launch().options.x).toBeUndefined();
    expect(existsSync(legacyPath())).toBe(false);
  });

  it('re-seeds from a legacy file rewritten after migration (downgrade then upgrade)', () => {
    writeLegacy({ x: 100, y: 80, width: 1300, height: 900, maximized: false });
    launch();
    writeLocalState();
    electron.clearPersistedState.mockReset();
    writeLegacy({ x: 200, y: 150, width: 1000, height: 700, maximized: false });
    const second = launch();
    expect(second.options).toMatchObject({ x: 200, y: 150, width: 1000, height: 700 });
    expect(electron.clearPersistedState).toHaveBeenCalledWith(MAIN_WINDOW_NAME);
    expect(existsSync(legacyPath())).toBe(true);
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

  it('treats garbage legacy fields as defaults', () => {
    writeLegacy({ x: 'nope', y: null, width: 'wide', height: 1e9, maximized: 'yes' });
    const { options, win } = launch();
    expect(options).toMatchObject({ width: 1100, height: 8000 });
    expect(options.x).toBeUndefined();
    expect(win.maximize).not.toHaveBeenCalled();
  });

  it('retires a corrupt legacy file without seeding from it', () => {
    writeFileSync(legacyPath(), '{nope', 'utf8');
    const { options } = launch();
    expect(options).toMatchObject({ width: 1100, height: 720 });
    expect(electron.clearPersistedState).not.toHaveBeenCalled();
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
