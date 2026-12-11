import type * as React from 'react';
import { useId, useState } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';
import { useOnScreen, useRadioSettingsWatch } from '../../hooks/useRadioSettingsWatch';
import { useStore } from '../../lib/store';
import { cn } from '../../lib/utils';
import type { QuickActionCtx, QuickActionDef } from './catalog';

interface Props {
  def: QuickActionDef;
  ctx: QuickActionCtx;
  variant: 'primary' | 'secondary';
  enabled: boolean;
  /** The block is on screen (false in an icon-collapsed sidebar). Default true. */
  shown?: boolean;
}

/** One owner-card quick action. Toggles show a live state dot; actions with a
 *  `confirm` open a small anchored popover before firing.
 *
 *  The label (or why the action is unavailable) shows in the app's Radix
 *  tooltip, not a native `title`: Chromium's native tooltip didn't appear on
 *  the unlit buttons (#64). */
export function QuickActionButton({ def, ctx, variant, enabled, shown = true }: Props) {
  const [open, setOpen] = useState(false);
  const on = useStore((s) => (def.getState ? def.getState(s) : false));
  const unavailable = useStore((s) => def.unavailableReason?.(s) ?? null);
  const disabled = !enabled || unavailable !== null;
  // Why a disabled action can't run: its own reason (e.g. no GPS module), else
  // what it's waiting on — the connection, or (owner-only actions) the radio's identity.
  const reason =
    unavailable ??
    (enabled ? null : `${def.label}: ${def.requiresConnection ? 'connect a radio first' : 'no radio identity yet'}`);
  const tip = reason ?? def.label;
  const reasonId = useId();
  // A confirmation open when the action becomes unavailable (e.g. the radio
  // disconnects) closes rather than staying armed without its trigger.
  if (disabled && open) setOpen(false);
  // A GPS toggle on screen follows a change made with the radio's own button.
  // The button observes itself, so the rest of the block being visible
  // doesn't keep the poll running.
  const [buttonRef, onScreen] = useOnScreen<HTMLButtonElement>();
  useRadioSettingsWatch(def.id === 'gps' && shown && onScreen);
  const Icon = def.icon;
  const isToggle = def.kind === 'toggle';
  const isDanger = def.kind === 'danger';

  const fire = () => {
    void def.run(ctx);
  };

  const className = cn(
    // A disabled button gets no pointer events (its tooltip wrapper takes the hover).
    'relative flex items-center justify-center gap-1.5 rounded-md border text-xs transition-colors disabled:pointer-events-none disabled:opacity-50',
    variant === 'primary' ? 'h-8 w-full px-2' : 'h-7 flex-1 px-0',
    isToggle && on
      ? 'border-cs-accent/30 bg-cs-accent-soft/15 text-cs-text'
      : 'border-cs-border bg-cs-bg-3 text-cs-text-muted hover:bg-cs-bg-2 hover:text-cs-text',
    isDanger && 'hover:border-cs-danger/40 hover:bg-cs-danger/10 hover:text-cs-danger',
  );

  const inner = (
    <>
      <Icon aria-hidden className={cn('size-3.5 shrink-0', isToggle && on && 'text-cs-accent')} />
      {variant === 'primary' && <span>{def.label}</span>}
      {isToggle && (
        <span
          aria-hidden
          className={cn('absolute right-1 top-1 size-1.5 rounded-full', on ? 'bg-cs-online' : 'bg-cs-text-dim')}
        />
      )}
    </>
  );

  const button = (
    <button
      ref={buttonRef}
      type="button"
      onClick={def.confirm ? undefined : fire}
      disabled={disabled}
      aria-label={def.label}
      aria-describedby={reason ? reasonId : undefined}
      className={className}
    >
      {inner}
    </button>
  );

  // A disabled button receives no pointer events, so a span takes its place as
  // the tooltip trigger, filling the same slot in the row.
  const withTooltip = (trigger: React.ReactElement) => (
    <Tooltip>
      {disabled ? (
        <TooltipTrigger asChild>
          <span className={cn('flex cursor-not-allowed', variant === 'primary' ? 'w-full' : 'flex-1')}>
            {button}
            {/* The reason stays in the accessible description, not only on hover. */}
            <span id={reasonId} className="sr-only">
              {reason}
            </span>
          </span>
        </TooltipTrigger>
      ) : (
        <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      )}
      <TooltipContent side="top" className="max-w-60">
        {tip}
      </TooltipContent>
    </Tooltip>
  );

  if (!def.confirm) return withTooltip(button);

  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      {withTooltip(<PopoverTrigger asChild>{button}</PopoverTrigger>)}
      <PopoverContent side="top" align="center" className="w-56 p-3">
        <p className="text-[12px] font-medium text-cs-text">{def.confirm.title}</p>
        {def.confirm.body && <p className="mt-1 text-[11px] text-cs-text-muted">{def.confirm.body}</p>}
        <div className="mt-3 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded border border-cs-border px-2.5 py-0.5 text-[12px] text-cs-text-muted hover:text-cs-text"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              if (!disabled) fire();
            }}
            className="rounded border border-cs-danger bg-cs-danger px-2.5 py-0.5 text-[12px] font-medium text-cs-bg hover:bg-cs-danger/90"
          >
            {def.confirm.confirmLabel}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
