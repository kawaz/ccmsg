// An unsent comment's 編集 in a real browser (DR-0062 §3, §13, kawaz
// 2026-12-02): in the 💬 filter, the bubble of a comment kept with 後で has
// 編集 alone. It opens the session's input on its comment tab (the bubble
// stays where it is on the screen) with the comment's text and 後で chosen.
// 後で there changes the same comment (one bubble, the new text), 送る changes
// it and puts it in the session, and 削除, left of the split button, takes it
// back by a press while it is chosen: the first press chooses it, for a
// second (kawaz 2026-12-23). 削除 takes no Tab stop; ⌘Enter with no text
// presses it. A new comment's tab has no 削除, and ⌘Enter with no text closes
// the input.
//
// The session is the test's own: a hello on the daemon's socket with a
// transcript the test wrote, and a run of its hooks module the test stands in
// for on a pipe (it takes the daemon's prompt.send and answers it as the
// module would, accepted).
// Nothing reaches a Claude Code session.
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
import { type ModuleRun, openModuleRun } from "../../daemon/test/module-run.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2ec0000-0000-4000-8000-000000000001";
const id = (k: number) => `e2ec0000-0000-4000-8000-${String(k).padStart(12, "0")}`;

let dir: string;
let webui: Webui;
let session: TestClient;
let moduleRun: ModuleRun;
/** The texts the session was given (prompt.send), in order. */
const given: string[] = [];

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-cedit-");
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
  moduleRun = await openModuleRun({ sock: webui.sock }, SID, { configDir, cwd });
  // The module: each prompt.send is taken in (accepted), and its text kept.
  void (async () => {
    for (;;) {
      const request = await moduleRun.nextRequest().catch(() => null);
      if (request === null) return;
      if (request.op !== "prompt.send") continue;
      given.push(request.args.text);
      await moduleRun.reply({ id: request.id, ok: true, result: { outcome: "accepted" } });
    }
  })();
}, E2E_TIMEOUT_MS);

afterAll(async () => {
  await moduleRun.close();
  await session.end();
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The session's input, open (DR-0035 §1). */
const inputPanel = (page: Page): Locator =>
  page.getByRole("dialog", { name: "セッションへの入力" });

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`an unsent comment's 編集, in ${engine.name()}`, () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
      given.splice(0);
      browser = await engine.launch();
      page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    /** Keeps a comment of `text` on the answer with 後で, and goes to the 💬
     * filter: its unsent bubble. */
    async function keepLater(text: string): Promise<Locator> {
      await page.goto(`${webui.url}s/${SID}/timeline/head`);
      const answer = page.locator(".tl-bubble-assistant").filter({ hasText: "答え 1" });
      await answer.getByRole("button", { name: "返信" }).click();
      const form = inputPanel(page);
      await form.getByRole("textbox", { name: "コメントの本文" }).fill(text);
      await form.getByRole("button", { name: "後で に切り替える" }).click();
      await form.getByRole("button", { name: "後で 溜める" }).click();
      await form.waitFor({ state: "detached" });
      await page.goto(`${webui.url}s/${SID}/timeline/head?filter=comment`);
      const unsent = page
        .getByRole("group", { name: "未送信のコメント" })
        .filter({ hasText: text });
      await unsent.waitFor();
      return unsent;
    }

    test(
      "編集 opens the input's comment tab on it; 後で changes the same comment, 送る puts it in the session",
      async () => {
        const first = `${engine.name()} の直す前の文`;
        const unsent = await keepLater(first);
        const buttons = unsent.locator(".tl-comment-actions button");
        expect(await buttons.allInnerTexts()).toEqual(["編集"]);
        const edit = unsent.getByRole("button", { name: "編集" });
        const before = await unsent.boundingBox();
        const pressedAt = await edit.boundingBox();
        expect(await edit.getAttribute("aria-expanded")).toBe("false");
        await edit.click();
        const form = inputPanel(page);
        await form.waitFor();
        // The comment is changed in the input's comment tab: not in the bubble,
        // which stays put with the button pressed, and says it is being changed.
        expect(await form.getByRole("tab", { name: "comment" }).getAttribute("aria-selected")).toBe(
          "true",
        );
        expect(await unsent.getByRole("textbox").count()).toBe(0);
        expect(await unsent.boundingBox()).toEqual(before);
        expect(await edit.boundingBox()).toEqual(pressedAt);
        expect(await edit.getAttribute("aria-expanded")).toBe("true");
        const text = form.getByRole("textbox", { name: "コメントの本文" });
        expect(await text.inputValue()).toBe(first);
        // The tab's text takes the focus as the input opens.
        await page.waitForFunction(
          (el) => el === document.activeElement,
          await text.elementHandle(),
        );
        const split = form.getByRole("group", { name: "送信の形" });
        expect(await split.locator('[aria-current="true"]').getAttribute("aria-label")).toBe(
          "後で 溜める",
        );
        const changed = `${engine.name()} の直した文`;
        await text.fill(changed);
        await page.keyboard.press("Control+Enter");
        await form.waitFor({ state: "detached" });
        const kept = page.getByRole("group", { name: "未送信のコメント" });
        await kept.filter({ hasText: changed }).waitFor();
        expect(await kept.filter({ hasText: first }).count()).toBe(0);
        expect(await kept.count()).toBe(1);
        expect(given).toEqual([]);

        // 送る: changed again, then put in the session.
        await kept.getByRole("button", { name: "編集" }).click();
        await form.waitFor();
        const sent = `${engine.name()} の送る文`;
        await text.fill(sent);
        await split.getByRole("button", { name: "送る に切り替える" }).click();
        await split.getByRole("button", { name: "送る", exact: true }).click();
        await form.waitFor({ state: "detached" });
        await kept.first().waitFor({ state: "detached" });
        expect(given).toHaveLength(1);
        expect(given[0]).toContain(sent);
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "削除 stands left of the split button, takes no Tab stop, and takes it back by a second press within a second; so does ⌘Enter with no text",
      async () => {
        // The page's timers are moved by hand once paused: the second 削除
        // stays chosen for passes when the test says.
        await page.clock.install();
        const body = `${engine.name()} の消す文`;
        const unsent = await keepLater(body);
        await unsent.getByRole("button", { name: "編集" }).click();
        const form = inputPanel(page);
        await form.waitFor();
        const remove = form.locator(".tl-comment-delete");
        const chosen = form.getByRole("button", { name: "削除", exact: true });
        const resting = form.getByRole("button", { name: "削除 に切り替える" });
        expect(await remove.getAttribute("tabindex")).toBe("-1");
        // Just left of the split button, on its line.
        const at = await remove.boundingBox();
        const split = form.getByRole("group", { name: "送信の形" });
        const splitAt = await split.boundingBox();
        expect(at).not.toBeNull();
        expect(splitAt).not.toBeNull();
        if (at === null || splitAt === null) return;
        expect(at.x + at.width).toBeLessThanOrEqual(splitAt.x);
        expect(splitAt.x - (at.x + at.width)).toBeLessThan(16);
        expect(at.y + at.height / 2).toBeCloseTo(splitAt.y + splitAt.height / 2, 0);
        // Red: the danger color, not the text's.
        const ink = await remove.evaluate((el) => getComputedStyle(el).color);
        const textInk = await form.evaluate((el) => getComputedStyle(el).color);
        expect(ink).not.toBe(textInk);
        // Tab goes round the text and the chosen side, never to 削除.
        const text = form.getByRole("textbox", { name: "コメントの本文" });
        for (let i = 0; i < 3; i++) {
          await page.keyboard.press("Tab");
          expect(await remove.evaluate((el) => el === document.activeElement)).toBe(false);
        }
        await text.focus();
        /** How 削除 is drawn once what is moving has come to rest. */
        const drawn = () =>
          remove.evaluate(async (el) => {
            await Promise.all(el.getAnimations().map((animation) => animation.finished));
            const style = getComputedStyle(el);
            return { ground: style.backgroundColor, moves: style.transitionDuration !== "0s" };
          });
        const atRest = await drawn();
        expect(atRest.moves).toBe(false);
        await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);

        // The first press chooses it: filled with its red, moving into it, in
        // the same place, and the text keeps the focus. Nothing is taken back.
        await remove.click();
        await chosen.waitFor();
        expect(await remove.getAttribute("aria-current")).toBe("true");
        expect(await drawn()).toEqual({ ground: ink, moves: true });
        expect(await remove.boundingBox()).toEqual(at);
        expect(await split.boundingBox()).toEqual(splitAt);
        expect(await text.evaluate((el) => el === document.activeElement)).toBe(true);
        expect(await split.locator('[aria-current="true"]').innerText()).toBe("後で");
        // A second passes: it is as it was, at once.
        await page.clock.runFor(1100);
        await resting.waitFor();
        expect(await remove.getAttribute("aria-current")).toBeNull();
        expect(await drawn()).toEqual(atRest);
        expect(await remove.boundingBox()).toEqual(at);
        // A press now is a first one again.
        await remove.click();
        await chosen.waitFor();
        await page.clock.runFor(1100);
        await resting.waitFor();
        expect(await unsent.isVisible()).toBe(true);

        // ⌘Enter with no text goes the same: chosen, then taken back.
        await text.fill("");
        await page.keyboard.press("Control+Enter");
        await chosen.waitFor();
        expect(await unsent.isVisible()).toBe(true);
        await page.keyboard.press("Control+Enter");
        await page.clock.resume();
        await form.waitFor({ state: "detached" });
        await unsent.waitFor({ state: "detached" });

        // Two presses of the button take it back.
        const other = await keepLater(`${engine.name()} の押して消す文`);
        await other.getByRole("button", { name: "編集" }).click();
        await resting.dblclick();
        await form.waitFor({ state: "detached" });
        await other.waitFor({ state: "detached" });
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "a new comment's tab has no 削除, and ⌘Enter with no text closes the input",
      async () => {
        await page.goto(`${webui.url}s/${SID}/timeline/head`);
        const answer = page.locator(".tl-bubble-assistant").filter({ hasText: "答え 1" });
        await answer.getByRole("button", { name: "返信" }).click();
        const form = inputPanel(page);
        const text = form.getByRole("textbox", { name: "コメントの本文" });
        await text.waitFor();
        // The tab's text takes the focus as the input opens: the key is its.
        await page.waitForFunction(
          (el) => el === document.activeElement,
          await text.elementHandle(),
        );
        expect(await form.locator(".tl-comment-delete").count()).toBe(0);
        await page.keyboard.press("Control+Enter");
        await form.waitFor({ state: "detached" });
      },
      E2E_TIMEOUT_MS,
    );
  });
}
