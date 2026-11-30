import { type ReactNode, useId } from 'react';
import type { CliCommand } from '../../../../shared/repeater-cli/catalog';
import type { RadioSettings } from '../../../../shared/types';
import { CliDetail } from './CliDetail';
import { type ConsoleChip, ConsolePalette } from './ConsolePalette';
import { cliRoundTrip } from './lib/airtime';
import type { CliParse } from './lib/parse';
import { type CliSuggestCtx, type CliSuggestion, REPEATER_GROUP_LABELS } from './lib/suggest';

/** The repeater palette's text when nothing matches: unknown text still goes to the node. */
export const REPEATER_EMPTY_TEXT = 'No command matches — press ↵ to send it raw.';

export interface CliPaletteProps {
  open: boolean;
  parse: CliParse;
  items: CliSuggestion[];
  activeId: string;
  nodeValues: Record<string, string>;
  radioSettings: RadioSettings | null;
  hops: number;
  onApply: (item: CliSuggestion) => void;
  onActivate?: (item: CliSuggestion) => void;
}

// The over-the-air facts, as chips. Order matters: blockers first. Tokens are
// the concrete §4.5 tints; contrast is measured against each chip's own fill.
export function repeaterChips(cmd: CliCommand): ConsoleChip[] {
  const out: ConsoleChip[] = [];
  if (cmd.serialOnly)
    out.push({
      key: 'serial',
      label: 'serial only',
      title: 'Never answered over the air — wired console only',
      className: 'bg-cs-bg-3 text-cs-text-dim',
    });
  if (cmd.danger)
    out.push({
      key: 'danger',
      label: 'destructive',
      title: 'Asks for confirmation before sending',
      className: 'bg-cs-danger/15 text-cs-danger',
    });
  if (cmd.noReply)
    out.push({
      key: 'noreply',
      label: 'no reply',
      title: 'The node never answers this',
      className: 'bg-cs-bg-3 text-cs-text-muted',
    });
  if (cmd.reboot)
    out.push({
      key: 'reboot',
      label: 'reboot',
      title: 'Takes effect only after a reboot',
      className: 'border border-cs-accent/30 bg-cs-accent-soft text-cs-accent',
    });
  if (cmd.fw)
    out.push({
      key: 'fw',
      label: `v${cmd.fw}+`,
      title: `Needs firmware ${cmd.fw} or newer`,
      className: 'bg-cs-bg-3 italic text-cs-text-muted',
    });
  if (cmd.deprecated)
    out.push({
      key: 'dep',
      label: 'deprecated',
      title: `Deprecated as of firmware ${cmd.deprecated}`,
      className: 'bg-cs-bg-3 text-cs-text-dim',
    });
  if (cmd.experimental)
    out.push({ key: 'exp', label: 'exp', title: 'Experimental', className: 'bg-cs-bg-3 text-cs-text-dim' });
  return out;
}

/** The repeater detail pane for a highlighted row: its docs, the value on the
 *  node now (from the prompt's suggestion context), and the round trip over
 *  the air. */
export function repeaterDetailFor(
  radioSettings: RadioSettings | null,
  hops: number,
): (item: CliSuggestion, ctx: Pick<CliSuggestCtx, 'nodeValues'>) => ReactNode {
  return (item, ctx) => {
    const cmd = item.cmd;
    const roundTrip = cmd && radioSettings ? cliRoundTrip(item.label, radioSettings, hops, !!cmd.noReply).label : null;
    return <CliDetail item={item} nodeValue={cmd?.key ? ctx.nodeValues[cmd.key] : undefined} roundTripLabel={roundTrip} />;
  };
}

/** The repeater CLI's palette: ConsolePalette with the over-the-air chips, the
 *  repeater detail pane and the repeater's wording. */
export function CliPalette({ nodeValues, radioSettings, hops, ...rest }: CliPaletteProps) {
  const listboxId = useId();
  const detail = repeaterDetailFor(radioSettings, hops);
  return (
    <ConsolePalette
      {...rest}
      listboxId={listboxId}
      chipsFor={repeaterChips}
      detailFor={(item) => detail(item, { nodeValues })}
      groupLabels={REPEATER_GROUP_LABELS}
      emptyText={REPEATER_EMPTY_TEXT}
    />
  );
}
