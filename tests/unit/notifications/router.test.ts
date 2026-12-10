import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notificationCapabilities } from '../../../src/main/notifications/capabilities';
import type { NotificationSpec } from '../../../src/main/notifications/present';
import { createNotificationRouter, type RouterDeps } from '../../../src/main/notifications/router';
import type { AppSettings, Channel, Contact, Message, Owner, UiState } from '../../../src/shared/types';
import { DEFAULT_APP_SETTINGS } from '../../../src/shared/types';

const NOW = 1_000_000_000_000;

function harness(over: Partial<RouterDeps> = {}) {
  const shown: NotificationSpec[] = [];
  const cleared: string[] = [];
  const removed: string[] = [];
  const channels: Channel[] = [{ key: 'ch:General', name: 'General', kind: 'public' }];
  const contacts: Contact[] = [{ key: 'c:aa', publicKeyHex: 'aa', name: 'Alice', kind: 'chat' }];
  const owner: Owner = { name: 'me', publicKeyHex: 'ff', publicKeyShort: 'ff' };
  let ui: UiState = { activeKey: 'tool:packetlog', lastReadByKey: {} } as Partial<UiState> as UiState;
  const settings: AppSettings = {
    ...DEFAULT_APP_SETTINGS,
    notifications: { ...DEFAULT_APP_SETTINGS.notifications, channelMessage: true },
  };
  const deps: RouterDeps = {
    presenter: {
      isSupported: () => true,
      show: (s) => shown.push(s),
      remove: (id) => removed.push(id),
      clearGroup: (g) => cleared.push(g),
    },
    caps: notificationCapabilities('darwin'),
    now: () => NOW,
    isFocused: () => false,
    emitMenuAction: vi.fn(),
    actions: { reply: vi.fn(async () => {}), markRead: vi.fn(), mute: vi.fn() },
    setBadge: vi.fn(),
    config: { staleThresholdMs: 5 * 60_000, flushDelayMs: 1_000, rollupCap: 5 },
    getAppSettings: () => settings,
    getOwner: () => owner,
    getUiState: () => ui,
    getChannels: () => channels,
    getContacts: () => contacts,
    getMessagesForKey: () => [],
    isBlocked: () => false,
    ...over,
  };
  const router = createNotificationRouter(deps);
  return {
    router,
    shown,
    cleared,
    removed,
    deps,
    setUi: (u: UiState) => {
      ui = u;
    },
  };
}

const chMsg = (over: Partial<Message>): Message => ({
  id: 'm1',
  key: 'ch:General',
  body: 'hi',
  ts: NOW,
  state: 'received',
  fromPublicKeyHex: 'name:Bob',
  ...over,
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('notification router', () => {
  it('fresh channel message → individual with sender subtitle (macOS) + deep-link click', () => {
    const h = harness();
    h.router.handleMessages('ch:General', [chMsg({})]);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0]).toMatchObject({ id: 'msg:m1', groupId: 'ch:General', title: 'General', subtitle: 'Bob', body: 'hi' });
    h.shown[0].onClick?.();
    expect(h.deps.emitMenuAction).toHaveBeenCalledWith({ kind: 'focusMessage', key: 'ch:General', messageId: 'm1' });
  });

  it('stale channel message → debounced summary, no individual', () => {
    const h = harness();
    h.router.handleMessages('ch:General', [chMsg({ id: 'm2', ts: NOW - 10 * 60_000 })]);
    expect(h.shown).toHaveLength(0);
    vi.advanceTimersByTime(1_000);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0]).toMatchObject({
      id: 'summary:ch:General',
      groupId: 'ch:General',
      title: 'General',
      body: '1 message from Bob',
    });
    h.shown[0].onClick?.();
    expect(h.deps.emitMenuAction).toHaveBeenCalledWith({ kind: 'focusFirstUnread', key: 'ch:General' });
  });

  describe('the combined backlog summary', () => {
    const stale = (n: number) => chMsg({ id: `old${n}`, key: `ch:C${n}`, ts: NOW - 10 * 60_000 });
    const drain = (h: ReturnType<typeof harness>, from: number, to: number) => {
      for (let n = from; n <= to; n++) h.router.handleMessages(`ch:C${n}`, [stale(n)]);
      vi.advanceTimersByTime(1_000);
    };

    it('replaces the per-conversation summaries an earlier drain posted', () => {
      const h = harness();
      drain(h, 1, 3);
      expect(h.shown.map((s) => s.id)).toEqual(['summary:ch:C1', 'summary:ch:C2', 'summary:ch:C3']);

      drain(h, 4, 6);

      expect(h.shown.at(-1)).toMatchObject({ id: 'summary:__all__', body: '6 messages across 6 conversations' });
      expect(h.removed.sort()).toEqual(['summary:ch:C1', 'summary:ch:C2', 'summary:ch:C3']);
      // Nothing else is taken down: no group (and so no live banner) cleared.
      expect(h.cleared).toEqual([]);
    });

    it('does not remove a summary already cleared by opening its conversation', () => {
      const h = harness();
      drain(h, 1, 3);
      h.router.handleUiState({ activeKey: 'ch:C2', lastReadByKey: {} } as Partial<UiState> as UiState);

      drain(h, 4, 7);

      expect(h.removed.sort()).toEqual(['summary:ch:C1', 'summary:ch:C3']);
    });

    it('removes nothing when one drain rolls up straight away, nor on a later rollup', () => {
      const h = harness();
      drain(h, 1, 6);
      drain(h, 7, 7);

      expect(h.shown.map((s) => s.id)).toEqual(['summary:__all__', 'summary:__all__']);
      expect(h.removed).toEqual([]);
    });
  });

  it('summarizeBacklog=false → stale message fires individually', () => {
    const settings = {
      ...DEFAULT_APP_SETTINGS,
      notifications: { ...DEFAULT_APP_SETTINGS.notifications, channelMessage: true, summarizeBacklog: false },
    };
    const h = harness({ getAppSettings: () => settings });
    h.router.handleMessages('ch:General', [chMsg({ id: 'm3', ts: NOW - 10 * 60_000 })]);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0].id).toBe('msg:m3');
  });

  it('dedups a re-emitted message id', () => {
    const h = harness();
    const m = chMsg({ id: 'dup' });
    h.router.handleMessages('ch:General', [m]);
    h.router.handleMessages('ch:General', [m]);
    expect(h.shown).toHaveLength(1);
  });

  it('clear-on-read clears the summary group when the conversation is opened', () => {
    const h = harness();
    h.router.handleMessages('ch:General', [chMsg({ id: 'm4', ts: NOW - 10 * 60_000 })]);
    vi.advanceTimersByTime(1_000);
    expect(h.shown).toHaveLength(1);
    const opened = { activeKey: 'ch:General', lastReadByKey: {} } as Partial<UiState> as UiState;
    h.setUi(opened);
    h.router.handleUiState(opened);
    expect(h.cleared).toContain('ch:General');
  });

  it('wires reply and actions onto the spec', () => {
    const h = harness();
    h.router.handleMessages('ch:General', [chMsg({ id: 'm5' })]);
    const spec = h.shown[0];
    expect(spec.reply).toBe(true);
    expect(spec.actions).toEqual(['Mark as read', 'Mute']);
    spec.onReply?.('yo');
    expect(h.deps.actions.reply).toHaveBeenCalledWith('ch:General', 'yo');
    spec.onAction?.(0);
    expect(h.deps.actions.markRead).toHaveBeenCalledWith('ch:General');
    spec.onAction?.(1);
    expect(h.deps.actions.mute).toHaveBeenCalledWith('ch:General');
  });

  it('logs a rejected inline reply instead of leaving it unhandled', async () => {
    const warn = vi.fn();
    const h = harness({
      warn,
      actions: { reply: vi.fn(async () => Promise.reject(new Error('no radio'))), markRead: vi.fn(), mute: vi.fn() },
    });
    h.router.handleMessages('ch:General', [chMsg({ id: 'm6' })]);
    h.shown[0].onReply?.('yo');
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('notification reply to ch:General failed: no radio'));
  });

  it('clears an individual notification group when its conversation is opened', () => {
    const h = harness();
    h.router.handleMessages('ch:General', [chMsg({ id: 'live1' })]);
    expect(h.shown).toHaveLength(1); // fresh → individual banner, groupId ch:General
    h.router.handleUiState({ activeKey: 'ch:General', lastReadByKey: {} } as Partial<UiState> as UiState);
    expect(h.cleared).toContain('ch:General');
  });

  it('clears a conversation when its lastRead advances even if it is not the active key', () => {
    const h = harness();
    // Simulates the "Mark as read" action: lastReadByKey advances, activeKey unchanged.
    h.router.handleUiState({ activeKey: 'tool:packetlog', lastReadByKey: { 'ch:General': 5000 } } as unknown as UiState);
    expect(h.cleared).toContain('ch:General');
  });

  it('does not show a discovered-contact notification when notifications are unsupported', () => {
    const shown: NotificationSpec[] = [];
    const h = harness({
      presenter: { isSupported: () => false, show: (s) => shown.push(s), remove: () => {}, clearGroup: () => {} },
    });
    h.router.handleContactDiscovered({ key: 'c:zz', name: 'Zed', kind: 'chat' });
    expect(shown).toHaveLength(0);
  });

  it('suppresses the notification when the app is focused on that conversation', () => {
    const h = harness({ isFocused: () => true });
    h.setUi({ activeKey: 'ch:General', lastReadByKey: {} } as Partial<UiState> as UiState);
    h.router.handleMessages('ch:General', [chMsg({ id: 'focused-msg' })]);
    expect(h.shown).toHaveLength(0);
  });

  it('is silent when the app is focused but on a different conversation', () => {
    const h = harness({ isFocused: () => true });
    h.setUi({ activeKey: 'c:aa', lastReadByKey: {} } as Partial<UiState> as UiState);
    h.router.handleMessages('ch:General', [chMsg({ id: 'other-convo' })]);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0].silent).toBe(true);
  });

  it('is not silent when the app is unfocused and sound is enabled', () => {
    const h = harness({ isFocused: () => false });
    h.router.handleMessages('ch:General', [chMsg({ id: 'loud-msg' })]);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0].silent).toBe(false);
  });
});
