import { Check, CircleExclamationPoint, Clock, Send } from 'lucide-react';
import type { ReactNode } from 'react';
import { firstPathStats, type PathStats } from '../../shared/messagePath';
import type { Message, MessageStyle, TimeFormatPref } from '../../shared/types';
import { DeleteConfirmPopover } from '../features/message-actions/DeleteConfirmPopover';
import { MessageQuickBar } from '../features/message-actions/MessageQuickBar';
import { useIdentityHash } from '../hooks/useIdentityHash';
import { isKnownHashMode } from '../lib/hopWarmth';
import { fmtMessageTime, fmtMessageTimeTitle } from '../lib/time';
import { cn } from '../lib/utils';
import type { BlockSenderDialogPrefill } from './BlockSenderDialog';
import { ColoredUsername } from './ColoredUsername';
import { ContactAvatar } from './ContactAvatar';
import { HopBadge } from './HopBadge';
import { MessageBody } from './MessageBody';
import { EntryContextMenu } from './menuEntries';
import { PathHashBadge } from './PathHashBadge';
import { RssiChip } from './RssiChip';

export interface MessageItemProps {
  message: Message;
  isSelf: boolean;
  /** Density — the caller decides which setting feeds this (conversation vs Unreads). */
  style: MessageStyle;
  /** Caller-resolved display name; '' ⇒ no sender shown (self / unknown). */
  senderName: string;
  timeFormat: TimeFormatPref;
  // Interactivity — all optional. Absent (no onSelect) ⇒ static, non-button
  // container, used by the Unreads triage previews.
  selected?: boolean;
  /** Briefly applies a pulsing background to mark a search-jump landing. */
  flash?: boolean;
  onSelect?: () => void;
  /** Raw right-click handler, for rows that must swallow it without a menu. */
  onContextMenu?: (e: React.MouseEvent) => void;
  /** Right-click menu on the message box: `content` is the items element (only
   *  mounted while open — see EntryContextMenu), `onOpenChange` reports the
   *  menu opening and closing so the list can drop its hover bars. */
  contextMenu?: { content: ReactNode; onOpenChange: (open: boolean) => void };
  onReply?: (name: string) => void;
  onReact?: (name: string, emoji: string) => void;
  /** Absent for static previews (Unreads) that render no quick bar/action menu. */
  onBlock?: (prefill: BlockSenderDialogPrefill) => void;
  /** True while the conversation's right-click menu is open anywhere in the
   *  list. The menu is drawn at the cursor — which is still inside the row that
   *  spawned it, so `group-hover` keeps the quick bar up and the two overlap.
   *  Suppressed list-wide, not just on the owning row, because the menu can be
   *  drawn over neighbours the cursor then travels across. */
  contextMenuOpen?: boolean;
  onMacro?: (name: string, text: string) => void;
  /** Retry a failed send. Forwarded as-is rather than wrapped like onBlock:
   *  the overflow menu shows "Re-send" only when this is non-null. */
  onResend?: (m: Message) => void;
  /** False where kept history is read-only: an interactive row then mounts no
   *  delete confirmation. Defaults to true. */
  canDelete?: boolean;
}

const STATE_LABEL: Record<Message['state'], string> = {
  sending: 'sending…',
  sent: '',
  heard: '',
  ack: 'ack',
  failed: 'failed',
  received: '',
};

/**
 * The single, density-driven message presentation shared by the channel/DM
 * conversation list (via MessageList's ItemRow) and the Unreads triage previews. Rich
 * shows avatar + sender header + bubble + meta; compact is one inline line with
 * the sender in front. Both densities show hop count + path-hash mode (from the
 * first path seen) next to the timestamp; our own sent messages show no hop
 * count (#59, see firstPathStats). Interactivity is opt-in: callers that
 * pass `onSelect` get a clickable, selectable row; Unreads passes none and gets
 * a static container.
 */
export function MessageItem({
  message,
  isSelf,
  style,
  senderName,
  timeFormat,
  selected = false,
  flash,
  onSelect,
  onContextMenu,
  contextMenu,
  onReply,
  onReact,
  onBlock,
  contextMenuOpen,
  onMacro,
  onResend,
  canDelete = true,
}: MessageItemProps) {
  const interactive = onSelect != null;
  const showSenderHeaderRich = style === 'rich' && !isSelf && senderName !== '';
  const showSenderInlineCompact = style === 'compact' && !isSelf && senderName !== '';
  const stats = firstPathStats(message);
  // One resolution per row, shared by the author name and the avatar, so the
  // two always agree on a person's colour.
  const identity = useIdentityHash(message.fromPublicKeyHex, senderName);

  const boxClass = cn(
    'w-full rounded-md border px-2 py-1 text-left transition-colors',
    style === 'compact' ? 'flex items-baseline gap-2' : 'flex gap-2',
    interactive
      ? selected
        ? 'cursor-pointer border-cs-accent bg-cs-accent-soft/15'
        : // Highlight follows group-hover (not the box's own :hover) so it
          // persists while the cursor is over the overhanging quick-action bar,
          // which is a descendant of the .group wrapper but sits outside the box.
          'cursor-pointer border-transparent group-hover:border-cs-border group-hover:bg-cs-bg-2'
      : 'border-transparent',
  );

  const content =
    style === 'compact' ? (
      <>
        <span
          title={fmtMessageTimeTitle(message, timeFormat)}
          className="shrink-0 font-mono text-[10px] text-cs-text-dim tabular-nums"
        >
          {fmtMessageTime(message.ts, timeFormat)}
        </span>
        {showSenderInlineCompact && (
          <span className="shrink-0">
            <ColoredUsername name={senderName} identity={identity} />
          </span>
        )}
        <span className="min-w-0 flex-1 text-sm leading-snug text-cs-text whitespace-pre-wrap wrap-break-word">
          <MessageBody body={message.body} />
        </span>
        <TrailingMeta message={message} stats={stats} />
      </>
    ) : (
      <>
        {showSenderHeaderRich && (
          <div className="flex flex-col items-center gap-1">
            <ContactAvatar name={senderName} identity={identity} size="sm" className="mt-0.5" />
          </div>
        )}
        <div className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
          {showSenderHeaderRich && <ColoredUsername name={senderName} identity={identity} />}
          <div
            className={cn(
              'max-w-full rounded-md px-2.5 py-1 text-sm whitespace-pre-wrap wrap-break-word',
              isSelf ? 'bg-cs-accent-soft/40 text-cs-text' : 'bg-cs-bg-3 text-cs-text',
            )}
          >
            <MessageBody body={message.body} />
          </div>
          <div className="flex flex-row items-center gap-2 font-mono text-[10px] text-cs-text-dim">
            <span title={fmtMessageTimeTitle(message, timeFormat)}>{fmtMessageTime(message.ts, timeFormat)}</span>
            <StateChip message={message} />
            <PathStatsMeta stats={stats} />
            {/* TODO: nothing writes meta.rssi yet; this lights up once the pending meshcore-ts RSSI work lands. */}
            {message.meta?.rssi != null && <RssiChip rssi={message.meta.rssi} showHops={false} />}
          </div>
        </div>
      </>
    );

  const interactiveBox = (
    // biome-ignore lint/a11y/useSemanticElements: cannot be a <button> because MentionPill renders a nested button
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onContextMenu={onContextMenu}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect?.();
        }
      }}
      className={boxClass}
    >
      {content}
    </div>
  );

  return (
    <div
      data-testid={interactive ? 'message-row' : undefined}
      className="group relative px-3 py-0.5"
      data-flash={flash ? 'true' : undefined}
    >
      {/* Unmounted rather than hidden while the context menu is open: the quick
          bar's own popovers render in portals, so dimming the pill would leave
          an open emoji picker or overflow menu on screen beside the menu. */}
      {interactive && onReact && !contextMenuOpen && (
        <MessageQuickBar
          message={message}
          isSelf={isSelf}
          senderName={senderName}
          onReact={onReact}
          onReply={(name) => onReply?.(name)}
          onBlock={(prefill) => onBlock?.(prefill)}
          onMacro={onMacro}
          onResend={onResend}
        />
      )}
      {interactive && canDelete && (
        <DeleteConfirmPopover messageId={message.id} conversationKey={message.key} preview={message.body} />
      )}
      {interactive ? (
        contextMenu ? (
          <EntryContextMenu content={contextMenu.content} onOpenChange={contextMenu.onOpenChange}>
            {interactiveBox}
          </EntryContextMenu>
        ) : (
          interactiveBox
        )
      ) : (
        <div className={boxClass}>{content}</div>
      )}
    </div>
  );
}

/** Trailing meta for the compact one-line layout: state + path stats (the
 *  timestamp leads the line, so it isn't repeated here). Renders nothing when
 *  there's neither a non-received state nor path data. */
function TrailingMeta({ message, stats }: { message: Message; stats: PathStats }) {
  const hasPath = stats.hops != null || isKnownHashMode(stats.hashMode);
  if (message.state === 'received' && !hasPath) return null;
  return (
    <div className="flex shrink-0 flex-row items-center gap-2 font-mono text-[10px] text-cs-text-dim">
      <StateChip message={message} />
      <PathStatsMeta stats={stats} />
    </div>
  );
}

/** Hop count and path-hash mode as a badge pair. Renders nothing when neither
 *  is known. The hop badge is unfilled and the hash badge filled, which is what
 *  keeps them legible side by side. `stats.hashMode` is never `HASH_MODE_UNKNOWN`
 *  (0) here in practice: that sentinel is only stamped by `HeardVia`'s
 *  synthesized paths, which feed `PathItem` alone, and the protocol library
 *  rejects `hashSize === 4` at decode — so this call site only ever sees
 *  `null | 1 | 2 | 3`. Not worth a test for the unreachable `0` case. */
function PathStatsMeta({ stats }: { stats: PathStats }) {
  if (stats.hops == null && !isKnownHashMode(stats.hashMode)) return null;
  return (
    <span className="inline-flex items-center gap-1.5">
      <HopBadge hops={stats.hops} hashMode={stats.hashMode} />
      {isKnownHashMode(stats.hashMode) && <PathHashBadge bytes={stats.hashMode} />}
    </span>
  );
}

function StateChip({ message }: { message: Message }) {
  const state = message.state;
  if (state === 'received') return null;
  // Once we've heard ≥1 relay, the green ✓×N counter replaces the envelope.
  const heardCount = state === 'heard' ? (message.meta?.paths?.length ?? 0) : 0;
  const showHeardCounter = heardCount > 0;
  const Icon = showHeardCounter
    ? null
    : state === 'sending'
      ? Clock
      : state === 'sent' || state === 'heard'
        ? Send
        : state === 'ack'
          ? Check
          : CircleExclamationPoint;
  const label = STATE_LABEL[state];
  return (
    <span
      data-testid="message-state"
      data-state={state}
      data-heard={showHeardCounter ? heardCount : undefined}
      className={cn(
        'inline-flex items-center gap-1',
        state === 'failed' && 'text-cs-danger',
        state === 'ack' && 'text-cs-online',
      )}
    >
      {Icon && <Icon size={10} aria-hidden="true" />}
      {label && <span>{label}</span>}
      {showHeardCounter && (
        <span
          className="inline-flex items-center gap-0.5 text-cs-online"
          title={`Heard by ${heardCount} repeater${heardCount === 1 ? '' : 's'}`}
        >
          <Check size={10} aria-hidden="true" />×{heardCount}
        </span>
      )}
    </span>
  );
}
