// A comment on a quote in a file in a real browser (DR-0062 §2, §3, §12, §13,
// P9, P20, P26): choosing text in the Files tab's source, or in its markdown
// preview, turns the closed FAB's + into 💬; pressing it opens the session's
// input on its comment tab with the file, its line and the text chosen in
// its head; 後で (the split button starts on 送る) keeps a comment whose anchor is the quote in the file (its
// path relative to the cwd, the view, the text and what is around it, the
// line and column, the line as it read). The view then shows the quote
// highlighted with a 💬 after it; the 💬 goes to the 💬 filter with the comment
// there, and its 「コメントした場所へ」 comes back to the file with the quote
// brought into view. The line numbers alone and the 編集 mode make no quote.
//
// The session is the test's own: a hello on the daemon's socket, with a
// transcript the test writes in a config dir under the daemon's HOME and a
// file in its cwd. Nothing reaches a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, Locator, Page } from "playwright";
import { CommentsFileLineSchema, parseWith, type CommentRecord } from "@ccmsg/protocol";
import {
  assistantContentRow,
  line,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import {
  BROWSERS,
  E2E_TIMEOUT_MS,
  rememberMarkdownSource,
  skipsEngine,
  startWebui,
  type Webui,
} from "./harness.ts";

const SID = "e2ec0000-0000-4000-8000-000000000003";
const id = (k: number) => `e2ec0000-0000-4000-8000-${String(k).padStart(12, "0")}`;
const FILE = "docs/QUESTIONS.md";
// Long enough that the file scrolls, the quote far down it.
const CONTENT = [
  "# 問い",
  "",
  ...Array.from({ length: 60 }, (_, i) => `- Q${String(i + 1)}: 済み`),
  "",
  "## 裁定待ち",
  "",
  "- chromium の問い: 起動の順を決める",
  "- webkit の問い: 片付けの時機を決める",
  "",
  "## 確認待ち",
  "",
].join("\n");
const CHOSEN: Record<string, string> = {
  chromium: "起動の順を決める",
  webkit: "片付けの時機を決める",
};

let dir: string;
let webui: Webui;
let session: TestClient;
let commentsFile: string;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-cfiles-");
  webui = await startWebui();
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(path.join(cwd, "docs"), { recursive: true });
  fs.writeFileSync(path.join(cwd, FILE), CONTENT);
  const configDir = path.join(webui.home, ".claude-e2e");
  const transcript = path.join(configDir, "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  commentsFile = path.join(path.dirname(webui.sock), "sessions", `${SID}.comments.jsonl`);
  const head = { sessionId: SID, cwd };
  const rows = [
    userContentRow("質問 1", { ...head, uuid: id(1), timestamp: "2020-01-01T00:00:01.000Z" }),
    assistantContentRow([textBlock("答え 1")], {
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

/** Chooses `words` in the text of the view `view` (a selector: the source's
 * lines, the preview), as a person's drag does. */
async function choose(page: Page, view: string, words: string): Promise<void> {
  await page.evaluate(
    ({ view, words }) => {
      for (const text of document.querySelectorAll(view)) {
        const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
          const at = node.nodeValue?.indexOf(words) ?? -1;
          if (at < 0) continue;
          node.parentElement?.scrollIntoView({ block: "center", behavior: "instant" });
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + words.length);
          const selection = document.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          return;
        }
      }
      throw new Error(`no ${words} in the file`);
    },
    { view, words },
  );
}

const SOURCE = ".viewer-body .viewer-text";
const PREVIEW = ".viewer-preview";

/** The texts the comments' highlight paints. */
async function highlighted(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...(CSS.highlights.get("ccmsg-comment") ?? [])].map((range) =>
      range instanceof Range ? range.toString() : "",
    ),
  );
}

const plusFab = (page: Page): Locator =>
  page.getByRole("button", { name: "このセッションに入力を送る", exact: true });
const commentFab = (page: Page): Locator =>
  page.getByRole("button", { name: "選んだ箇所にコメントする", exact: true });
const inputPanel = (page: Page): Locator =>
  page.getByRole("dialog", { name: "セッションへの入力" });

/** Keeps what the comment tab holds with 後で (the split button starts on
 * 送る; pressing 後で chooses it, pressing it chosen keeps the comment). */
async function keepLater(page: Page, body: string): Promise<void> {
  const panel = inputPanel(page);
  await panel.getByRole("textbox", { name: "コメントの本文" }).fill(body);
  const send = panel.getByRole("button", { name: "送る", exact: true });
  expect(await send.getAttribute("aria-current")).toBe("true");
  await panel.getByRole("button", { name: "後で に切り替える" }).click();
  await panel.getByRole("button", { name: "後で 溜める" }).click();
  await panel.waitFor({ state: "detached" });
}

for (const engine of BROWSERS) {
  const words = CHOSEN[engine.name()] ?? "";
  const lineNo = CONTENT.split("\n").findIndex((text) => text.includes(words)) + 1;
  const lineText = CONTENT.split("\n")[lineNo - 1] ?? "";
  describe.skipIf(skipsEngine(engine))(`a comment on a quote in a file in ${engine.name()}`, () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
      browser = await engine.launch();
      page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      // The quote is chosen in the file's source.
      await rememberMarkdownSource(page, SID, FILE);
      await page.goto(`${webui.url}s/${SID}/files?path=${encodeURIComponent(FILE)}`);
      // Once the source is colored: the coloring draws the lines anew, which
      // would take a choice made before it away.
      await page.locator(".viewer-body .shiki-tok").first().waitFor();
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    test(
      "the source: choose → the FAB's 💬 → the comment tab → 後で: kept with its lines, highlighted; 💬 → the filter → back to the place",
      async () => {
        const before = await plusFab(page).boundingBox();
        await choose(page, SOURCE, words);
        // The FAB itself turns into 💬, where it was.
        await commentFab(page).waitFor();
        expect(await commentFab(page).boundingBox()).toEqual(before);
        await commentFab(page).click();
        const panel = inputPanel(page);
        await panel.waitFor();
        expect(
          await panel.getByRole("tab", { name: "comment" }).getAttribute("aria-selected"),
        ).toBe("true");
        // Its head: the file with the quote's line, and the text chosen.
        await panel.getByText(`${FILE}:${String(lineNo)}`, { exact: true }).waitFor();
        await panel.getByText(words, { exact: true }).waitFor();
        // While it is written on, the quote is painted in the source under the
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
        // The engines share the daemon, and the one before leaves its comment
        // kept: each asks its own.
        const asked = `${engine.name()}: ここは?`;
        await keepLater(page, asked);

        const kept = keptComments().find(
          (record) => record.anchor.kind === "file" && record.anchor.text === words,
        );
        expect(kept?.anchor).toMatchObject({
          kind: "file",
          path: FILE,
          view: "source",
          text: words,
          line: lineNo,
          col: lineText.indexOf(words) + 1,
          line_text: lineText,
        });
        expect(Object.keys(kept?.anchor ?? {}).toSorted()).toEqual([
          "after",
          "before",
          "col",
          "kind",
          "line",
          "line_text",
          "path",
          "text",
          "view",
        ]);

        // The quote highlighted, and a 💬 after it in the source.
        const mark = page
          .locator(".viewer-body")
          .getByRole("link", { name: new RegExp(`^コメント ${kept?.cid ?? "-"} `) });
        await mark.waitFor();
        expect(await highlighted(page)).toContain(words);
        expect(await page.locator(SOURCE).allTextContents()).not.toContain("💬");

        // Its 💬 → the 💬 filter, with the comment there and chosen.
        await page.evaluate(() => document.getSelection()?.removeAllRanges());
        await mark.click();
        await page.waitForURL(/\/timeline\/.*filter=comment/);
        const bubble = page.locator(".tl-bubble-comment", { hasText: asked });
        await bubble.waitFor();
        expect(await bubble.getAttribute("data-comment-selected")).not.toBeNull();
        // Back to the place: the file, the quote in view.
        await bubble.getByRole("link", { name: "コメントした場所へ" }).click();
        await page.waitForURL(/\/files\?/);
        await page.waitForFunction((target) => {
          const range = [...(CSS.highlights.get("ccmsg-comment") ?? [])].find(
            (r) => r instanceof Range && r.toString() === target,
          );
          if (!(range instanceof Range)) return false;
          const box = range.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= window.innerHeight && box.height > 0;
        }, words);
      },
      E2E_TIMEOUT_MS,
    );

    // The selection is the browser's own: a drag in the source chooses text,
    // and the FAB follows it, 💬 while text is chosen and + once it is not.
    test(
      "a drag in the source chooses text: the FAB turns 💬, and + once the choice is let go",
      async () => {
        await page.evaluate(() => document.getSelection()?.removeAllRanges());
        await plusFab(page).waitFor();
        const box = await page.evaluate((target) => {
          const text = [...document.querySelectorAll(".viewer-body .viewer-text")].find((el) =>
            el.textContent?.includes(target),
          );
          const rect = text?.getBoundingClientRect();
          return rect === undefined ? null : { x: rect.left, y: rect.top, h: rect.height };
        }, words);
        expect(box).not.toBeNull();
        if (box === null) return;
        const y = box.y + box.h / 2;
        await page.mouse.move(box.x + 2, y);
        await page.mouse.down();
        await page.mouse.move(box.x + 60, y, { steps: 6 });
        await page.mouse.up();
        expect(await page.evaluate(() => document.getSelection()?.toString() ?? "")).not.toBe("");
        await commentFab(page).waitFor();
        await page.evaluate(() => document.getSelection()?.removeAllRanges());
        await plusFab(page).waitFor();
      },
      E2E_TIMEOUT_MS,
    );

    // DR-0062 §3: the line numbers are not what the file holds. A selection of
    // them alone is no quote: the 💬 a quote brought out goes when the
    // selection becomes the numbers alone.
    test(
      "the line numbers alone make no quote: the FAB goes back to +",
      async () => {
        await choose(page, SOURCE, words);
        await commentFab(page).waitFor();
        await page.evaluate(() => {
          const numbers = document.querySelector(".viewer-body .viewer-lineno");
          if (numbers === null) throw new Error("no line number");
          const range = document.createRange();
          range.selectNodeContents(numbers);
          const selection = document.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        });
        expect(await page.evaluate(() => document.getSelection()?.isCollapsed)).toBe(false);
        await plusFab(page).waitFor();
        await page.evaluate(() => document.getSelection()?.removeAllRanges());
      },
      E2E_TIMEOUT_MS,
    );

    // DR-0062 §3: the 編集 mode's text is the person's unsaved one, and nothing
    // of it is quoted: the 💬 a quote in the read view brought out goes as the
    // 編集 opens, and the 編集 holds nothing a quote is chosen in.
    test(
      "the 編集 mode has nothing to quote: the FAB goes back to +",
      async () => {
        await choose(page, SOURCE, words);
        await commentFab(page).waitFor();
        await page.getByRole("button", { name: "ファイルを編集" }).click();
        await plusFab(page).waitFor();
        // (The Timeline visited above stays mounted behind the Files tab: the
        // Files tab's own panel is the one looked in.)
        expect(await page.locator('[data-session-tab="files"] .quotable').count()).toBe(0);
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "the preview: choose → the FAB's 💬 → the comment tab → 後で: kept as the preview's, with the line of its block, highlighted",
      async () => {
        // A page with no view remembered: markdown opens in the preview.
        const preview = await browser.newPage({ viewport: { width: 1280, height: 900 } });
        try {
          await preview.goto(`${webui.url}s/${SID}/files?path=${encodeURIComponent(FILE)}`);
          await preview.locator(PREVIEW).getByText(words, { exact: false }).first().waitFor();
          await choose(preview, PREVIEW, words);
          await commentFab(preview).waitFor();
          await commentFab(preview).click();
          const panel = inputPanel(preview);
          await panel.waitFor();
          // Its head: the file with the line of the quote's block in the
          // source (DR-0062 P26), and the text chosen.
          await panel.getByText(`${FILE}:${String(lineNo)}`, { exact: true }).waitFor();
          await panel.getByText(words, { exact: true }).waitFor();
          const asked = `${engine.name()}: プレビューのここは?`;
          await keepLater(preview, asked);
          const kept = keptComments().find(
            (record) =>
              record.anchor.kind === "file" &&
              record.anchor.view === "preview" &&
              record.anchor.text === words,
          );
          expect(kept?.anchor).toMatchObject({
            kind: "file",
            path: FILE,
            view: "preview",
            text: words,
            line: lineNo,
            line_text: lineText,
          });
          // A preview draws no columns of the source.
          expect(kept?.anchor !== undefined && "col" in kept.anchor).toBe(false);
          // The quote highlighted, and a 💬 after it in the preview.
          await preview
            .locator(PREVIEW)
            .getByRole("link", { name: new RegExp(`^コメント ${kept?.cid ?? "-"} `) })
            .waitFor();
          expect(await highlighted(preview)).toContain(words);
        } finally {
          await preview.close();
        }
      },
      E2E_TIMEOUT_MS,
    );
  });
}
