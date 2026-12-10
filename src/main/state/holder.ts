import { type BlockMatchHints, isMessageBlocked } from '../../shared/blocking/match';
import {
  type AppSettings,
  type AutoAddConfig,
  type BlockRule,
  type Channel,
  type ChannelActivity,
  type ChannelStats,
  type Contact,
  DEFAULT_DEVICE_CAPABILITIES,
  DEFAULT_RADIO_LIMITS,
  type DeviceCapabilities,
  type DeviceIdentity,
  type DeviceInfo,
  type GpsConfig,
  type MapSettings,
  type MapTileStatus,
  type Message,
  type MessageMeta,
  type MessagePath,
  type Owner,
  type RadioLimits,
  type RadioSettings,
  type TelemetryPolicy,
  type UiState,
} from '../../shared/types';
import { blockingStore } from '../blocking/store';
import { emit } from '../events/bus';
import { coalesce } from '../events/coalesce';
import { hasApiKey } from '../map/api-key';
import { discoveredStore } from '../storage/discoveredContacts';
import { messagesStore } from '../storage/messages';
import { rebuildConversationsIndex, type SearchBlockContext } from '../storage/search';
import { flushSettings, settingsStore } from '../storage/settings';

/** How long to collect state changes before persisting them. Sized like the
 *  contact broadcast interval: a run happens once per interval for as long as
 *  changes keep arriving, so over a ~15s contact sync this is the difference
 *  between ~128 and ~16 full contacts.json rewrites + FTS rebuilds. The window
 *  is bounded loss on a hard kill only — a clean quit flushes (see
 *  flushHolderPersistence in the before-quit path). */
const HOLDER_PERSIST_INTERVAL_MS = 1000;

/** Replace the entry sharing `item.key`, or append it when there is none. */
function upsertByKey<T extends { key: string }>(items: T[], item: T): T[] {
  const idx = items.findIndex((x) => x.key === item.key);
  return idx === -1 ? [...items, item] : items.map((x, i) => (i === idx ? item : x));
}

// Persistent state holder. Settings/channels/contacts/ui live in JSON files;
// messages live in node:sqlite. The holder caches in memory and writes through
// on mutation so the renderer doesn't pay an I/O round-trip per push.
class StateHolder {
  private channels: Channel[] = [];
  private contacts: Contact[] = [];
  private owner: Owner | null = null;
  /** The radio link the owner was reported on. The owner outlives its link
   *  (it is kept until the next radio reports its own), so after a switch it
   *  can belong to a radio other than the connected one. */
  private ownerDeviceId: string | undefined;
  private appSettings: AppSettings;
  private radioSettings: RadioSettings;
  private mapSettings: MapSettings;
  private mapTileStatus: MapTileStatus;
  private uiState: UiState;
  private drafts: Record<string, string>;
  private deviceIdentity: DeviceIdentity;
  private autoAddConfig: AutoAddConfig;
  private telemetryPolicy: TelemetryPolicy;
  private gpsConfig: GpsConfig;
  private deviceInfo: DeviceInfo;
  // Capabilities are derived from the live connection (firmware ver_code) so
  // we don't persist them — the renderer resets to DEFAULT when the device
  // disconnects.
  private deviceCapabilities: DeviceCapabilities = { ...DEFAULT_DEVICE_CAPABILITIES };
  // The connected radio's TX power range (device/radioLimits.ts). Live-only,
  // like capabilities: a different radio may connect next.
  private radioLimits: RadioLimits = { ...DEFAULT_RADIO_LIMITS };

  constructor() {
    // Drop the deprecated first-run "ch:public" seed if an earlier version
    // persisted it. The radio enumerates its own Public channel under the key
    // `ch:Public` (derived from the channel name); keeping the lowercase seed
    // alongside it produced a duplicate "Public" row. Channels now come
    // exclusively from the radio — see handleChannelInfo.
    const loadedChannels = settingsStore.loadChannels();
    this.channels = loadedChannels.filter((c) => c.key !== 'ch:public');
    this.contacts = settingsStore.loadContacts();
    this.appSettings = settingsStore.loadAppSettings();
    this.radioSettings = settingsStore.loadRadioSettings();
    // hasProtomapsApiKey is server-owned — recompute from the encrypted blob's
    // presence so flipping the file on/off out of band stays consistent.
    this.mapSettings = {
      ...settingsStore.loadMapSettings(),
      hasProtomapsApiKey: hasApiKey(),
    };
    // Runtime-only status (never persisted). keyConfigured mirrors the blob.
    this.mapTileStatus = { keyConfigured: hasApiKey(), keyRejected: false };
    // Order matters: loadDrafts() lifts the legacy `drafts` key out of
    // ui-state.json, and loadUiState() then strips and rewrites that file.
    this.drafts = settingsStore.loadDrafts();
    // The live-key set prunes read markers for conversations that no longer
    // exist. It is built from the PERSISTED lists, loaded just above: no
    // transport is connected yet, so there is no contact sync in flight to race
    // — and no WS client is attached, so nothing can PUT the unpruned map back.
    this.uiState = settingsStore.loadUiState(
      new Set([...this.channels.map((c) => c.key), ...this.contacts.map((c) => c.key)]),
    );
    this.deviceIdentity = settingsStore.loadDeviceIdentity();
    this.autoAddConfig = settingsStore.loadAutoAddConfig();
    this.telemetryPolicy = settingsStore.loadTelemetryPolicy();
    this.gpsConfig = settingsStore.loadGpsConfig();
    this.deviceInfo = settingsStore.loadDeviceInfo();

    // Persist the seed removal once so it doesn't re-run every launch, then
    // (re)seed the FTS index since the DB was just (re)opened.
    if (this.channels.length !== loadedChannels.length) {
      settingsStore.saveChannels(this.channels);
    }
    this.refreshConversationsIndex();
  }

  private refreshConversationsIndex(): void {
    rebuildConversationsIndex({ channels: this.channels, contacts: this.contacts });
  }

  // Persisting contacts/channels rewrites the whole JSON file, and refreshing
  // the search index DELETEs conversations_fts and re-inserts every row. The
  // lib emits a full contacts list once per contact during a sync, so doing
  // both per call is quadratic; coalesce and let the last write win.
  private contactsDirty = false;
  private channelsDirty = false;
  private indexDirty = false;
  private readonly persist = coalesce(() => this.persistNow(), HOLDER_PERSIST_INTERVAL_MS);

  private persistNow(): void {
    if (this.contactsDirty) {
      this.contactsDirty = false;
      settingsStore.saveContacts(this.contacts);
    }
    if (this.channelsDirty) {
      this.channelsDirty = false;
      settingsStore.saveChannels(this.channels);
    }
    if (this.indexDirty) {
      this.indexDirty = false;
      this.refreshConversationsIndex();
    }
  }

  /** Settle pending coalesced persistence, including the fire-and-forget JSON
   *  writes it queues. */
  async flushPersistence(): Promise<void> {
    await this.persist.flush();
    await flushSettings();
  }

  getChannels(): Channel[] {
    return this.channels;
  }
  setChannels(next: Channel[]): void {
    this.channels = next;
    this.channelsDirty = true;
    this.indexDirty = true;
    this.persist.schedule();
  }
  upsertChannel(channel: Channel): void {
    this.setChannels(upsertByKey(this.channels, channel));
  }
  removeChannel(key: string): void {
    this.setChannels(this.channels.filter((c) => c.key !== key));
  }

  getContacts(): Contact[] {
    return this.contacts;
  }
  setContacts(next: Contact[]): void {
    this.contacts = next;
    this.contactsDirty = true;
    this.indexDirty = true;
    this.persist.schedule();
  }
  upsertContact(contact: Contact): void {
    this.setContacts(upsertByKey(this.contacts, contact));
  }
  removeContact(key: string): void {
    this.setContacts(this.contacts.filter((c) => c.key !== key));
  }

  getOwner(): Owner | null {
    return this.owner;
  }
  getOwnerDeviceId(): string | undefined {
    return this.ownerDeviceId;
  }
  setOwner(next: Owner | null, deviceId?: string): void {
    this.owner = next;
    this.ownerDeviceId = next ? deviceId : undefined;
  }

  getAppSettings(): AppSettings {
    return this.appSettings;
  }
  setAppSettings(next: AppSettings): void {
    this.appSettings = next;
    settingsStore.saveAppSettings(next);
  }

  getRadioSettings(): RadioSettings {
    return this.radioSettings;
  }
  setRadioSettings(next: RadioSettings): void {
    this.radioSettings = next;
    settingsStore.saveRadioSettings(next);
  }

  getMapSettings(): MapSettings {
    return this.mapSettings;
  }
  setMapSettings(next: MapSettings): void {
    this.mapSettings = next;
    settingsStore.saveMapSettings(next);
  }

  getMapTileStatus(): MapTileStatus {
    return this.mapTileStatus;
  }

  setMapTileStatus(next: MapTileStatus): void {
    this.mapTileStatus = next; // in-memory only — not saved to disk
  }

  getUiState(): UiState {
    return this.uiState;
  }
  setUiState(next: UiState): void {
    this.uiState = next;
    settingsStore.saveUiState(next);
  }

  getDrafts(): Record<string, string> {
    return this.drafts;
  }
  setDrafts(next: Record<string, string>): void {
    this.drafts = next;
    settingsStore.saveDrafts(next);
  }

  getDeviceIdentity(): DeviceIdentity {
    return this.deviceIdentity;
  }
  setDeviceIdentity(next: DeviceIdentity): void {
    this.deviceIdentity = next;
    settingsStore.saveDeviceIdentity(next);
  }

  getAutoAddConfig(): AutoAddConfig {
    return this.autoAddConfig;
  }
  setAutoAddConfig(next: AutoAddConfig): void {
    this.autoAddConfig = next;
    settingsStore.saveAutoAddConfig(next);
  }

  getTelemetryPolicy(): TelemetryPolicy {
    return this.telemetryPolicy;
  }
  setTelemetryPolicy(next: TelemetryPolicy): void {
    this.telemetryPolicy = next;
    settingsStore.saveTelemetryPolicy(next);
  }

  getGpsConfig(): GpsConfig {
    return this.gpsConfig;
  }
  setGpsConfig(next: GpsConfig): void {
    this.gpsConfig = next;
    settingsStore.saveGpsConfig(next);
  }

  getDeviceInfo(): DeviceInfo {
    return this.deviceInfo;
  }
  setDeviceInfo(next: DeviceInfo): void {
    this.deviceInfo = next;
    settingsStore.saveDeviceInfo(next);
  }

  getRadioLimits(): RadioLimits {
    return this.radioLimits;
  }
  setRadioLimits(next: RadioLimits): void {
    this.radioLimits = next;
  }

  getDeviceCapabilities(): DeviceCapabilities {
    return this.deviceCapabilities;
  }
  setDeviceCapabilities(next: DeviceCapabilities): void {
    this.deviceCapabilities = next;
  }

  getRecentMessages(limit = 500): Message[] {
    return this.annotateBlocked(messagesStore.recent(limit));
  }
  getMessagesForKey(key: string, opts?: { limit?: number; before?: number; around?: string }): Message[] {
    return this.annotateBlocked(messagesStore.byKey(key, opts));
  }
  getChannelStats(key: string): ChannelStats {
    return messagesStore.statsByKey(key);
  }
  getChannelActivity(key: string): ChannelActivity {
    return messagesStore.activityByKey(key);
  }
  private annotateBlocked(rows: Message[]): Message[] {
    const rules = blockingStore().list();
    if (rules.length === 0) return rows;
    const regexCache = blockingStore().regexCacheRef();
    return rows.map((m) => {
      const { blocked, ruleId } = isMessageBlocked(m, this.buildBlockHints(m), rules, regexCache);
      if (!blocked) return m;
      const meta: MessageMeta = { ...(m.meta ?? {}), blocked: true, blockedByRuleId: ruleId };
      return { ...m, meta };
    });
  }
  /** Build the BlockMatchHints for a single message based on current
   *  contacts + origin hop. Used by annotateBlocked (read path),
   *  recordLibMessage (write path) and the addBlockRules backfill. */
  private buildBlockHints(msg: Message): BlockMatchHints {
    const originHop = msg.meta?.paths?.[0]?.hops.find((h) => h.kind === 'origin');
    return {
      contactNameByPk: (pk) => this.contacts.find((c) => c.publicKeyHex === pk)?.name,
      originHopPk: originHop?.pk?.toLowerCase(),
    };
  }
  insertMessage(message: Message): void {
    messagesStore.insert(message);
  }
  /** Persist a message the library already merged (idempotent by id). Bumps a
   *  block-rule match counter on genuinely-new ids, but does NOT merge
   *  paths/timesHeard itself (the lib owns that). Returns false, storing
   *  nothing, when the user deleted this message. */
  recordLibMessage(libMessage: Message, receivedAt: number = Date.now()): boolean {
    // The user deleted this message — do not let a re-heard packet re-create
    // it. The library suppresses ids we seeded at start or removed since
    // (meshcore-ts 0.12.0), so this mostly catches a pre-0.12 channel
    // tombstone, which only the old id can match. Runs before the block-rule
    // bump below so a resurrect attempt doesn't also inflate a rule's
    // matchCount.
    if (messagesStore.isDeletedMessage(libMessage)) return false;
    const existing = messagesStore.findById(libMessage.id);
    const isNew = !existing;
    // The lib's `ts` is the packet's timestamp — the sender's clock, which is
    // often wildly off and so cannot order the timeline. Keep it as `sentTs`
    // and stamp `ts` with when we received it. A re-heard flood copy (same
    // deterministic id) keeps the FIRST reception's time, so a merge never
    // moves the row. Note "received" means received by this app: messages the
    // radio queued while disconnected get the time they were drained.
    //
    // A re-heard copy of an EXISTING row keeps that row's sentTs as-is. For a
    // legacy row (stored before sentTs) that means leaving it unset: its `ts`
    // is already the packet time, and writing that into sentTs too would claim
    // "sender clock == received" and hide the skew. The lib's Message has no
    // sentTs of its own, so overriding it here clobbers nothing.
    const message: Message = {
      ...libMessage,
      ts: existing?.ts ?? receivedAt,
      sentTs: existing ? existing.sentTs : libMessage.ts,
    };
    if (isNew) {
      const rules = blockingStore().list();
      if (rules.length > 0) {
        const { blocked, ruleId } = isMessageBlocked(
          message,
          this.buildBlockHints(message),
          rules,
          blockingStore().regexCacheRef(),
        );
        if (blocked && ruleId) blockingStore().bumpMatchCount(ruleId);
      }
    }
    messagesStore.insert(message);
    return true;
  }
  setMessageState(id: string, state: Message['state']): void {
    messagesStore.markState(id, state);
  }
  /** Hard-delete messages from one conversation and tombstone them. Scoping by
   *  `key` is the DAO's job — ids that belong to another conversation are left
   *  alone. Returns the ids actually removed, so the route can 404 on an
   *  unknown (or foreign) id and emit exactly what it deleted. */
  removeMessages(key: string, ids: string[]): string[] {
    return messagesStore.remove(key, ids);
  }
  /** Rebuild the search index on the next persist tick. For changes outside
   *  the channel/contact lists that it reads: the discovered pool names
   *  removed contacts that still have DMs (see rebuildConversationsIndex). */
  invalidateConversationsIndex(): void {
    this.indexDirty = true;
    this.persist.schedule();
  }
  /** The keys a conversation's messages are stored under, ignoring case. */
  conversationKeysIgnoringCase(key: string): string[] {
    return messagesStore.keysMatchingIgnoringCase(key);
  }
  /** Hard-delete and tombstone a whole conversation's history (deleting a
   *  contact or channel from the app). Returns the ids removed. */
  clearConversation(key: string): string[] {
    const removed = messagesStore.removeConversation(key);
    // The search index lists removed contacts that still have DM history (see
    // rebuildConversationsIndex); this one no longer does.
    if (removed.length > 0) this.invalidateConversationsIndex();
    return removed;
  }
  /** Append a newly-heard relay path to an outgoing channel message. Dedupes
   *  by MessagePath.id, bumps timesHeard, and (when the message is still in
   *  the 'sent' state) advances it to 'heard'. Returns the message's
   *  post-update state, or null if the id is unknown. */
  appendMessagePath(id: string, path: MessagePath): Message['state'] | null {
    const existing = messagesStore.findById(id);
    if (!existing) return null;
    const existingPaths = existing.meta?.paths ?? [];
    if (existingPaths.some((p) => p.id === path.id)) {
      return existing.state;
    }
    const nextState: Message['state'] = existing.state === 'sent' ? 'heard' : existing.state;
    const merged: Message = {
      ...existing,
      state: nextState,
      meta: {
        ...existing.meta,
        paths: [...existingPaths, path],
        timesHeard: (existing.meta?.timesHeard ?? 0) + 1,
      },
    };
    messagesStore.insert(merged);
    return nextState;
  }

  // ----- Block rules -----

  getBlockRules(): BlockRule[] {
    return blockingStore().list();
  }
  /** Snapshot of the inputs needed to evaluate block rules against messages
   *  right now (current contacts + active rules + compiled regex cache). Handed
   *  to searchMessages so the search module stays a pure query layer instead of
   *  reaching into the state/blocking singletons itself. */
  getSearchBlockContext(): SearchBlockContext {
    return {
      contacts: this.contacts,
      blockRules: blockingStore().list(),
      regexCache: blockingStore().regexCacheRef(),
    };
  }
  addBlockRules(partials: Array<Omit<BlockRule, 'id' | 'createdAt' | 'matchCount'>>): BlockRule[] {
    const before = this.blockRuleSnapshot();
    const inserted = blockingStore().addMany(partials);
    // Backfill: scan messages from min(tsFrom) across inserted rules; bump
    // counters for any that match. One pass — we don't double-count if multiple
    // new rules match the same message because isMessageBlocked short-circuits
    // on the first hit (createdAt asc).
    if (inserted.length > 0) {
      const minTsFrom = Math.min(...inserted.map((r) => r.tsFrom));
      const recent = messagesStore.sinceTs(minTsFrom);
      const rules = blockingStore().list();
      const cache = blockingStore().regexCacheRef();
      const insertedIds = new Set(inserted.map((r) => r.id));
      for (const m of recent) {
        const { blocked, ruleId } = isMessageBlocked(m, this.buildBlockHints(m), rules, cache);
        // Only credit the new rules — pre-existing rules already counted these
        // messages when they arrived.
        if (blocked && ruleId && insertedIds.has(ruleId)) {
          blockingStore().bumpMatchCount(ruleId);
        }
      }
      this.broadcastBlockRuleChange(before);
    }
    return inserted;
  }
  updateBlockRule(id: string, patch: Partial<Omit<BlockRule, 'id' | 'createdAt'>>): BlockRule | null {
    const before = this.blockRuleSnapshot();
    const updated = blockingStore().update(id, patch);
    if (updated) this.broadcastBlockRuleChange(before);
    return updated;
  }
  removeBlockRule(id: string): boolean {
    const before = this.blockRuleSnapshot();
    const ok = blockingStore().remove(id);
    if (ok) this.broadcastBlockRuleChange(before);
    return ok;
  }
  /** Enable / disable every rule of one blocked sender (BlockRule.groupId) as
   *  one change: one write, one broadcast, never half applied. */
  updateBlockRuleGroup(groupId: string, patch: Partial<Pick<BlockRule, 'enabled'>>): BlockRule[] {
    const before = this.blockRuleSnapshot();
    const updated = blockingStore().updateGroup(groupId, patch);
    if (updated.length > 0) this.broadcastBlockRuleChange(before);
    return updated;
  }
  /** Unblock a sender: remove every rule in its group as one change. */
  removeBlockRuleGroup(groupId: string): boolean {
    const before = this.blockRuleSnapshot();
    const ok = blockingStore().removeGroup(groupId) > 0;
    if (ok) this.broadcastBlockRuleChange(before);
    return ok;
  }
  /** The rules as they stand now, with a COPY of the regex cache — the store
   *  rebuilds its cache in place on every change. */
  private blockRuleSnapshot(): BlockRuleSnapshot {
    return { rules: blockingStore().list(), regexCache: new Map(blockingStore().regexCacheRef()) };
  }
  /** Everything the renderer holds that a rule change can invalidate, re-sent.
   *
   *  - `blockRules` itself.
   *  - The discovered pool: its `blocked` flags are computed when it is listed,
   *    and nothing else re-lists it on a rule change. Emitted directly rather
   *    than through contactSync's coalescer, which imports this module.
   *  - Every conversation whose current window (the one a `messages` broadcast
   *    carries, and the one the renderer's applyBlockRules trims back to)
   *    reads differently under the new rules. `meta.blocked` is stamped per
   *    read, so without this a message stays shown / hidden until something
   *    new arrives in that conversation. Compared per row against the previous
   *    rules so unaffected conversations are not re-sent. Sent as
   *    `messagesRefreshed`, not `messages`: nothing arrived, so the
   *    notification router must not treat the window's last row as new (the
   *    dock badge follows `blockRules` instead). */
  private broadcastBlockRuleChange(before: BlockRuleSnapshot): void {
    const rules = blockingStore().list();
    const regexCache = blockingStore().regexCacheRef();
    emit.blockRules(rules);
    emit.discovered(discoveredStore.list(rules));
    for (const key of messagesStore.keys()) {
      const rows = messagesStore.byKey(key);
      const changed = rows.some((m) => {
        const hints = this.buildBlockHints(m);
        return (
          isMessageBlocked(m, hints, before.rules, before.regexCache).ruleId !==
          isMessageBlocked(m, hints, rules, regexCache).ruleId
        );
      });
      if (changed) emit.messagesRefreshed(key, this.annotateBlocked(rows));
    }
  }
}

interface BlockRuleSnapshot {
  rules: BlockRule[];
  regexCache: Map<string, RegExp>;
}

export type { StateHolder };

// Constructed lazily so we don't touch electron.app.getPath() until ready.
let _instance: StateHolder | null = null;
export function stateHolder(): StateHolder {
  if (!_instance) _instance = new StateHolder();
  return _instance;
}

/** Settle any pending coalesced persistence (contacts/channels JSON + the
 *  conversations search index). Awaited on quit and by tests; a no-op when the
 *  holder was never constructed. */
export async function flushHolderPersistence(): Promise<void> {
  await _instance?.flushPersistence();
}
