import { emit } from '../events/bus';
import { existingProtocolSession } from '../protocol';

/** Finish a message delete the holder already made (rows gone, tombstones
 *  written): drop the ids from the library's in-memory store and suppress them
 *  there, so a re-delivery is not even announced (a session built later seeds
 *  the same suppression from the tombstones at start()), then tell clients
 *  which rows of `key` went. No-op for an empty list. */
export function announceDeletedMessages(key: string, ids: string[]): void {
  if (ids.length === 0) return;
  existingProtocolSession()?.forgetDeletedMessages(ids);
  emit.messagesDeleted({ key, ids });
}
