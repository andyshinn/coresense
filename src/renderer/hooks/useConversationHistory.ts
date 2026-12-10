import { useEffect } from 'react';
import { api } from '../lib/api';
import { useApiClient } from '../lib/apiClientContext';
import { useStore } from '../lib/store';
import { useJumpBackfill } from './useJumpBackfill';

/** Load a conversation's trailing history when it opens, plus the window
 *  around a pending search jump that the trailing window doesn't reach. */
export function useConversationHistory(conversationKey: string): void {
  const client = useApiClient();
  const applyMessages = useStore((s) => s.applyMessages);
  const pendingJumpMid = useStore((s) => s.pendingJumpMid);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    void (async () => {
      try {
        const msgs = await api.getMessages(client, conversationKey);
        if (!cancelled) applyMessages(conversationKey, msgs);
      } catch {
        // non-fatal; WS push will catch us up
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, conversationKey, applyMessages]);

  // A search hit older than the trailing window above has no row to scroll to
  // until this pulls the history around it.
  useJumpBackfill(conversationKey, pendingJumpMid);
}
