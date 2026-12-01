import { type CSSProperties, useCallback, useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';

export interface DragResizeHandleProps {
  /** The current size along the drag axis, in px. */
  size: number;
  onChange: (size: number) => void;
  min: number;
  max: number;
  /** Which edge of the resized box the handle sits on. The box grows as the
   *  pointer moves away from it: leftward for 'left', upward for 'top'. */
  edge: 'left' | 'top';
  className?: string;
  style?: CSSProperties;
  /** What the handle resizes, for assistive tech ("Resize right rail"). */
  'aria-label': string;
  'data-testid'?: string;
}

/** A drag handle on one edge of a resizable box; clamps the size and cancels
 *  on Esc. Shared by the right rail (left edge) and My node's console (top).
 *
 *  `onChange` is usually a store write that reconciles a whole region. A
 *  pointing device reports moves considerably faster than the compositor
 *  paints (high-polling mice fire several per frame), so publishing one size
 *  per pointermove burns work no one ever sees. Every move is therefore
 *  coalesced into a single `onChange` per animation frame carrying the newest
 *  position — the size still tracks the pointer live (the rail's sections do
 *  layout math off it, and Esc-cancel has no restore path, so the write cannot
 *  be deferred to pointerup), it just stops being published more often than
 *  it can be drawn. See issue #35. */
export function DragResizeHandle({
  size,
  onChange,
  min,
  max,
  edge,
  className,
  style,
  'aria-label': ariaLabel,
  'data-testid': testId,
}: DragResizeHandleProps) {
  const startRef = useRef<{ at: number; size: number } | null>(null);
  /** Newest clamped size awaiting publication, and the frame that will publish it. */
  const pendingRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);
  // The scheduled frame outlives the render that scheduled it, so read the
  // callback through a ref rather than closing over a possibly stale one.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const coord = useCallback((e: { clientX: number; clientY: number }) => (edge === 'left' ? e.clientX : e.clientY), [edge]);

  const discardPending = useCallback(() => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    frameRef.current = null;
    pendingRef.current = null;
  }, []);

  const onPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const target = e.currentTarget;
      target.setPointerCapture(e.pointerId);
      startRef.current = { at: coord(e), size };
    },
    [size, coord],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!startRef.current) return;
      // The size grows as the pointer moves away from the box (left or up).
      const delta = startRef.current.at - coord(e);
      pendingRef.current = clamp(startRef.current.size + delta, min, max);
      if (frameRef.current !== null) return; // a frame is already queued; it will pick up the newer value
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        const next = pendingRef.current;
        pendingRef.current = null;
        // Esc (or an unmount) between the move and the frame ends the drag; don't
        // publish a size the user has already backed out of.
        if (next !== null && startRef.current) onChangeRef.current(next);
      });
    },
    [coord, min, max],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const target = e.currentTarget;
      const { pointerId } = e;
      // Flush the last coalesced move before ending the drag, so releasing
      // mid-frame lands on the pointer rather than up to one frame behind it.
      const pending = pendingRef.current;
      const dragging = startRef.current !== null;
      discardPending();
      startRef.current = null;
      if (dragging && pending !== null) onChangeRef.current(pending);
      // Released LAST, because it is the only statement here that can throw
      // (`NotFoundError` if the pointer is no longer active — Firefox used to
      // do this from inside the very handler that ends the drag). The browser
      // implicitly releases capture right after this event either way, so a
      // failed release costs nothing; a release that ran *first* and threw
      // would skip every line above it and leave `startRef` set, which means
      // `onPointerMove` keeps resizing on a button-less hover. React does not
      // route event-handler throws to an error boundary, so that state would
      // persist silently.
      target.releasePointerCapture(pointerId);
    },
    [discardPending],
  );

  // Esc cancels an in-progress drag. The pending frame is dropped rather than
  // flushed — cancelling must not publish one more size.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      startRef.current = null;
      discardPending();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [discardPending]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: unmount-only cleanup; discardPending is referentially stable
  useEffect(() => () => discardPending(), []);

  // The keyboard twin of a drag: the arrow away from the box grows it.
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const grow = edge === 'left' ? 'ArrowLeft' : 'ArrowUp';
      const shrink = edge === 'left' ? 'ArrowRight' : 'ArrowDown';
      const step = e.key === grow ? KEY_STEP : e.key === shrink ? -KEY_STEP : 0;
      if (step === 0) return;
      e.preventDefault();
      onChangeRef.current(clamp(size + step, min, max));
    },
    [edge, size, min, max],
  );

  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable, valued splitter; <hr> is the static separator and takes no input
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={edge === 'left' ? 'vertical' : 'horizontal'}
      aria-label={ariaLabel}
      aria-valuenow={Math.round(size)}
      aria-valuemin={min}
      aria-valuemax={max}
      data-testid={testId}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onKeyDown={onKeyDown}
      style={style}
      className={cn(
        'outline-none focus-visible:bg-cs-accent/40',
        edge === 'left' ? 'cursor-col-resize' : 'cursor-row-resize',
        className,
      )}
    />
  );
}

/** px per arrow press. */
const KEY_STEP = 16;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
