// The keys of the session's input (its main tab and its comment tab) in a real browser
// (DR-0062 §15, DR-0035 §1, kawaz 2026-11-30), in Chromium and WebKit:
//
// - Tab and Shift+Tab stop at the textarea and the split button's chosen
//   side alone, and go round between the two.
// - ← / → on the chosen side choose the side beside it (round from one end to
//   the other), the focus going with it, sending nothing.
// - Space / Enter on the chosen side run it (後で here: the box closes, the
//   text kept).
// - With 送る chosen, ⌘+Shift (Ctrl+Shift) held in the textarea makes it 後で:
//   letting go of either key, or the focus leaving, gives 送る back, and
//   ⌘+Shift+Enter puts the text aside. With btw chosen nothing changes.
// - Esc closes the FAB's box.
//
// The session is the test's own: a hello on the daemon's socket, with a
// transcript the test wrote in a config dir under the daemon's HOME. Nothing
// reaches a Claude Code session (後で keeps the text in the daemon, and sends
// nothing).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, Locator, Page } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import {
  assistantContentRow,
  line,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2ecb000-0000-4000-8000-000000000001";
const id = (k: number) => `e2ecb000-0000-4000-8000-${String(k).padStart(12, "0")}`;

let dir: string;
let webui: Webui;
let session: TestClient;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-keys-");
  webui = await startWebui();
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const configDir = path.join(webui.home, ".claude-e2e");
  const transcript = path.join(configDir, "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const head = { sessionId: SID, cwd };
  fs.writeFileSync(
    transcript,
    [
      userContentRow("質問 1", { ...head, uuid: id(1), timestamp: "2020-01-01T00:00:01.000Z" }),
      assistantContentRow([textBlock("答え 1")], {
        ...head,
        uuid: id(2),
        timestamp: "2020-01-01T00:00:02.000Z",
      }),
    ]
      .map((r) => `${line(r)}\n`)
      .join(""),
  );
  session = await sessionConn({ sock: webui.sock }, SID, {
    cwd,
    transcript_path: transcript,
    config_dir: configDir,
  });
}, E2E_TIMEOUT_MS);

afterAll(async () => {
  await session.end();
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The class of what has the focus. */
async function focusedClass(page: Page): Promise<string | undefined> {
  return page.evaluate(() => document.activeElement?.className);
}

/** The name of the chosen side of `box`'s split button. */
async function chosenName(box: Locator): Promise<string | null> {
  return box.locator('.send-split > [aria-current="true"]').getAttribute("aria-label");
}

/** With no text, the chosen side cannot run but Tab still reaches it, and
 * ← ← in a row go two sides (kawaz 2026-12-01: 未入力の時に tab でフォーカス
 * できない、連続入力が 1 回分しか移動しない). Leaves the textarea focused,
 * 送る chosen. */
async function emptyTabAndArrows(page: Page, box: Locator, textarea: Locator): Promise<void> {
  await textarea.fill("");
  await textarea.focus();
  await page.keyboard.press("Tab");
  expect(await focusedClass(page)).toBe("send-split-side send-split-now");
  expect(await box.locator(".send-split-now").getAttribute("aria-disabled")).toBe("true");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  expect(await focusedClass(page)).toBe("send-split-side send-split-btw");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  expect(await focusedClass(page)).toBe("send-split-side send-split-now");
  await page.keyboard.press("Tab");
  expect(await textarea.evaluate((el) => el === document.activeElement)).toBe(true);
}

/** Tab round, then ← / → on the chosen side, in `box` with `textarea`
 * focused and a text in it. Leaves 後で chosen and focused. */
async function tabAndArrows(page: Page, box: Locator, textarea: Locator): Promise<void> {
  const NOW = "send-split-side send-split-now";
  const text = await textarea.inputValue();
  await textarea.focus();
  await page.keyboard.press("Tab");
  expect(await focusedClass(page)).toBe(NOW);
  await page.keyboard.press("Tab");
  expect(await textarea.evaluate((el) => el === document.activeElement)).toBe(true);
  await page.keyboard.press("Shift+Tab");
  expect(await focusedClass(page)).toBe(NOW);
  await page.keyboard.press("Shift+Tab");
  expect(await textarea.evaluate((el) => el === document.activeElement)).toBe(true);
  await page.keyboard.press("Tab");
  // → at 送る (the right end) stays (kawaz 2026-12-01: no going round); ← ←
  // in a row go to btw, each press one side; → back to 後で.
  await page.keyboard.press("ArrowRight");
  expect(await focusedClass(page)).toBe(NOW);
  expect(await chosenName(box)).toBe("送る");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  expect(await focusedClass(page)).toBe("send-split-side send-split-btw");
  expect(await chosenName(box)).toBe("btw で聞く");
  await page.keyboard.press("ArrowLeft");
  expect(await focusedClass(page)).toBe("send-split-side send-split-btw");
  await page.keyboard.press("ArrowRight");
  expect(await focusedClass(page)).toBe("send-split-side send-split-later");
  expect(await chosenName(box)).toBe("後で 溜める");
  // Choosing sent nothing: the box is open with its text.
  expect(await box.isVisible()).toBe(true);
  expect(await textarea.inputValue()).toBe(text);
  // Tab from the side chosen now goes to the textarea, and back to that side.
  await page.keyboard.press("Tab");
  expect(await textarea.evaluate((el) => el === document.activeElement)).toBe(true);
  await page.keyboard.press("Tab");
  expect(await focusedClass(page)).toBe("send-split-side send-split-later");
}

/** ⌘+Shift (Ctrl+Shift) held in `box`'s textarea, 送る chosen, a text in it.
 * Leaves the text put aside with ⌘+Shift+Enter, and no key down. */
async function heldLater(page: Page, box: Locator, textarea: Locator): Promise<void> {
  await textarea.focus();
  for (const modifier of ["Meta", "Control"]) {
    await page.keyboard.down(modifier);
    expect(await chosenName(box)).toBe("送る");
    await page.keyboard.down("Shift");
    expect(await chosenName(box)).toBe("後で 溜める");
    await page.keyboard.up("Shift");
    expect(await chosenName(box)).toBe("送る");
    await page.keyboard.down("Shift");
    expect(await chosenName(box)).toBe("後で 溜める");
    await page.keyboard.up(modifier);
    expect(await chosenName(box)).toBe("送る");
    await page.keyboard.up("Shift");
  }
  // The focus leaves with the keys down.
  await page.keyboard.down("Meta");
  await page.keyboard.down("Shift");
  expect(await chosenName(box)).toBe("後で 溜める");
  await textarea.evaluate((el) => el.blur());
  expect(await chosenName(box)).toBe("送る");
  await page.keyboard.up("Shift");
  await page.keyboard.up("Meta");
  // btw chosen stays.
  await textarea.focus();
  await box.getByRole("button", { name: "btw に切り替える" }).click();
  await page.keyboard.down("Meta");
  await page.keyboard.down("Shift");
  expect(await chosenName(box)).toBe("btw で聞く");
  await page.keyboard.up("Shift");
  await page.keyboard.up("Meta");
  await box.getByRole("button", { name: "送る に切り替える" }).click();
  await textarea.focus();
  await page.keyboard.press("Meta+Shift+Enter");
  await box.waitFor({ state: "detached" });
}

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`the input boxes' keys, in ${engine.name()}`, () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
      browser = await engine.launch();
      page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(`${webui.url}s/${SID}/timeline/head`);
      await page.locator(".tl-bubble-right").filter({ hasText: "質問 1" }).waitFor();
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    test(
      "the FAB's box: Tab goes round the textarea and the chosen side, ← / → choose, Space runs, Esc closes",
      async () => {
        const fab = page.locator(".session-input-fab");
        const box = page.getByRole("dialog", { name: "セッションへの入力" });
        const textarea = box.locator(".session-input-textarea");
        // The queue is the daemon's, shared by the engines run before.
        const count = page.locator(".session-input-fab-count");
        const queued = (await count.count()) === 0 ? 0 : Number(await count.textContent());
        await fab.click();
        await emptyTabAndArrows(page, box, textarea);
        await textarea.fill(`FAB の文 ${engine.name()}`);
        await tabAndArrows(page, box, textarea);
        await page.keyboard.press("Space");
        await box.waitFor({ state: "detached" });
        await count.filter({ hasText: String(queued + 1) }).waitFor();

        await fab.click();
        await textarea.focus();
        await page.keyboard.press("Escape");
        await box.waitFor({ state: "detached" });
        expect(await fab.isVisible()).toBe(true);
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "the FAB's box: ⌘+Shift held makes 送る 後で, and ⌘+Shift+Enter queues the text",
      async () => {
        await page.goto(`${webui.url}s/${SID}/timeline/head`);
        const fab = page.locator(".session-input-fab");
        const box = page.getByRole("dialog", { name: "セッションへの入力" });
        const textarea = box.locator(".session-input-textarea");
        await fab.click();
        const text = `FAB の後で ${engine.name()}`;
        await textarea.fill(text);
        await heldLater(page, box, textarea);
        await fab.click();
        expect(await chosenName(box)).toBe("送る");
        await textarea.focus();
        await page.keyboard.press("Escape");
        await box.waitFor({ state: "detached" });
        // Put in the queue: listed as unsent in the 💬 filter.
        await page.goto(`${webui.url}s/${SID}/timeline/head?filter=comment`);
        await page
          .getByRole("group", { name: "未送信の FAB の下書き" })
          .filter({ hasText: text })
          .waitFor();
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "the comment tab: ⌘+Shift held makes 送る 後で, and ⌘+Shift+Enter keeps the comment",
      async () => {
        await page.goto(`${webui.url}s/${SID}/timeline/head`);
        await page.locator(".tl-bubble-assistant").getByRole("button", { name: "返信" }).click();
        const form = page.getByRole("dialog", { name: "セッションへの入力" });
        const textarea = form.getByRole("textbox", { name: "コメントの本文" });
        await textarea.waitFor();
        await textarea.fill(`後でのコメント ${engine.name()}`);
        await heldLater(page, form, textarea);
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "the comment tab: Tab goes round its text and the chosen side, ← / → choose, Enter runs",
      async () => {
        await page.locator(".tl-bubble-assistant").getByRole("button", { name: "返信" }).click();
        const form = page.getByRole("dialog", { name: "セッションへの入力" });
        const textarea = form.getByRole("textbox", { name: "コメントの本文" });
        await textarea.waitFor();
        // The tab's text takes the focus as the input opens; the keys below
        // come after it has.
        await page.waitForFunction(
          (el) => el === document.activeElement,
          await textarea.elementHandle(),
        );
        await emptyTabAndArrows(page, form, textarea);
        await textarea.fill(`コメント ${engine.name()}`);
        await tabAndArrows(page, form, textarea);
        await page.keyboard.press("Enter");
        await form.waitFor({ state: "detached" });
      },
      E2E_TIMEOUT_MS,
    );
  });
}
