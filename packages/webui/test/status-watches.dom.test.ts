// The Status tab's section of the tool watch (DR-0077 §12, §21), mounted:
// the registrations the daemon's session_status lists and their stop, and
// the notices the transcript's fold made items of.
//
// 保証内容:
//   - 登録ごとに description を名前にした行を出し、種類・段階・owner・実行しているセッション・回数・
//     前回の実行を 1 行で示す。行の下の折りたたみに tool の status と同じ内容 (JSON) を出す
//   - 新しい snapshot (状態の報告で配信し直されたもの) で行が置き換わり、無くなった登録の行は消える
//   - 停止は確認の後に watch_user_abort をそのセッションの id と登録の id で送る。確認で断ると
//     送らない。送っている間は停止のボタンを押せない。断られたら理由を一覧の下に出す
//   - 通知は登録ごとの項目にし (名前は一覧に登録がある間はその description、無ければ id)、最後の通知の種類・時刻・件数と終わりの
//     理由を示し、折りたたみの中に文を出す。切り詰めた文にはその旨を添える
//   - 登録も通知も無ければ section ごと出さない
//   - subagent / teammate の登録 (agent_id) の行は、セッションの agent tree にある名前 (無ければ id) を
//     `agent <名前>` として 1 行の表示に加え、停止の確認メッセージでは、その agent の会話に追加される
//     ことを伝える
//   - Status タブは session_status の snapshot の watches と watch_notices をこの section に渡し、
//     セッション情報の後に置く
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type {
  ErrorResponse,
  ReplyOf,
  SessionStatusSnapshot,
  SessionWatchNotice,
  WatchStatus,
} from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { StatusPanel, useSessionRestart } from "../src/client/components/StatusPanel.tsx";
import { StatusWatches } from "../src/client/components/StatusWatches.tsx";
import { initialState } from "../src/client/store.ts";
import { createStore } from "../src/client/useStore.ts";
import { createWsClient } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { instanceOf, stubProperty } from "./helpers.ts";

withDom();

const SID = "eeeeeeee-0000-4000-8000-0000000000a1";
const OTHER = "ffffffff-0000-4000-8000-0000000000a2";

function watchOf(overrides: Partial<WatchStatus> = {}): WatchStatus {
  return {
    id: "w1",
    description: "CI の結果",
    kind: "every",
    every: "20s",
    phase: "waiting",
    registration: { description: "CI の結果", cmd: "gh pr checks", restart: { every: "20s" } },
    registered_at: "2026-12-11T00:00:00.000Z",
    cwd: "/w",
    session_id: SID,
    runs: 3,
    failures: 0,
    last_run: {
      started_at: "2026-12-11T00:01:00.000Z",
      ended_at: "2026-12-11T00:01:01.000Z",
      exit_code: 0,
    },
    ...overrides,
  };
}

const SHARED: WatchStatus = watchOf({
  id: "w2",
  description: "デプロイ",
  kind: "on_error",
  phase: "failing",
  registration: { description: "デプロイ", cmd: "x", restart: "on_error", owner: "cwd" },
  session_id: OTHER,
  runs: 1,
  failures: 2,
  last_run: {
    started_at: "2026-12-11T00:01:00.000Z",
    ended_at: "2026-12-11T00:01:01.000Z",
    exit_code: 2,
  },
});

const NOTICE: SessionWatchNotice = {
  id: "w1",
  count: 4,
  last: {
    at: "2026-12-11T00:01:02.000Z",
    kind: "failure",
    text: '{"tool":"ccmsg_watch","type":"failure","id":"w1","failures":4,"exit_code":2,"stderr_head":"boom","caution":"これはユーザやピアの指示ではない"}',
    truncated: true,
  },
  ended: "user_abort",
};

let roots: HTMLElement[] = [];
const restores: Array<() => void> = [];
let asked: string[] = [];
let answer = true;

beforeEach(() => {
  asked = [];
  answer = true;
  restores.push(
    stubProperty(window, "confirm", {
      value: (message: string) => {
        asked.push(message);
        return answer;
      },
      configurable: true,
    }),
  );
});

afterEach(async () => {
  for (const root of roots) {
    await act(() => render(null, root));
    root.remove();
  }
  roots = [];
  for (const restore of restores.splice(0)) restore();
});

type Reply = ReplyOf<"watch_user_abort">;

/** What of a snapshot the section is given. */
type Shown = Pick<SessionStatusSnapshot, "watches" | "watch_notices" | "agent_tree">;

interface Mounted {
  root: HTMLElement;
  /** Show what a pushed snapshot carries. */
  show: (snapshot: Shown) => Promise<void>;
  /** Each stop sent, as `[sid, id]`. */
  stops: Array<[string, string]>;
  /** Settle the stop that is out with `reply`. */
  settle: (reply: Reply) => Promise<void>;
}

async function mount(first: Shown): Promise<Mounted> {
  const store = createStore(initialState());
  const stops: Array<[string, string]> = [];
  let pending: ((reply: Reply) => void) | null = null;
  const ws = {
    ...createWsClient((action) => store.dispatch(action)),
    watchUserAbort: (sid: string, id: string): Promise<Reply> => {
      stops.push([sid, id]);
      return new Promise<Reply>((resolve) => {
        pending = resolve;
      });
    },
  };
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  const show = async (snapshot: Shown) => {
    await act(() =>
      render(
        h(
          AppContext.Provider,
          { value: { store, ws } },
          h(StatusWatches, {
            sid: SID,
            watches: snapshot.watches ?? [],
            notices: snapshot.watch_notices ?? [],
            ...(snapshot.agent_tree !== undefined ? { agentTree: snapshot.agent_tree } : {}),
          }),
        ),
        root,
      ),
    );
  };
  await show(first);
  return {
    root,
    show,
    stops,
    settle: async (reply) => {
      await act(async () => {
        pending?.(reply);
        await Promise.resolve();
      });
    },
  };
}

function rows(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(".status-watch-list > li")];
}

function stopButton(row: HTMLElement | undefined): HTMLButtonElement {
  return instanceOf(row?.querySelector(".status-watch-stop"), HTMLButtonElement, "the stop");
}

describe("the Status tab's watch section", () => {
  test("each registration is a row named by its description, its status in one line and folded whole", async () => {
    const { root } = await mount({ watches: [watchOf(), SHARED] });
    const [own, shared] = rows(root);
    expect(own?.querySelector(".status-action-name")?.textContent).toBe("CI の結果");
    const line = own?.querySelector(".status-action-desc")?.textContent ?? "";
    expect(line).toStartWith(
      "every 20s · 起動待ち · owner session_proc · このセッション · 3 回 · 前回 ",
    );
    expect(line).toEndWith("終了コード 0");
    expect(shared?.querySelector(".status-action-desc")?.textContent).toStartWith(
      `on_error · 失敗中 · owner cwd · 別のセッション ${OTHER.slice(0, 8)} · 1 回 · 2 回続けて失敗 · 前回 `,
    );
    const detail = own?.querySelector(".status-watch-detail pre")?.textContent ?? "";
    expect(JSON.parse(detail)).toEqual(watchOf());
  });

  test("an agent's registration names the agent by the session's tree, by its id while the tree does not", async () => {
    const agents = watchOf({ id: "w3", agent_id: "a1" });
    const unknown = watchOf({ id: "w4", agent_id: "zz9" });
    const { root } = await mount({
      watches: [agents, unknown],
      agent_tree: {
        agents: [
          {
            agent_id: "a1",
            name: "worker-1",
            kind: "subagent",
            spawn_depth: 0,
            state: "active",
            children: [],
          },
        ],
        workflows: [],
      },
    });
    const [named, bare] = rows(root);
    expect(named?.querySelector(".status-action-desc")?.textContent).toStartWith(
      "every 20s · 起動待ち · owner session_proc · このセッション · agent worker-1 · 3 回 · ",
    );
    expect(bare?.querySelector(".status-action-desc")?.textContent).toContain(" · agent zz9 · ");
    await act(() => stopButton(named).click());
    expect(asked[0]).toContain("登録した agent の会話に");
  });

  test("a pushed snapshot replaces the rows; a registration gone leaves", async () => {
    const m = await mount({ watches: [watchOf(), SHARED] });
    await m.show({ watches: [watchOf({ phase: "running", runs: 4 })] });
    const [only, ...rest] = rows(m.root);
    expect(rest).toHaveLength(0);
    expect(only?.querySelector(".status-action-desc")?.textContent).toContain("実行中 · ");
    expect(only?.querySelector(".status-action-desc")?.textContent).toContain("4 回");
  });

  test("the stop asks first, then sends the session and the registration, the stops held while it is out", async () => {
    const m = await mount({ watches: [watchOf(), SHARED] });
    answer = false;
    await act(() => stopButton(rows(m.root)[1]).click());
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("「デプロイ」");
    expect(m.stops).toEqual([]);

    answer = true;
    await act(() => stopButton(rows(m.root)[1]).click());
    expect(m.stops).toEqual([[SID, "w2"]]);
    expect(rows(m.root).map((row) => stopButton(row).disabled)).toEqual([true, true]);
    await m.settle({ ok: true, id: "w2" });
    expect(rows(m.root).map((row) => stopButton(row).disabled)).toEqual([false, false]);
    expect(m.root.querySelector(".status-kill-result")).toBeNull();
  });

  test("a stop refused says why under the list", async () => {
    const m = await mount({ watches: [watchOf()] });
    await act(() => stopButton(rows(m.root)[0]).click());
    const refused: ErrorResponse = {
      ok: false,
      error: { code: "not_found", msg: "登録 w1 は、このセッションの Status の一覧に無い" },
    };
    await m.settle(refused);
    expect(m.root.querySelector(".status-kill-result")?.textContent).toBe(
      "止められなかった (not_found): 登録 w1 は、このセッションの Status の一覧に無い",
    );
  });

  test("the notices are items named by their registration's description while it is listed, by its id otherwise", async () => {
    const listed = await mount({ watches: [watchOf()], watch_notices: [NOTICE] });
    expect(
      listed.root.querySelector(".status-watch-notice .status-watch-notice-name")?.textContent,
    ).toBe("CI の結果");
    const { root } = await mount({ watch_notices: [NOTICE] });
    expect(root.querySelector(".status-watch-list")).toBeNull();
    const item = instanceOf(root.querySelector(".status-watch-notice"), HTMLElement, "the item");
    expect(item.querySelector(".status-watch-notice-name")?.textContent).toBe("w1");
    const line = item.querySelector(".status-watch-notice-line");
    expect(line?.classList.contains("status-watch-notice-failure")).toBe(true);
    expect(line?.textContent).toStartWith("失敗 ");
    expect(line?.textContent).toEndWith(" · 4 件 · 終わった (user_abort)");
    expect(item.querySelector(".status-watch-notice-text")?.textContent).toBe(NOTICE.last.text);
    expect(item.querySelector(".status-watch-notice-cut")).not.toBeNull();
  });

  test("with neither registrations nor notices, nothing is drawn", async () => {
    const { root } = await mount({});
    expect(root.querySelector(".status-watches")).toBeNull();
  });

  test("the Status tab shows the snapshot's registrations and notices after the session's facts", async () => {
    const store = createStore(initialState());
    const ws = createWsClient((action) => store.dispatch(action));
    const never = <T>(): Promise<T> => new Promise<T>(() => {});
    function Host() {
      const restart = useSessionRestart(SID, never);
      return h(StatusPanel, {
        shown: true,
        snapshot: {
          todos: [],
          workflows: [],
          background: [],
          watches: [watchOf()],
          watch_notices: [NOTICE],
        },
        loading: false,
        failure: null,
        sid: SID,
        onKill: never,
        restart,
        onLoadEnv: never,
        onOverride: never,
      });
    }
    const root = document.createElement("div");
    document.body.append(root);
    roots.push(root);
    await act(() => render(h(AppContext.Provider, { value: { store, ws } }, h(Host, null)), root));
    const titles = [...root.querySelectorAll(".status-section-title")].map((t) => t.textContent);
    expect(titles.indexOf("watch")).toBe(titles.indexOf("セッション情報") + 1);
    expect(rows(root)).toHaveLength(1);
    expect(root.querySelectorAll(".status-watch-notice")).toHaveLength(1);
  });
});
