// Per-platform Electron Notification capability flags. Sourced from the
// Electron 42 docs platform tags: subtitle (macOS only), groupId/remove
// (macOS+Windows), reply/actions (macOS+Windows), nothing on Linux.
export interface Capabilities {
  subtitle: boolean;
  groupId: boolean;
  /** Posting under an id already on screen replaces that notification (`id`
   *  is the macOS request identifier / the Windows toast Tag). Linux has no
   *  `id`: each post is a separate native notification. */
  replaceById: boolean;
  remove: boolean;
  reply: boolean;
  actions: boolean;
}

export function notificationCapabilities(platform: NodeJS.Platform): Capabilities {
  if (platform === 'darwin') {
    return { subtitle: true, groupId: true, replaceById: true, remove: true, reply: true, actions: true };
  }
  if (platform === 'win32') {
    return { subtitle: false, groupId: true, replaceById: true, remove: true, reply: true, actions: true };
  }
  return { subtitle: false, groupId: false, replaceById: false, remove: false, reply: false, actions: false };
}
