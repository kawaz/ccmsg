// The side of the split button (SendSplitButton) a text goes by, in every
// input box that offers btw, 後で and 送る (DR-0062 §3, §15): the one chosen,
// but 後で instead of a chosen 送る while ⌘ (or Ctrl) and Shift are held down
// in the box's textarea. So with 送る chosen ⌘+Enter sends and ⌘+Shift+Enter
// puts the text aside. The choice itself does not change: letting go of either
// key shows 送る again. With btw or 後で chosen the keys change nothing.
//
// Whether the keys are held is read from the modifiers each key event
// carries, not counted from presses. No keyup comes for a key let go of in
// another window or after ⌘+Tab, so the focus leaving the textarea, the
// window losing it and the page being hidden all end it. What an Enter runs
// is read from the Enter's own event (`modeOf`), whatever is drawn then.
import { useEffect, useState } from "preact/hooks";
import type { ComposeTextarea } from "./compose-focus.ts";
import type { SendMode } from "./SendSplitButton.tsx";

type Modifiers = Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "shiftKey">;

function holdsLater(keys: Modifiers): boolean {
  return (keys.metaKey || keys.ctrlKey) && keys.shiftKey;
}

export function useSendMode(
  /** The side chosen on the split button. */
  chosen: SendMode,
  /** btw and 後で are offered (SendSplitButton's `offered`). */
  offered: boolean,
  textarea: ComposeTextarea,
): {
  /** The side to draw as chosen, which a press of it runs. */
  mode: SendMode;
  /** The side the Enter of `event`, in the textarea, runs. */
  modeOf: (event: Modifiers) => SendMode;
} {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const el = textarea.current;
      setHeld(el !== null && document.activeElement === el && holdsLater(event));
    };
    const letGo = () => setHeld(false);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") letGo();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    window.addEventListener("focusout", letGo);
    window.addEventListener("blur", letGo);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("focusout", letGo);
      window.removeEventListener("blur", letGo);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [textarea]);
  const modeWhile = (holding: boolean): SendMode =>
    holding && offered && chosen === "now" ? "later" : chosen;
  return { mode: modeWhile(held), modeOf: (event) => modeWhile(holdsLater(event)) };
}
