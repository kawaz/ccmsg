// The timers of one length driven by hand: a test says when that wait is over
// instead of waiting the time out. Every other timer runs as it does.
import { stubGlobal } from "./helpers.ts";

export interface HeldWait {
  /** The time has passed: the waits held run. */
  run: () => void;
  /** How many waits are held (a wait cleared is not). */
  pending: () => number;
  /** Puts the timers back; call it in the test's afterEach. */
  restore: () => void;
}

/** Holds every `setTimeout` of `length` ms from now until `restore`. */
export function holdWait(length: number): HeldWait {
  const setReal = globalThis.setTimeout;
  const clearReal = globalThis.clearTimeout;
  const held = new Map<unknown, () => void>();
  const restoreSet = stubGlobal(
    "setTimeout",
    (run: () => void, ms?: number, ...rest: unknown[]): unknown => {
      if (ms !== length) return setReal(run, ms, ...rest);
      const id = { held: length };
      held.set(id, run);
      return id;
    },
  );
  const restoreClear = stubGlobal("clearTimeout", (id: Parameters<typeof clearTimeout>[0]) => {
    if (!held.delete(id)) clearReal(id);
  });
  return {
    run: () => {
      const runs = [...held.values()];
      held.clear();
      for (const run of runs) run();
    },
    pending: () => held.size,
    restore: () => {
      restoreClear();
      restoreSet();
    },
  };
}
