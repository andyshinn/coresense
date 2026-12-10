import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { resolveCommand } from '../../panels/repeater-admin/cli/lib/parse';
import {
  type CliHistoryEntry,
  historyStore,
  patchStatusById,
  pushHistory,
} from '../../panels/repeater-admin/cli/lib/persistence';
import {
  abortAll,
  beginNext,
  type CliEntry,
  type CliQueueState,
  cancel,
  enqueue,
  settle,
} from '../../panels/repeater-admin/cli/lib/queue';
import { type CliSuggestCtx, deriveRecent } from '../../panels/repeater-admin/cli/lib/suggest';
import { redactCredential } from './radioCli';
import { type ConsoleResult, NODE_COMMANDS, runConsoleLine } from './registry';
import type { ConsolePort, NodeCommand } from './types';

/** My node's console history, per radio: `coresense.console.history.<pubkeyHex>`. */
export const nodeConsoleHistory = historyStore('coresense.console.history.');

export type NodeConsoleEntry = CliEntry<NodeCommand>;

/** The radio may echo a credential (`set pin` answers with the PIN). */
function hideSecret(result: ConsoleResult, hide: ((text: string) => string) | undefined): ConsoleResult {
  if (!hide) return result;
  if (result.kind === 'ok') return { ...result, lines: result.lines.map(hide) };
  if (result.kind === 'error') return { ...result, message: hide(result.message) };
  return result;
}

let seq = 0;
const newId = () => `node-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export interface NodeConsoleOptions {
  /** Null until the radio is known; history is then kept for this session only. */
  ownerKey: string | null;
  port: ConsolePort | null;
  /** The catalog the prompt offers (consoleCommands): app-side commands plus the
   *  radio's CLI. Lines still run against the radio's state when they run. */
  commands?: readonly NodeCommand[];
  storage?: Storage;
}

/**
 * The console's orchestrator: the shared pure queue, drained one line at a
 * time through the command registry. "Sending" a line means running it, so
 * every API call a command makes finishes before the next line starts.
 *
 * History is read once, for the `ownerKey` the hook mounts with. Callers key
 * the component by the owner, so another radio gets a fresh hook (and an empty
 * transcript) rather than a swap under a mounted one.
 */
export function useNodeConsole({ ownerKey, port, commands = NODE_COMMANDS, storage }: NodeConsoleOptions) {
  const [queue, setQueue] = useState<CliQueueState<NodeCommand>>({ entries: [] });
  const [history, setHistory] = useState<CliHistoryEntry[]>(() =>
    ownerKey ? nodeConsoleHistory.load(ownerKey, storage) : [],
  );
  const runningRef = useRef(false);
  // A credential line's real text, by entry id, until it runs. The queue and
  // the transcript only ever hold the masked line, and history never sees it.
  const secretLines = useRef(new Map<string, { line: string; hide: (text: string) => string }>());
  const mountedRef = useRef(true);

  const updateHistory = useCallback(
    (fn: (h: CliHistoryEntry[]) => CliHistoryEntry[]) => {
      setHistory((h) => {
        const next = fn(h);
        if (next !== h && ownerKey) nodeConsoleHistory.save(ownerKey, next, storage);
        return next;
      });
    },
    [ownerKey, storage],
  );

  const submit = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (trimmed === '') return;
      const id = newId();
      const credential = redactCredential(trimmed);
      if (credential) secretLines.current.set(id, { line: trimmed, hide: credential.hide });
      // Pushed on submit so ↑ recalls it at once; the status is patched when it settles.
      else updateHistory((h) => pushHistory(h, { text: trimmed, status: 'sent', id }));
      setQueue((q) =>
        enqueue(q, {
          id,
          text: credential?.masked ?? trimmed,
          cmd: resolveCommand(trimmed, commands),
          state: 'queued',
          queuedAt: Date.now(),
          startedAt: null,
          endedAt: null,
          reply: null,
          error: null,
        }),
      );
    },
    [updateHistory, commands],
  );

  // Drain: run the next line whenever nothing is running.
  useEffect(() => {
    if (runningRef.current || !port) return;
    const { state, next } = beginNext(queue);
    if (!next) return;
    runningRef.current = true;
    setQueue(state);
    void (async () => {
      const credential = secretLines.current.get(next.id);
      secretLines.current.delete(next.id);
      const result = hideSecret(await runConsoleLine(credential?.line ?? next.text, port), credential?.hide);
      runningRef.current = false;
      // `sent`: the shared "no reply expected" outcome, neither ✓ ok nor a failure.
      const unconfirmed = result.kind === 'ok' && result.unconfirmed === true;
      const status = result.kind === 'error' ? 'error' : unconfirmed ? 'sent' : 'ok';
      if (!mountedRef.current) {
        // The page went away mid-run. The transcript goes with it, but the
        // line's history entry was saved as `sent` at submit: settle it in
        // storage, or ↑ and Recent would keep the stale status.
        if (ownerKey) {
          const saved = nodeConsoleHistory.load(ownerKey, storage);
          const settled = patchStatusById(saved, next.id, status);
          if (settled !== saved) nodeConsoleHistory.save(ownerKey, settled, storage);
        }
        return;
      }
      const endedAt = Date.now();
      const patch: Partial<NodeConsoleEntry> =
        result.kind === 'error'
          ? {
              state: 'error',
              endedAt,
              reply: result.message,
              error: { kind: result.refused ? 'refused' : 'transport', message: result.message },
            }
          : { state: unconfirmed ? 'sent' : 'ok', endedAt, reply: result.kind === 'ok' ? result.lines.join('\n') : null };
      setQueue((q) => settle(q, next.id, patch));
      updateHistory((h) => patchStatusById(h, next.id, status));
    })();
  }, [queue, port, updateHistory, ownerKey, storage]);

  // A line still queued when the page goes away never runs.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setQueue((q) => abortAll(q));
    };
  }, []);

  const clear = useCallback(() => {
    secretLines.current.clear();
    setQueue({ entries: [] });
  }, []);
  const cancelEntry = useCallback((id: string) => {
    secretLines.current.delete(id);
    setQueue((q) => cancel(q, id));
  }, []);
  const ctx: CliSuggestCtx = useMemo(
    () => ({ recent: deriveRecent(history, 5, commands), nodeValues: {} }),
    [history, commands],
  );

  return {
    entries: queue.entries,
    history,
    ctx,
    queuedCount: queue.entries.filter((e) => e.state === 'queued').length,
    submit,
    clear,
    cancel: cancelEntry,
  };
}
