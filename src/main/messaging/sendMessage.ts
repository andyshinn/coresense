import { Protocol } from '@andyshinn/meshcore-ts';
import { isChannelKey, isContactKey } from '../../shared/conversationKey';
import { errorMessage } from '../../shared/errors';
import { checkMessageFits } from '../../shared/messageBudget';
import type { Message, MessageState } from '../../shared/types';
import { emit } from '../events/bus';
import { child } from '../log';
import { protocolSession, type SessionAdapter } from '../protocol';
import { type StateHolder, stateHolder } from '../state/holder';

const log = child('messaging');

export type SendResult =
  | { ok: boolean; id: string; error?: string }
  /** Refused before anything was recorded or written: the text can't fit in
   *  one packet (`too_long`, HTTP 413), or it is a DM holding a control
   *  character a firmware ≥ v1.19 recipient silently drops (`control_char`,
   *  HTTP 422). No row exists, so callers keep the text for the user to edit. */
  | { ok: false; refused: 'too_long' | 'control_char'; error: string };

export interface SenderDeps {
  getSession(): Pick<SessionAdapter, 'sendChannelText' | 'sendDmTextWithRetry' | 'registerChannelSend'>;
  getHolder(): Pick<StateHolder, 'insertMessage' | 'setMessageState' | 'getMessagesForKey' | 'getOwner'>;
  emitMessages(key: string, messages: Message[]): void;
  emitMessageState(id: string, state: MessageState): void;
  now(): number;
  genId(): string;
  /** Optional sink for background DM send failures. */
  logError?(message: string): void;
}

// Optimistically records the outgoing message, hands it to the protocol session
// for TX, and drives the state transitions. Extracted from POST /api/messages so
// the notification inline-reply handler reuses the exact same path.
//
// Every outgoing text passes through here, so this is where oversize text is
// refused (issue #70): the radio truncates a long channel post and drops a long
// DM, while the lib (0.9.x) still reports the write as sent. The refusal comes
// before the optimistic insert, so no row is created: a `failed` row would be a
// message that can never be resent as-is, and the caller still has the text to
// shorten. Budgets and how they were derived: shared/messageBudget.ts.
export function createSender(deps: SenderDeps): (key: string, body: string) => Promise<SendResult> {
  return async (key, body) => {
    const holder = deps.getHolder();
    const fit = checkMessageFits(key, body, holder.getOwner()?.name);
    if (!fit.ok) return { ok: false, refused: 'too_long', error: fit.error };
    // meshcore-ts 0.12.0 resolves such a DM `ok: false` without writing, which
    // would surface as a failed row and a generic "send failed". Refuse it
    // here instead, before a row exists, with the reason.
    const refused = isContactKey(key) ? Protocol.refusedTextError(body, 'message') : undefined;
    if (refused) return { ok: false, refused: 'control_char', error: refused };
    const session = deps.getSession();
    const id = deps.genId();
    holder.insertMessage({ id, key, body, ts: deps.now(), state: 'sending' });
    deps.emitMessages(key, holder.getMessagesForKey(key));

    if (isChannelKey(key)) {
      const result = await session.sendChannelText(key, body);
      const nextState = result.ok ? 'sent' : 'failed';
      holder.setMessageState(id, nextState);
      deps.emitMessageState(id, nextState);
      if (result.ok && result.channelHash != null) {
        // timestampUnix is the timestamp encrypted into the outgoing packet.
        // Without it the lib can only guess which pending send a heard relay
        // belongs to (arrival order), which put ✓×N chips on the wrong message
        // when two sends were in flight — see meshcore-ts 0.6.0.
        session.registerChannelSend({
          messageId: id,
          channelHash: result.channelHash,
          timestampUnix: result.timestampUnix,
        });
      }
      return { ok: result.ok, id, error: result.error };
    }

    // DM: return after the first write; the retry loop runs in the background.
    // The lib can also RESOLVE {ok:false} without emitting messageState (unknown
    // contact, no full 32B public key), so a resolved failure fails the row the
    // same way a rejection does — otherwise it sits in 'sending' forever. Both
    // are folded into one rejection so a single catch handles them. On
    // exhausted retries the lib has already emitted 'failed'; the second
    // (idempotent) emit is accepted rather than matching on the lib's error text.
    session
      .sendDmTextWithRetry(key, body, id)
      .then((result) => {
        if (!result.ok) throw new Error(result.error ?? 'send failed');
      })
      .catch((err: unknown) => {
        holder.setMessageState(id, 'failed');
        deps.emitMessageState(id, 'failed');
        deps.logError?.(`sendDmTextWithRetry id=${id}: ${errorMessage(err)}`);
      });
    return { ok: true, id };
  };
}

export const sendMessage = createSender({
  getSession: () => protocolSession(),
  getHolder: () => stateHolder(),
  emitMessages: (key, messages) => emit.messages(key, messages),
  emitMessageState: (id, state) => emit.messageState(id, state),
  now: () => Date.now(),
  genId: () => `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  logError: (message) => log.warn(message),
});
