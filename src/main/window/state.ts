import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserWindow, type BrowserWindowConstructorOptions, screen } from 'electron';
import { errorMessage } from '../../shared/errors';
import { clampFiniteInt } from '../../shared/math';
import { child } from '../log';
import { userDataDir } from '../runtime/userData';
import { isPlainObject, readJsonFile } from '../storage/jsonFile';

// Main-window bounds and display mode are persisted by Electron itself
// (BaseWindowConstructorOptions.windowStatePersistence, Electron 44+): it saves
// on every move/resize/maximize/fullscreen change and on close, keyed by the
// window `name`, into Chromium's "Local State" file in userData. On restore it
// picks the display nearest the saved bounds and fits them into its work area,
// so multi-monitor and unplugged-display cases are handled there.
//
// The only thing left here is a one-shot migration from the file older builds
// wrote (window-state.json). Electron saves its state at the end of the
// BrowserWindow constructor, using the constructor's x/y/width/height when it
// has nothing stored, so passing the legacy bounds to the constructor seeds it.

const log = child('window');

/** Electron keys the persisted state by this; it must stay stable across
 *  releases or users lose their saved bounds. */
export const MAIN_WINDOW_NAME = 'main';

const LEGACY_FILE = 'window-state.json';
const DEFAULTS = { width: 1100, height: 720 };

interface LegacyWindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

type PersistedWindowOptions = Pick<
  BrowserWindowConstructorOptions,
  'name' | 'windowStatePersistence' | 'x' | 'y' | 'width' | 'height'
>;

export interface MainWindowStateSetup {
  /** Spread into the main BrowserWindow's constructor options. */
  options: PersistedWindowOptions;
  /** Call once, right after the window is constructed. */
  afterCreate(window: Pick<BrowserWindow, 'maximize'>): void;
}

function legacyPath(): string {
  return join(userDataDir(), LEGACY_FILE);
}

export function prepareMainWindowState(): MainWindowStateSetup {
  const base = { name: MAIN_WINDOW_NAME, windowStatePersistence: true } as const;
  const path = legacyPath();
  if (!existsSync(path)) {
    // Electron restores its saved state over these when it has one.
    return { options: { ...base, ...DEFAULTS }, afterCreate: () => {} };
  }

  const legacy = readLegacy(path);
  if (legacy) {
    // Only a pre-migration build writes the legacy file, so when it exists it
    // is the freshest record (e.g. after a downgrade and re-upgrade). Drop any
    // Electron entry so the constructor seed below isn't restored over.
    try {
      BrowserWindow.clearPersistedState(MAIN_WINDOW_NAME);
    } catch (err) {
      log.warn(`failed to clear persisted window state: ${errorMessage(err)}`);
    }
  }
  const seed = legacy ?? { ...DEFAULTS, maximized: false };
  return {
    options: { ...base, x: seed.x, y: seed.y, width: seed.width, height: seed.height },
    afterCreate(window) {
      // The constructor has persisted the seeded normal bounds; maximizing now
      // makes Electron record the maximized flag while keeping those bounds as
      // the restore size.
      if (seed.maximized) window.maximize();
      try {
        rmSync(path, { force: true });
        rmSync(`${path}.tmp`, { force: true });
        log.info('migrated window-state.json to Electron window state persistence');
      } catch (err) {
        log.warn(`failed to remove legacy window state: ${errorMessage(err)}`);
      }
    },
  };
}

function readLegacy(path: string): LegacyWindowState | undefined {
  // A corrupt file just means default bounds; nothing to report.
  const stored = readJsonFile(path, isPlainObject, () => undefined);
  if (!stored) return undefined;
  const width = clampFiniteInt(stored.width, 600, 8000, DEFAULTS.width);
  const height = clampFiniteInt(stored.height, 400, 8000, DEFAULTS.height);
  const x = finite(stored.x);
  const y = finite(stored.y);
  // Electron only fits bounds it restored itself into a work area; a seed goes
  // to the constructor as-is, so an off-screen legacy position is dropped here
  // (the window centers instead).
  const onScreen = x !== undefined && y !== undefined && isOnScreen(x, y, width, height);
  return {
    x: onScreen ? x : undefined,
    y: onScreen ? y : undefined,
    width,
    height,
    maximized: stored.maximized === true,
  };
}

function finite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined;
}

function isOnScreen(x: number, y: number, w: number, h: number): boolean {
  try {
    return screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return x + w > a.x && x < a.x + a.width && y + h > a.y && y < a.y + a.height;
    });
  } catch {
    return true;
  }
}
