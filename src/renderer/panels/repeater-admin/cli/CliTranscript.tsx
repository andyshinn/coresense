import type { FollowUp } from './CliRow';
import { RepeaterRowExtras } from './CliRow';
import { ConsoleTranscript } from './ConsoleTranscript';
import { KbdHints } from './KbdHints';
import type { CliEntry } from './lib/queue';

export interface CliTranscriptProps {
  entries: CliEntry[];
  timeoutMs: number;
  followUpsFor: (entry: CliEntry) => FollowUp[];
  onRetry: (entry: CliEntry) => void;
  onEdit: (text: string) => void;
  onCancel: (id: string) => void;
}

function TranscriptEmpty() {
  return (
    <div className="px-4 py-4">
      <p className="text-[13px] text-cs-text-dim" style={{ textWrap: 'pretty' }}>
        Type a repeater CLI command (e.g.{' '}
        <code className="rounded bg-cs-bg-3 px-1 py-0.5 font-mono text-[12px] text-cs-text-muted">get radio</code>,{' '}
        <code className="rounded bg-cs-bg-3 px-1 py-0.5 font-mono text-[12px] text-cs-text-muted">discover.neighbors</code>).
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-cs-text-dim">
        <KbdHints
          items={[
            ['⌃Space', 'suggestions'],
            ['↹', 'complete'],
            ['↑', 'previous'],
            ['⌃R', 'reverse search'],
            ['⌃L', 'clear'],
          ]}
        />
      </div>
    </div>
  );
}

/** The repeater CLI transcript: ConsoleTranscript with the repeater's empty
 *  state and row extras. */
export function CliTranscript({ entries, timeoutMs, followUpsFor, onRetry, onEdit, onCancel }: CliTranscriptProps) {
  return (
    <ConsoleTranscript
      entries={entries}
      empty={<TranscriptEmpty />}
      onCancel={onCancel}
      decorate={(entry) => (
        <RepeaterRowExtras
          entry={entry}
          timeoutMs={timeoutMs}
          followUps={followUpsFor(entry)}
          onRetry={onRetry}
          onEdit={onEdit}
        />
      )}
    />
  );
}
