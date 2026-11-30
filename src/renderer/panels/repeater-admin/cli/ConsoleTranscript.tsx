import { type ReactNode, useEffect, useRef } from 'react';
import type { ConsoleCommand } from '../../../../shared/repeater-cli/catalog';
import { ConsoleRow } from './ConsoleRow';
import type { CliEntry } from './lib/queue';

export interface ConsoleTranscriptProps<C extends ConsoleCommand> {
  entries: CliEntry<C>[];
  /** Shown while there are no entries. */
  empty: ReactNode;
  onCancel: (id: string) => void;
  statusGlyphs?: boolean;
  decorate?: (entry: CliEntry<C>) => ReactNode;
}

/** The scrolling list of entries, pinned to the newest. Shared by the
 *  repeater CLI and My Node's console; each supplies its empty state and any
 *  row decorations. */
export function ConsoleTranscript<C extends ConsoleCommand>({
  entries,
  empty,
  onCancel,
  statusGlyphs,
  decorate,
}: ConsoleTranscriptProps<C>) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: entries triggers scroll to bottom
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries]);
  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto py-2">
      {entries.length === 0 ? empty : null}
      {entries.map((e) => (
        <ConsoleRow key={e.id} entry={e} onCancel={onCancel} statusGlyphs={statusGlyphs} decorate={decorate} />
      ))}
    </div>
  );
}
