import { Radio } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { capEditToBytes } from '@/lib/byteCap';
import { cn } from '@/lib/utils';
import type { ConsoleCommand } from '../../../../shared/repeater-cli/catalog';
import { CliConfirmBar } from './CliConfirmBar';
import { CliReverseSearch } from './CliReverseSearch';
import { type ConsoleChip, ConsolePalette } from './ConsolePalette';
import { ECHO_GLYPH } from './ConsoleRow';
import { resolveCommand } from './lib/parse';
import type { CliHistoryEntry } from './lib/persistence';
import {
  type CliPromptAction,
  type CliPromptState,
  cliPromptReducer,
  ghostSuffix,
  initialPromptState,
  isPaletteOpen,
  rsearchView,
} from './lib/promptReducer';
import { type CliGroupLabels, type CliSuggestCtx, type CliSuggestion, suggest } from './lib/suggest';

// The command line under a transcript, shared by the repeater CLI and My
// Node's console: the input, its ghost completion, the suggestion palette,
// reverse search and the danger confirmation, all driven by the pure prompt
// reducer. What differs per console arrives as props.

export interface ConsolePromptProps<C extends ConsoleCommand> {
  history: CliHistoryEntry[];
  ctx: CliSuggestCtx;
  /** The catalog. A new list replaces the old one (e.g. filtered by firmware). */
  commands: readonly C[];
  /** False holds every submit (the repeater, without an admin session). */
  submitEnabled?: boolean;
  /** A strip above the line: why commands can't go yet, and what to do. */
  banner?: ReactNode;
  /** The cost of the line as typed, e.g. '~2.9 s'; nothing when null. */
  roundTripFor?: (text: string, cmd: C | null) => string | null;
  chipsFor?: (cmd: C) => ConsoleChip[];
  /** The palette's side pane, given the reducer's own suggestion context. */
  detailFor?: (item: CliSuggestion<C>, ctx: CliSuggestCtx) => ReactNode;
  groupLabels: CliGroupLabels;
  /** The palette's text when nothing matches. */
  emptyText: string;
  placeholder: string;
  ariaLabel: string;
  /** A cap on the line in UTF-8 bytes, applied the way maxLength caps
   *  characters (a paste keeps what fits). None when omitted. */
  maxBytes?: number;
  queuedCount?: number;
  onSubmit: (text: string) => void;
  onClearTranscript: () => void;
  lineToSet?: { text: string; nonce: number } | null;
}

export function ConsolePrompt<C extends ConsoleCommand>({
  history,
  ctx,
  commands,
  submitEnabled = true,
  banner = null,
  roundTripFor,
  chipsFor,
  detailFor,
  groupLabels,
  emptyText,
  placeholder,
  ariaLabel,
  maxBytes,
  queuedCount = 0,
  onSubmit,
  onClearTranscript,
  lineToSet,
}: ConsolePromptProps<C>) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listboxId = useId();
  const [state, setState] = useState<CliPromptState<C>>(() => initialPromptState({ ...ctx, commands }, history));
  const stateRef = useRef(state);
  stateRef.current = state;

  // Effects the reducer emits act on the queue/transcript, which it does not own.
  const applyEffect = useCallback(
    (effect?: { kind: 'submit'; text: string } | { kind: 'clearTranscript' }) => {
      if (!effect) return;
      if (effect.kind === 'submit') {
        if (!submitEnabled) return; // e.g. §8: the repeater holds submits without admin
        onSubmit(effect.text);
      } else if (effect.kind === 'clearTranscript') {
        onClearTranscript();
      }
    },
    [submitEnabled, onSubmit, onClearTranscript],
  );

  const dispatch = useCallback(
    (action: CliPromptAction<C>) => {
      const { state: next, effect } = cliPromptReducer(stateRef.current, action);
      stateRef.current = next;
      setState(next);
      applyEffect(effect);
    },
    [applyEffect],
  );

  // Re-sync reducer-held history/ctx when the parent's persisted stores change.
  useEffect(() => dispatch({ kind: 'history/loaded', history }), [history, dispatch]);
  useEffect(() => dispatch({ kind: 'commands/set', commands }), [commands, dispatch]);
  useEffect(() => dispatch({ kind: 'ctx/setRecent', recent: ctx.recent }), [ctx.recent, dispatch]);
  useEffect(() => {
    for (const [key, value] of Object.entries(ctx.nodeValues)) dispatch({ kind: 'ctx/setNodeValue', key, value });
  }, [ctx.nodeValues, dispatch]);

  // Follow-up chip prefill (§5.5): line/set, not a send.
  useEffect(() => {
    if (lineToSet) dispatch({ kind: 'line/set', text: lineToSet.text });
  }, [lineToSet, dispatch]);

  // Apply the caret imperatively after each commit — the value is controlled.
  // biome-ignore lint/correctness/useExhaustiveDependencies: state.value is not read in the body, but it must stay a dependency — writing a controlled input's value resets the native caret to end-of-string, so a value-only commit (e.g. re-typing an arg of the same length, landing the reducer's caret at the same index as before) needs this effect to re-run and correct it even though state.caret alone didn't change.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el && el.selectionStart !== state.caret) el.setSelectionRange(state.caret, state.caret);
  }, [state.caret, state.value]);

  const { parse, items } = useMemo(
    () => suggest(state.value, state.caret, { ...state.ctx, commands: state.commands }),
    [state.value, state.caret, state.ctx, state.commands],
  );
  const open = isPaletteOpen(state);

  // Ghost: only at end-of-line, when the top item's label prefix-matches the
  // token case-insensitively; the suffix preserves the user's typed casing.
  const ghost = ghostSuffix(state);

  const cmd = parse.mode === 'arg' ? parse.cmd : resolveCommand(state.value, state.commands);
  const airtime = state.value.trim() === '' || !roundTripFor ? null : roundTripFor(state.value.trim(), cmd);

  const canSubmit = submitEnabled && state.value.trim() !== '';

  // The reducer's own view of the filtered, newest-first match list — reused so
  // the index rsearch.index points into stays in the same space the reducer
  // navigates.
  const rsearch = rsearchView(state);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Map each key to a granular reducer action (§3.1). Reverse-search typing
    // routes to rsearch/setQuery; →/End accepts either the active rsearch match
    // or an end-of-line ghost via the reducer's shared key/acceptGhost (§3.2).
    // `a` is only non-null when there's something for the reducer to do with
    // this key, so every branch that returns an action also preventDefaults —
    // when there's nothing to accept, `a` is null and native cursor movement
    // (e.g. plain ArrowRight/End) still happens.
    const a = (() => {
      if (state.rsearch) {
        if (e.key === 'Backspace') return { kind: 'rsearch/setQuery', query: state.rsearch.query.slice(0, -1) } as const;
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey)
          return { kind: 'rsearch/setQuery', query: state.rsearch.query + e.key } as const;
      }
      // Ctrl-only, on every platform: these are readline/terminal chords (⌃R
      // reverse-search, ⌃L clear, ⌃Space palette, ⌃G abort), and the shortcuts
      // registry defines them ctrl-only. Treating ⌘ as Ctrl would fire them on
      // macOS ⌘R/⌘L and collide with app-level shortcuts.
      if (e.ctrlKey && e.key === ' ') return { kind: 'key/ctrlSpace' } as const;
      if (e.ctrlKey && e.key === 'r') return { kind: 'key/ctrlR' } as const;
      if (e.ctrlKey && e.key === 'l') return { kind: 'key/ctrlL' } as const;
      if (e.ctrlKey && e.key === 'g') return { kind: 'key/ctrlG' } as const;
      switch (e.key) {
        case 'Tab':
          return { kind: 'key/tab' } as const;
        case 'ArrowUp':
          return { kind: 'key/arrowUp' } as const;
        case 'ArrowDown':
          return { kind: 'key/arrowDown' } as const;
        case 'Enter':
          return { kind: 'key/enter' } as const;
        case 'Escape':
          return { kind: 'key/escape' } as const;
        case 'ArrowRight':
        case 'End':
          if (state.rsearch) return { kind: 'key/acceptGhost' } as const;
          return state.caret === state.value.length && ghost ? ({ kind: 'key/acceptGhost' } as const) : null;
      }
      return null;
    })();
    if (a) {
      e.preventDefault();
      dispatch(a);
    }
  };

  return (
    <div className="shrink-0 border-t border-cs-border bg-cs-bg-2">
      {banner}
      {state.confirmPending ? (
        <CliConfirmBar
          text={state.confirmPending.text}
          cmd={state.confirmPending.cmd}
          onConfirm={() => {
            const text = state.confirmPending?.text;
            dispatch({ kind: 'confirm/cancel' });
            if (text && submitEnabled) onSubmit(text);
          }}
          onCancel={() => dispatch({ kind: 'confirm/cancel' })}
        />
      ) : null}
      {state.rsearch ? (
        <CliReverseSearch query={state.rsearch.query} match={rsearch.match} index={rsearch.index} total={rsearch.total} />
      ) : null}

      <div className="relative flex items-center gap-2 px-3 py-2">
        <span aria-hidden="true" className="shrink-0 font-mono text-[13px] text-cs-text-muted">
          {ECHO_GLYPH}
        </span>
        <div className="relative min-w-0 flex-1">
          <ConsolePalette
            open={open}
            parse={parse}
            items={items}
            activeId={state.activeId}
            chipsFor={chipsFor}
            detailFor={detailFor ? (item) => detailFor(item, state.ctx) : undefined}
            groupLabels={groupLabels}
            emptyText={emptyText}
            listboxId={listboxId}
            onApply={(item) => dispatch({ kind: 'item/apply', id: item.id })}
            onActivate={(item) => dispatch({ kind: 'item/activate', id: item.id })}
          />
          <div
            aria-hidden="true"
            data-testid="cli-ghost"
            className="pointer-events-none absolute inset-0 flex items-center whitespace-pre font-mono text-[13px]"
          >
            <span className="invisible">{state.value}</span>
            <span className="text-cs-text-dim">{ghost}</span>
          </div>
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded={open}
            aria-controls={listboxId}
            aria-activedescendant={open ? state.activeId || undefined : undefined}
            aria-label={ariaLabel}
            value={state.value}
            spellCheck={false}
            autoComplete="off"
            placeholder={placeholder}
            onChange={(e) => {
              const capped =
                maxBytes === undefined
                  ? { value: e.target.value, caret: null }
                  : capEditToBytes(state.value, e.target.value, maxBytes);
              dispatch({
                kind: 'value/change',
                value: capped.value,
                caret: capped.caret ?? e.target.selectionStart ?? capped.value.length,
              });
            }}
            onKeyUp={(e) => dispatch({ kind: 'caret/set', caret: e.currentTarget.selectionStart ?? 0 })}
            onClick={(e) => dispatch({ kind: 'caret/set', caret: e.currentTarget.selectionStart ?? 0 })}
            onKeyDown={onKeyDown}
            className="relative w-full bg-transparent font-mono text-[13px] text-cs-text caret-cs-accent outline-none placeholder:text-cs-text-dim"
          />
        </div>
        {airtime ? (
          <span className="flex shrink-0 items-center gap-1 font-mono text-[10px] tabular-nums text-cs-text-dim">
            <Radio size={10} aria-hidden="true" />
            {airtime}
          </span>
        ) : null}
        {queuedCount > 0 ? (
          <span className="shrink-0 font-mono text-[10px] text-cs-text-dim">{queuedCount} queued</span>
        ) : null}
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => dispatch({ kind: 'key/enter' })}
          className={cn(
            'shrink-0 rounded border border-cs-border px-3 py-1 text-[12px]',
            canSubmit ? 'bg-cs-accent-soft/30 text-cs-text hover:bg-cs-accent-soft/50' : 'text-cs-text-dim opacity-50',
          )}
        >
          Run
        </button>
      </div>
    </div>
  );
}
