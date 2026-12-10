import { RefreshCw } from 'lucide-react';
import { unknownCommandReply } from '../../../../shared/repeater-cli/catalog';
import { ConsoleRow } from './ConsoleRow';
import { byteLength, REPLY_TRUNCATE_BYTES } from './lib/airtime';
import type { CliEntry } from './lib/queue';

export interface FollowUp {
  label: string;
  text: string;
}

export interface CliRowProps {
  entry: CliEntry;
  timeoutMs: number;
  followUps: FollowUp[];
  onRetry: (entry: CliEntry) => void;
  onEdit: (text: string) => void;
  onCancel: (id: string) => void;
}

function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-1 rounded border border-cs-danger/30 bg-cs-danger/15 px-1.5 py-0.5 text-[10px] text-cs-danger"
    >
      <RefreshCw size={10} aria-hidden="true" />
      Retry
    </button>
  );
}

type RepeaterRowExtrasProps = Omit<CliRowProps, 'onCancel'>;

/** What a repeater row adds under the shared row: the firmware truncation
 *  note, a superseded command, the timeout and transport failures with Retry,
 *  and the follow-up chips. */
export function RepeaterRowExtras({ entry, timeoutMs, followUps, onRetry, onEdit }: RepeaterRowExtrasProps) {
  const isTimeout = entry.state === 'timeout' || entry.error?.kind === 'timeout';
  const isSuperseded = entry.error?.kind === 'superseded';
  const isTransport = entry.error?.kind === 'transport';
  // An older node answering a newer command: name the version it needs (and
  // the hardware, when a build without it answers the same way).
  const needsFw =
    entry.error?.kind === 'refused' && entry.cmd?.fw && entry.reply != null && unknownCommandReply(entry.reply)
      ? entry.cmd.hardware
        ? `this node doesn’t have it — needs firmware v${entry.cmd.fw} or newer on ${entry.cmd.hardware}`
        : `this node’s firmware doesn’t have it — needs v${entry.cmd.fw} or newer`
      : null;
  // An older firmware whose prefix matching ran a different command.
  const older =
    entry.state === 'ok' && entry.reply != null && entry.cmd?.olderFirmwareReply?.match.test(entry.reply)
      ? entry.cmd.olderFirmwareReply.note
      : null;
  const truncated = entry.reply != null && byteLength(entry.reply) >= REPLY_TRUNCATE_BYTES;

  return (
    <>
      {truncated ? <div className="pl-4 pt-0.5 text-[10px] text-cs-text-dim">may be truncated by firmware</div> : null}

      {needsFw ? <div className="pl-4 pt-0.5 text-[11px] text-cs-text-dim">{needsFw}</div> : null}

      {older ? <div className="pl-4 pt-0.5 text-[11px] text-cs-warn">{older}</div> : null}

      {isSuperseded ? (
        <div className="pl-4 pt-1 text-[11px] text-cs-danger">
          cancelled — another client sent a command to this repeater
        </div>
      ) : null}

      {isTimeout ? (
        <div className="flex flex-wrap items-center gap-2 pl-4 pt-1">
          <span className="font-mono text-[11px] text-cs-danger">no reply after {(timeoutMs / 1000).toFixed(0)} s</span>
          {entry.cmd?.serialOnly ? (
            <span className="text-[11px] text-cs-text-dim">— this command is serial-console only</span>
          ) : null}
          <RetryButton onClick={() => onRetry(entry)} />
          <button
            type="button"
            onClick={() => onEdit(entry.text)}
            className="text-[10px] text-cs-text-dim underline-offset-2 hover:text-cs-text-muted hover:underline"
          >
            edit and resend
          </button>
        </div>
      ) : null}

      {isTransport ? (
        <div className="flex flex-wrap items-center gap-2 pl-4 pt-1">
          <span className="font-mono text-[11px] text-cs-danger">{entry.error?.message}</span>
          <RetryButton onClick={() => onRetry(entry)} />
        </div>
      ) : null}

      {followUps.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-4 pt-1.5">
          {followUps.map((f) => (
            <span key={f.text} className="flex items-center gap-1.5">
              <span className="text-[10px] uppercase tracking-wider text-cs-text-dim">{f.label}</span>
              <button
                type="button"
                onClick={() => onEdit(f.text)}
                className="rounded border border-cs-border bg-cs-bg-3 px-1.5 py-0.5 font-mono text-[11px] text-cs-text-muted hover:border-cs-accent/40 hover:text-cs-accent"
              >
                {f.text}
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** A repeater CLI transcript row: the shared ConsoleRow plus RepeaterRowExtras. */
export function CliRow({ onCancel, ...extras }: CliRowProps) {
  return <ConsoleRow entry={extras.entry} onCancel={onCancel} decorate={() => <RepeaterRowExtras {...extras} />} />;
}
