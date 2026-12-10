import { channelNameFromKey, isChannelKey } from '../../shared/conversationKey';
import type { MacroContext, MacroRenderMode } from '../../shared/macros/types';
import { contactForPosterName, parseSender } from '../../shared/sender';
import type { Contact } from '../../shared/types';
import { stateHolder } from '../state/holder';
import { messagesStore } from '../storage/messages';
import { buildReplyContext, buildSendContext } from './contextBuilder';

/** Which conversation (and, for a reply, which message) a render is for. */
export interface MacroRenderTarget {
  mode?: MacroRenderMode;
  messageId?: string;
  contactKey?: string;
  channelKey?: string;
}

/** The contact a message's sender is. A DM sender carries its public key. A
 *  channel post carries only the poster's self-declared name (`name:<n>`),
 *  resolved exactly as the channel People roster resolves it
 *  (contactForPosterName), so a reply macro names the poster the roster
 *  shows. */
export function resolveSenderContact(fromPublicKeyHex: string | null | undefined, contacts: Contact[]): Contact | null {
  const sender = parseSender(fromPublicKeyHex);
  if (sender.kind === 'pubkey') return contacts.find((ct) => ct.publicKeyHex === sender.pk) ?? null;
  if (sender.kind !== 'name') return null;
  return contactForPosterName(sender.name, contacts) ?? null;
}

/** The macro context for a render request, read from live state. Null when a
 *  reply names a message that no longer exists. contextBuilder stays pure;
 *  this is the half that looks things up. */
export function buildMacroContextForRequest(target: MacroRenderTarget): MacroContext | null {
  const holder = stateHolder();
  const self = {
    owner: holder.getOwner(),
    deviceInfo: holder.getDeviceInfo(),
    deviceIdentity: holder.getDeviceIdentity(),
  };
  const channelNameOf = (key: string) => holder.getChannels().find((ch) => ch.key === key)?.name ?? channelNameFromKey(key);

  if (target.mode === 'reply') {
    const message = target.messageId ? messagesStore.findById(target.messageId) : null;
    if (!message) return null;
    const contacts = holder.getContacts();
    const senderContact = resolveSenderContact(message.fromPublicKeyHex, contacts);
    const repeaters = contacts.filter((ct) => ct.kind === 'repeater');
    // The quick bar sends only the message id, so the channel comes from the
    // replied-to message's own conversation when the caller named none.
    const channelKey = target.channelKey ?? (isChannelKey(message.key) ? message.key : null);
    const channelName = channelKey ? channelNameOf(channelKey) : null;
    return buildReplyContext({ self, message, senderContact, channelName, repeaters });
  }
  const channelName = target.channelKey ? channelNameOf(target.channelKey) : null;
  const peerContact = target.contactKey ? (holder.getContacts().find((ct) => ct.key === target.contactKey) ?? null) : null;
  return buildSendContext({ self, peerContact, channelName });
}
