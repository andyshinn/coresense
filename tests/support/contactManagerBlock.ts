import type { NewBlockRule } from '../../src/shared/api/contract';

/** The block rules the Contact Manager's "Block selected" posts for one
 *  selected contact (BulkActions in ContactManagerRail.tsx). Shared so the two
 *  tests that depend on it stay in step:
 *  - tests/component/contact-manager-block-selected.test.tsx checks it against
 *    the real button, and fails as soon as the button sends something else;
 *  - tests/integration/mock-radio/blocks.test.ts posts it to a live session to
 *    see what a Contact Manager block actually hides.
 *  When the button changes, update this to what it now sends. Spelled out here
 *  rather than imported from the app, so the component test has something to
 *  check the button against.
 *
 *  A key rule (DMs, the discovered pool) and an exact-name rule (channel posts,
 *  which name their sender only as `name:<n>`), linked by one groupId so the
 *  Blocked senders settings list and unblock them as one. */
export function contactManagerBlockRules(contact: { publicKeyHex: string; name: string }): NewBlockRule[] {
  const groupId = `contact:${contact.publicKeyHex}`;
  return [
    { type: 'pubkey', pattern: contact.publicKeyHex, tsFrom: 0, enabled: true, groupId },
    { type: 'name', pattern: contact.name, tsFrom: 0, enabled: true, groupId },
  ];
}
