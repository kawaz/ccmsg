// The wait of useQuotableSelection (SELECTION_SETTLE_MS after the last
// `selectionchange`) driven by hand: a test says when the selection has
// settled instead of waiting the time out. Only the timers of that length
// are held; every other timer runs as it does.
import { SELECTION_SETTLE_MS } from "../src/client/useQuotableSelection.ts";
import { holdWait } from "./held-wait.ts";

export interface SelectionSettle {
  /** The selection has stayed as it is long enough: the waits held run. */
  settle: () => void;
  /** How many waits are held (a wait started again replaces the one before). */
  pending: () => number;
  /** Puts the timers back; call it in the test's afterEach. */
  restore: () => void;
}

/** Holds the selection's waits from now until `restore`. */
export function holdSelectionSettle(): SelectionSettle {
  const { run, pending, restore } = holdWait(SELECTION_SETTLE_MS);
  return { settle: run, pending, restore };
}
