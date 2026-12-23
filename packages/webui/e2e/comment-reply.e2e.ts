// The agent's reply to a comment in a real browser (DR-0062 §5, §12): the
// session's `comment_reply` (op comment_reply on the daemon's socket, as the
// module asks it) answers a comment the person sent, and the row of the call
// Claude Code writes is drawn as the reply's bubble: on the agent's side, its
// head (that it is a comment_reply, the cid it answers and that comment's
// start) above its body drawn as markdown, and 返信 and ✔️ in its footer. 返信
// on a bubble opens the session's input on its comment tab (DR-0062 §3: the
// Timeline's items, where it is scrolled and the 返信 pressed stay where they
// are), writing a comment on that bubble; pressed while the input is open, it
// keeps the input open and changes what the comment tab writes on, and what
// was written on the one before stays kept for it (its 返信 shows so). A
// person's prompt carries 返信 too. A comment written on the agent's reply
// answers it (its cid), which the 💬 filter lists as a reply to the agent's
// reply, unsent, at the bottom of the list (DR-0062 §13). The filter lists
// the person's comments only: the agent's reply comes out when its thread is
// opened from the comment it answers. The boxes of the filter's head hide
// what is sent (sent) and the comments (comment), and 全部送信 counts what it
// sends, hidden or not. A file attached in the comment tab goes up to the
// daemon (POST /attachment) and is kept under its state dir with the
// comment.
//
// The session is the test's own: a hello on the daemon's socket, with a
// transcript the test writes (rows of the shape Claude Code writes) in a
// config dir under the daemon's HOME, and the comment it answers in the
// daemon's comments file before the daemon reads it. Nothing reaches a
// Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, Locator, Page } from "playwright";
import {
  CCMSG_TOOLS,
  commentBlockText,
  commentReplyRecordedText,
  msgStartWithOf,
  type UserComment,
} from "@ccmsg/protocol";
import {
  assistantContentRow,
  line,
  textBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { attachmentDir } from "../../daemon/src/attachment.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2ec0000-0000-4000-8000-000000000001";
const id = (k: number) => `e2ec0000-0000-4000-8000-${String(k).padStart(12, "0")}`;
const COMMENTED = "この関数は呼び出し側で null を返すことがある";
const QUESTION = "ここは undefined を返すのでは？";
const ANSWER = "そう、呼び出し側が **null** を返す時は `undefined` になる";
/** A whole PNG (1x1, transparent) to attach: a file that is only the PNG
 * signature does not decode, and WebKit lays such a broken image out at 0x0
 * at times, which is not visible. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

let dir: string;
let webui: Webui;
let session: TestClient;
let replyCid: string;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-creply-");
  webui = await startWebui();
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const configDir = path.join(webui.home, ".claude-e2e");
  const transcript = path.join(configDir, "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const head = { sessionId: SID, cwd };
  // The comment the person sent on the answer, seen delivered in its row.
  const comment: UserComment = {
    kind: "comment",
    author: "user",
    cid: "c0001",
    session_id: SID,
    anchor: { kind: "message", uuid: id(2), msg_start_with: COMMENTED },
    body: QUESTION,
    written: { at: "2020-01-01T00:00:03.000Z", after_uuid: id(2) },
    sent: { at: "2020-01-01T00:00:03.000Z", after_uuid: id(2) },
    updated_at: "2020-01-01T00:00:03.000Z",
    btw: false,
    status: "delivered",
    row_uuid: id(3),
  };
  const comments = path.join(path.dirname(webui.sock), "sessions", `${SID}.comments.jsonl`);
  fs.mkdirSync(path.dirname(comments), { recursive: true });
  fs.writeFileSync(comments, `${JSON.stringify(comment)}\n`);
  // Earlier exchanges, so the Timeline is taller than the page and scrolls.
  const earlier = Array.from({ length: 6 }, (_, i) => [
    userContentRow(`前の質問 ${i}`, {
      ...head,
      uuid: id(100 + 2 * i),
      timestamp: `2019-12-31T23:59:${String(10 + 2 * i)}.000Z`,
    }),
    assistantContentRow([textBlock(`前の答え ${i}\n\n${"長い答えの段落。".repeat(40)}`)], {
      ...head,
      uuid: id(101 + 2 * i),
      timestamp: `2019-12-31T23:59:${String(11 + 2 * i)}.000Z`,
    }),
  ]).flat();
  const rows = [
    ...earlier,
    userContentRow("質問 1", { ...head, uuid: id(1), timestamp: "2020-01-01T00:00:01.000Z" }),
    assistantContentRow([textBlock(COMMENTED)], {
      ...head,
      uuid: id(2),
      timestamp: "2020-01-01T00:00:02.000Z",
    }),
    userContentRow(
      commentBlockText({
        comment: "c0001",
        on: { kind: "msg_start_with", value: COMMENTED },
        body: QUESTION,
      }),
      {
        ...head,
        uuid: id(3),
        timestamp: "2020-01-01T00:00:03.000Z",
      },
    ),
  ];
  fs.writeFileSync(transcript, rows.map((r) => `${line(r)}\n`).join(""));
  session = await sessionConn({ sock: webui.sock }, SID, {
    cwd,
    transcript_path: transcript,
    config_dir: configDir,
  });
  // The model calls comment_reply; the module asks the daemon, and Claude
  // Code writes the call and the text the tool answered.
  const replied = await session.requestOk({
    op: "comment_reply",
    cid: "c0001",
    body: ANSWER,
    tool_use_id: "toolu_e2e_reply",
  });
  replyCid = replied.cid;
  const call = [
    assistantContentRow(
      [toolUseBlock(CCMSG_TOOLS.comment_reply, { cid: "c0001", body: ANSWER }, "toolu_e2e_reply")],
      { ...head, uuid: id(4), timestamp: "2020-01-01T00:00:04.000Z" },
    ),
    userContentRow(
      [
        {
          type: "tool_result",
          tool_use_id: "toolu_e2e_reply",
          content: commentReplyRecordedText("c0001", replied.quote, replied.cid),
        },
      ],
      { ...head, uuid: id(5), timestamp: "2020-01-01T00:00:04.000Z" },
    ),
  ];
  fs.appendFileSync(transcript, call.map((r) => `${line(r)}\n`).join(""));
}, E2E_TIMEOUT_MS);
afterAll(async () => {
  await session.end();
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  // Where POST /attachment put the uploads (the daemon's TMPDIR is the run's).
  fs.rmSync(path.dirname(attachmentDir()), { recursive: true, force: true });
});

/** The session's input, open (DR-0035 §1). */
const inputPanel = (page: Page): Locator =>
  page.getByRole("dialog", { name: "セッションへの入力" });

/** The 返信 of the bubble `bubble`. */
const replyOf = (bubble: Locator): Locator => bubble.getByRole("button", { name: "返信" });

/** Brings `target` to the middle of the Timeline at once (clear of the input
 * open at the bottom right), and answers where it is on the screen then. */
async function toMiddle(target: Locator): Promise<{ x: number; y: number } | null> {
  await target.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const box = await target.boundingBox();
  return box === null ? null : { x: box.x, y: box.y };
}

/** The bubble of the earlier response `前の答え <i>`. */
const earlierAnswer = (page: Page, i: number): Locator =>
  page.locator(".tl-bubble-assistant").filter({ hasText: `前の答え ${String(i)}` });

/** The bubble of the earlier prompt `前の質問 <i>` (a person's own). */
const earlierPrompt = (page: Page, i: number): Locator =>
  page.locator(".tl-bubble-right").filter({ hasText: `前の質問 ${String(i)}` });

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`the agent's reply in ${engine.name()}`, () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
      browser = await engine.launch();
      page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await page.goto(`${webui.url}s/${SID}/timeline/head`);
      await page.locator(".tl-bubble-comment-reply").waitFor();
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    test(
      "the call's row is the reply's bubble, its head over its markdown body, 返信 and ✔️ at its foot",
      async () => {
        const bubble = page.locator(".tl-bubble-comment-reply");
        const head = bubble.locator(".tl-comment-reply-head");
        expect(await head.textContent()).toContain("c0001 への返信");
        expect(await head.locator(".tl-comment-quote").textContent()).toBe(QUESTION);
        expect(await bubble.locator("strong").textContent()).toBe("null");
        expect(await bubble.locator("code").first().textContent()).toBe("undefined");
        // On the agent's side, as a response is.
        const box = await bubble.boundingBox();
        const lines = await page.locator(".tl-lines").boundingBox();
        expect(box !== null && lines !== null && box.x - lines.x < 40).toBe(true);
        // The head stands above the body.
        const headBox = await head.boundingBox();
        const bodyBox = await bubble.locator(".tl-text").boundingBox();
        expect(
          headBox !== null && bodyBox !== null && headBox.y + headBox.height <= bodyBox.y + 1,
        ).toBe(true);
        await bubble.hover();
        expect(await bubble.locator(".tl-comment-reply").isVisible()).toBe(true);
        expect(await bubble.getByRole("button", { name: "解決済みにする" }).count()).toBe(1);
        // 元のコメントへ goes to the comment's bubble.
        await head.getByRole("button", { name: "元のコメントへ" }).click();
        await page.waitForURL(new RegExp(`/timeline/${id(3)}`));
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "返信 shows without a hover at the bottom right of a response's, a person's prompt's, a reply's and a delivered comment's body",
      async () => {
        // DR-0062 §3: a row of its own at the bottom of the body, the button
        // at its right end. A person's prompt and a comment the person sent to
        // the conversation (delivered here) carry it too.
        await page.mouse.move(0, 0);
        const plain = [
          ".tl-bubble-assistant:not(.tl-bubble-comment-reply)",
          ".tl-bubble-right:not(.tl-bubble-comment)",
        ];
        for (const selector of [...plain, ".tl-bubble-comment-reply", ".tl-bubble-comment"]) {
          const body = page.locator(selector).first().locator(".tl-bubble-body");
          const reply = body.locator(".tl-comment-reply");
          expect(await reply.isVisible()).toBe(true);
          const box = await body.boundingBox();
          const at = await reply.boundingBox();
          expect(box !== null && at !== null).toBe(true);
          if (box === null || at === null) return;
          // Inside the box, at its right end and its bottom.
          expect(at.x >= box.x && at.x + at.width <= box.x + box.width).toBe(true);
          expect(box.x + box.width - (at.x + at.width)).toBeLessThan(24);
          expect(box.y + box.height - (at.y + at.height)).toBeLessThan(24);
          // A thread's bubble has its ✔️解決済み inside the body too, just left
          // of 返信 on its row, as tall as 返信 (DR-0062 P14).
          if (plain.includes(selector)) continue;
          const resolve = body.getByRole("button", { name: "解決済みにする" });
          expect(await resolve.isVisible()).toBe(true);
          const mark = await resolve.boundingBox();
          expect(mark).not.toBeNull();
          if (mark === null) return;
          expect(mark.x).toBeGreaterThanOrEqual(box.x);
          expect(mark.x + mark.width).toBeLessThanOrEqual(at.x);
          expect(at.x - (mark.x + mark.width)).toBeLessThan(24);
          expect(mark.y + mark.height / 2).toBeCloseTo(at.y + at.height / 2, 0);
          expect(mark.height).toBeCloseTo(at.height, 0);
        }
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "返信 opens the session's input on its comment tab: the items, the scroll and the 返信 pressed stay",
      async () => {
        const bubble = page.locator(".tl-bubble-comment-reply");
        const reply = replyOf(bubble);
        await reply.scrollIntoViewIfNeeded();
        const view = page.locator(".timeline-view");
        const before = await view.evaluate((el) => ({
          top: el.scrollTop,
          room: el.scrollHeight - el.clientHeight,
          items: el.querySelectorAll(".tl-lines *").length,
        }));
        // The Timeline scrolls here, so a move of it would show.
        expect(before.room).toBeGreaterThan(0);
        const pressedAt = await reply.boundingBox();
        expect(await reply.getAttribute("aria-expanded")).toBe("false");
        await reply.click();
        const panel = inputPanel(page);
        await panel.waitFor();
        const after = await view.evaluate((el) => ({
          top: el.scrollTop,
          items: el.querySelectorAll(".tl-lines *").length,
        }));
        // Nothing is put among the Timeline's items, and neither it nor the
        // button pressed moves.
        expect(after).toEqual({ top: before.top, items: before.items });
        expect(await reply.boundingBox()).toEqual(pressedAt);
        // The comment tab is the one chosen, on the reply (its cid), and its
        // text has the focus.
        expect(
          await panel.getByRole("tab", { name: "comment" }).getAttribute("aria-selected"),
        ).toBe("true");
        expect(await panel.getByRole("tab", { name: "main" }).getAttribute("aria-selected")).toBe(
          "false",
        );
        await panel.getByText(`↩ ${replyCid} への返信`, { exact: true }).waitFor();
        const text = panel.getByRole("textbox", { name: "コメントの本文" });
        await page.waitForFunction(
          (el) => el === document.activeElement,
          await text.elementHandle(),
        );
        // The bubble says the input writes on it, while it does.
        expect(await reply.getAttribute("aria-expanded")).toBe("true");
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
        expect(await view.evaluate((el) => el.scrollTop)).toBe(before.top);
        expect(await reply.boundingBox()).toEqual(pressedAt);
        expect(await reply.getAttribute("aria-expanded")).toBe("false");
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "返信 with the input open keeps it open on the comment tab; another 返信 changes what it writes on, and the first keeps what was written on it",
      async () => {
        await page.goto(`${webui.url}s/${SID}/timeline/head`);
        await page.locator(".tl-bubble-comment-reply").waitFor();
        await page.getByRole("button", { name: "このセッションに入力を送る", exact: true }).click();
        const panel = inputPanel(page);
        await panel.waitFor();
        const tab = (name: string) => panel.getByRole("tab", { name });
        expect(await tab("main").getAttribute("aria-selected")).toBe("true");
        // The same panel throughout: it is not closed and opened again.
        await panel.evaluate((el) => el.setAttribute("data-e2e-same", ""));
        const same = () => panel.evaluate((el) => el.hasAttribute("data-e2e-same"));

        // A response's 返信, the input open on main.
        const first = replyOf(earlierAnswer(page, 2));
        const firstAt = await toMiddle(first);
        await first.click();
        const text = panel.getByRole("textbox", { name: "コメントの本文" });
        await text.waitFor();
        expect(await same()).toBe(true);
        expect(await tab("comment").getAttribute("aria-selected")).toBe("true");
        expect(await first.getAttribute("aria-expanded")).toBe("true");
        // The button pressed stays where it was.
        const firstAfter = await first.boundingBox();
        expect(firstAfter === null ? null : { x: firstAfter.x, y: firstAfter.y }).toEqual(firstAt);
        const firstStart = msgStartWithOf(`前の答え 2\n\n${"長い答えの段落。".repeat(40)}`);
        await panel.getByText(firstStart, { exact: true }).waitFor();
        const written = `${engine.name()} の書きかけ`;
        await text.fill(written);

        // A person's prompt's 返信, the comment tab writing on the response:
        // the tab writes on the prompt now, with nothing written yet.
        const second = replyOf(earlierPrompt(page, 3));
        await toMiddle(second);
        await second.click();
        await panel.getByText("前の質問 3", { exact: true }).waitFor();
        expect(await same()).toBe(true);
        expect(await text.inputValue()).toBe("");
        expect(await second.getAttribute("aria-expanded")).toBe("true");
        expect(await first.getAttribute("aria-expanded")).toBe("false");
        // What was written on the response is kept for it, and its 返信 says so.
        expect(await first.getAttribute("title")).toBe("書きかけの下書きがあります");
        expect(await second.getAttribute("title")).toBe("このバブルにコメントする");

        // Back on the response: its text goes on from where it was left.
        await toMiddle(first);
        await first.click();
        await panel.getByText(firstStart, { exact: true }).waitFor();
        expect(await text.inputValue()).toBe(written);
        expect(await first.getAttribute("title")).toBe("このバブルにコメントする");
        // Left empty, nothing is kept for it.
        await text.fill("");
        await panel.getByRole("button", { name: "入力欄を閉じる" }).click();
        await panel.waitFor({ state: "detached" });
        expect(await first.getAttribute("title")).toBe("このバブルにコメントする");
        expect(await first.getAttribute("aria-expanded")).toBe("false");
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "返信 on a person's prompt keeps a comment on that message, listed under 💬",
      async () => {
        await page.goto(`${webui.url}s/${SID}/timeline/head`);
        await page.locator(".tl-bubble-comment-reply").waitFor();
        const reply = replyOf(earlierPrompt(page, 4));
        await toMiddle(reply);
        await reply.click();
        const panel = inputPanel(page);
        const body = `${engine.name()} からのプロンプトへのコメント`;
        await panel.getByRole("textbox", { name: "コメントの本文" }).fill(body);
        await panel.getByRole("button", { name: "後で に切り替える" }).click();
        await panel.getByRole("button", { name: "後で 溜める" }).click();
        await panel.waitFor({ state: "detached" });
        // The prompt's item carries its 💬 with the count.
        await page
          .locator(".tl-item")
          .filter({ has: earlierPrompt(page, 4) })
          .getByRole("link", { name: /^コメント \d+ 件 — 押すとコメントだけを表示$/ })
          .waitFor();
        await page.goto(`${webui.url}s/${SID}/timeline/head?filter=comment`);
        const unsent = page.getByRole("group", { name: "未送信のコメント" }).filter({
          hasText: body,
        });
        await unsent.waitFor();
        // What it is on is the block's `on` it is sent with: the prompt's start.
        await unsent.getByText("前の質問 4", { exact: true }).waitFor();
        await takeBack(page, unsent);
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "返信 on the reply keeps a comment that answers it, listed under 💬",
      async () => {
        await page.goto(`${webui.url}s/${SID}/timeline/head`);
        const bubble = page.locator(".tl-bubble-comment-reply");
        await replyOf(bubble).click();
        const body = `${engine.name()} からの返信の返信`;
        const form = inputPanel(page);
        await form.getByRole("textbox", { name: "コメントの本文" }).fill(body);
        // 後で: kept unsent. The split button starts on 送る; pressing 後で
        // chooses it, pressing it chosen keeps the comment.
        await form.getByRole("button", { name: "後で に切り替える" }).click();
        await form.getByRole("button", { name: "後で 溜める" }).click();
        await form.waitFor({ state: "detached" });
        await page.goto(`${webui.url}s/${SID}/timeline/head?filter=comment`);
        const unsent = page.getByRole("group", { name: "未送信のコメント" }).filter({
          hasText: body,
        });
        await unsent.waitFor();
        expect(await unsent.getAttribute("class")).toContain("tl-bubble-comment");
        // What it is on is the block's `on` it is sent with: a reply to the
        // agent's reply.
        expect(await unsent.locator(".tl-comment-reply-to").textContent()).toBe(
          `↩ ${replyCid} への返信`,
        );
        // The agent's reply is not listed until its thread is opened: the
        // disclosure at the head of the comment it answers opens it.
        const reply = page.locator(".tl-bubble-comment-reply");
        await reply.waitFor({ state: "attached" });
        expect(await reply.isVisible()).toBe(false);
        const sentComment = page
          .locator(".tl-bubble-comment:not([data-unsent])")
          .filter({ hasText: QUESTION });
        const disclosure = sentComment.getByRole("button", { name: "💬 コメント" });
        expect(await disclosure.getAttribute("aria-expanded")).toBe("false");
        await disclosure.click();
        await reply.waitFor();
        expect(await disclosure.getAttribute("aria-expanded")).toBe("true");
        // The unsent reply is of the opened thread, yet stays at the bottom:
        // below the comment and the reply it answers, not drawn among them.
        expect(
          await page.locator(".tl-item[data-thread-open]").filter({ has: unsent }).count(),
        ).toBe(1);
        const unsentBox = await unsent.boundingBox();
        const replyBox = await reply.boundingBox();
        const sentBox = await sentComment.boundingBox();
        expect(unsentBox).not.toBeNull();
        expect(replyBox).not.toBeNull();
        expect(sentBox).not.toBeNull();
        if (unsentBox === null || replyBox === null || sentBox === null) return;
        expect(replyBox.y).toBeGreaterThanOrEqual(sentBox.y + sentBox.height);
        expect(unsentBox.y).toBeGreaterThanOrEqual(replyBox.y + replyBox.height);
        // The unsent one wears the same green as what is sent (DR-0062 §13:
        // unsent is no less important, so it is not faded).
        const green = (at: typeof unsent) =>
          at
            .locator(":scope > .tl-bubble-body")
            .evaluate((el) => getComputedStyle(el).backgroundColor);
        expect(await green(unsent)).toBe(await green(sentComment));
        // A comment that is not a btw keeps its own dashed frame.
        expect(
          await sentComment
            .locator(":scope > .tl-bubble-body")
            .evaluate((el) => getComputedStyle(el).borderTopStyle),
        ).toBe("dashed");
        // The head's boxes: without sent only the unsent one stays, without
        // comment it goes too. 全部送信 sends what is kept, hidden or not, and
        // counts it so. The thread stays open through the boxes.
        const head = page.locator(".tl-comments-head");
        expect(await head.getByRole("button", { name: "全部送信 (1)" }).isEnabled()).toBe(true);
        await head.getByRole("checkbox", { name: "sent" }).uncheck();
        await reply.waitFor({ state: "hidden" });
        expect(await sentComment.isVisible()).toBe(false);
        expect(await unsent.isVisible()).toBe(true);
        await head.getByRole("checkbox", { name: "comment" }).uncheck();
        await unsent.waitFor({ state: "hidden" });
        expect(await head.getByRole("button", { name: "全部送信 (1)" }).isEnabled()).toBe(true);
        await head.getByRole("checkbox", { name: "comment" }).check();
        await head.getByRole("checkbox", { name: "sent" }).check();
        await reply.waitFor();
        expect(await disclosure.getAttribute("aria-expanded")).toBe("true");
        await takeBack(page, unsent);
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "a file attached in the comment tab goes up to the daemon, and the comment keeps it under the state dir",
      async () => {
        // DR-0062 §3, §15: the comment tab attaches as the main tab does (📎 here),
        // and the daemon moves the file the upload left under its state dir
        // as it keeps the comment, its body's [FILE<n>] the session's number.
        // The unsent comment's bubble shows the body as it goes: that file.
        await page.goto(`${webui.url}s/${SID}/timeline/head`);
        const bubble = page.locator(".tl-bubble-comment-reply");
        await replyOf(bubble).click();
        const form = inputPanel(page);
        const text = form.getByRole("textbox", { name: "コメントの本文" });
        const body = `${engine.name()} の添付つき`;
        await text.fill(body);
        await form.locator('input[type="file"]').setInputFiles({
          name: `${engine.name()}.png`,
          mimeType: "image/png",
          buffer: PNG,
        });
        const chip = form.locator(".composer-attachment-label");
        await chip.filter({ hasText: `${engine.name()}.png` }).waitFor();
        expect(await text.inputValue()).toMatch(new RegExp(`^${body}\\[FILE\\d+\\]$`));
        // 後で: kept unsent. The split button starts on 送る; pressing 後で
        // chooses it, pressing it chosen keeps the comment.
        await form.getByRole("button", { name: "後で に切り替える" }).click();
        await form.getByRole("button", { name: "後で 溜める" }).click();
        await form.waitFor({ state: "detached" });
        await page.goto(`${webui.url}s/${SID}/timeline/head?filter=comment`);
        const unsent = page.getByRole("group", { name: "未送信のコメント" }).filter({
          hasText: body,
        });
        await unsent.waitFor();
        // A kept image is drawn as an image, by its name (DR-0062 P29).
        const image = unsent.locator(".tl-comment-body img.md-attachment-image");
        await image.waitFor();
        // Drawn from the kept file: the image decodes, its 1x1 pixel.
        await page.waitForFunction(
          (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth === 1,
          await image.elementHandle(),
        );
        const name = new RegExp(`${SID}\\.att-[0-9a-f-]+\\.png`).exec(
          (await image.getAttribute("src")) ?? "",
        )?.[0];
        expect(name).toBeDefined();
        const kept = path.join(path.dirname(webui.sock), "sessions", name ?? "");
        expect(fs.existsSync(kept)).toBe(true);
        // The daemon serves the kept file by its name (DR-0062 P29), as the
        // webui links it: the bytes uploaded, an image.
        const served = await page.request.get(`${webui.url}attachment/${path.basename(kept)}`);
        expect(served.status()).toBe(200);
        expect(served.headers()["content-type"]).toBe("image/png");
        expect(Buffer.compare(await served.body(), PNG)).toBe(0);
        await takeBack(page, unsent);
        // Taken back, the comment's file stays (the state dir's clean-up takes it).
        expect(fs.existsSync(kept)).toBe(true);
      },
      E2E_TIMEOUT_MS,
    );
  });
}

/** Takes the unsent comment `unsent` back: its 編集, then the comment tab's
 * 削除, pressed twice (DR-0062 §3). */
async function takeBack(page: Page, unsent: Locator): Promise<void> {
  await unsent.getByRole("button", { name: "編集" }).click();
  await inputPanel(page).getByRole("button", { name: "削除 に切り替える" }).dblclick();
  await unsent.waitFor({ state: "detached" });
}

// The footers at a phone's width (DR-0049 §8): the hover toolbar (the
// translation tabs, md|source, ✔️ or ☰) stays one line, on the time's line
// or on the one line below it, so a toolbar not shown leaves at most one
// line of room under the time, and all its buttons are seen without moving
// it sideways. Measured with no hover (the toolbar is not shown), in the
// whole Timeline and under 💬 with the reply's thread opened, where the
// reply's footer had wrapped to three lines
// (docs/issue/2026-11-23-bubble-footer-toolbar-wraps-on-narrow-width.md).
// The Timeline is the phone's width with the agent list hidden. With the list
// shown and widened, the Timeline at its floor (17rem), the toolbar is still
// one line and what does not fit is sent sideways, reachable by scrolling it
// (kawaz 2026-11-23). At a phone's width the Timeline keeps the screen's width
// beside the list (DR-0025 §6), so the floor is seen in a window a little wider
// than a phone's (800px, the sessions beside it).
for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`the footers at a phone's width in ${engine.name()}`, () => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await engine.launch();
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    for (const filter of ["", "?filter=comment"]) {
      for (const listShown of [false, true]) {
        test(
          `${filter === "" ? "the Timeline" : "💬"}${listShown ? " beside the widened agent list" : ""}: a footer is the time's line and at most one toolbar line`,
          async () => {
            const page = await browser.newPage({
              viewport: { width: listShown ? 800 : 390, height: 844 },
            });
            try {
              await page.addInitScript((shown) => {
                // The list is hidden at first at a phone's width: the window
                // is told it was shown.
                sessionStorage.setItem("ccmsg.timelineTreeOpen", shown ? "1" : "0");
                if (shown) localStorage.setItem("ccmsg.timelinePaneRatio", "0.95");
              }, listShown);
              await page.goto(`${webui.url}s/${SID}/timeline/head${filter}`);
              if (filter !== "") {
                // Under 💬 the reply comes out with its thread, opened from
                // the comment it answers (DR-0062 §13).
                await page
                  .locator(".tl-bubble-comment")
                  .filter({ hasText: QUESTION })
                  .getByRole("button", { name: "💬 コメント" })
                  .click();
              }
              await page.locator(".tl-bubble-comment-reply .tl-msg-toolbar").waitFor();
              await page.mouse.move(0, 0);
              const footers = await page.evaluate(() =>
                [...document.querySelectorAll(".tl-lines .tl-bubble-footer")]
                  .filter((footer) => footer.getClientRects().length > 0)
                  .map((footer) => {
                    const height = (el: Element | null) => el?.getBoundingClientRect().height ?? 0;
                    const toolbar = footer.querySelector(":scope > .tl-msg-toolbar");
                    const time = footer.querySelector(":scope > .tl-bubble-time");
                    const timeStyle = time === null ? null : getComputedStyle(time);
                    const tallest = Math.max(
                      0,
                      ...[...(toolbar?.children ?? [])].map((el) => height(el)),
                    );
                    return {
                      reply: footer.parentElement?.classList.contains("tl-bubble-comment-reply"),
                      footer: height(footer),
                      // With its margin (the room it keeps under the bubble).
                      time:
                        height(time) +
                        Number.parseFloat(timeStyle?.marginTop ?? "0") +
                        Number.parseFloat(timeStyle?.marginBottom ?? "0"),
                      rowGap: Number.parseFloat(getComputedStyle(footer).rowGap),
                      toolbar: height(toolbar),
                      tallest,
                      hidden: toolbar === null ? 0 : toolbar.scrollWidth - toolbar.clientWidth,
                      // Scrolled to its end, the last button's right edge is in the toolbar.
                      lastOut: (() => {
                        if (toolbar === null) return 0;
                        toolbar.scrollLeft = toolbar.scrollWidth;
                        const last = toolbar.lastElementChild?.getBoundingClientRect().right ?? 0;
                        const out = last - toolbar.getBoundingClientRect().right;
                        toolbar.scrollLeft = 0;
                        return out;
                      })(),
                    };
                  }),
              );
              const tl = await page.evaluate(
                () =>
                  document
                    .querySelector(".session-tab-panel:not([hidden]) .session-pane-viewer")
                    ?.getBoundingClientRect().width ?? 0,
              );
              // The list hidden: the phone's width; shown and widened (800px): the floor.
              expect(tl).toBeCloseTo(listShown ? 272 : 390, 0);
              expect(footers.some((f) => f.reply)).toBe(true);
              for (const f of footers) {
                // One line: as tall as its tallest button.
                expect(f.toolbar).toBeLessThanOrEqual(f.tallest + 1);
                // The time's line, then the toolbar's on the same or the next line.
                expect(f.footer).toBeLessThanOrEqual(f.time + f.rowGap + f.toolbar + 1);
                if (listShown) {
                  // What does not fit is sent sideways, reachable by scrolling.
                  expect(f.lastOut).toBeLessThanOrEqual(1);
                } else {
                  // Nothing of it out of sight to the side.
                  expect(f.hidden).toBeLessThanOrEqual(1);
                }
              }
            } finally {
              await page.close();
            }
          },
          E2E_TIMEOUT_MS,
        );
      }
    }
  });
}
