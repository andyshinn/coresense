/*!
 * @license Apache-2.0
 * Adapted from electron-squirrel-startup 1.0.1
 * (https://github.com/mongodb-js/electron-squirrel-startup), licensed under
 * the Apache License, Version 2.0: http://www.apache.org/licenses/LICENSE-2.0
 * Modified: ported to TypeScript, made platform/argv injectable, and added
 * spawn-error handling.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { app } from 'electron';

/**
 * Squirrel.Windows launches the app with a `--squirrel-*` argument during
 * install, update and uninstall. Create or remove the shortcuts via
 * Update.exe and quit once it finishes, so the app doesn't boot fully inside
 * the installer. The caller must skip bootstrap and must not quit early —
 * this function owns the exit.
 *
 * Returns true when the app was launched for a Squirrel event and is quitting.
 */
export function handleSquirrelEvent(
  platform: NodeJS.Platform = process.platform,
  argv: readonly string[] = process.argv,
): boolean {
  if (platform !== 'win32') return false;
  const target = path.basename(process.execPath);
  const run = (arg: string) => {
    const updateExe = path.resolve(path.dirname(process.execPath), '..', 'Update.exe');
    let done = false;
    const quitOnce = () => {
      if (done) return;
      done = true;
      app.quit();
    };
    const child = spawn(updateExe, [arg], { detached: true });
    // A missing or blocked Update.exe emits 'error' (and may never emit
    // 'close'); without a listener that would be an uncaught exception.
    child.on('error', (err) => {
      console.error(`squirrel: failed to run ${updateExe} ${arg}:`, err);
      quitOnce();
    });
    child.on('close', quitOnce);
  };
  switch (argv[1]) {
    case '--squirrel-install':
    case '--squirrel-updated':
      run(`--createShortcut=${target}`);
      return true;
    case '--squirrel-uninstall':
      run(`--removeShortcut=${target}`);
      return true;
    case '--squirrel-obsolete':
      app.quit();
      return true;
    default:
      return false;
  }
}
