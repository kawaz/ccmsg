// A Session Search result row in a real browser (DR-0021 §2.3), in Chromium
// and WebKit: the ★ and resume buttons are the row's siblings laid over the
// right end of its first line (app.css `.session-search-hit-actions`).
//
// - The buttons sit inside the row's box, on its first line, after the sid.
// - Pressing ★ bookmarks and does not open the hit; a press in the gap
//   between ★ and resume, as anywhere else on the row, opens its Timeline.
// - Pointing at ★ shows the row's hover border, as pointing at the row does.
//
// The hits are the test's own: the page's session_search is answered on its
// way to the daemon (Playwright's WebSocket routing), and the daemon's hello
// says it can launch so that resume is offered.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Browser, Page } from "playwright";
import * as v from "valibot";
import { BROWSERS, E2E_TIMEOUT_MS, skipsEngine, startWebui, type Webui } from "./harness.ts";

const SID = "e2e21000-0000-4000-8000-000000000001";

const HIT = {
  sid: SID,
  config_dir: "/home/u/.claude",
  file: `/home/u/.claude/projects/p/${SID}.jsonl`,
  cwd: "/repos/o/app",
  repo: "o/app",
  ws: "main",
  latest_match_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
  size: 2048,
  matches: [{ role: "user", text: "alpha beta gamma" }],
  title: "release prep",
};

const RequestIdSchema = v.looseObject({ request_id: v.string() });

let webui: Webui;

beforeAll(async () => {
  webui = await startWebui();
}, E2E_TIMEOUT_MS);

afterAll(async () => {
  await webui.stop();
});

/** Answers the page's session_search with HIT, and makes the daemon's hello
 * say it can launch. Call before the page loads the webui. */
async function routeSearch(page: Page): Promise<void> {
  await page.routeWebSocket(/\/ws$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (typeof message === "string" && message.includes('"session_search"')) {
        const { request_id } = v.parse(RequestIdSchema, JSON.parse(message));
        ws.send(
          JSON.stringify({
            ok: true,
            request_id,
            hits: [HIT],
            files_total: 1,
            files_searched: 1,
            oldest_searched_mtime: null,
            ended_by: "all",
          }),
        );
        return;
      }
      server.send(message);
    });
    server.onMessage((message) =>
      ws.send(
        typeof message === "string"
          ? message
              .split("\n")
              .map((l) =>
                l.includes('"version"') ? l.replace(/^\{/, '{"launch_available":true,') : l,
              )
              .join("\n")
          : message,
      ),
    );
  });
}

for (const engine of BROWSERS) {
  describe.skipIf(skipsEngine(engine))(`a Session Search row in ${engine.name()}`, () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
      browser = await engine.launch();
      page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await routeSearch(page);
      await page.goto(`${webui.url}?sb.search=alpha`);
      await page.locator(".session-search-submit").click();
      await page.locator(".session-search-hit-resume").waitFor();
    }, E2E_TIMEOUT_MS);
    afterAll(async () => {
      await browser.close();
    });

    test(
      "★ and resume sit inside the row, on its first line after the sid",
      async () => {
        const box = (selector: string) => page.locator(selector).first().boundingBox();
        const [row, head, sid, star, resume] = await Promise.all(
          [
            ".session-search-hit-main",
            ".session-search-hit-head",
            ".session-search-hit-sid",
            ".session-search-hit-bookmark",
            ".session-search-hit-resume",
          ].map(box),
        );
        if (!row || !head || !sid || !star || !resume) throw new Error("a part is missing");
        for (const button of [star, resume]) {
          expect(button.x + button.width).toBeLessThanOrEqual(row.x + row.width);
          expect(button.y).toBeGreaterThanOrEqual(head.y - 0.5);
          expect(button.y + button.height).toBeLessThanOrEqual(head.y + head.height + 0.5);
        }
        expect(star.x).toBeGreaterThan(sid.x + sid.width);
        expect(resume.x).toBeGreaterThan(star.x + star.width);
      },
      E2E_TIMEOUT_MS,
    );

    test(
      "pointing at ★ shows the row's hover border, ★ bookmarks without opening, the gap opens",
      async () => {
        const row = page.locator(".session-search-hit-main").first();
        const star = page.locator(".session-search-hit-bookmark").first();
        const border = () => row.evaluate((el) => getComputedStyle(el).borderTopColor);
        await page.mouse.move(0, 0);
        const resting = await border();
        await star.hover();
        expect(await border()).not.toBe(resting);

        const before = page.url();
        await star.click();
        await page.locator('.session-search-hit-bookmark[aria-pressed="true"]').waitFor();
        expect(page.url()).toBe(before);

        const starBox = await star.boundingBox();
        const resumeBox = await page.locator(".session-search-hit-resume").first().boundingBox();
        if (!starBox || !resumeBox) throw new Error("a button is missing");
        await page.mouse.click(
          (starBox.x + starBox.width + resumeBox.x) / 2,
          starBox.y + starBox.height / 2,
        );
        await page.waitForURL(new RegExp(`/s/${SID}/timeline`));
      },
      E2E_TIMEOUT_MS,
    );
  });
}
