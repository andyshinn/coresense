import { beforeEach, describe, expect, it } from 'vitest';
import { blockingStore } from '../../../src/main/blocking/store';
import { stateHolder } from '../../../src/main/state/holder';
import { messagesStore } from '../../../src/main/storage/messages';
import { channelKey, contactKey } from '../../../src/shared/conversationKey';
import type { BlockRule, Message } from '../../../src/shared/types';
import { captureBus } from '../../support/bus';

// What a block-rule change re-sends to the renderer (holder.addBlockRules /
// updateBlockRule / removeBlockRule). `meta.blocked` is stamped per read, so a
// change must re-push every conversation whose current window now reads
// differently — and only those: a rule change must not flood the renderer with
// every conversation it holds. tests/integration/mock-radio/blocks.test.ts
// covers the same over a live session; this pins the scoping. The re-push goes
// out as `messagesRefreshed` (a plain `messages` push on the wire), never as
// `messages`, which the notification router reads as an arrival.

const MALLORY = 'ab'.repeat(32);
const ALICE = 'cd'.repeat(32);
const PUBLIC = channelKey('Public');
const OTHER = channelKey('Other');

const T0 = 1_700_000_000_000;
let seq = 0;
function msg(key: string, from: string, body: string): Message {
  seq += 1;
  return { id: `m${seq}`, key, fromPublicKeyHex: from, body, ts: T0 + seq * 1000, state: 'received' };
}

/** [key, [body, blocked][]] for every `messages` broadcast, in order. */
function pushes(calls: Array<[string, Message[]]>) {
  return calls.map(([key, rows]) => [key, rows.map((m) => [m.body, m.meta?.blocked === true])]);
}

const rule = (over: Partial<BlockRule> & Pick<BlockRule, 'type' | 'pattern'>) => ({
  tsFrom: 0,
  enabled: true,
  ...over,
});

beforeEach(() => {
  seq = 0;
  blockingStore().load();
  blockingStore().flushNow();
  const holder = stateHolder();
  holder.setContacts([
    { key: contactKey(MALLORY), publicKeyHex: MALLORY, name: 'Mallory', kind: 'chat' },
    { key: contactKey(ALICE), publicKeyHex: ALICE, name: 'Alice', kind: 'chat' },
  ]);
  messagesStore.insert(msg(contactKey(MALLORY), MALLORY, 'dm from mallory'));
  messagesStore.insert(msg(contactKey(ALICE), ALICE, 'dm from alice'));
  messagesStore.insert(msg(PUBLIC, 'name:Mallory', 'post from mallory'));
  messagesStore.insert(msg(OTHER, 'name:Alice', 'post from alice'));
});

describe('a block-rule change re-sends what it affects', () => {
  it('a key rule re-sends only that contact’s DMs, with them flagged blocked', () => {
    const messages = captureBus('messagesRefreshed');

    stateHolder().addBlockRules([rule({ type: 'pubkey', pattern: MALLORY })]);

    expect(pushes(messages.calls)).toEqual([[contactKey(MALLORY), [['dm from mallory', true]]]]);
  });

  it('a name rule re-sends the DMs and every channel holding that name’s posts', () => {
    const messages = captureBus('messagesRefreshed');

    stateHolder().addBlockRules([rule({ type: 'name', pattern: 'Mallory' })]);

    expect(new Map(pushes(messages.calls) as Array<[string, unknown]>)).toEqual(
      new Map([
        [contactKey(MALLORY), [['dm from mallory', true]]],
        [PUBLIC, [['post from mallory', true]]],
      ]),
    );
  });

  it('disabling and removing re-send the conversation unflagged', () => {
    const [r] = stateHolder().addBlockRules([rule({ type: 'pubkey', pattern: MALLORY })]);
    const messages = captureBus('messagesRefreshed');

    stateHolder().updateBlockRule(r.id, { enabled: false });
    stateHolder().updateBlockRule(r.id, { enabled: true });
    stateHolder().removeBlockRule(r.id);

    expect(pushes(messages.calls)).toEqual([
      [contactKey(MALLORY), [['dm from mallory', false]]],
      [contactKey(MALLORY), [['dm from mallory', true]]],
      [contactKey(MALLORY), [['dm from mallory', false]]],
    ]);
  });

  it('a change that hides nothing new re-sends no conversation', () => {
    const [r] = stateHolder().addBlockRules([rule({ type: 'pubkey', pattern: MALLORY })]);
    const messages = captureBus('messagesRefreshed');

    // A note edit, and a second rule for a sender already hidden by the first
    // (first-hit attribution stays with the older rule).
    stateHolder().updateBlockRule(r.id, { note: 'spam' });
    stateHolder().addBlockRules([rule({ type: 'name', pattern: 'Mallory' })]);

    // Only her channel post reads differently: the key rule already hid her DM.
    expect(pushes(messages.calls)).toEqual([[PUBLIC, [['post from mallory', true]]]]);
  });

  it('every change re-broadcasts the rules and the discovered pool', () => {
    const rules = captureBus('blockRules');
    const discovered = captureBus('discovered');

    const [r] = stateHolder().addBlockRules([rule({ type: 'pubkey', pattern: MALLORY })]);
    stateHolder().updateBlockRule(r.id, { enabled: false });
    stateHolder().removeBlockRule(r.id);

    expect(rules.values.map((v) => v.length)).toEqual([1, 1, 0]);
    expect(discovered.calls).toHaveLength(3);
  });

  it('never re-sends as `messages`, which the notification router reads as arrivals', () => {
    const arrivals = captureBus('messages');

    const [r] = stateHolder().addBlockRules([rule({ type: 'name', pattern: 'Mallory' })]);
    stateHolder().removeBlockRule(r.id);

    expect(arrivals.calls).toEqual([]);
  });

  it('an unknown rule id changes nothing and re-sends nothing', () => {
    const messages = captureBus('messagesRefreshed');
    const rules = captureBus('blockRules');
    const discovered = captureBus('discovered');

    expect(stateHolder().updateBlockRule('nope', { enabled: false })).toBeNull();
    expect(stateHolder().removeBlockRule('nope')).toBe(false);

    expect([messages.calls, rules.calls, discovered.calls]).toEqual([[], [], []]);
  });
});
