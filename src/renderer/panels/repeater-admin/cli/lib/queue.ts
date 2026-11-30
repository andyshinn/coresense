// Client-side FIFO in front of a library that allows exactly one outstanding
// CLI command per repeater. Pure and serialisable — the AbortController lives in
// a ref in CliTab (Phase 3), never in this state.
import type { CliCommand, ConsoleCommand } from '../../../../../shared/repeater-cli/catalog';

export type CliEntryState = 'queued' | 'sending' | 'ok' | 'error' | 'timeout' | 'sent' | 'cancelled';

export interface CliEntry<C extends ConsoleCommand = CliCommand> {
  id: string;
  /** 'info' is a line the console prints itself (a banner, a help listing),
   *  not a command it ran; it has no echo, timing or status. Default 'command'. */
  kind?: 'command' | 'info';
  text: string; // exactly what goes on the air
  cmd: C | null; // resolved catalog entry, null if unknown
  state: CliEntryState;
  queuedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  reply: string | null;
  error: { kind: 'refused' | 'timeout' | 'transport' | 'superseded'; message: string } | null;
}

export interface CliQueueState<C extends ConsoleCommand = CliCommand> {
  entries: CliEntry<C>[];
}

const TERMINAL = new Set<CliEntryState>(['ok', 'error', 'timeout', 'sent', 'cancelled']);

let infoSeq = 0;

/** A line the console prints itself (a banner, a help listing). Built here so
 *  it is always terminal: never sent, never in history. */
export function infoEntry<C extends ConsoleCommand = CliCommand>(text: string, at: number = Date.now()): CliEntry<C> {
  return {
    id: `info-${at.toString(36)}-${(infoSeq++).toString(36)}`,
    kind: 'info',
    text,
    cmd: null,
    state: 'ok',
    queuedAt: at,
    startedAt: null,
    endedAt: null,
    reply: null,
    error: null,
  };
}

export function enqueue<C extends ConsoleCommand>(s: CliQueueState<C>, e: CliEntry<C>): CliQueueState<C> {
  return { entries: [...s.entries, e] };
}

/** Promote the earliest queued entry to `sending`, unless one is already
 *  sending — the invariant that keeps the library from ever seeing two
 *  outstanding commands. */
export function beginNext<C extends ConsoleCommand>(
  s: CliQueueState<C>,
): { state: CliQueueState<C>; next: CliEntry<C> | null } {
  if (s.entries.some((e) => e.state === 'sending')) return { state: s, next: null };
  const idx = s.entries.findIndex((e) => e.state === 'queued' && e.kind !== 'info');
  if (idx === -1) return { state: s, next: null };
  const next: CliEntry<C> = { ...s.entries[idx], state: 'sending', startedAt: Date.now() };
  return { state: { entries: s.entries.map((e, i) => (i === idx ? next : e)) }, next };
}

export function settle<C extends ConsoleCommand>(
  s: CliQueueState<C>,
  id: string,
  patch: Partial<CliEntry<C>>,
): CliQueueState<C> {
  return { entries: s.entries.map((e) => (e.id === id ? { ...e, ...patch } : e)) };
}

/** Move a QUEUED entry to cancelled. A sending entry is left alone — use
 *  abortAll for that. */
export function cancel<C extends ConsoleCommand>(s: CliQueueState<C>, id: string): CliQueueState<C> {
  return {
    entries: s.entries.map((e) =>
      e.id === id && e.state === 'queued' ? { ...e, state: 'cancelled', endedAt: Date.now() } : e,
    ),
  };
}

/** Move EVERY non-terminal entry, including the sending one, to cancelled.
 *  Leaving an aborted entry in `sending` would make beginNext return null
 *  forever and wedge the queue — the exact failure this change removes. */
export function abortAll<C extends ConsoleCommand>(s: CliQueueState<C>): CliQueueState<C> {
  return {
    entries: s.entries.map((e) =>
      TERMINAL.has(e.state)
        ? e
        : { ...e, state: 'cancelled', endedAt: Date.now(), error: { kind: 'transport', message: 'aborted' } },
    ),
  };
}

/** The history status for an entry, or null when it must not be recorded. A
 *  cancelled entry stays in the transcript and is NOT added to history (§2.5),
 *  and neither is a line the console printed itself. */
export function historyStatusFor(
  e: Pick<CliEntry<ConsoleCommand>, 'state' | 'kind'>,
): 'ok' | 'error' | 'timeout' | 'sent' | null {
  if (e.kind === 'info') return null;
  switch (e.state) {
    case 'ok':
    case 'error':
    case 'timeout':
    case 'sent':
      return e.state;
    default:
      return null;
  }
}
