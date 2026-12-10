import { withTimeout } from '../util/async';

export interface ClosingStep {
  label: string;
  close: () => Promise<unknown>;
  /** How long this step may take before the shutdown stops waiting on it. */
  timeoutMs: number;
}

/**
 * The closing phase of the shutdown: run every step at once, each bounded by
 * its own timeout, and resolve once all of them finished or were given up on.
 * A step that rejects, throws or overruns goes to `onFail` and is otherwise
 * ignored. Never rejects, so the persistence flushes that follow always run:
 * finishQuit's overall timeout abandons the whole shutdown, so a close that
 * never settles used to cost the holder and settings flushes and closeDb()
 * (a bridge with a client connected did exactly that).
 */
export async function closeWithin(steps: ClosingStep[], onFail: (label: string, err: unknown) => void): Promise<void> {
  await Promise.all(
    steps.map((step) => {
      let closing: Promise<unknown>;
      try {
        closing = step.close();
      } catch (err) {
        closing = Promise.reject(err);
      }
      return withTimeout(closing, step.timeoutMs, step.label).then(
        () => undefined,
        (err) => onFail(step.label, err),
      );
    }),
  );
}
