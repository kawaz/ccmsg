// What a click on an area that answers a press of its own is (click-kind.ts):
// a control inside the area (one list for every area), the end of a text
// choice, or a press of the area.
import { afterEach, describe, expect, test } from "bun:test";
import { clickKind, type ClickKind } from "../src/client/click-kind.ts";
import { withDom } from "./dom.ts";

withDom();

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

/** The kind of a click on `target`, heard on `area`. */
function kindOf(area: EventTarget, target: Element): ClickKind {
  let kind: ClickKind | null = null;
  const listen = (event: Event) => {
    if (event instanceof MouseEvent) kind = clickKind(event);
  };
  area.addEventListener("click", listen);
  target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  area.removeEventListener("click", listen);
  if (kind === null) throw new Error("the click was not heard");
  return kind;
}

function areaWith(html: string): HTMLElement {
  const area = document.createElement("div");
  area.innerHTML = html;
  document.body.append(area);
  return area;
}

describe("clickKind", () => {
  test.each([
    ["a link", '<a href="#x"><span id="t">x</span></a>'],
    ["a button", '<button><span id="t">x</span></button>'],
    ["a field", '<input id="t">'],
    ["a text field", '<textarea id="t"></textarea>'],
    ["a select", '<select id="t"></select>'],
    ["a summary", '<details><summary><span id="t">x</span></summary></details>'],
  ])("in %s inside the area: control", (_, html) => {
    const area = areaWith(html);
    expect(kindOf(area, area.querySelector("#t") ?? area)).toBe("control");
  });

  test("an <a> with no href is not a control", () => {
    const area = areaWith('<a id="t">x</a>');
    expect(kindOf(area, area.querySelector("#t") ?? area)).toBe("area");
  });

  test("a control around the area is not the area's: the area's own press", () => {
    const outer = areaWith('<div id="area"><p id="t">x</p></div>');
    const button = document.createElement("button");
    button.append(...outer.childNodes);
    outer.append(button);
    const area = outer.querySelector("#area");
    const target = outer.querySelector("#t");
    if (area === null || target === null) throw new Error("no area");
    expect(kindOf(area, target)).toBe("area");
    expect(kindOf(document, target)).toBe("control");
  });

  test("with text chosen, a click off a control is the choice's; on a control, the control's", () => {
    const area = areaWith('<p id="t">some text</p><button id="b">b</button>');
    const text = area.querySelector("#t");
    const button = area.querySelector("#b");
    if (text === null || button === null) throw new Error("no parts");
    const range = document.createRange();
    range.selectNodeContents(text);
    document.getSelection()?.addRange(range);
    expect(kindOf(area, text)).toBe("choice");
    expect(kindOf(area, button)).toBe("control");
    document.getSelection()?.removeAllRanges();
    expect(kindOf(area, text)).toBe("area");
  });
});
