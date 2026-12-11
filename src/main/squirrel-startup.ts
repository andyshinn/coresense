import { spawn } from 'node:child_process';
import path from 'node:path';
import { app } from 'electron';
import { log } from './log';

/**
 * Squirrel.Windows hooks. The installer launches the app with a
 * `--squirrel-<event>` argument on install, update, uninstall and when a
 * version is superseded, and expects it to do its setup and exit promptly.
 * We maintain the Start menu/desktop shortcuts through Squirrel's own
 * `Update.exe` (one directory above the versioned app directory).
 *
 * See https://github.com/Squirrel/Squirrel.Windows/blob/develop/docs/using/custom-squirrel-events-non-cs.md
 * and the event list in https://github.com/electron/windows-installer#handling-squirrel-events
 */

/** Update.exe arguments per event; `null` means quit without running it. */
const HOOKS: Record<string, ((exeName: string) => string[]) | null> = {
  '--squirrel-install': (exeName) => [`--createShortcut=${exeName}`],
  '--squirrel-updated': (exeName) => [`--createShortcut=${exeName}`],
  '--squirrel-uninstall': (exeName) => [`--removeShortcut=${exeName}`],
  '--squirrel-obsolete': null,
};

/**
 * Runs the Squirrel hook for this launch, if any. Returns true when this is a
 * Squirrel launch: the caller must then skip bootstrap and must not quit on
 * its own, because this function quits once Update.exe has finished.
 */
export function handleSquirrelEvent(
  platform: NodeJS.Platform = process.platform,
  argv: readonly string[] = process.argv,
): boolean {
  if (platform !== 'win32') return false;
  const event = argv[1];
  if (event === undefined || !Object.hasOwn(HOOKS, event)) return false;

  const hook = HOOKS[event];
  if (!hook) {
    app.quit();
    return true;
  }

  const updateExe = path.join(path.dirname(process.execPath), '..', 'Update.exe');
  const args = hook(path.basename(process.execPath));
  let quitting = false;
  const finish = () => {
    if (quitting) return;
    quitting = true;
    app.quit();
  };
  const child = spawn(updateExe, args, { detached: true });
  // A missing or blocked Update.exe reports through 'error' and may never
  // emit 'close'; an unhandled 'error' would crash the hook instead.
  child.on('error', (err) => {
    log.error(`squirrel: ${event}: could not run ${updateExe} ${args.join(' ')}:`, err);
    finish();
  });
  child.on('close', finish);
  return true;
}
