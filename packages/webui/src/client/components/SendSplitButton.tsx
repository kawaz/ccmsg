// The one split button under a text being sent (DR-0062 §3, §15): the main
// tab and the comment tab of the session's input both have it. One frame holds three sides, left
// to right btw, 後で and 送る, and one of them is chosen (送る unless the
// holder starts it otherwise). Pressing a side that is not chosen chooses it
// and runs nothing; pressing the chosen side runs it, as ⌘Enter in the
// textarea does (what ⌘+Shift held there makes of 送る: useSendMode.ts). On a touch screen, 後で or btw is two taps on the same place.
// The choice is kept nowhere: whoever holds it starts it each time the box
// opens. Where btw and 後で are not offered, 送る stands alone. What holds the
// chosen side back or warns of it (a send under way, an upload under way, a
// text that may have been sent already) goes in its name and title, not in
// its text: the sides keep their texts and widths. A send under way also
// pulses the chosen side, so it does not look like a side that cannot run.
//
// From the keyboard it goes as a radio group does (roving tabindex):
// Tab stops at the chosen side alone, ← / → choose the adjacent side
// (clamped at either end) and move focus there without running anything,
// and Enter / Space press the chosen side (run it).
// The sides stay buttons named by what pressing them does, not radios: a
// radio's Space only checks it, and this side's runs.
import type { ComponentChildren } from "preact";
import { useRef } from "preact/hooks";
import { useKeepsComposeFocus } from "./compose-focus.ts";

/** What the chosen side does: send now (送る), ask a fork (btw), or keep it
 * to send later (後で). */
export type SendMode = "now" | "btw" | "later";

type Side = {
  /** The text drawn on the side: the same whichever side is chosen. */
  readonly text: string;
  /** The side's name while it is chosen: what pressing it runs. */
  readonly run: string;
  readonly title?: string;
};

const SIDES: Readonly<Record<SendMode, Side>> = {
  btw: { text: "btw", run: "btw で聞く", title: "本体の会話に入れず、fork に聞く" },
  later: { text: "後で", run: "後で 溜める", title: "キューに置き、💬 のフィルタから送る" },
  now: { text: "送る", run: "送る" },
};

const ORDER: readonly SendMode[] = ["btw", "later", "now"];

/** A side's name while it is not chosen: pressing it chooses it. The comment
 * tab's 削除, pressed twice as a side is, is named the same way. */
export function chooseName(text: string): string {
  return `${text} に切り替える`;
}

export function SendSplitButton({
  chosen,
  offered,
  runnable,
  busy,
  onChoose,
  onRun,
  sendText = SIDES.now.text,
  runTitle,
  runNote,
  sendBadge,
}: {
  chosen: SendMode;
  /** btw and 後で are offered: false leaves 送る alone, chosen. */
  offered: boolean;
  /** The chosen side can run now (a text to send, no upload under way). */
  runnable: boolean;
  /** A send is under way: no side can be pressed. */
  busy: boolean;
  onChoose: (side: SendMode) => void;
  onRun: () => void;
  /** 送る's text where 送る runs something else (直す, changing a queued draft). */
  sendText?: string;
  /** The chosen side's title in place of its own. */
  runTitle?: string;
  /** What holds the chosen side back or warns of it (アップロード中...,
   * もう一度送信): added to its name, and its title. A send under way
   * (`busy`) says 送信中... of itself. */
  runNote?: string;
  /** Drawn over 送る's corner (the count of what goes before the text). */
  sendBadge?: ComponentChildren;
}) {
  // The textarea keeps the focus (compose-focus.ts).
  const keepFocus = useKeepsComposeFocus();
  const buttons = useRef<Partial<Record<SendMode, HTMLButtonElement | null>>>({});
  const sides = offered ? ORDER : (["now"] as const);
  const current: SendMode = offered ? chosen : "now";
  const note = busy ? "送信中..." : runNote;
  /** ← / → on `from`: choose the side beside it, moving focus with it. Stops
   * at either end without wrapping (wrapping would select an unintended side). */
  const onKeyDown = (from: SendMode, event: KeyboardEvent) => {
    if (!offered || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = ORDER[ORDER.indexOf(from) + step];
    if (next === undefined) return;
    buttons.current[next]?.focus();
    onChoose(next);
  };
  return (
    <div
      class="send-split joined-buttons"
      role="group"
      aria-label="送信の形"
      data-busy={busy ? "" : undefined}
    >
      {sides.map((mode) => {
        const side = SIDES[mode];
        const text = mode === "now" ? sendText : side.text;
        const isChosen = mode === current;
        const runName = mode === "now" ? text : side.run;
        const blocked = busy || (isChosen && !runnable);
        return (
          <button
            key={mode}
            type="button"
            class={`send-split-side send-split-${mode}`}
            aria-current={isChosen ? "true" : undefined}
            tabIndex={isChosen ? 0 : -1}
            ref={(el) => {
              buttons.current[mode] = el;
            }}
            aria-label={
              isChosen ? (note === undefined ? runName : `${runName} (${note})`) : chooseName(text)
            }
            title={isChosen ? (note ?? runTitle ?? side.title) : side.title}
            // Not `disabled`: a disabled button cannot hold the focus, so the
            // chosen side with no text to send would drop out of Tab and lose
            // the focus ← / → just gave it. It says it cannot run instead, and
            // a press does nothing.
            aria-disabled={blocked ? "true" : undefined}
            onPointerDown={keepFocus}
            onClick={() => {
              if (blocked) return;
              if (isChosen) onRun();
              else onChoose(mode);
            }}
            onKeyDown={(event) => onKeyDown(mode, event)}
          >
            {text}
            {mode === "now" ? sendBadge : null}
          </button>
        );
      })}
    </div>
  );
}
