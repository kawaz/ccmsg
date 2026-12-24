// The side the split button's text goes by while ⌘+Shift is held (DR-0062
// §15, kawaz 2026-12-24), the hook alone with a textarea.
// 保証内容:
//   - 「送る」が選択中で textarea にフォーカスがある時、⌘ (または Ctrl) と Shift の両方が押されている間だけ
//     「後で」になり、どちらかを離すと「送る」に戻る
//   - keyup が来ないままフォーカスが textarea から外れる・window が blur する・ページが隠れると
//     「送る」に戻る
//   - btw か「後で」が選択中の時、区画が「送る」だけの時、textarea にフォーカスが無い時は変わらない
//   - Enter が実行する区画は、その Enter のイベントの修飾キーで決まる
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { SendMode } from "../src/client/components/SendSplitButton.tsx";
import { useSendMode } from "../src/client/components/useSendMode.ts";
import { withDom } from "./dom.ts";
import { instanceOf, stubProperty } from "./helpers.ts";
import { renderHook, type RenderedHook } from "./render-hook.ts";

withDom();

type Rendered = RenderedHook<null, ReturnType<typeof useSendMode>>;
let rendered: Rendered | null = null;
const restores: Array<() => void> = [];
afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  await rendered?.unmount();
  rendered = null;
});

/** The hook with `chosen`, its textarea focused. */
async function mount(chosen: SendMode, offered = true) {
  const ref: { current: HTMLTextAreaElement | null } = { current: null };
  const hook: Rendered = await renderHook(() => useSendMode(chosen, offered, ref), null, {
    extra: () => h("textarea", { ref }),
  });
  rendered = hook;
  const textarea = instanceOf(ref.current, HTMLTextAreaElement, "the textarea");
  textarea.focus();
  return { textarea, mode: () => hook.current().mode, modeOf: hook.current().modeOf };
}

/** A key event on what has the focus, carrying the modifiers held after it. */
async function key(
  type: "keydown" | "keyup",
  name: string,
  held: KeyboardEventInit = {},
): Promise<void> {
  const target = document.activeElement ?? document.body;
  await act(() => {
    target.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true, ...held }));
  });
}

const MODIFIERS = [
  { name: "Meta", held: { metaKey: true } },
  { name: "Control", held: { ctrlKey: true } },
];

for (const { name, held } of MODIFIERS) {
  describe(`${name}+Shift held in the textarea with 送る chosen`, () => {
    test("後で while both are down, 送る again when either goes up", async () => {
      const { mode } = await mount("now");
      await key("keydown", name, held);
      expect(mode()).toBe("now");
      await key("keydown", "Shift", { ...held, shiftKey: true });
      expect(mode()).toBe("later");
      await key("keyup", "Shift", held);
      expect(mode()).toBe("now");
      // The other order: Shift first, and the modifier let go of first.
      await key("keyup", name);
      await key("keydown", "Shift", { shiftKey: true });
      expect(mode()).toBe("now");
      await key("keydown", name, { ...held, shiftKey: true });
      expect(mode()).toBe("later");
      await key("keyup", name, { shiftKey: true });
      expect(mode()).toBe("now");
    });

    test("btw or 後で chosen, or 送る alone: nothing changes", async () => {
      for (const [chosen, offered] of [
        ["btw", true],
        ["later", true],
        ["now", false],
      ] as const) {
        const { mode, modeOf } = await mount(chosen, offered);
        await key("keydown", "Shift", { ...held, shiftKey: true });
        expect(mode()).toBe(chosen);
        expect(modeOf(new KeyboardEvent("keydown", { ...held, shiftKey: true }))).toBe(chosen);
        await rendered?.unmount();
        rendered = null;
      }
    });

    test("what an Enter runs is read from its own event", async () => {
      const { mode, modeOf } = await mount("now");
      // No keydown of the modifiers was seen: they were down before the focus came.
      expect(mode()).toBe("now");
      expect(modeOf(new KeyboardEvent("keydown", { ...held, shiftKey: true }))).toBe("later");
      expect(modeOf(new KeyboardEvent("keydown", held))).toBe("now");
    });
  });
}

describe("no keyup comes (the keys are let go of elsewhere)", () => {
  const both = { metaKey: true, shiftKey: true };

  test("the focus leaving the textarea ends it", async () => {
    const { textarea, mode } = await mount("now");
    await key("keydown", "Shift", both);
    expect(mode()).toBe("later");
    await act(() => textarea.blur());
    expect(mode()).toBe("now");
    // Back in the textarea, it is not taken up again by itself.
    await act(() => textarea.focus());
    expect(mode()).toBe("now");
  });

  test("the window losing the focus ends it", async () => {
    const { mode } = await mount("now");
    await key("keydown", "Shift", both);
    expect(mode()).toBe("later");
    await act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(mode()).toBe("now");
  });

  test("the page being hidden ends it", async () => {
    const { mode } = await mount("now");
    await key("keydown", "Shift", both);
    expect(mode()).toBe("later");
    restores.push(
      stubProperty(document, "visibilityState", { configurable: true, value: "hidden" }),
    );
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mode()).toBe("now");
  });
});

test("the keys held with the focus outside the textarea change nothing", async () => {
  const { textarea, mode } = await mount("now");
  textarea.blur();
  await key("keydown", "Shift", { metaKey: true, shiftKey: true });
  expect(mode()).toBe("now");
});
