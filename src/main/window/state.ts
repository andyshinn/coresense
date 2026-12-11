import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, BrowserWindow, type BrowserWindowConstructorOptions, screen } from 'electron';
import { errorMessage } from '../../shared/errors';
import { clampFiniteInt } from '../../shared/math';
import { child } from '../log';
import { userDataDir } from '../runtime/userData';
import { isPlainObject, readJsonFile } from '../storage/jsonFile';

// Main-window bounds and display mode are persisted by Electron itself
// (BaseWindowConstructorOptions.windowStatePersistence, Electron 44+): it saves
// on every move/resize/maximize/fullscreen change and on close, keyed by the
// window `name`, into Chromium's "Local State" file in sessionData. On restore it
// picks the display nearest the saved bounds and fits them into its work area,
// so multi-monitor and unplugged-display cases are handled there.
//
// The only thing left here is a migration from the file older builds wrote
// (window-state.json). Electron saves its state at the end of the
// BrowserWindow constructor, using the constructor's x/y/width/height when it
// has nothing stored, so passing the legacy bounds to the constructor seeds it.

const log = child('window');

/** Electron keys the persisted state by this; it must stay stable across
 *  releases or users lose their saved bounds. */
export const MAIN_WINDOW_NAME = 'main';

const LEGACY_FILE = 'window-state.json';
/** Records which legacy content was seeded into Electron (MigrationMarker). */
const MIGRATION_MARKER = 'window-state.migrated';
const LOCAL_STATE_FILE = 'Local State';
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

function markerPath(): string {
  return join(userDataDir(), MIGRATION_MARKER);
}

export function prepareMainWindowState(): MainWindowStateSetup {
  const base = { name: MAIN_WINDOW_NAME, windowStatePersistence: true } as const;
  // Electron restores its saved state over these when it has one.
  const defaults: MainWindowStateSetup = { options: { ...base, ...DEFAULTS }, afterCreate: () => {} };
  const path = legacyPath();
  const raw = readRaw(path);
  if (raw === undefined) return defaults;

  // Chromium writes Local State lazily (seconds later, or at shutdown), so the
  // legacy file is only removed on a later launch, once Local State on disk
  // shows a commit made after seeding from exactly this file's content: the
  // marker holds the file's digest plus the on-disk entry as it was before the
  // seed, and an entry that differs from that snapshot can only have been
  // written since. That also makes a failed removal harmless: the next launch
  // just retries it rather than re-seeding over newer Electron state.
  const digest = createHash('sha256').update(raw).digest('hex');
  const onDisk = committedMainWindowEntry();
  const marker = readMarker();
  if (marker?.digest === digest && onDisk !== null && onDisk !== marker.before) {
    retireLegacy(path);
    return defaults;
  }

  const legacy = parseLegacy(raw);
  if (!legacy) {
    // Corrupt: nothing worth recovering, so no reason to keep it around.
    retireLegacy(path);
    return defaults;
  }
  // Only a pre-migration build writes the legacy file, so a file we haven't
  // already migrated is the freshest record (e.g. after a downgrade and
  // re-upgrade). Drop any Electron entry so the constructor seed below isn't
  // restored over.
  try {
    BrowserWindow.clearPersistedState(MAIN_WINDOW_NAME);
  } catch (err) {
    log.warn(`failed to clear persisted window state: ${errorMessage(err)}`);
  }
  return {
    options: { ...base, x: legacy.x, y: legacy.y, width: legacy.width, height: legacy.height },
    afterCreate(window) {
      // The constructor has persisted the seeded normal bounds; maximizing now
      // makes Electron record the maximized flag while keeping those bounds as
      // the restore size.
      if (legacy.maximized) window.maximize();
      try {
        const record: MigrationMarker = { digest, before: onDisk };
        writeFileSync(markerPath(), JSON.stringify(record), 'utf8');
        log.info('seeded Electron window state from window-state.json');
      } catch (err) {
        log.warn(`failed to record window state migration: ${errorMessage(err)}`);
      }
    },
  };
}

function readRaw(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`failed to read legacy window state: ${errorMessage(err)}`);
    }
    return undefined;
  }
}

interface MigrationMarker {
  /** sha256 of the legacy file content that was seeded. */
  digest: string;
  /** The committed Local State entry (serialized) just before seeding. */
  before: string | null;
}

function readMarker(): MigrationMarker | undefined {
  const stored = readJsonFile(markerPath(), isPlainObject, () => undefined);
  if (!stored || typeof stored.digest !== 'string') return undefined;
  return { digest: stored.digest, before: typeof stored.before === 'string' ? stored.before : null };
}

/** The main window's entry in Chromium's Local State file ON DISK
 *  (`windowStates.<name>`, see electron_constants.h), serialized for
 *  comparison, or null when there is none. Electron's pref store lives in
 *  sessionData, which differs from userData in unpackaged builds
 *  (runtime/devUserDataRedirect.ts). */
function committedMainWindowEntry(): string | null {
  let dir: string;
  try {
    dir = app.getPath('sessionData');
  } catch {
    return null;
  }
  const stored = readJsonFile(join(dir, LOCAL_STATE_FILE), isPlainObject, () => undefined);
  const states = stored?.windowStates;
  const entry = isPlainObject(states) ? states[MAIN_WINDOW_NAME] : undefined;
  return isPlainObject(entry) ? JSON.stringify(entry) : null;
}

function retireLegacy(path: string): void {
  try {
    rmSync(path, { force: true });
    rmSync(`${path}.tmp`, { force: true });
    rmSync(markerPath(), { force: true });
  } catch (err) {
    log.warn(`failed to remove legacy window state: ${errorMessage(err)}`);
  }
}

function parseLegacy(raw: string): LegacyWindowState | undefined {
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(stored)) return undefined;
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
