import type { NewBlockRule } from '../../shared/api/contract';
import type { BlockRule } from '../../shared/types';

/** The name a node actually advertised, or undefined. A nameless node is
 *  listed under the first 12 hex digits of its key — by the discovered pool
 *  (discoveredContacts rowToDiscovered) and by meshcore-ts's Contact alike.
 *  That label is not a name anyone posts under, so it must not become an
 *  exact-name block rule. */
export function advertisedName(node: { publicKeyHex: string; name: string } | undefined): string | undefined {
  if (!node?.name || node.name === node.publicKeyHex.slice(0, 12)) return undefined;
  return node.name;
}

/** The rules that block one contact outright, as the Contact Manager's "Block
 *  selected" writes them: its public key (DMs, the discovered pool) and its
 *  exact name, because a channel post names its sender only as `name:<n>` and
 *  a key rule can never match one. Both share a groupId so Settings → Blocked
 *  senders shows them as one entry and unblocks them together. A contact with
 *  no name gets the key rule alone. */
export function contactBlockRules(contact: { publicKeyHex: string; name?: string }): NewBlockRule[] {
  const groupId = `contact:${contact.publicKeyHex}`;
  const base = { tsFrom: 0, enabled: true, groupId } as const;
  const rules: NewBlockRule[] = [{ type: 'pubkey', pattern: contact.publicKeyHex, ...base }];
  if (contact.name) rules.push({ type: 'name', pattern: contact.name, ...base });
  return rules;
}

/** Rules bucketed by groupId, in first-seen order; a rule without one is a
 *  group of its own. */
export function groupBlockRules(rules: BlockRule[]): BlockRule[][] {
  const groups: BlockRule[][] = [];
  const byId = new Map<string, BlockRule[]>();
  for (const r of rules) {
    if (r.groupId == null) {
      groups.push([r]);
      continue;
    }
    const group = byId.get(r.groupId);
    if (group) {
      group.push(r);
    } else {
      const fresh = [r];
      byId.set(r.groupId, fresh);
      groups.push(fresh);
    }
  }
  return groups;
}
