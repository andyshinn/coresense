import { X } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import type { ConsoleCommand } from '../../../../shared/repeater-cli/catalog';
import type { CliEntry } from './lib/queue';

// One transcript entry, shared by the repeater CLI and My Node's console. The
// command echo, its timing and its reply are common; anything a console adds
// under a row (the repeater's retry, follow-up chips, truncation note) comes
// through `decorate`.

/** The mark for a row: a command's echo, its outcome, or a line the console
 *  printed itself. */
export interface ConsoleGlyph {
  char: string;
  className: string;
}

/** The command echo: `›` in accent, red once the command failed. */
export const ECHO_GLYPH = '›';

/** The outcome mark a console can show beside a reply (`statusGlyphs`):
 *  ✓ done, ✕ failed, ! answered but refused, ⧗ still waiting, · a line the
 *  console printed. Null for a cancelled command, which has no outcome. A
 *  refused reply is an answer (see isFailed), so it is not marked failed. */
export function statusGlyph(entry: Pick<CliEntry<ConsoleCommand>, 'kind' | 'state' | 'error'>): ConsoleGlyph | null {
  if (entry.kind === 'info') return { char: '·', className: 'text-cs-text-dim' };
  switch (entry.state) {
    case 'queued':
    case 'sending':
      return { char: '⧗', className: 'text-cs-warn' };
    case 'ok':
    case 'sent':
      return { char: '✓', className: 'text-cs-online' };
    case 'error':
    case 'timeout':
      return isFailed(entry) ? { char: '✕', className: 'text-cs-danger' } : { char: '!', className: 'text-cs-warn' };
    case 'cancelled':
      return null;
  }
}

/** True when the command failed in a way the row shows in red. A refused
 *  reply is still an answer, so it isn't. */
export function isFailed(entry: Pick<CliEntry<ConsoleCommand>, 'state' | 'error'>): boolean {
  return entry.state === 'timeout' || (entry.state === 'error' && entry.error?.kind !== 'refused');
}

const TICK_MS = 47; // in-flight elapsed counter refresh

// Live only while active. Drives the in-flight elapsed counter.
function useTick(active: boolean) {
  const [, force] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => force((n) => n + 1), TICK_MS);
    return () => clearInterval(t);
  }, [active]);
}

function MsCounter({ from, done }: { from: number; done: number | null }) {
  useTick(done == null);
  const ms = (done ?? Date.now()) - from;
  return <span className="font-mono text-[11px] tabular-nums text-cs-text-dim">{ms.toLocaleString('en-US')} ms</span>;
}

export interface ConsoleRowProps<C extends ConsoleCommand> {
  entry: CliEntry<C>;
  onCancel: (id: string) => void;
  /** Mark the reply with its outcome (✓ ✕ ⧗). Off for the repeater, whose
   *  replies are the node's own text. */
  statusGlyphs?: boolean;
  /** What this console adds under the row. */
  decorate?: (entry: CliEntry<C>) => ReactNode;
}

export function ConsoleRow<C extends ConsoleCommand>({
  entry,
  onCancel,
  statusGlyphs = false,
  decorate,
}: ConsoleRowProps<C>) {
  if (entry.kind === 'info') {
    return (
      <div className="flex items-baseline gap-2 px-4 py-1">
        <span aria-hidden="true" className="shrink-0 font-mono text-[12.5px] text-cs-text-dim">
          ·
        </span>
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[12px] text-cs-text-muted">{entry.text}</span>
      </div>
    );
  }

  const inFlight = entry.state === 'sending';
  const failed = isFailed(entry);
  const outcome = statusGlyphs ? statusGlyph(entry) : null;
  const hasReply = entry.reply != null && entry.reply.length > 0;

  return (
    <div className={`px-4 py-1.5 ${inFlight ? 'opacity-50' : ''}`}>
      <div className="flex items-baseline gap-2">
        <span
          aria-hidden="true"
          className={`shrink-0 font-mono text-[12.5px] ${failed ? 'text-cs-danger' : 'text-cs-accent'}`}
        >
          {ECHO_GLYPH}
        </span>
        <span
          data-testid="cli-echo"
          className={`min-w-0 flex-1 break-all font-mono text-[12.5px] ${failed ? 'text-cs-danger' : 'text-cs-text'}`}
        >
          {entry.text}
        </span>
        {inFlight ? (
          <span className="flex shrink-0 items-center gap-2">
            <span
              data-testid="cli-cursor"
              className="inline-block animate-pulse bg-cs-accent"
              style={{ width: 7, height: 12 }}
            />
            <MsCounter from={entry.startedAt ?? Date.now()} done={null} />
          </span>
        ) : entry.state === 'sent' ? (
          <span className="shrink-0 font-mono text-[10px] uppercase tracking-wider text-cs-text-dim">
            sent · no reply expected
          </span>
        ) : entry.state === 'queued' ? (
          <button
            type="button"
            aria-label="Cancel queued command"
            onClick={() => onCancel(entry.id)}
            className="shrink-0 text-cs-text-dim hover:text-cs-danger"
          >
            <X size={12} aria-hidden="true" />
          </button>
        ) : entry.startedAt != null && entry.endedAt != null ? (
          <MsCounter from={entry.startedAt} done={entry.endedAt} />
        ) : null}
      </div>

      {hasReply ? (
        <div className={cn('pt-0.5', outcome ? 'flex items-baseline gap-2' : 'pl-4')}>
          {outcome ? (
            <span aria-hidden="true" className={cn('shrink-0 font-mono text-[12.5px]', outcome.className)}>
              {outcome.char}
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            {entry.reply?.split('\n').map((line, i) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: reply lines are positional within immutable text
                key={i}
                className={`whitespace-pre-wrap break-all font-mono text-[12.5px] leading-snug ${/^err/i.test(line) ? 'text-cs-danger' : 'text-cs-text-muted'}`}
              >
                {line}
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {decorate?.(entry)}
    </div>
  );
}
