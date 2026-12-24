// A comment on a quote in a real browser (DR-0062 §2, §3, §12, P31).
// Choosing text inside an element a quote can be chosen in (`.quotable`: a
// response's or a person's prompt's markdown) turns the closed FAB's + into
// 💬 once the selection settles; pressing it opens the session's input on its
// comment tab, writing on the quote (its head shows the text chosen, and the
// quote is painted in the bubble under a highlight of its own,
// `ccmsg-comment-writing`, while it is written on). The split button starts
// on 送る for a comment on a quote too; 後で keeps a
// comment whose anchor is the quote (the row's uuid, the message's start, the
// text chosen and the characters around it); and the bubble then shows the
// quote highlighted, with a 💬 at the top right corner of its last line in a
// layer over the body (no text added to what the bubble draws).
//
// With the panel open, a quote chosen puts 💬 on the comment tab, which can be
// pressed then: it takes the quote, and the tab pressed stays where it is on
// the screen. A Timeline item selected makes the comment tab pressable too:
// it writes a comment on the whole message, and the bubble is marked.
//
// A bubble's 返信 pressed while text dragged over in that bubble is chosen
// writes on the quote too, as the FAB's 💬 does.
//
// The selection is the browser's own throughout: a drag chooses text, a press
// elsewhere lets go of it.
//
// The session is the test's own: a hello on the daemon's socket, with a
// transcript the test writes (rows of the shape Claude Code writes) in a
// config dir under the daemon's HOME. Nothing reaches a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, Page } from "playwright";
import {
  CommentsFileLineSchema,
  msgStartWithOf,
  parseWith,
  type CommentRecord,
} from "@ccmsg/protocol";
import {
  assistantContentRow,
  line,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2ec0000-0000-4000-8000-000000000002";
const id = (k: number) => `e2ec0000-0000-4000-8000-${String(k).padStart(12, "0")}`;
const ANSWER_START = "起動手順を終えました";
// Each browser chooses its own words, so the other's comment is not its.
const CHOSEN: Record<string, string> = {
  chromium: "状態ファイルを書き直す",
  webkit: "未決の問いを並べる",
};
const ANSWER = `${ANSWER_START}。\n\n次は${CHOSEN.chromium ?? ""}ことと、裁定待ちの md に${CHOSEN.webkit ?? ""}ことです。`;

let dir: string;
let webui: Webui;
let session: TestClient;
let commentsFile: string;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-cselect-");
  webui = await startWebui();
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const configDir = path.join(webui.home, ".claude-e2e");
  const transcript = path.join(configDir, "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  commentsFile = path.join(path.dirname(webui.sock), "sessions", `${SID}.comments.jsonl`);
  const head = { sessionId: SID, cwd };
  const rows = [
    userContentRow("質問 1", { ...head, uuid: id(1), timestamp: "2020-01-01T00:00:01.000Z" }),
    assistantContentRow([textBlock(ANSWER)], {
      ...head,
      uuid: id(2),
      timestamp: "2020-01-01T00:00:02.000Z",
    }),
  ];
  fs.writeFileSync(transcript, rows.map((r) => `${line(r)}\n`).join(""));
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

/** The comments the daemon kept (its comments file, the last line of a cid
 * winning). */
function keptComments(): CommentRecord[] {
  if (!fs.existsSync(commentsFile)) return [];
  const byCid = new Map<string, CommentRecord>();
  for (const text of fs.readFileSync(commentsFile, "utf8").split("\n")) {
    if (text.trim() === "") continue;
    const read = parseWith(CommentsFileLineSchema, text);
    if (read.ok && read.value.kind === "comment") byCid.set(read.value.cid, read.value);
  }
  return [...byCid.values()];
}

/** Chooses `words` in the drawn text of the bubble `bubble` (a selector),
 * as a person's drag does. */
async function choose(page: Page, bubble: string, words: string): Promise<void> {
  await page.evaluate(
    ({ bubble, words }) => {
      const scope = document.querySelector(`${bubble} .quotable`);
      if (scope === null) throw new Error("no text a quote is chosen in");
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const at = node.nodeValue?.indexOf(words) ?? -1;
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + words.length);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        return;
      }
      throw new Error(`no ${words} in the bubble`);
    },
    { bubble, words },
  );
}

/** Chooses text at the start of the bubble `bubble`'s drawn text with the
 * mouse (a press, a drag across, a release), and answers what was chosen. */
async function drag(page: Page, bubble: string, across: number): Promise<string> {
  const box = await page.evaluate((bubble) => {
    const rect = document.querySelector(`${bubble} .quotable p`)?.getBoundingClientRect();
    return rect === undefined ? null : { x: rect.left, y: rect.top, h: rect.height };
  }, bubble);
  if (box === null) throw new Error("no text a quote is chosen in");
  const y = box.y + box.h / 2;
  await page.mouse.move(box.x + 1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + across, y, { steps: 6 });
  await page.mouse.up();
  return page.evaluate(() => document.getSelection()?.toString() ?? "");
}

const RESPONSE = ".tl-bubble-assistant";
const PROMPT = ".tl-bubble-right";

for (const engine of BROWSERS) {
  const words = CHOSEN[engine.name()] ?? "";
  describe.skipIf(skipsEngine(engine))(`a comment on a quote in ${engine.name()}`, () => {
    let browser: Browser;
    let page: Page;
    const fab = (name: string) => page.getByRole("button", { name, exact: true });
    const plusFab = () => fab("このセッションに入力を送る");
    const commentFab = () => fab("選んだ箇所にコメントする");
    const panel = () => page.getByRole("dialog", { name: "セッションへの入力" });
    const tab = (name: string) => panel().getByRole("tab", { name });
    const closePanel = async () => {
      await panel().getByRole("button", { name: "入力欄を閉じる" }).click();
      await panel().waitFor({ state: "detached" });
    };
    /** The session's Timeline as it is first come to: no item selected,
     * nothing chosen, the input closed. */
    const open = async () => {
      await page.goto(`${webui.url}s/${SID}/timeline/head`);
      await page.getByRole("button", { name: "返信" }).first().waitFor();
      await plusFab().waitFor();
    };
    beforeAll(async () => {
      browser = await engine.launch();
      page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    test(
      "choose → the FAB's 💬 → the comment tab → 後で: the quote is kept, highlighted, with a 💬 after it",
      async () => {
        await open();
        const before = await plusFab().boundingBox();
        await choose(page, RESPONSE, words);
        // The FAB itself turns into 💬, where it was: no other button comes
        // out by the choice.
        await commentFab().waitFor();
        expect(await commentFab().boundingBox()).toEqual(before);
        expect(await plusFab().count()).toBe(0);

        await commentFab().click();
        await panel().waitFor();
        // The comment tab is the one chosen, and its head says the quote.
        expect(await tab("comment").getAttribute("aria-selected")).toBe("true");
        expect(await tab("main").getAttribute("aria-selected")).toBe("false");
        await panel().getByText(words, { exact: true }).waitFor();
        // The choice it was taken from is not offered again while it is written
        // on, whether or not the browser keeps the selection.
        expect(await tab("comment").getAttribute("title")).toBe("コメントを書いている");
        // While it is written on, the quote is painted in the bubble under the
        // highlight of what is written on.
        await page.waitForFunction(
          (target) =>
            [...(CSS.highlights.get("ccmsg-comment-writing") ?? [])].some(
              (range) => range instanceof Range && range.toString() === target,
            ),
          words,
        );
        // Its own highlight, not the kept comments' quotes'.
        expect(
          await page.evaluate(
            (target) =>
              [...(CSS.highlights.get("ccmsg-comment") ?? [])].some(
                (range) => range instanceof Range && range.toString() === target,
              ),
            words,
          ),
        ).toBe(false);
        const body = panel().getByRole("textbox", { name: "コメントの本文" });
        await body.fill("ここは?");
        // On a quote too 送る is chosen from the start; 後で, chosen and
        // pressed, keeps the comment unsent.
        const send = panel().getByRole("button", { name: "送る", exact: true });
        expect(await send.getAttribute("aria-current")).toBe("true");
        await panel().getByRole("button", { name: "後で に切り替える" }).click();
        await panel().getByRole("button", { name: "後で 溜める" }).click();
        await panel().waitFor({ state: "detached" });

        const kept = keptComments().find(
          (record) => record.anchor.kind === "selection" && record.anchor.text === words,
        );
        expect(kept?.anchor).toMatchObject({
          kind: "selection",
          uuid: id(2),
          msg_start_with: msgStartWithOf(ANSWER),
          text: words,
        });
        expect(kept?.author === "user" ? kept.body : undefined).toBe("ここは?");

        // Kept: the quote highlighted as a kept comment's (the CSS Custom
        // Highlight `ccmsg-comment`), the one written on gone, and a 💬 after it.
        const marks = page.getByRole("link", { name: /^コメント c\w+ — 押すとこのコメントを/ });
        await marks.first().waitFor();
        const highlighted = await page.evaluate(() =>
          [...(CSS.highlights.get("ccmsg-comment") ?? [])].map((range) =>
            range instanceof Range ? range.toString() : "",
          ),
        );
        expect(highlighted).toContain(words);
        expect(await page.evaluate(() => CSS.highlights.has("ccmsg-comment-writing"))).toBe(false);
        // The response draws the same text: the 💬 adds none.
        expect(await page.locator(`${RESPONSE} .quotable`).first().textContent()).not.toContain(
          "💬",
        );
        // At the top right corner of the quote's last line (in the gap between
        // the lines, hiding no character after it).
        const after = await page.evaluate((target) => {
          const range = [...(CSS.highlights.get("ccmsg-comment") ?? [])].find(
            (r) => r instanceof Range && r.toString() === target,
          );
          const rects = range instanceof Range ? [...range.getClientRects()] : [];
          const last = rects.at(-1);
          const boxes = [...document.querySelectorAll(".tl-comment-quote-mark")].map((el) =>
            el.getBoundingClientRect(),
          );
          return last === undefined
            ? null
            : boxes.some(
                (m) => Math.abs(m.left + 6 - last.right) < 4 && Math.abs(m.bottom - last.top) < 4,
              );
        }, words);
        expect(after).toBe(true);
      },
      E2E_TIMEOUT_MS,
    );

    // The selection is the browser's own (DR-0010 §9): a drag in a response
    // chooses text and a press elsewhere lets go of it, with the comment
    // watching it. The FAB follows: 💬 while text is chosen, + once it is not.
    test(
      "a drag chooses text and a press elsewhere lets go of it; the FAB turns 💬 and back to +",
      async () => {
        await open();
        expect(await drag(page, RESPONSE, 60)).not.toBe("");
        await commentFab().waitFor();
        // A press on the Timeline's own ground, off any text.
        const ground = await page.evaluate(() => {
          const rect = document.querySelector(".timeline-view")?.getBoundingClientRect();
          return rect === undefined ? null : { x: rect.left + 4, y: rect.top + rect.height / 2 };
        });
        expect(ground).not.toBeNull();
        if (ground === null) return;
        await page.mouse.click(ground.x, ground.y);
        await page.waitForFunction(() => document.getSelection()?.isCollapsed !== false);
        await plusFab().waitFor();
      },
      E2E_TIMEOUT_MS,
    );

    // The click that ends a drag choosing text in an item is the choice's: it
    // does not select the item's position, as a press of the item does
    // (click-kind.ts).
    test(
      "a drag choosing text in an item leaves the position as it was; a press of the item selects it",
      async () => {
        await open();
        const path = () => page.evaluate(() => location.pathname);
        const head = await path();
        expect(await drag(page, RESPONSE, 60)).not.toBe("");
        expect(await path()).toBe(head);
        await page.locator(`${RESPONSE} .quotable p`).first().click();
        await page.waitForFunction((head) => location.pathname !== head, head);
        const selected = await path();
        expect(await drag(page, RESPONSE, 60)).not.toBe("");
        expect(await path()).toBe(selected);
      },
      E2E_TIMEOUT_MS,
    );

    // A bubble's 返信 pressed while text is chosen in that bubble (DR-0062 §3)
    // writes on the quote, as the FAB's 💬 does: the head says the text
    // chosen, it is painted as written on, the bubble is not marked, and
    // what is kept is on the quote.
    test(
      "a drag chooses text in a response, and its 返信 writes on that quote",
      async () => {
        await open();
        const chosen = await drag(page, RESPONSE, 60);
        expect(chosen).not.toBe("");
        const reply = page.locator(RESPONSE).getByRole("button", { name: "返信" });
        await reply.click();
        await panel().waitFor();
        expect(await tab("comment").getAttribute("aria-selected")).toBe("true");
        await panel().getByText(chosen, { exact: true }).waitFor();
        await page.waitForFunction(
          (target) =>
            [...(CSS.highlights.get("ccmsg-comment-writing") ?? [])].some(
              (range) => range instanceof Range && range.toString() === target,
            ),
          chosen,
        );
        expect(await reply.getAttribute("aria-expanded")).toBe("false");
        const body = `返信から ${engine.name()}`;
        await panel().getByRole("textbox", { name: "コメントの本文" }).fill(body);
        // On a quote taken by 返信 too, 送る is chosen from the start, and
        // ⌘+Shift+Enter keeps the comment unsent.
        const send = panel().getByRole("button", { name: "送る", exact: true });
        expect(await send.getAttribute("aria-current")).toBe("true");
        await page.keyboard.press("Meta+Shift+Enter");
        await panel().waitFor({ state: "detached" });
        const kept = keptComments().find(
          (record) => record.author === "user" && record.body === body,
        );
        expect(kept?.anchor).toMatchObject({
          kind: "selection",
          uuid: id(2),
          msg_start_with: msgStartWithOf(ANSWER),
          text: chosen,
        });
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "with the panel open, a quote chosen puts 💬 on the comment tab; pressing it takes the quote and the tab stays in place",
      async () => {
        await open();
        await plusFab().click();
        await panel().waitFor();
        // Nothing to comment on: the comment tab cannot be pressed.
        expect(await tab("comment").getAttribute("aria-disabled")).toBe("true");
        const main = panel().getByRole("textbox");
        await main.fill("main の書きかけ");

        // Chosen with the mouse, the panel open: the press that ends the drag
        // is outside the panel, and does not close it.
        const chosen = await drag(page, PROMPT, 30);
        expect(chosen).not.toBe("");
        // Offered: the tab says so and can be pressed (a disabled tab is no
        // button).
        const offered = panel().getByRole("tab", { name: "comment", disabled: false });
        await panel().getByTitle("選んだ箇所にコメントする").waitFor();
        const at = await offered.boundingBox();
        await offered.click();
        await panel().getByRole("textbox", { name: "コメントの本文" }).waitFor();
        expect(await tab("comment").getAttribute("aria-selected")).toBe("true");
        // The tab pressed is where it was: the panel is as tall as before.
        expect(await tab("comment").boundingBox()).toEqual(at);
        // On a quote in the person's own prompt (DR-0062 §2).
        await panel().getByText(chosen, { exact: true }).waitFor();
        // Each tab holds its own text: the comment's starts empty, and main's
        // is there when the tab is chosen again.
        expect(await panel().getByRole("textbox").inputValue()).toBe("");
        await panel().getByRole("textbox").fill("comment の書きかけ");
        await tab("main").click();
        await panel()
          .getByRole("textbox", { name: "コメントの本文" })
          .waitFor({ state: "detached" });
        expect(await panel().getByRole("textbox").inputValue()).toBe("main の書きかけ");
        expect(await tab("main").boundingBox()).not.toBeNull();
        await panel().getByRole("textbox").fill("");
        await closePanel();
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "a Timeline item selected makes the comment tab pressable: it writes on the whole message, and the bubble is marked",
      async () => {
        await open();
        // Select the response's item (a press on its bubble, off its controls).
        await page.getByText(ANSWER_START, { exact: false }).first().click();
        await page.waitForFunction((uuid) => location.pathname.endsWith(uuid), id(2));
        // No quote is chosen: the FAB stays +, and opens on main.
        await plusFab().click();
        await panel().waitFor();
        expect(await tab("main").getAttribute("aria-selected")).toBe("true");
        const offered = panel().getByRole("tab", { name: "comment", disabled: false });
        await offered.click();
        await panel().getByRole("textbox", { name: "コメントの本文" }).waitFor();
        // The message's start in the head, and the bubble's 返信 says the input
        // writes on it.
        await panel().getByText(msgStartWithOf(ANSWER), { exact: true }).waitFor();
        const reply = page.locator(RESPONSE).getByRole("button", { name: "返信" });
        expect(await reply.getAttribute("aria-expanded")).toBe("true");
        await panel().getByRole("textbox").fill("全体に");
        await panel().getByRole("button", { name: "後で に切り替える" }).click();
        await panel().getByRole("button", { name: "後で 溜める" }).click();
        await panel().waitFor({ state: "detached" });
        const kept = keptComments().find(
          (record) =>
            record.anchor.kind === "message" &&
            record.author === "user" &&
            record.body === "全体に",
        );
        expect(kept?.anchor).toMatchObject({ kind: "message", uuid: id(2) });
        expect(await reply.getAttribute("aria-expanded")).toBe("false");
      },
      E2E_TIMEOUT_MS,
    );
  });
}
