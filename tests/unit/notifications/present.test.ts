import { beforeEach, describe, expect, it, vi } from 'vitest';

const shown: Array<Record<string, unknown>> = [];
const removedGroups: string[] = [];
const closed: string[] = [];
const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};

vi.mock('electron', () => {
  class FakeNotification {
    static isSupported() {
      return true;
    }
    static removeGroup(g: string) {
      removedGroups.push(g);
    }
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
    }
    close() {
      closed.push(String(this.opts.id));
    }
    on(event: string, cb: (...a: unknown[]) => void) {
      if (!handlers[event]) {
        handlers[event] = [];
      }
      handlers[event].push(cb);
      return this;
    }
    show() {
      shown.push(this.opts);
    }
  }
  return { Notification: FakeNotification };
});

import { notificationCapabilities } from '../../../src/main/notifications/capabilities';
import { electronPresenter } from '../../../src/main/notifications/present';

beforeEach(() => {
  shown.length = 0;
  removedGroups.length = 0;
  closed.length = 0;
  for (const k of Object.keys(handlers)) delete handlers[k];
});

describe('electronPresenter', () => {
  it('macOS: maps subtitle, groupId, hasReply, and actions', () => {
    const focusWindow = vi.fn();
    const p = electronPresenter({ caps: notificationCapabilities('darwin'), focusWindow });
    const onClick = vi.fn();
    p.show({
      id: 'msg:1',
      groupId: 'ch:a',
      title: 'T',
      subtitle: 'Alice',
      body: 'hi',
      silent: false,
      reply: true,
      actions: ['Mark as read', 'Mute'],
      onClick,
    });
    expect(shown[0]).toMatchObject({
      id: 'msg:1',
      groupId: 'ch:a',
      title: 'T',
      subtitle: 'Alice',
      body: 'hi',
      silent: false,
      hasReply: true,
      actions: [
        { type: 'button', text: 'Mark as read' },
        { type: 'button', text: 'Mute' },
      ],
    });
    handlers.click[0]();
    expect(focusWindow).toHaveBeenCalled();
    expect(onClick).toHaveBeenCalled();
  });

  it('Linux: drops subtitle, groupId, hasReply, actions', () => {
    const p = electronPresenter({ caps: notificationCapabilities('linux'), focusWindow: vi.fn() });
    p.show({ groupId: 'ch:a', title: 'T', subtitle: 'Alice', body: 'hi', silent: true, reply: true, actions: ['Mute'] });
    expect(shown[0].subtitle).toBeUndefined();
    expect(shown[0].groupId).toBeUndefined();
    expect(shown[0].hasReply).toBeUndefined();
    expect(shown[0].actions).toBeUndefined();
  });

  it('clearGroup calls removeGroup where supported and no-ops otherwise', () => {
    electronPresenter({ caps: notificationCapabilities('darwin'), focusWindow: vi.fn() }).clearGroup('ch:a');
    expect(removedGroups).toEqual(['ch:a']);
    removedGroups.length = 0;
    electronPresenter({ caps: notificationCapabilities('linux'), focusWindow: vi.fn() }).clearGroup('ch:a');
    expect(removedGroups).toEqual([]);
  });

  it('remove closes the notification shown under that id, once, and leaves the rest', () => {
    const p = electronPresenter({ caps: notificationCapabilities('darwin'), focusWindow: vi.fn() });
    p.show({ id: 'summary:c:a', groupId: 'c:a', title: 'T', body: 'b', silent: true });
    p.show({ id: 'summary:c:b', groupId: 'c:b', title: 'T', body: 'b', silent: true });
    p.remove('summary:c:a');
    p.remove('summary:c:a');
    p.remove('summary:never-shown');
    expect(closed).toEqual(['summary:c:a']);
    expect(removedGroups).toEqual([]);
  });

  it('remove is a no-op for a notification the user already clicked', () => {
    const p = electronPresenter({ caps: notificationCapabilities('darwin'), focusWindow: vi.fn() });
    p.show({ id: 'summary:c:a', title: 'T', body: 'b', silent: true });
    handlers.click[0]();
    p.remove('summary:c:a');
    expect(closed).toEqual([]);
  });

  it('keeps a timed-out toast removable — it is still in Action Center', () => {
    const p = electronPresenter({ caps: notificationCapabilities('win32'), focusWindow: vi.fn() });
    p.show({ id: 'summary:c:a', title: 'T', body: 'b', silent: true });
    handlers.close[0]({ reason: 'timedOut' });
    p.remove('summary:c:a');
    expect(closed).toEqual(['summary:c:a']);
  });

  it('lets go of a notification the user dismissed', () => {
    const p = electronPresenter({ caps: notificationCapabilities('win32'), focusWindow: vi.fn() });
    p.show({ id: 'summary:c:a', title: 'T', body: 'b', silent: true });
    handlers.close[0]({ reason: 'userCanceled' });
    p.remove('summary:c:a');
    expect(closed).toEqual([]);
  });

  it('a late event from a replaced notification does not release its replacement', () => {
    const p = electronPresenter({ caps: notificationCapabilities('darwin'), focusWindow: vi.fn() });
    p.show({ id: 'summary:c:a', title: 'T', body: '1 message', silent: true });
    p.show({ id: 'summary:c:a', title: 'T', body: '2 messages', silent: true });
    // macOS replaced the first by id; nothing was closed to do it.
    expect(closed).toEqual([]);
    handlers.close[0]({});
    handlers.click[0]();
    p.remove('summary:c:a');
    expect(closed).toEqual(['summary:c:a']);
  });

  it('Linux: a re-post closes the copy it replaces, so a later remove leaves none behind', () => {
    const p = electronPresenter({ caps: notificationCapabilities('linux'), focusWindow: vi.fn() });
    p.show({ id: 'summary:c:a', title: 'T', body: '1 message', silent: true });
    p.show({ id: 'summary:c:a', title: 'T', body: '2 messages', silent: true });
    expect(closed).toEqual(['summary:c:a']);
    p.remove('summary:c:a');
    expect(closed).toEqual(['summary:c:a', 'summary:c:a']);
  });

  it('reads the reply text and action index off the event details', () => {
    const p = electronPresenter({ caps: notificationCapabilities('darwin'), focusWindow: vi.fn() });
    const onReply = vi.fn();
    const onAction = vi.fn();
    p.show({ id: 'msg:2', title: 'T', body: 'b', silent: true, reply: true, actions: ['A', 'B'], onReply, onAction });
    // Positional values that disagree with details prove details wins.
    handlers.reply[0]({ reply: 'hello' }, 'stale');
    handlers.action[0]({ actionIndex: 1 }, 0);
    expect(onReply).toHaveBeenCalledWith('hello');
    expect(onAction).toHaveBeenCalledWith(1);
  });

  it('falls back to the deprecated positional reply/index args', () => {
    const p = electronPresenter({ caps: notificationCapabilities('darwin'), focusWindow: vi.fn() });
    const onReply = vi.fn();
    const onAction = vi.fn();
    p.show({ id: 'msg:3', title: 'T', body: 'b', silent: true, reply: true, actions: ['A', 'B'], onReply, onAction });
    handlers.reply[0](undefined, 'legacy');
    handlers.action[0](undefined, 1);
    expect(onReply).toHaveBeenCalledWith('legacy');
    expect(onAction).toHaveBeenCalledWith(1);
  });
});
