import { randomUUID } from 'node:crypto';
import { compileRuleRegex } from '../../shared/blocking/match';
import type { BlockRule } from '../../shared/types';
import { child } from '../log';
import { settingsStore } from '../storage/settings';

const log = child('blocking');

/** ms between counter flushes to disk. Counters live in memory; this is just
 *  the persistence cadence. */
const COUNTER_FLUSH_DEBOUNCE_MS = 30_000;

class BlockingStore {
  private rules: BlockRule[] = [];
  private regexCache = new Map<string, RegExp>();
  private counterDirty = false;
  private flushTimer: NodeJS.Timeout | null = null;

  load(): void {
    this.rules = settingsStore.loadBlockRules();
    this.sortByCreatedAt();
    this.rebuildRegexCache();
  }

  private sortByCreatedAt(): void {
    this.rules.sort((a, b) => a.createdAt - b.createdAt);
  }

  private rebuildRegexCache(): void {
    this.regexCache.clear();
    for (const r of this.rules) {
      if (r.type !== 'nameRegex') continue;
      const compiled = compileRuleRegex(r.pattern);
      if (compiled) {
        this.regexCache.set(r.id, compiled);
      } else {
        // No cache entry means the matcher treats the rule as disabled.
        log.warn(`block rule ${r.id} has invalid regex source; treating as disabled`);
      }
    }
  }

  /** Snapshot the rule list. Returned array is a shallow copy so callers
   *  can pass it to the matcher without worrying about live mutation. */
  list(): BlockRule[] {
    return this.rules.slice();
  }

  regexCacheRef(): Map<string, RegExp> {
    return this.regexCache;
  }

  /** Append the given rules with fresh ids + createdAt. Persists immediately.
   *  Returns the inserted rules so callers can echo them back over the wire. */
  addMany(partials: Array<Omit<BlockRule, 'id' | 'createdAt' | 'matchCount'>>): BlockRule[] {
    const now = Date.now();
    const inserted: BlockRule[] = partials.map((p) => ({
      ...p,
      id: randomUUID(),
      createdAt: now,
      matchCount: 0,
    }));
    this.rules = [...this.rules, ...inserted];
    this.sortByCreatedAt();
    this.rebuildRegexCache();
    settingsStore.saveBlockRules(this.rules);
    return inserted;
  }

  update(id: string, patch: Partial<Omit<BlockRule, 'id' | 'createdAt'>>): BlockRule | null {
    const idx = this.rules.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const merged: BlockRule = { ...this.rules[idx], ...patch };
    this.rules[idx] = merged;
    this.rebuildRegexCache();
    settingsStore.saveBlockRules(this.rules);
    return merged;
  }

  remove(id: string): boolean {
    const next = this.rules.filter((r) => r.id !== id);
    if (next.length === this.rules.length) return false;
    this.rules = next;
    this.rebuildRegexCache();
    settingsStore.saveBlockRules(this.rules);
    return true;
  }

  /** Patch every rule in a group in one write. Returns the updated rules;
   *  empty (and nothing written) when no rule carries that groupId. */
  updateGroup(groupId: string, patch: Partial<Pick<BlockRule, 'enabled'>>): BlockRule[] {
    if (!this.rules.some((r) => r.groupId === groupId)) return [];
    this.rules = this.rules.map((r) => (r.groupId === groupId ? { ...r, ...patch } : r));
    this.rebuildRegexCache();
    settingsStore.saveBlockRules(this.rules);
    return this.rules.filter((r) => r.groupId === groupId);
  }

  /** Remove every rule in a group in one write. Returns how many went. */
  removeGroup(groupId: string): number {
    const next = this.rules.filter((r) => r.groupId !== groupId);
    const removed = this.rules.length - next.length;
    if (removed === 0) return 0;
    this.rules = next;
    this.rebuildRegexCache();
    settingsStore.saveBlockRules(this.rules);
    return removed;
  }

  /** Increment matchCount for `ruleId`. Debounced flush — counter changes
   *  don't write to disk until the timer fires or `flushNow` is called. */
  bumpMatchCount(ruleId: string): BlockRule | null {
    const idx = this.rules.findIndex((r) => r.id === ruleId);
    if (idx === -1) return null;
    this.rules[idx] = { ...this.rules[idx], matchCount: this.rules[idx].matchCount + 1 };
    this.counterDirty = true;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flushNow(), COUNTER_FLUSH_DEBOUNCE_MS);
    }
    return this.rules[idx];
  }

  /** Persist the current rule list now (used by app-quit). */
  flushNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.counterDirty) return;
    this.counterDirty = false;
    settingsStore.saveBlockRules(this.rules);
  }
}

let instance: BlockingStore | null = null;

export function blockingStore(): BlockingStore {
  if (!instance) {
    instance = new BlockingStore();
    instance.load();
  }
  return instance;
}
