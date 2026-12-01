import { DragResizeHandle } from '@/components/DragResizeHandle';

const MIN_WIDTH = 240;
const MAX_WIDTH = 640;

/** Drag handle on the rail's left edge; clamps width and cancels on Esc.
 *  `onChange` is `setRightWidth`; moves are coalesced to one write per frame
 *  (see DragResizeHandle and issue #35). */
export function ResizeHandle({ width, onChange }: { width: number; onChange: (w: number) => void }) {
  return (
    <DragResizeHandle
      size={width}
      onChange={onChange}
      min={MIN_WIDTH}
      max={MAX_WIDTH}
      aria-label="Resize right rail"
      edge="left"
      className="absolute -left-1 top-0 z-10 h-full w-2"
    />
  );
}
