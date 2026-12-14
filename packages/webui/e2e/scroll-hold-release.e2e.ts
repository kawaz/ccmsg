// The Timeline's hold on its end (useScrollHold) in a real browser, in
// Chromium and WebKit: a reader who moves the Timeline up by a key while the
// focus is outside it (the Timeline's ground pressed, the focus left on the
// page's body) is not pulled back to the end when the next row arrives. Such
// a key sends nothing to the scroller; the hold sees that the scroller is no
// longer where it put it, and lets go.
//
// The session is the test's own: a hello on the daemon's socket, with a
// transcript the test writes in a config dir under the daemon's HOME, rows
// appended and pushed as the session's hooks module does.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, Page } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import { pushRows, sessionConn, type TestClient } from "../../daemon/test/helpers.ts";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2e56000-0000-4000-8000-000000000001";
/** How long to wait for the page to settle on a state (the tail's arrival,
 * a smooth scroll's end). */
const SETTLE_MS = 10_000;

const row = (fields: object): string => `${JSON.stringify(fields)}\n`;

let dir: string;
let webui: Webui;
let session: TestClient;
let transcript: string;
let cwd: string;
let seq = 0;

/** A row of the session's transcript, the n-th written. */
function transcriptRow(kind: "user" | "assistant", text: string, uuid?: string): string {
  seq += 1;
  const id = uuid ?? `e2e56000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  const timestamp = `2026-11-22T00:${String(seq).padStart(2, "0")}:00.000Z`;
  const base = { uuid: id, parentUuid: null, isSidechain: false, timestamp, sessionId: SID, cwd };
  return kind === "user"
    ? row({ ...base, type: "user", message: { role: "user", content: text } })
    : row({
        ...base,
        type: "assistant",
        message: {
          model: "claude-opus-5-5",
          role: "assistant",
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "text", text }],
        },
      });
}

/** An answer long enough to push the prompt above it far out of the view. */
function longAnswer(label: string): string {
  return Array.from({ length: 60 }, (_, i) => `${label}の段落 ${String(i + 1)}。`).join("\n\n");
}

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-scroll-hold-");
  webui = await startWebui();
  cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  const configDir = path.join(webui.home, ".claude-e2e");
  transcript = path.join(configDir, "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(
    transcript,
    transcriptRow("user", "最初の質問") +
      transcriptRow("assistant", longAnswer("最初の答え")) +
      transcriptRow("user", "次の質問") +
      transcriptRow("assistant", longAnswer("次の答え")),
  );
  session = await sessionConn({ sock: webui.sock }, SID, {
    cwd,
    transcript_path: transcript,
    config_dir: path.join(webui.home, ".claude-e2e"),
  });
}, E2E_TIMEOUT_MS);
afterAll(async () => {
  await session.end();
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** How far the Timeline's scroller is from its bottom (px). */
function gapToBottom(): number {
  const s = document.querySelector(".timeline-view");
  return s === null ? Number.NaN : s.scrollHeight - s.scrollTop - s.clientHeight;
}

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`the Timeline's hold on its end in ${engine.name()}`, () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
      browser = await engine.launch();
      page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await page.goto(`${webui.url}s/${SID}/timeline/head`);
      await page.getByText("次の答えの段落 60。").waitFor();
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    /** Appends an answer labelled `label` and waits until it is drawn and
     * the frame after its growth has run. */
    async function append(label: string): Promise<void> {
      const uuid = `e2e56000-0000-4000-8000-1${String(seq).padStart(11, "0")}`;
      fs.appendFileSync(transcript, transcriptRow("assistant", longAnswer(label), uuid));
      await pushRows(session, [uuid]);
      await page.getByText(`${label}の段落 60。`).waitFor({ timeout: SETTLE_MS });
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
    }

    test(
      "PageUp with the focus on the body moves the Timeline up, and a row arriving does not pull it back",
      async () => {
        // The ground pressed: the keys scroll the Timeline, the focus stays on the body.
        const ground = await page.evaluate(() => {
          const rect = document.querySelector(".timeline-view")?.getBoundingClientRect();
          return rect === undefined ? null : { x: rect.left + 4, y: rect.top + rect.height / 2 };
        });
        if (ground === null) throw new Error("no Timeline");
        await page.mouse.click(ground.x, ground.y);
        // Back at the end, a row arriving makes the Timeline hold its end again.
        await page.evaluate(() => {
          const s = document.querySelector(".timeline-view");
          if (s !== null) s.scrollTop = s.scrollHeight;
        });
        await append(`${engine.name()} の 1 つ目`);
        expect(await page.evaluate(gapToBottom)).toBeLessThanOrEqual(1);
        expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);

        for (let i = 0; i < 3; i++) await page.keyboard.press("PageUp");
        await page.waitForFunction(() => {
          const s = document.querySelector(".timeline-view");
          return s !== null && s.scrollHeight - s.scrollTop - s.clientHeight > 300;
        });
        // The keys' scroll may still be going up (smooth): the Timeline goes
        // on up or stays, and does not go back down to the end.
        const top = () => page.evaluate(() => document.querySelector(".timeline-view")?.scrollTop);
        const away = await top();
        await append(`${engine.name()} の 2 つ目`);
        expect(await top()).toBeLessThanOrEqual(away ?? Number.NaN);
        expect(await page.evaluate(gapToBottom)).toBeGreaterThan(300);
      },
      E2E_TIMEOUT_MS,
    );
  });
}
