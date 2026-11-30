import { CLI_COMMAND_BUDGET } from '../../../../shared/messageBudget';
import { CLI_COMMANDS } from '../../../../shared/repeater-cli/catalog';
import type { RadioSettings } from '../../../../shared/types';
import { REPEATER_EMPTY_TEXT, repeaterChips, repeaterDetailFor } from './CliPalette';
import { ConsolePrompt } from './ConsolePrompt';
import { cliRoundTrip } from './lib/airtime';
import type { CliHistoryEntry } from './lib/persistence';
import { type CliSuggestCtx, REPEATER_GROUP_LABELS } from './lib/suggest';

export type CliGuest = 'checking' | 'guest' | 'admin';

export interface CliPromptProps {
  history: CliHistoryEntry[];
  ctx: CliSuggestCtx;
  radioSettings: RadioSettings | null;
  hops: number;
  guest: CliGuest;
  /** Why queued commands aren't being sent right now (another request holds
   *  the radio); shown as a banner. They send once it clears. */
  blockedHint?: string | null;
  queuedCount: number;
  onSubmit: (text: string) => void;
  onClearTranscript: () => void;
  onLoginAsAdmin: () => void;
  lineToSet?: { text: string; nonce: number } | null;
}

/** The repeater CLI's prompt: ConsolePrompt over the repeater catalog, with
 *  the admin-session gate, the airtime estimate and the over-the-air chips. */
export function CliPrompt({
  radioSettings,
  hops,
  guest,
  blockedHint = null,
  queuedCount,
  onLoginAsAdmin,
  ...rest
}: CliPromptProps) {
  const banner =
    guest === 'guest' ? (
      <div className="flex flex-wrap items-center gap-2 border-b border-cs-border bg-cs-warn/10 px-4 py-1.5 text-[11px] text-cs-text-muted">
        <span>This repeater only answers CLI from an admin session</span>
        <button
          type="button"
          onClick={onLoginAsAdmin}
          className="font-medium text-cs-accent underline-offset-2 hover:underline"
        >
          Log in as admin →
        </button>
      </div>
    ) : blockedHint ? (
      <div className="border-b border-cs-border bg-cs-bg-3 px-4 py-1.5 text-[11px] text-cs-text-muted">
        {blockedHint}
        {queuedCount > 0 ? ' · commands send when it finishes' : ''}
      </div>
    ) : null;

  return (
    <ConsolePrompt
      {...rest}
      commands={CLI_COMMANDS}
      // §8: submit is a no-op without an admin session.
      submitEnabled={guest === 'admin'}
      banner={banner}
      queuedCount={queuedCount}
      roundTripFor={(text, cmd) => (radioSettings ? cliRoundTrip(text, radioSettings, hops, !!cmd?.noReply).label : '—')}
      chipsFor={repeaterChips}
      detailFor={repeaterDetailFor(radioSettings, hops)}
      groupLabels={REPEATER_GROUP_LABELS}
      emptyText={REPEATER_EMPTY_TEXT}
      placeholder="repeater command"
      ariaLabel="Repeater CLI command"
      // A command goes out as one CLI_DATA text packet, capped at
      // CLI_COMMAND_BUDGET UTF-8 bytes (see shared/messageBudget.ts).
      maxBytes={CLI_COMMAND_BUDGET}
    />
  );
}
