import { Notification } from 'electron';
import type { Capabilities } from './capabilities';

export interface NotificationSpec {
  id?: string;
  groupId?: string;
  title: string;
  subtitle?: string;
  body: string;
  silent: boolean;
  reply?: boolean;
  replyPlaceholder?: string;
  actions?: string[]; // button labels, in order
  onClick?(): void;
  onReply?(text: string): void;
  onAction?(index: number): void;
}

export interface NotificationPresenter {
  isSupported(): boolean;
  show(spec: NotificationSpec): void;
  /** Take one notification, by the id it was shown under, off screen. */
  remove(id: string): void;
  clearGroup(groupId: string): void;
}

/** Upper bound on retained notifications, so a long session can't grow unbounded. */
const MAX_LIVE = 200;

// The only Electron-Notification consumer besides index.ts. Maps a
// platform-neutral spec onto the constructor, gating each field on the
// capability matrix so unsupported fields are simply omitted.
export function electronPresenter(deps: {
  caps: Capabilities;
  focusWindow(): void;
  debug?(message: string): void;
}): NotificationPresenter {
  const { caps, focusWindow } = deps;
  const debug = deps.debug ?? (() => {});
  // Electron garbage-collects a Notification once it is unreachable from JS, and
  // a collected notification never fires its click/reply/action events — the
  // native banner still shows and macOS still activates the app on click, which
  // makes it look like "the click does nothing". Hold a reference from show()
  // until the notification is closed or acted upon.
  const live = new Map<string, { n: Electron.Notification; groupId?: string }>();
  let anon = 0;

  function retain(key: string, n: Electron.Notification, groupId?: string): void {
    live.delete(key); // a re-post is the newest entry, not the oldest
    live.set(key, { n, groupId });
    if (live.size > MAX_LIVE) {
      const oldest = live.keys().next().value;
      if (oldest !== undefined) live.delete(oldest);
    }
  }

  /** Drop the handle for `key` — but only if it is still this instance's: a
   *  notification re-posted under the same id has a newer handle, which a late
   *  event from the one it replaced must not release. */
  function release(key: string, n: Electron.Notification): void {
    if (live.get(key)?.n === n) live.delete(key);
  }

  return {
    isSupported: () => Notification.isSupported(),
    show(spec) {
      const opts: Electron.NotificationConstructorOptions = {
        title: spec.title,
        body: spec.body,
        silent: spec.silent,
      };
      if (spec.id) opts.id = spec.id;
      if (caps.groupId && spec.groupId) opts.groupId = spec.groupId;
      if (caps.subtitle && spec.subtitle) opts.subtitle = spec.subtitle;
      if (caps.reply && spec.reply) {
        opts.hasReply = true;
        if (spec.replyPlaceholder) opts.replyPlaceholder = spec.replyPlaceholder;
      }
      if (caps.actions && spec.actions && spec.actions.length > 0) {
        opts.actions = spec.actions.map((text) => ({ type: 'button', text }));
      }
      const key = spec.id ?? `anon:${anon++}`;
      // Where the platform does not replace by id, a re-post would leave the
      // earlier copy on screen, out of reach once its handle is overwritten.
      const previous = spec.id && !caps.replaceById ? live.get(key) : undefined;
      if (previous) {
        live.delete(key);
        previous.n.close();
      }
      const n = new Notification(opts);
      n.on('click', () => {
        debug(`click id=${key}`);
        release(key, n);
        focusWindow();
        spec.onClick?.();
      });
      n.on('close', (details) => {
        // A Windows toast that timed out (or was hidden with the app) has only
        // left the screen: it is still in Action Center, and close() on this
        // handle is the only way to take it out of there. Keep it.
        const reason = details?.reason;
        if (reason === 'timedOut' || reason === 'applicationHidden') return;
        release(key, n);
      });
      // Electron 44 carries the value on the event (`details.reply` /
      // `details.actionIndex`). The positional arg is deprecated and only a
      // fallback.
      n.on('reply', (details, reply) => {
        const text = details?.reply ?? reply ?? '';
        debug(`reply id=${key} chars=${text.length}`);
        release(key, n);
        spec.onReply?.(text);
      });
      n.on('action', (details, actionIndex) => {
        const idx = details?.actionIndex ?? actionIndex ?? 0;
        debug(`action id=${key} index=${idx}`);
        release(key, n);
        spec.onAction?.(idx);
      });
      retain(key, n, spec.groupId);
      debug(
        `show id=${key} group=${spec.groupId ?? '-'} silent=${spec.silent} hasReply=${opts.hasReply ?? false} actions=${opts.actions?.length ?? 0}`,
      );
      n.show();
    },
    remove(id) {
      // close() dismisses a delivered notification on every platform (and takes
      // a timed-out Windows toast out of Action Center), so it needs the
      // instance we still hold. One we no longer hold was clicked, replied to,
      // acted on or dismissed by the user, or aged out of MAX_LIVE.
      const entry = live.get(id);
      if (!entry) return;
      live.delete(id);
      debug(`remove id=${id}`);
      entry.n.close();
    },
    clearGroup(groupId) {
      for (const [key, entry] of live) {
        if (entry.groupId === groupId) live.delete(key);
      }
      if (!caps.remove) return;
      debug(`clearGroup ${groupId}`);
      Notification.removeGroup(groupId);
    },
  };
}
