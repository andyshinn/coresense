import { ChevronDown, ChevronUp, Eraser, SquareTerminal } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DragResizeHandle } from '@/components/DragResizeHandle';
import { Kbd } from '@/components/ui/kbd';
import { cn } from '@/lib/utils';
import { byId, type ShortcutId } from '../../../shared/shortcuts';
import { toCaps } from '../../../shared/shortcuts-format';
import { NODE_CONSOLE_HEIGHT } from '../../../shared/types';
import { apiConsolePort } from '../../features/node-console/port';
import { cliSupported, needsCliMessage } from '../../features/node-console/radioCli';
import { consoleCommands, NO_RADIO_MESSAGE } from '../../features/node-console/registry';
import type { ConsoleState, NodeCommand } from '../../features/node-console/types';
import { type NodeConsoleEntry, useNodeConsole } from '../../features/node-console/useNodeConsole';
import { useApiClient } from '../../lib/apiClientContext';
import { rendererPlatform } from '../../lib/shortcut-selectors';
import { useStore } from '../../lib/store';
import { ConsolePrompt } from '../repeater-admin/cli/ConsolePrompt';
import { ECHO_GLYPH, statusGlyph } from '../repeater-admin/cli/ConsoleRow';
import { ConsoleTranscript } from '../repeater-admin/cli/ConsoleTranscript';
import { KbdHints } from '../repeater-admin/cli/KbdHints';
import type { CliGroupLabels } from '../repeater-admin/cli/lib/suggest';

const GROUP_LABELS: CliGroupLabels = { recent: 'Recent', serialOnly: 'Unavailable' };
const HELP_HINT = 'help lists every command';
const EMPTY_TEXT = 'No matching command. Type help to list every command.';

/** The bar's height collapsed, and the drawer's header height expanded. */
const BAR_PX = 36;
/** The drawer never takes more of the page than this, so the cards stay. */
const PAGE_SHARE = 0.75;

/** A chord as the help overlay shows it, from the shortcut registry. */
const chordCaps = (id: ShortcutId) => toCaps(byId(id).chords[0], rendererPlatform()).join('');

/** The tallest the drawer can be drawn in its page right now: the store's
 *  bound, or three quarters of the page if that is less. Follows the page as
 *  the window resizes, so a drag never runs past what's drawn. */
function usePageMax(rootRef: React.RefObject<HTMLElement | null>): number {
  const [max, setMax] = useState<number>(NODE_CONSOLE_HEIGHT.max);
  useEffect(() => {
    const page = rootRef.current?.parentElement;
    if (!page || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const h = page.clientHeight;
      // Unlaid out (0) says nothing about the space; keep the store's bound.
      if (h <= 0) return;
      setMax(Math.max(NODE_CONSOLE_HEIGHT.min, Math.min(NODE_CONSOLE_HEIGHT.max, Math.floor(h * PAGE_SHARE))));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(page);
    return () => ro.disconnect();
  }, [rootRef]);
  return max;
}

/** Only the fields the catalog reads; the commands read the store fresh when they run. */
function consoleStateFor(connected: boolean, firmwareVerCode: number, firmwareVersion: string): ConsoleState {
  const s = useStore.getState();
  return {
    connected,
    deviceInfo: { ...s.deviceInfo, firmwareVerCode, firmwareVersion },
    deviceIdentity: s.deviceIdentity,
    radioSettings: s.radioSettings,
    radioLimits: s.radioLimits,
  };
}

function TranscriptEmpty() {
  return (
    <div className="px-4 py-4">
      <p className="text-[13px] text-cs-text-muted" style={{ textWrap: 'pretty' }}>
        Commands run on your radio: the app's own, and on firmware 1.18+ the radio's CLI.{' '}
        <code className="rounded bg-cs-bg-3 px-1 py-0.5 font-mono text-[12px] text-cs-text">help</code> lists every command.
      </p>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-cs-text-muted">
        <KbdHints
          items={[
            ['⌃Space', 'suggestions'],
            ['↹', 'complete'],
            ['↑', 'previous'],
            [chordCaps('cliReverseSearch'), 'reverse search'],
            [chordCaps('cliClear'), 'clear'],
          ]}
        />
      </div>
    </div>
  );
}

/** The newest command and the first line of its result, for the collapsed bar. */
function LastResult({ entries }: { entries: NodeConsoleEntry[] }) {
  const last = [...entries].reverse().find((e) => e.kind !== 'info');
  if (!last) return <span className="truncate text-[12px] text-cs-text-muted">{HELP_HINT}</span>;
  const glyph = statusGlyph(last);
  const firstLine = last.reply?.split('\n')[0] ?? '';
  return (
    <span data-testid="console-last-result" className="flex min-w-0 items-baseline gap-2 font-mono text-[12px]">
      <span aria-hidden="true" className="shrink-0 text-cs-accent">
        {ECHO_GLYPH}
      </span>
      <span className="shrink-0 text-cs-text">{last.text}</span>
      {glyph ? (
        <span aria-hidden="true" className={cn('shrink-0', glyph.className)}>
          {glyph.char}
        </span>
      ) : null}
      {firstLine ? <span className="min-w-0 truncate text-cs-text-muted">{firstLine}</span> : null}
    </span>
  );
}

interface Props {
  /** Null until the radio's key is known; history then lasts this session only. */
  ownerKey: string | null;
  connected: boolean;
}

/**
 * My node's console: a drawer at the foot of the page. Collapsed it is a 36 px
 * bar with the last result; expanded it holds the shared transcript and
 * prompt, and its top edge resizes it. ⌃` toggles it (see shortcuts.ts).
 */
export function NodeConsole({ ownerKey, connected }: Props) {
  const client = useApiClient();
  const port = useMemo(() => (client ? apiConsolePort(client) : null), [client]);
  const open = useStore((s) => s.ui.nodeConsole.open);
  const height = useStore((s) => s.ui.nodeConsole.height);
  const setOpen = useStore((s) => s.setNodeConsoleOpen);
  const setHeight = useStore((s) => s.setNodeConsoleHeight);
  const firmwareVerCode = useStore((s) => s.deviceInfo.firmwareVerCode);
  const firmwareVersion = useStore((s) => s.deviceInfo.firmwareVersion);
  // The radio's CLI joins the catalog on firmware 1.18+; before that it is listed as unavailable.
  const cliState = useMemo(
    () => consoleStateFor(connected, firmwareVerCode, firmwareVersion),
    [connected, firmwareVerCode, firmwareVersion],
  );
  const commands = useMemo(() => consoleCommands(cliState), [cliState]);
  const console_ = useNodeConsole({ ownerKey, port, commands });

  const rootRef = useRef<HTMLElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(open);
  // Opening puts the caret on the prompt; closing with focus inside hands it to
  // the toggle, so it doesn't fall to the page.
  useEffect(() => {
    if (wasOpen.current === open) return;
    wasOpen.current = open;
    const root = rootRef.current;
    if (!root) return;
    if (open) root.querySelector<HTMLInputElement>('input[role="combobox"]')?.focus();
    else if (root.contains(document.activeElement)) toggleRef.current?.focus();
  }, [open]);

  const chord = chordCaps('toggleNodeConsole');
  const pageMax = usePageMax(rootRef);
  // What is drawn: a height stored in a taller window is shown at the page's cap.
  const drawn = Math.min(height, pageMax);

  return (
    <section
      ref={rootRef}
      aria-label="Node console"
      data-testid="node-console"
      data-open={open}
      className="relative flex shrink-0 flex-col border-t border-cs-border bg-cs-bg-2"
      // The CSS cap is a backstop for the frame between a window resize and the
      // observer's next measurement.
      style={open ? { height: drawn, maxHeight: `${PAGE_SHARE * 100}%` } : { height: BAR_PX }}
    >
      {open ? (
        <DragResizeHandle
          data-testid="node-console-resize"
          aria-label="Resize console"
          edge="top"
          size={drawn}
          min={NODE_CONSOLE_HEIGHT.min}
          max={pageMax}
          onChange={setHeight}
          className="absolute -top-1 left-0 z-10 h-2 w-full"
        />
      ) : null}
      <header className="flex h-9 shrink-0 items-center gap-2 px-3">
        <SquareTerminal aria-hidden="true" className="size-3.5 shrink-0 text-cs-accent" />
        <h2 className="section-title shrink-0 text-cs-text">Console</h2>
        {open ? (
          <span className="min-w-0 truncate text-[11px] text-cs-text-muted">{HELP_HINT}</span>
        ) : (
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="flex min-w-0 flex-1 items-center rounded px-1 text-left hover:bg-cs-bg-3 focus-visible:outline-2 focus-visible:outline-cs-accent"
          >
            <span className="sr-only">Expand console. Last result: </span>
            <LastResult entries={console_.entries} />
          </button>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {open ? (
            <button
              type="button"
              onClick={console_.clear}
              disabled={console_.entries.length === 0}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-cs-text-muted hover:bg-cs-bg-3 hover:text-cs-text disabled:opacity-50 disabled:hover:bg-transparent"
            >
              <Eraser aria-hidden="true" className="size-3" />
              Clear
            </button>
          ) : null}
          <Kbd>{chord}</Kbd>
          <button
            ref={toggleRef}
            type="button"
            aria-label={open ? 'Collapse console' : 'Expand console'}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="rounded p-1 text-cs-text-muted hover:bg-cs-bg-3 hover:text-cs-text focus-visible:outline-2 focus-visible:outline-cs-accent"
          >
            {open ? (
              <ChevronDown aria-hidden="true" className="size-3.5" />
            ) : (
              <ChevronUp aria-hidden="true" className="size-3.5" />
            )}
          </button>
        </div>
      </header>
      {/* Kept mounted while collapsed, so a half-typed line survives. */}
      <div hidden={!open} className="min-h-0 flex-1 border-t border-cs-border">
        <div className="flex h-full min-h-0 flex-col bg-cs-bg-1">
          <ConsoleTranscript<NodeCommand>
            entries={console_.entries}
            empty={<TranscriptEmpty />}
            onCancel={console_.cancel}
            statusGlyphs
          />
          <ConsolePrompt<NodeCommand>
            history={console_.history}
            ctx={console_.ctx}
            commands={commands}
            submitEnabled={connected}
            banner={
              connected && cliSupported(cliState) ? null : (
                <div className="border-b border-cs-border px-3 py-1.5 text-[12px] text-cs-text-muted">
                  {connected ? `${needsCliMessage(cliState)}. The app's own commands still work.` : NO_RADIO_MESSAGE}
                </div>
              )
            }
            groupLabels={GROUP_LABELS}
            emptyText={EMPTY_TEXT}
            placeholder={`Type a command — ${HELP_HINT}`}
            ariaLabel="Node console command"
            queuedCount={console_.queuedCount}
            onSubmit={console_.submit}
            onClearTranscript={console_.clear}
          />
        </div>
      </div>
    </section>
  );
}
