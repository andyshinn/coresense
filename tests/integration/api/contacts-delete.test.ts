import { describe, expect, it, vi } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { messagesStore } from '../../../src/main/storage/messages';
import type { Contact, Message } from '../../../src/shared/types';
import { installSessionStub, testRoutes } from '../../support/api';
import { captureBus } from '../../support/bus';

const contact: Contact = {
  key: 'c:deadbeef',
  publicKeyHex: 'deadbeef',
  name: '🌀 Blue Tracker',
  kind: 'chat',
};

/** Inject a SessionAdapter double exposing only removeContactFromRadio and
 *  forgetDeletedMessages. */
function spySession(impl: (pk: string) => Promise<void>, forgetDeletedMessages = vi.fn()) {
  const removeContactFromRadio = vi.fn(impl);
  installSessionStub({ removeContactFromRadio, forgetDeletedMessages });
  return removeContactFromRadio;
}

const dm = (id: string, key = contact.key): Message => ({
  id,
  key,
  ts: 1_700_000_000_000,
  body: `body ${id}`,
  state: 'received',
});

describe('DELETE /api/contacts/:key', () => {
  it('removes the contact from the radio (CMD_REMOVE_CONTACT), not just local state', async () => {
    stateHolder().setContacts([contact]);
    const remove = spySession(() => Promise.resolve());

    const res = await testRoutes().request('/api/contacts/c%3Adeadbeef', { method: 'DELETE' });

    expect(res.status).toBe(200);
    // The radio must be told to drop the contact, with the c: prefix stripped.
    expect(remove).toHaveBeenCalledWith('deadbeef');
    expect(stateHolder().getContacts()).toHaveLength(0);
  });

  it('does NOT remove locally when the radio op fails (strict)', async () => {
    stateHolder().setContacts([contact]);
    spySession(() => Promise.reject(new Error('radio disconnected')));

    const res = await testRoutes().request('/api/contacts/c%3Adeadbeef', { method: 'DELETE' });

    expect(res.status).toBe(503);
    // Contact stays put so app and radio don't desync.
    expect(stateHolder().getContacts()).toHaveLength(1);
  });

  // "Remove (clears history)".
  it('clears and tombstones the conversation, tells the library and clients, and leaves other DMs', async () => {
    stateHolder().setContacts([contact]);
    messagesStore.insert(dm('d1'));
    messagesStore.insert(dm('d2'));
    messagesStore.insert(dm('other', 'c:cafebabe'));
    const forget = vi.fn();
    spySession(() => Promise.resolve(), forget);
    const deleted = captureBus('messagesDeleted');

    const res = await testRoutes().request('/api/contacts/c%3Adeadbeef', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(messagesStore.byKey(contact.key)).toEqual([]);
    expect([messagesStore.isDeleted('d1'), messagesStore.isDeleted('d2')]).toEqual([true, true]);
    expect(messagesStore.findById('other')).not.toBeNull();
    expect(forget.mock.calls.map(([ids]) => [...ids].sort())).toEqual([['d1', 'd2']]);
    expect(deleted.values.map((v) => ({ ...v, ids: [...v.ids].sort() }))).toEqual([{ key: contact.key, ids: ['d1', 'd2'] }]);
  });

  it('takes a bare or upper-case pubkey to the canonical c:<pubkey> key', async () => {
    stateHolder().setContacts([contact]);
    messagesStore.insert(dm('d1'));
    const remove = spySession(() => Promise.resolve());
    const deleted = captureBus('messagesDeleted');

    const res = await testRoutes().request('/api/contacts/DEADBEEF', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(remove).toHaveBeenCalledWith('deadbeef');
    expect(stateHolder().getContacts()).toEqual([]);
    expect(messagesStore.findById('d1')).toBeNull();
    expect(deleted.values).toEqual([{ key: 'c:deadbeef', ids: ['d1'] }]);
  });

  it('clears a contact stored under a mixed-case key, and its DMs', async () => {
    const mixed: Contact = { ...contact, key: 'c:DeadBeef', publicKeyHex: 'DeadBeef' };
    stateHolder().setContacts([mixed]);
    messagesStore.insert(dm('upper', 'c:DeadBeef'));
    messagesStore.insert(dm('lower', 'c:deadbeef'));
    const remove = spySession(() => Promise.resolve());
    const deleted = captureBus('messagesDeleted');

    const res = await testRoutes().request('/api/contacts/c%3ADeadBeef', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(remove).toHaveBeenCalledWith('deadbeef');
    expect(stateHolder().getContacts()).toEqual([]);
    expect([messagesStore.findById('upper'), messagesStore.findById('lower')]).toEqual([null, null]);
    expect(deleted.values).toEqual([
      { key: 'c:DeadBeef', ids: ['upper'] },
      { key: 'c:deadbeef', ids: ['lower'] },
    ]);
  });

  // The library's contact update can land during the radio call and drop the
  // mixed-case alias from the holder before the route looks.
  it('clears mixed-case DMs even when the radio update already dropped the contact', async () => {
    stateHolder().setContacts([{ ...contact, key: 'c:DeadBeef', publicKeyHex: 'DeadBeef' }]);
    messagesStore.insert(dm('upper', 'c:DeadBeef'));
    spySession(async () => {
      stateHolder().setContacts([]);
    });

    const res = await testRoutes().request('/api/contacts/c%3Adeadbeef', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(messagesStore.findById('upper')).toBeNull();
  });

  // Aliases are matched on the conversation key, not on publicKeyHex, which a
  // PUT can set to another node's.
  it('leaves a contact whose metadata names the same pubkey under another key alone', async () => {
    const bob: Contact = { key: 'c:b0b0', publicKeyHex: 'deadbeef', name: 'Bob', kind: 'chat' };
    stateHolder().setContacts([contact, bob]);
    messagesStore.insert(dm('alice'));
    messagesStore.insert(dm('bob', bob.key));
    spySession(() => Promise.resolve());

    const res = await testRoutes().request('/api/contacts/c%3Adeadbeef', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(stateHolder().getContacts()).toEqual([bob]);
    expect(messagesStore.findById('alice')).toBeNull();
    expect(messagesStore.findById('bob')).not.toBeNull();
    expect(messagesStore.isDeleted('bob')).toBe(false);
  });

  it('keeps the history when the radio op fails', async () => {
    stateHolder().setContacts([contact]);
    messagesStore.insert(dm('d1'));
    spySession(() => Promise.reject(new Error('radio disconnected')));

    await testRoutes().request('/api/contacts/c%3Adeadbeef', { method: 'DELETE' });

    expect(messagesStore.findById('d1')).not.toBeNull();
    expect(messagesStore.isDeleted('d1')).toBe(false);
  });

  it('emits no messagesDeleted when there was no history', async () => {
    stateHolder().setContacts([contact]);
    spySession(() => Promise.resolve());
    const deleted = captureBus('messagesDeleted');

    await testRoutes().request('/api/contacts/c%3Adeadbeef', { method: 'DELETE' });

    expect(deleted.values).toEqual([]);
  });
});
