// 押している modifier を `:root` の属性で示す (DR-0043 §13)。
// 保証内容:
//   - keydown / keyup の metaKey / shiftKey / ctrlKey に属性を合わせる (キーの押下を数えない)
//   - window の blur とページが隠れた時にすべて外す
//   - 入力欄にフォーカスがある間は付けず、フォーカスが入った時に外す
//   - 保存した語の × は hover できる端末で modifier の属性かフォーカスの間だけ出る (app.css)
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { watchModifiers } from "../src/client/modifier-attrs.ts";
import { withDom } from "./dom.ts";

withDom();

const root = (): HTMLElement => document.documentElement;
const has = (name: string): boolean => root().hasAttribute(`data-mod-${name}`);
const key = (type: "keydown" | "keyup", init: KeyboardEventInit): void => {
  window.dispatchEvent(new KeyboardEvent(type, init));
};

let stop = (): void => {};
beforeEach(() => {
  stop = watchModifiers();
});
afterEach(() => {
  stop();
  document.body.innerHTML = "";
});

describe("watchModifiers", () => {
  test("follows the modifiers of the event", () => {
    key("keydown", { key: "Meta", metaKey: true });
    expect([has("meta"), has("shift"), has("ctrl")]).toEqual([true, false, false]);
    key("keydown", { key: "Shift", metaKey: true, shiftKey: true });
    expect([has("meta"), has("shift")]).toEqual([true, true]);
    key("keyup", { key: "Meta", shiftKey: true });
    expect([has("meta"), has("shift")]).toEqual([false, true]);
    key("keydown", { key: "Control", shiftKey: true, ctrlKey: true });
    expect(has("ctrl")).toBe(true);
    key("keyup", { key: "Shift", ctrlKey: true });
    key("keyup", { key: "Control" });
    expect([has("meta"), has("shift"), has("ctrl")]).toEqual([false, false, false]);
  });

  test("blur and hiding the page clear them", () => {
    key("keydown", { key: "Meta", metaKey: true, shiftKey: true });
    window.dispatchEvent(new Event("blur"));
    expect([has("meta"), has("shift")]).toEqual([false, false]);
    key("keydown", { key: "Control", ctrlKey: true });
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    expect(has("ctrl")).toBe(false);
  });

  test("not set while an input has the focus, and focusing one clears them", () => {
    key("keydown", { key: "Shift", shiftKey: true });
    expect(has("shift")).toBe(true);
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    expect(has("shift")).toBe(false);
    key("keydown", { key: "Shift", shiftKey: true });
    expect(has("shift")).toBe(false);
    input.blur();
    key("keydown", { key: "Shift", shiftKey: true });
    expect(has("shift")).toBe(true);
  });

  test("the disposer removes the listeners and the attributes", () => {
    key("keydown", { key: "Meta", metaKey: true });
    stop();
    expect(has("meta")).toBe(false);
    key("keydown", { key: "Meta", metaKey: true });
    expect(has("meta")).toBe(false);
  });
});

describe("hover-remove × in app.css (the kept words' ×, and Show gones' rows' ×)", () => {
  const css = readFileSync(new URL("../src/public/app.css", import.meta.url), "utf8");
  const from = css.indexOf("@media (hover: hover) {\n  .hover-remove");
  const block = css.slice(from, css.indexOf("\n}\n", from));

  test("hidden where hover exists without taking any room", () => {
    expect(block).toContain("display: none;");
    expect(block).not.toMatch(/opacity|visibility:\s*hidden|pointer-events/);
  });

  test("not drawn at all where nothing hovers", () => {
    const none = css.indexOf("@media (hover: none) {");
    expect(css.slice(none, css.indexOf("\n}\n", none))).toContain("display: none;");
  });

  test("shown by any modifier attribute, and not by focus", () => {
    for (const name of ["meta", "shift", "ctrl"]) {
      expect(block).toContain(`:root[data-mod-${name}] .hover-remove`);
    }
    expect(block).toContain("display: inline-flex;");
    expect(block).not.toContain("focus");
  });
});
