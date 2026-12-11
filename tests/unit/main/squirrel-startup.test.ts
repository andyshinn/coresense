import { EventEmitter } from 'node:events';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({ quit: vi.fn() }));
const spawn = vi.hoisted(() => vi.fn());
const logError = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({ app }));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('../../../src/main/log', () => ({ log: { error: logError } }));

import { handleSquirrelEvent } from '../../../src/main/squirrel-startup';

const target = path.basename(process.execPath);
const updateExe = path.resolve(path.dirname(process.execPath), '..', 'Update.exe');

let child: EventEmitter;
beforeEach(() => {
  app.quit.mockReset();
  logError.mockReset();
  child = new EventEmitter();
  spawn.mockReset().mockReturnValue(child);
});

describe('handleSquirrelEvent', () => {
  it('does nothing off Windows', () => {
    expect(handleSquirrelEvent('darwin', ['exe', '--squirrel-install'])).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    expect(app.quit).not.toHaveBeenCalled();
  });

  it('does nothing on a normal Windows launch', () => {
    expect(handleSquirrelEvent('win32', ['exe'])).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['--squirrel-install', '--squirrel-updated'])('creates shortcuts on %s, then quits', (arg) => {
    expect(handleSquirrelEvent('win32', ['exe', arg])).toBe(true);
    expect(spawn).toHaveBeenCalledWith(updateExe, [`--createShortcut=${target}`], { detached: true });
    expect(app.quit).not.toHaveBeenCalled();
    child.emit('close');
    expect(app.quit).toHaveBeenCalledOnce();
  });

  it('removes shortcuts on uninstall, then quits', () => {
    expect(handleSquirrelEvent('win32', ['exe', '--squirrel-uninstall'])).toBe(true);
    expect(spawn).toHaveBeenCalledWith(updateExe, [`--removeShortcut=${target}`], { detached: true });
    child.emit('close');
    expect(app.quit).toHaveBeenCalledOnce();
  });

  it('quits once when Update.exe cannot be spawned', () => {
    expect(handleSquirrelEvent('win32', ['exe', '--squirrel-install'])).toBe(true);
    child.emit('error', new Error('ENOENT'));
    child.emit('close');
    expect(app.quit).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledOnce();
  });

  it('quits immediately when obsolete', () => {
    expect(handleSquirrelEvent('win32', ['exe', '--squirrel-obsolete'])).toBe(true);
    expect(spawn).not.toHaveBeenCalled();
    expect(app.quit).toHaveBeenCalledOnce();
  });
});
