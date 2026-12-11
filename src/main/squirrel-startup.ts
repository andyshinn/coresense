import { spawn } from 'node:child_process';
import path from 'node:path';
import { app } from 'electron';

/**
 * Squirrel.Windows launches the app with a `--squirrel-*` argument during
 * install, update and uninstall. Create or remove the shortcuts via
 * Update.exe and quit, so the app doesn't boot fully inside the installer.
 * Inlined from the former `electron-squirrel-startup` package.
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
    spawn(updateExe, [arg], { detached: true }).on('close', () => app.quit());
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
