// セッション本体の TL は、そのセッションの Claude Code のプロセスがすべて終わって
// いる間 (Status の `process_ended`、DR-0080) だけ、一番下に赤で「プロセスは停止
// 済み」の行を出す。開きっぱなしの TL でも Status の push で出入りし、開いた時に
// 既に止まっているセッションでも、購読の最初の答えで出る。subagent の TL と他の
// タブには出さない。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { PeerInfo, SessionStatusSnapshot } from "@ccmsg/protocol";
import { SessionView } from "../src/client/components/SessionView.tsx";
import type { AgentRef, SessionTab } from "../src/client/locator.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { stubGlobal, peerLocation } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { exchange, FakeTranscriptWs, Mounted, page, SID } from "./timeline-harness.ts";

withDom();

const PEER: PeerInfo = {
  sid: SID,
  ...peerLocation("owner/repo", "main"),
  cwd: "/work/repo",
  transcript_path: "/work/.claude/projects/repo/session.jsonl",
};

const RUNNING: SessionStatusSnapshot = { todos: [], workflows: [], background: [] };
const ENDED: SessionStatusSnapshot = { ...RUNNING, process_ended: true };

const mounted = new Mounted();
let restores: Array<() => void> = [];

beforeEach(() => {
  restores = [stubGlobal("navigation", { navigate() {} })];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

/** The session's view, with `snapshot` as its Status. */
async function open(
  snapshot: SessionStatusSnapshot,
  view: { tab?: SessionTab; agent?: AgentRef | null; lines?: string[] } = {},
): Promise<{ store: Store; root: HTMLElement }> {
  const store = createStore(initialState());
  store.dispatch({ type: "peers/loaded", peers: [PEER] });
  store.dispatch({ type: "conn/status", status: "connected" });
  const ws = new FakeTranscriptWs(store);
  const tab = view.tab ?? "timeline";
  const root = await mounted.mount(
    store,
    ws.handle,
    h(SessionView, { sid: SID, tab, agent: view.agent ?? null, active: true }),
  );
  if (tab === "timeline") await ws.lastRead().answer(page(view.lines ?? exchange(1)));
  await status(store, snapshot);
  return { store, root };
}

function status(store: Store, snapshot: SessionStatusSnapshot): Promise<void> {
  return act(() => store.dispatch({ type: "session-status/loaded", sid: SID, snapshot }));
}

/** The stopped row, and whether nothing shown follows it in the Timeline
 * (the filter's buttons after the list stay there hidden). */
function endedRow(root: HTMLElement): { text: string | null; last: boolean } | null {
  const row = root.querySelector(".tl-process-ended-notice");
  if (row === null) return null;
  let last = true;
  for (let next = row.nextElementSibling; next !== null; next = next.nextElementSibling) {
    if (!(next instanceof HTMLElement) || !next.hidden) last = false;
  }
  return { text: row.textContent, last };
}

const SHOWN = { text: "プロセスは停止済み", last: true };

describe("the session's own Timeline", () => {
  test("ends with the stopped row once the process ends, and loses it when it runs again", async () => {
    const { store, root } = await open(RUNNING);
    expect(root.textContent).toContain("answer 1");
    expect(endedRow(root)).toBeNull();

    await status(store, ENDED);
    expect(endedRow(root)).toEqual(SHOWN);

    await status(store, RUNNING);
    expect(endedRow(root)).toBeNull();
  });

  test("ends with the stopped row when opened on a session already stopped", async () => {
    const { root } = await open(ENDED);
    expect(root.textContent).toContain("answer 1");
    expect(endedRow(root)).toEqual(SHOWN);
  });
});

// A session stopped before a row of it was written: the Timeline draws no
// row, and still says the process has stopped.
describe("the session's own Timeline of an empty transcript", () => {
  test("has the stopped row after the empty transcript's words while the process has ended", async () => {
    const { store, root } = await open(ENDED, { lines: [] });
    expect(root.querySelector(".tl-empty")).not.toBeNull();
    expect(endedRow(root)?.text).toBe("プロセスは停止済み");

    await status(store, RUNNING);
    expect(endedRow(root)).toBeNull();
  });
});

describe("views other than the session's own Timeline", () => {
  test("a subagent's Timeline has no stopped row", async () => {
    const { root } = await open(ENDED, { agent: { agentId: "a1234567" } });
    expect(root.textContent).toContain("answer 1");
    expect(endedRow(root)).toBeNull();
  });

  test("the Status tab has no stopped row", async () => {
    const { root } = await open(ENDED, { tab: "status" });
    expect(root.querySelector('[data-session-tab="status"]')).not.toBeNull();
    expect(endedRow(root)).toBeNull();
  });
});

// DR-0080 §3: 再起動 beside the words, where the Status tab offers its
// 再起動 (the daemon can launch). Pressed, it moves to the session's Status
// tab (a push) asking, in the navigation's info, for the 再起動 dialog there.
describe("再起動 beside the stopped row", () => {
  /** The navigations asked for, as navigation.navigate got them. */
  function recordNavigations(): Array<{ url: string; options: unknown }> {
    const asked: Array<{ url: string; options: unknown }> = [];
    restores.push(
      stubGlobal("navigation", {
        navigate(url: string, options: unknown) {
          asked.push({ url, options });
        },
      }),
    );
    return asked;
  }

  function restartButton(root: HTMLElement): HTMLButtonElement | null {
    const found = root.querySelector(".tl-process-ended-notice .tl-process-ended-restart");
    return found instanceof HTMLButtonElement ? found : null;
  }

  test("shown where the daemon can launch; pressed, it goes to Status asking for its 再起動", async () => {
    const asked = recordNavigations();
    const { store, root } = await open(ENDED);
    await act(() => store.dispatch({ type: "launch/availability", available: true }));
    const button = restartButton(root);
    expect(button?.textContent).toBe("再起動");
    expect(root.querySelector(".tl-process-ended-notice-label")?.textContent).toBe(
      "プロセスは停止済み",
    );
    await act(() => button?.click());
    expect(asked).toEqual([
      {
        url: `/s/${SID}/status`,
        options: { history: "push", info: { sidebar: "composed", dialog: "restart" } },
      },
    ]);
  });

  test("not shown while the process runs: the row itself is not there", async () => {
    const { store, root } = await open(RUNNING);
    await act(() => store.dispatch({ type: "launch/availability", available: true }));
    expect(endedRow(root)).toBeNull();
    expect(root.querySelector(".tl-process-ended-restart")).toBeNull();
  });

  test("not shown where the daemon cannot launch (Status offers no 再起動 there)", async () => {
    const { root } = await open(ENDED);
    expect(endedRow(root)).toEqual(SHOWN);
    expect(restartButton(root)).toBeNull();
  });

  test("an empty transcript's stopped row has it too", async () => {
    const { store, root } = await open(ENDED, { lines: [] });
    await act(() => store.dispatch({ type: "launch/availability", available: true }));
    expect(restartButton(root)).not.toBeNull();
  });
});
