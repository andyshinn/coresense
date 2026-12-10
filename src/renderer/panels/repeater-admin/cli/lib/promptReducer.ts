// The pure reducer over everything the keyboard touches. Making the keyboard a
// pure function is what makes it exhaustively testable without a DOM — the
// tricky interactions (navigated changes what Enter does, dismissed is a latch
// not a mirror of visibility, the history index shadows a saved draft, and
// reverse-search is modal) all live here. The reducer returns an OPTIONAL
// effect for the two things it does not own (the queue and the transcript);
// CliTab applies it. It calls suggest() itself, so callers keep no derived list
// in sync. The catalog is state too (`commands`, the repeater CLI's by
// default), so My Node's console runs this same reducer over its own commands.
import { CLI_COMMANDS, type CliCommand, type ConsoleCommand } from '../../../../../shared/repeater-cli/catalog';
import { commonPrefix } from './match';
import { parseCliLine, resolveCommand } from './parse';
import { type CliHistoryEntry, patchLastStatus, pushHistory } from './persistence';
import { applySuggestion, type CliSuggestCtx, type CliSuggestion, orderedSuggestions, suggest } from './suggest';

export interface CliPromptState<C extends ConsoleCommand = CliCommand> {
  value: string;
  caret: number;
  history: CliHistoryEntry[];
  histIndex: number; // -1 = not recalling
  draft: string; // saved on the first ArrowUp
  manualOpen: boolean;
  dismissed: boolean;
  navigated: boolean;
  activeId: string;
  rsearch: { query: string; index: number; restore: string } | null;
  confirmPending: { text: string; cmd: C } | null;
  ctx: CliSuggestCtx;
  /** The catalog every parse, suggestion and confirmation reads. */
  commands: readonly C[];
}

export type CliEffect = { kind: 'submit'; text: string } | { kind: 'clearTranscript' };

export type CliPromptAction<C extends ConsoleCommand = CliCommand> =
  | { kind: 'value/change'; value: string; caret: number }
  | { kind: 'caret/set'; caret: number }
  | { kind: 'key/ctrlSpace' }
  | { kind: 'key/arrowUp' }
  | { kind: 'key/arrowDown' }
  | { kind: 'key/tab' }
  | { kind: 'key/acceptGhost' } // → / End
  | { kind: 'key/enter' }
  | { kind: 'key/escape' }
  | { kind: 'key/ctrlR' }
  | { kind: 'key/ctrlG' }
  | { kind: 'key/ctrlL' }
  | { kind: 'item/apply'; id: string }
  | { kind: 'item/activate'; id: string } // pointer hover: highlight + show detail (does NOT arm Enter/Tab)
  | { kind: 'line/set'; text: string }
  | { kind: 'history/loaded'; history: CliHistoryEntry[] }
  | { kind: 'history/push'; entry: CliHistoryEntry }
  | { kind: 'history/patchStatus'; status: CliHistoryEntry['status'] }
  | { kind: 'ctx/setNodeValue'; key: string; value: string }
  | { kind: 'ctx/setRecent'; recent: string[] }
  | { kind: 'commands/set'; commands: readonly C[] }
  | { kind: 'rsearch/setQuery'; query: string }
  | { kind: 'confirm/cancel' }
  /** The hold-to-send completed: submit the held line and clear it, as Enter does. */
  | { kind: 'confirm/accept' };

// The catalog overload comes first, as in suggest().
export function initialPromptState<C extends ConsoleCommand>(
  ctx: Partial<CliSuggestCtx> & { commands: readonly C[] },
  history?: CliHistoryEntry[],
): CliPromptState<C>;
export function initialPromptState(ctx?: Partial<CliSuggestCtx>, history?: CliHistoryEntry[]): CliPromptState;
export function initialPromptState(
  ctx?: Partial<CliSuggestCtx> & { commands?: readonly ConsoleCommand[] },
  history: CliHistoryEntry[] = [],
): CliPromptState<ConsoleCommand> {
  return {
    value: '',
    caret: 0,
    history,
    histIndex: -1,
    draft: '',
    manualOpen: false,
    dismissed: false,
    navigated: false,
    activeId: '',
    rsearch: null,
    confirmPending: null,
    ctx: { recent: ctx?.recent ?? [], nodeValues: ctx?.nodeValues ?? {} },
    commands: ctx?.commands ?? CLI_COMMANDS,
  };
}

/** The palette items in DISPLAY order — the same order CliPalette renders — so
 *  ↑/↓ step to the next visual row and `[0]` is the first visible row. Every
 *  navigation, ghost, and selection path reads this one list, which is why the
 *  keyboard can never drift from what the eye sees. */
export function paletteItems<C extends ConsoleCommand>(s: CliPromptState<C>): CliSuggestion<C>[] {
  const { parse, items } = suggest(s.value, s.caret, { ...s.ctx, commands: s.commands });
  return orderedSuggestions(parse, items);
}

/** Derived, never stored. No `items.length > 0` term — a zero-item palette must
 *  still render §4.1's "press ↵ to send it raw" hint. */
export function isPaletteOpen<C extends ConsoleCommand>(s: CliPromptState<C>): boolean {
  return (s.manualOpen || (s.value.trim() !== '' && !s.dismissed)) && !s.rsearch && !s.confirmPending;
}

/** activeId invariant: whenever the item list changes and navigated is false,
 *  activeId is items[0].id. Nothing else initialises it. */
function reselect<C extends ConsoleCommand>(s: CliPromptState<C>): CliPromptState<C> {
  if (s.navigated) return s;
  return { ...s, activeId: paletteItems(s)[0]?.id ?? '' };
}

/** The ghost suffix: rendered only when the caret is at end and the top item's
 *  label prefix-matches the current token case-insensitively. Accepting appends
 *  only the suffix, preserving typed casing. */
export function ghostSuffix<C extends ConsoleCommand>(s: CliPromptState<C>): string {
  if (!isPaletteOpen(s) || s.caret !== s.value.length) return '';
  const top = paletteItems(s)[0];
  if (!top) return '';
  const token = parseCliLine(s.value, s.caret, s.commands).token;
  if (top.label.length > token.length && top.label.toLowerCase().startsWith(token.toLowerCase())) {
    return top.label.slice(token.length);
  }
  return '';
}

export function rsearchMatches(history: CliHistoryEntry[], query: string): CliHistoryEntry[] {
  const q = query.toLowerCase();
  const out: CliHistoryEntry[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (!q || history[i].text.toLowerCase().includes(q)) out.push(history[i]);
  }
  return out;
}

export function rsearchView<C extends ConsoleCommand>(
  s: CliPromptState<C>,
): {
  match: CliHistoryEntry | null;
  text: string | null;
  index: number;
  total: number;
} {
  if (!s.rsearch) return { match: null, text: null, index: 0, total: 0 };
  const matches = rsearchMatches(s.history, s.rsearch.query);
  const match = matches[s.rsearch.index] ?? null;
  return { match, text: match?.text ?? null, index: s.rsearch.index, total: matches.length };
}

function applyItem<C extends ConsoleCommand>(s: CliPromptState<C>, item: CliSuggestion<C>): CliPromptState<C> {
  const { value, caret } = applySuggestion(s.value, s.caret, item);
  const hasArgs = !!(item.cmd && (item.cmd.args || item.cmd.spec));
  // No-args → close; with-args → leave open so arg suggestions appear.
  return reselect({ ...s, value, caret, navigated: false, manualOpen: false, dismissed: !hasArgs, histIndex: -1 });
}

/** Load the current reverse-search match onto the line and leave the search.
 *  With no match, `miss` is the state to land in instead. */
function acceptRsearch<C extends ConsoleCommand>(s: CliPromptState<C>, miss: CliPromptState<C>): CliPromptState<C> {
  const { text } = rsearchView(s);
  if (text === null) return miss;
  return reselect({ ...s, value: text, caret: text.length, rsearch: null, navigated: false, dismissed: false });
}

/** Leave reverse-search, restoring the line it was opened over. */
function abortRsearch<C extends ConsoleCommand>(s: CliPromptState<C>): CliPromptState<C> {
  if (!s.rsearch) return s;
  const { restore } = s.rsearch;
  return reselect({ ...s, value: restore, caret: restore.length, rsearch: null });
}

/** Step the palette highlight one visual row, clamped at either end. */
function movePalette<C extends ConsoleCommand>(s: CliPromptState<C>, step: -1 | 1): CliPromptState<C> {
  const items = paletteItems(s);
  if (!items.length) return s;
  const cur = items.findIndex((i) => i.id === s.activeId);
  const next = Math.max(0, Math.min(items.length - 1, cur + step));
  return { ...s, activeId: items[next].id, navigated: true };
}

/** Put history entry `index` (0 = newest) on the line. */
function recallHistory<C extends ConsoleCommand>(s: CliPromptState<C>, index: number): CliPromptState<C> {
  const entry = s.history[s.history.length - 1 - index];
  return reselect({ ...s, value: entry.text, caret: entry.text.length, histIndex: index, navigated: false });
}

function clearLine<C extends ConsoleCommand>(s: CliPromptState<C>): CliPromptState<C> {
  return {
    ...s,
    value: '',
    caret: 0,
    histIndex: -1,
    draft: '',
    navigated: false,
    manualOpen: false,
    dismissed: false,
    activeId: '',
  };
}

export function cliPromptReducer<C extends ConsoleCommand>(
  s: CliPromptState<C>,
  a: CliPromptAction<C>,
): { state: CliPromptState<C>; effect?: CliEffect } {
  switch (a.kind) {
    case 'value/change':
      return {
        state: reselect({
          ...s,
          value: a.value,
          caret: a.caret,
          dismissed: false,
          manualOpen: false,
          histIndex: -1,
          navigated: false,
        }),
      };

    case 'caret/set':
      return { state: reselect({ ...s, caret: a.caret }) };

    case 'key/ctrlSpace':
      return { state: reselect({ ...s, manualOpen: !s.manualOpen, dismissed: false, navigated: false }) };

    case 'key/arrowUp': {
      if (s.rsearch) return { state: s }; // modal — swallowed
      if (isPaletteOpen(s)) return { state: movePalette(s, -1) };
      if (s.history.length === 0) return { state: s };
      const first = s.histIndex === -1;
      const index = Math.min(first ? 0 : s.histIndex + 1, s.history.length - 1);
      return { state: recallHistory({ ...s, draft: first ? s.value : s.draft, dismissed: true }, index) };
    }

    case 'key/arrowDown': {
      if (s.rsearch) return { state: s };
      if (isPaletteOpen(s)) return { state: movePalette(s, 1) };
      if (s.histIndex === -1) return { state: s };
      if (s.histIndex === 0) {
        return { state: reselect({ ...s, value: s.draft, caret: s.draft.length, histIndex: -1, navigated: false }) };
      }
      return { state: recallHistory(s, s.histIndex - 1) };
    }

    case 'key/tab': {
      if (s.rsearch) return { state: acceptRsearch(s, { ...s, rsearch: null }) };
      if (!isPaletteOpen(s)) return { state: reselect({ ...s, manualOpen: true, dismissed: false, navigated: false }) };
      const items = paletteItems(s);
      if (items.length === 0) return { state: s };
      if (items.length === 1) return { state: applyItem(s, items[0]) };
      if (s.navigated) return { state: applyItem(s, items.find((i) => i.id === s.activeId) ?? items[0]) };
      const prefix = commonPrefix(items);
      const parse = parseCliLine(s.value, s.caret, s.commands);
      if (prefix && prefix.length > parse.token.length) {
        const value = s.value.slice(0, parse.start) + prefix + s.value.slice(s.caret);
        return { state: reselect({ ...s, value, caret: parse.start + prefix.length, navigated: false }) };
      }
      return { state: { ...s, navigated: true } };
    }

    case 'key/acceptGhost': {
      if (s.rsearch) return { state: acceptRsearch(s, s) };
      const suffix = ghostSuffix(s);
      if (!suffix) return { state: s }; // caller falls through to native cursor move
      const value = s.value + suffix;
      return { state: reselect({ ...s, value, caret: value.length, navigated: false }) };
    }

    case 'key/enter': {
      if (s.rsearch) {
        const { text } = rsearchView(s);
        if (text === null) return { state: s };
        // A recalled destructive line still waits for the hold-to-send confirm.
        const recalled = resolveCommand(text, s.commands);
        if (recalled?.danger) {
          return {
            state: { ...s, rsearch: null, value: text, caret: text.length, confirmPending: { text, cmd: recalled } },
          };
        }
        return { state: clearLine({ ...s, rsearch: null }), effect: { kind: 'submit', text } };
      }
      if (isPaletteOpen(s) && s.navigated) {
        const sel = paletteItems(s).find((i) => i.id === s.activeId);
        return { state: sel ? applyItem(s, sel) : s };
      }
      const text = s.value.trim();
      if (text === '') return { state: s };
      const cmd = resolveCommand(text, s.commands);
      if (cmd?.danger) return { state: { ...s, confirmPending: { text, cmd } } };
      return { state: clearLine(s), effect: { kind: 'submit', text } };
    }

    case 'key/escape': {
      if (s.confirmPending) return { state: { ...s, confirmPending: null } };
      if (s.rsearch) return { state: abortRsearch(s) };
      if (isPaletteOpen(s)) return { state: { ...s, manualOpen: false, dismissed: true } };
      return { state: { ...s, value: '', caret: 0, histIndex: -1, navigated: false } };
    }

    case 'key/ctrlR': {
      if (s.rsearch) {
        const total = rsearchMatches(s.history, s.rsearch.query).length;
        if (total === 0) return { state: s };
        return { state: { ...s, rsearch: { ...s.rsearch, index: Math.min(s.rsearch.index + 1, total - 1) } } };
      }
      return { state: { ...s, rsearch: { query: '', index: 0, restore: s.value } } };
    }

    case 'key/ctrlG':
      return { state: abortRsearch(s) };

    case 'key/ctrlL':
      return { state: s, effect: { kind: 'clearTranscript' } };

    case 'item/apply': {
      const item = paletteItems(s).find((i) => i.id === a.id);
      return { state: item ? applyItem(s, item) : s };
    }

    // Pointer hover moves the highlight and detail pane to the row, but does NOT
    // arm Enter/Tab: `navigated` is left untouched, so an incidental hover (the
    // mouse crossing a row on its way elsewhere) can never change what Enter
    // does — only a deliberate ↑/↓ or a click makes a "real" selection. Keeping
    // navigated out of this also makes it path-independent: hovering the already
    // active row and hovering away-and-back both leave the same state. No-op if
    // the palette is closed, the row is already active, or the id is stale (the
    // list changed under an in-flight hover event).
    case 'item/activate': {
      if (!isPaletteOpen(s) || s.activeId === a.id) return { state: s };
      if (!paletteItems(s).some((i) => i.id === a.id)) return { state: s };
      return { state: { ...s, activeId: a.id } };
    }

    case 'line/set':
      return {
        state: reselect({
          ...s,
          value: a.text,
          caret: a.text.length,
          histIndex: -1,
          navigated: false,
          dismissed: false,
          manualOpen: false,
        }),
      };

    case 'history/loaded':
      return { state: { ...s, history: a.history, histIndex: -1 } };

    case 'history/push':
      return { state: { ...s, history: pushHistory(s.history, a.entry), histIndex: -1 } };

    case 'history/patchStatus':
      return { state: { ...s, history: patchLastStatus(s.history, a.status) } };

    case 'ctx/setNodeValue':
      return { state: reselect({ ...s, ctx: { ...s.ctx, nodeValues: { ...s.ctx.nodeValues, [a.key]: a.value } } }) };

    case 'commands/set':
      if (a.commands === s.commands) return { state: s };
      return { state: reselect({ ...s, commands: a.commands }) };

    case 'ctx/setRecent':
      return { state: reselect({ ...s, ctx: { ...s.ctx, recent: a.recent } }) };

    case 'rsearch/setQuery':
      if (!s.rsearch) return { state: s };
      return { state: { ...s, rsearch: { ...s.rsearch, query: a.query, index: 0 } } };

    case 'confirm/cancel':
      return { state: { ...s, confirmPending: null } };

    case 'confirm/accept': {
      if (!s.confirmPending) return { state: s };
      const { text } = s.confirmPending;
      const next = { ...s, confirmPending: null };
      // A line typed since the confirm opened is a new draft: keep it.
      return { state: s.value.trim() === text ? clearLine(next) : next, effect: { kind: 'submit', text } };
    }
  }
}
