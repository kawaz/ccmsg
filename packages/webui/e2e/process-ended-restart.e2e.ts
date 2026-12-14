// The 再起動 beside 「プロセスは停止済み」 at the end of the Timeline in a real
// browser (DR-0080 §3): pressed, the page moves to the session's Status tab
// with the Status tab's 再起動 dialog open on it, the same form its row opens
// (a session that ended: the resume's text, no model nor effort to choose).
// The dialog rides the navigation, not the URL: a reload of the Status tab,
// and a 戻る / 進む back onto it, show the tab with no dialog open.
//
// The session is a past one of the test's own: a transcript the test wrote in
// a config dir under the daemon's HOME, found by the daemon's lookup, with no
// process. The daemon is configured to launch (its launch command is never
// run here: nothing is sent). That the process has ended is put into the
// session's Status on its way to the page (the daemon's agents poll is off in
// a test daemon), as the daemon says it of a stopped session. Nothing reaches
// a Claude Code session.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import { jsonText, parseWith, RESTART_PROMPT } from "@ccmsg/protocol";
import type { Browser, Page } from "playwright";
import { shortTmpDir } from "../../testkit/src/tmp.ts";
import {
  BROWSERS,
  E2E_TIMEOUT_MS,
  routeDaemonLines,
  skipsEngine,
  startWebui,
  type Webui,
} from "./harness.ts";

const SID = "e2ed0000-0000-4000-8000-000000000001";
const ANSWER = "停止前の最後の答え";
/** How long to wait for the page to settle on a state. */
const SETTLE_MS = 10_000;

const row = (fields: object): string => `${JSON.stringify(fields)}\n`;

/** A line of the daemon's carrying the session's Status (the subscribe's
 * answer and the `ev:"session_status"` push). */
const StatusLineSchema = jsonText(
  v.looseObject({ sid: v.literal(SID), todos: v.array(v.unknown()) }),
);

let dir: string;
let webui: Webui;

beforeAll(async () => {
  dir = shortTmpDir("ccmsg-e2e-process-ended-");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(cwd);
  webui = await startWebui({
    config: { session_launcher: { launch_command: ["/usr/bin/true"], root_dirs: [dir] } },
  });
  const transcript = path.join(webui.home, ".claude-e2e", "projects", "-e2e", `${SID}.jsonl`);
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  const base = { parentUuid: null, isSidechain: false, sessionId: SID, cwd };
  fs.writeFileSync(
    transcript,
    row({
      ...base,
      uuid: "e2ed0000-0000-4000-8000-000000000011",
      timestamp: "2026-12-14T00:00:00.000Z",
      type: "user",
      message: { role: "user", content: "最後の質問" },
    }) +
      row({
        ...base,
        uuid: "e2ed0000-0000-4000-8000-000000000012",
        timestamp: "2026-12-14T00:01:00.000Z",
        type: "assistant",
        message: {
          model: "claude-opus-5-5",
          role: "assistant",
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "text", text: ANSWER }],
        },
      }),
  );
}, E2E_TIMEOUT_MS);
afterAll(async () => {
  await webui.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(
    `the Timeline's 再起動 of a stopped session in ${engine.name()}`,
    () => {
      let browser: Browser;
      let page: Page;
      beforeAll(async () => {
        browser = await engine.launch();
        page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
        await routeDaemonLines(page, (line) => {
          const read = parseWith(StatusLineSchema, line);
          return read.ok ? JSON.stringify({ ...read.value, process_ended: true }) : line;
        });
      }, E2E_TIMEOUT_MS);
      afterAll(async () => {
        await browser.close();
      });

      const statusUrl = () => `${webui.url}s/${SID}/status`;
      const openDialogs = () => page.locator("dialog.modal-dialog[open]");
      /** The Status tab's 再起動 row, there to press: the arrival's dialog
       * would have opened by now. */
      const restartRow = () =>
        page.locator(".status-action").filter({
          has: page.locator(".status-action-name", { hasText: /^再起動$/ }),
        });

      test(
        "pressed, the Status tab shows with its 再起動 open; reloaded, or reached by 戻る / 進む, with none",
        async () => {
          await page.goto(`${webui.url}s/${SID}/timeline/head`);
          await page.getByText(ANSWER).waitFor({ timeout: SETTLE_MS });
          const restart = page.locator(".tl-process-ended-notice .tl-process-ended-restart");
          await restart.waitFor({ state: "visible", timeout: SETTLE_MS });
          expect(await restart.textContent()).toBe("再起動");

          await restart.click();
          await page.waitForURL(statusUrl(), { timeout: SETTLE_MS });
          const dialog = openDialogs();
          await dialog.waitFor({ state: "visible", timeout: SETTLE_MS });
          expect(await dialog.locator(".modal-dialog-title").textContent()).toBe("再起動");
          // The ended session's form, as its row opens it.
          const form = dialog.locator(".status-restart-form");
          expect(await form.locator("textarea").inputValue()).toBe(RESTART_PROMPT);
          expect(await form.locator("button.override-value").count()).toBe(0);
          expect(await openDialogs().count()).toBe(1);

          await page.reload();
          await restartRow().waitFor({ state: "visible", timeout: SETTLE_MS });
          expect(page.url()).toBe(statusUrl());
          expect(await openDialogs().count()).toBe(0);

          await page.goBack();
          await restart.waitFor({ state: "visible", timeout: SETTLE_MS });
          await page.goForward();
          await page.waitForURL(statusUrl(), { timeout: SETTLE_MS });
          await restartRow().waitFor({ state: "visible", timeout: SETTLE_MS });
          expect(await openDialogs().count()).toBe(0);
        },
        E2E_TIMEOUT_MS,
      );
    },
  );
}
