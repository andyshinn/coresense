import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { clamp } from '../../../../shared/math';
import type { ConsoleCommand } from '../../../../shared/repeater-cli/catalog';
import { KbdHints } from './KbdHints';
import type { CliParse } from './lib/parse';
import { type CliGroupLabels, type CliSuggestion, groupSuggestions, REPEATER_GROUP_LABELS } from './lib/suggest';

// The suggestion popover over the prompt, shared by the repeater CLI and My
// Node's console. What a command's chips say and what the detail pane shows
// come from the caller (chipsFor, detailFor).

const DETAIL_W = 250;
const DETAIL_MIN = 560; // below this the two-pane detail folds to inline
const LIST_MAX_H = 302;
// Palette width follows the room right of the prompt, inside these bounds.
const PALETTE_MIN_W = 380;
const PALETTE_MAX_W = 660;
const PALETTE_EDGE_GAP = 20; // kept clear of the window's right edge

// Stable id for the listbox so Task 4's prompt input can own the authoritative
// aria-activedescendant/aria-controls pair (the FOCUSED element must own it).
export const CLI_PALETTE_LISTBOX_ID = 'cli-palette-listbox';

export interface ConsolePaletteProps<C extends ConsoleCommand> {
  open: boolean;
  parse: CliParse<C>;
  items: CliSuggestion<C>[];
  activeId: string;
  onApply: (item: CliSuggestion<C>) => void;
  onActivate?: (item: CliSuggestion<C>) => void;
  /** Tags shown on a command's row, blockers first. */
  chipsFor?: (cmd: C) => ConsoleChip[];
  /** The side pane for the highlighted row; none when omitted. */
  detailFor?: (item: CliSuggestion<C>) => ReactNode;
  groupLabels?: CliGroupLabels;
  /** Shown when nothing matches. */
  emptyText?: string;
  listboxId?: string;
}

export interface ConsoleChip {
  key: string;
  label: string;
  title: string;
  className: string;
}

function Highlight({ text, ranges }: { text: string; ranges?: [number, number][] }) {
  if (!ranges || ranges.length === 0) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let i = 0;
  ranges.forEach(([a, b]) => {
    if (a > i) out.push(<span key={`p${a}`}>{text.slice(i, a)}</span>);
    out.push(
      <span key={`m${a}`} className="text-cs-accent">
        {text.slice(a, b)}
      </span>,
    );
    i = b;
  });
  if (i < text.length) out.push(<span key="t">{text.slice(i)}</span>);
  return <>{out}</>;
}

function useWidth(anchor: React.RefObject<HTMLDivElement | null>): number {
  const [width, setWidth] = useState(420);
  useLayoutEffect(() => {
    const measure = () => {
      const el = anchor.current;
      if (!el) return;
      const available = window.innerWidth - el.getBoundingClientRect().left;
      setWidth(clamp(available - PALETTE_EDGE_GAP, PALETTE_MIN_W, PALETTE_MAX_W));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [anchor]);
  return width;
}

function Row<C extends ConsoleCommand>({
  item,
  selected,
  chipsFor,
  onApply,
  onActivate,
}: {
  item: CliSuggestion<C>;
  selected: boolean;
  chipsFor?: (cmd: C) => ConsoleChip[];
  onApply: (i: CliSuggestion<C>) => void;
  onActivate?: (i: CliSuggestion<C>) => void;
}) {
  const chips = item.cmd && chipsFor ? chipsFor(item.cmd) : [];
  return (
    <button
      type="button"
      role="option"
      id={item.id}
      aria-selected={selected}
      // Hover activates the row like ↑/↓ do, so the detail pane shows its docs
      // before any click. onMouseEnter (not onMouseMove) keeps it to one event
      // per row entry; keyboard nav over a stationary mouse never re-fires it.
      onMouseEnter={() => onActivate?.(item)}
      // onMouseDown + preventDefault: onClick would blur the prompt first.
      onMouseDown={(e) => {
        e.preventDefault();
        onApply(item);
      }}
      className={cn(
        'flex w-full cursor-pointer items-start gap-2 rounded-sm px-2 py-1.5 text-left',
        item.serialOnly && 'opacity-50',
        selected ? 'bg-cs-bg-3' : 'hover:bg-cs-bg-3',
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-1.5">
          <span className="shrink-0 whitespace-nowrap font-mono text-[12.5px] text-cs-text">
            <Highlight text={item.label} ranges={item.ranges} />
          </span>
          {item.cmd?.spec ? <span className="truncate font-mono text-[11px] text-cs-text-dim">{item.cmd.spec}</span> : null}
        </span>
        {item.kind !== 'command' ? (
          <span className="mt-0.5 block truncate text-[11px] leading-snug text-cs-text-dim">{item.desc}</span>
        ) : null}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        {item.meta && item.kind !== 'command' ? (
          <span className="rounded-sm bg-cs-bg-3 px-1 font-mono text-[9px] uppercase leading-[15px] tracking-wider text-cs-text-muted">
            {item.meta}
          </span>
        ) : null}
        {chips.map((c) => (
          <span
            key={c.key}
            title={c.title}
            className={cn(
              'shrink-0 rounded-sm px-1 font-mono text-[9px] uppercase leading-[15px] tracking-wider',
              c.className,
            )}
          >
            {c.label}
          </span>
        ))}
      </span>
    </button>
  );
}

export function ConsolePalette<C extends ConsoleCommand>({
  open,
  parse,
  items,
  activeId,
  onApply,
  onActivate,
  chipsFor,
  detailFor,
  groupLabels = REPEATER_GROUP_LABELS,
  emptyText = 'No command matches — press ↵ to send it raw.',
  listboxId = CLI_PALETTE_LISTBOX_ID,
}: ConsolePaletteProps<C>) {
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const width = useWidth(anchorRef);
  const twopane = width >= DETAIL_MIN;
  const groups = groupSuggestions(parse, items, groupLabels);
  // Fall back to the first RENDERED row (groups[0].items[0]), not items[0], so
  // the default highlight matches the top visual row even when grouping reorders.
  const active = items.find((i) => i.id === activeId) ?? groups[0]?.items[0] ?? null;
  const header = parse.mode === 'arg' ? 'Values' : 'Commands';
  const subhead = parse.mode === 'arg' ? parse.cmd.args?.[parse.argIndex]?.name : undefined;
  const detail = active && detailFor ? detailFor(active) : null;

  // Follow the keyboard: keep the active row visible when ↑/↓ move the selection
  // past the scroll window. block:'nearest' scrolls the listbox the minimal
  // amount and is a no-op when the row is already visible — so hovering (which
  // lands on an already-visible row) never yanks the list. Rows carry id=item.id
  // (getElementById tolerates the ':'/space in the id that querySelector would not).
  const activeOptionId = active?.id;
  useLayoutEffect(() => {
    if (!open || !activeOptionId) return;
    document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeOptionId]);

  return (
    <Popover open={open}>
      <PopoverAnchor asChild>
        <div ref={anchorRef} className="pointer-events-none absolute top-0" style={{ left: 8, right: 8, height: 1 }} />
      </PopoverAnchor>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        avoidCollisions={false}
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        className="overflow-hidden border-cs-border-strong bg-cs-bg-2 p-0 shadow-2xl"
        style={{ width }}
      >
        <div className="flex items-center gap-2 border-b border-cs-border px-2.5 py-1.5">
          <span className="text-[10px] font-medium uppercase tracking-wider text-cs-text-dim">{header}</span>
          {subhead ? <span className="font-mono text-[10px] text-cs-accent">{subhead}</span> : null}
          <span className="font-mono text-[10px] tabular-nums text-cs-text-dim">{items.length}</span>
          <span className="flex-1" />
          <span className="flex items-center gap-2.5 text-[10px] text-cs-text-dim">
            <KbdHints
              items={[
                ['↹', 'complete'],
                ['↑↓', 'move'],
                ['↵', 'run'],
                ['esc', 'dismiss'],
              ]}
            />
          </span>
        </div>
        <div className="flex">
          <div
            id={listboxId}
            role="listbox"
            aria-label={header}
            aria-activedescendant={active?.id || undefined}
            tabIndex={-1}
            className="min-w-0 flex-1 overflow-y-auto p-1"
            style={{ maxHeight: LIST_MAX_H }}
          >
            {items.length === 0 ? (
              <div className="px-3 py-6 text-center text-[12px] text-cs-text-dim">{emptyText}</div>
            ) : (
              groups.map((g, gi) => (
                // biome-ignore lint/a11y/useSemanticElements: visual heading group in the listbox, not a form fieldset
                <div key={g.name ?? `g${gi}`} role="group" aria-label={g.name ?? undefined}>
                  {g.name ? (
                    <div
                      data-group-heading
                      className="px-2 pb-0.5 pt-1.5 text-[10px] uppercase tracking-wider text-cs-text-dim"
                    >
                      {g.name}
                    </div>
                  ) : null}
                  {g.items.map((i) => (
                    <Row
                      key={i.id}
                      item={i}
                      selected={!!active && active.id === i.id}
                      chipsFor={chipsFor}
                      onApply={onApply}
                      onActivate={onActivate}
                    />
                  ))}
                </div>
              ))
            )}
          </div>
          {twopane && detail ? (
            <div
              className="shrink-0 overflow-y-auto border-l border-cs-border bg-cs-bg p-3"
              style={{ width: DETAIL_W, maxHeight: LIST_MAX_H }}
            >
              {detail}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
