// The sidebar's Show gones, mounted in the SESSIONS list: the sessions of the
// previous macOS login that are not here now.
//
// - It sits right after the list of the live sessions (`#session-list`, the
//   tree and the Non-interactive fold at its end), not inside it: the gone
//   sessions are not among the live ones the quick filter narrows. GLOBALS
//   is below it, outside SessionList.
// - It starts closed on every load, and asks the daemon (`gone_sessions`)
//   each time it is opened, never before and never on closing: the list is
//   seldom looked at, so it is not pushed nor followed.
// - Each row is drawn with the parts of a row of the tree (repo@ws, or the
//   cwd's last segment with the whole cwd below; the time since its last
//   activity; model/effort; the sid's head) and is a link to the session's
//   page. The row has no button: starting the session again is its page's
//   Status tab's.
// - With no other login saved it says so; with none gone it says so; a
//   refused or failed ask shows why.
import { afterEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { ErrorResponse, GoneSessionsResponse } from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { SessionList } from "../src/client/components/SessionList.tsx";
import { initialState } from "../src/client/store.ts";
import { createStore } from "../src/client/useStore.ts";
import { createWsClient } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { instanceOf } from "./helpers.ts";

withDom();

const SID_A = "aaaaaaaa-0000-4000-8000-000000000001";
const SID_B = "bbbbbbbb-0000-4000-8000-000000000002";

let roots: HTMLElement[] = [];
afterEach(async () => {
  for (const root of roots) {
    await act(() => render(null, root));
    root.remove();
  }
  roots = [];
  localStorage.clear();
});

type Reply = GoneSessionsResponse | ErrorResponse;

/** Mounts the list with `gone_sessions` answered by the test: each ask is
 * held until the test settles it. */
async function mount(): Promise<{
  root: HTMLElement;
  asks: { settle: (reply: Reply) => void; fail: (e: Error) => void }[];
}> {
  const store = createStore(initialState());
  const asks: { settle: (reply: Reply) => void; fail: (e: Error) => void }[] = [];
  const ws = {
    ...createWsClient((action) => store.dispatch(action)),
    goneSessions: () =>
      new Promise<Reply>((resolve, reject) => {
        asks.push({ settle: resolve, fail: reject });
      }),
  };
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  await act(() =>
    render(
      h(
        AppContext.Provider,
        { value: { store, ws } },
        h(SessionList, { peers: [], currentSid: null }),
      ),
      root,
    ),
  );
  return { root, asks };
}

function goneFold(root: HTMLElement): HTMLDetailsElement {
  return instanceOf(root.querySelector(".session-gone-fold"), HTMLDetailsElement, "Show gones");
}

async function setOpen(details: HTMLDetailsElement, open: boolean): Promise<void> {
  await act(async () => {
    const toggled = new Promise((resolve) =>
      details.addEventListener("toggle", resolve, { once: true }),
    );
    details.open = open;
    await toggled;
  });
}

async function answer(
  ask: { settle: (reply: Reply) => void } | undefined,
  reply: Reply,
): Promise<void> {
  await act(async () => {
    ask?.settle(reply);
    await Promise.resolve();
  });
}

const TWO: GoneSessionsResponse = {
  ok: true,
  saved_at: "2026-12-14T02:30:00.000Z",
  sessions: [
    {
      sid: SID_A,
      name: "fix the build",
      cwd: "/h/repos/github.com/alice/app/feature",
      repo: "alice/app",
      ws: "feature",
      last_activity_at: new Date(Date.now() - 3 * 60_000).toISOString(),
      model: "claude-fable-5-2",
      effort: "high",
    },
    { sid: SID_B, cwd: "/w/scratch", repo: null, ws: null, kind: "background" },
  ],
};

describe("Show gones", () => {
  // 生きているセッションの一覧 (#session-list) のすぐ下に、閉じて置かれる。開くまで daemon に聞かない。
  test("it sits right below the list, closed, and asks nothing until opened", async () => {
    const { root, asks } = await mount();
    const list = instanceOf(root.querySelector("#session-list"), HTMLElement, "the list");
    const fold = goneFold(root);
    expect(list.nextElementSibling?.firstElementChild).toBe(fold);
    expect(list.contains(fold)).toBe(false);
    expect(fold.open).toBe(false);
    expect(fold.querySelector("summary")?.textContent).toBe("Show gones");
    expect(asks).toHaveLength(0);
  });

  // 開くと 1 回聞き、答えの行を木の行と同じ部品で描く。行はセッションの画面へのリンクで、
  // ボタンは無い。repo の無い cwd は最後の段を 1 行目に、cwd 全体を 4 行目に出す。
  // kind が background のセッションには木の行と同じ bg の印を付ける。
  test("opening asks once and draws each session as a link to its page", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await setOpen(fold, true);
    expect(asks).toHaveLength(1);
    expect(fold.textContent).toContain("読み込み中…");
    await answer(asks[0], TWO);
    const rows = [...fold.querySelectorAll("li.session-row")];
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    expect(first?.querySelector("a")?.getAttribute("href")).toBe(`/s/${SID_A}`);
    expect(first?.querySelector(".session-line1-repo")?.textContent).toBe("alice/app");
    expect(first?.querySelector(".session-line1-ws")?.textContent).toBe("@feature");
    expect(first?.querySelector(".session-line2 .session-title")?.textContent).toBe(
      "fix the build",
    );
    expect(first?.querySelector(".session-model")?.textContent).toBe("fable/high");
    expect(first?.querySelector(".session-sid")?.textContent).toBe("aaaaaaaa");
    expect(first?.querySelector(".session-idle")?.textContent).toMatch(/^3m/u);
    expect(second?.querySelector("a")?.getAttribute("href")).toBe(`/s/${SID_B}`);
    expect(second?.querySelector(".session-title")?.textContent).toBe("scratch");
    expect(second?.querySelector(".session-line2")).toBeNull();
    expect(second?.querySelector(".session-cwd")?.textContent).toBe("/w/scratch");
    expect(second?.querySelector(".session-badge-bg")).not.toBeNull();
    expect(fold.querySelectorAll("button")).toHaveLength(0);
  });

  // 名前のある repo の無い行は、1 行目の見出しに cwd の最後の段の代わりに名前を出す (cwd は 4 行目のまま)。
  test("a named session outside the layout is headed by its name", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await setOpen(fold, true);
    await answer(asks[0], {
      ok: true,
      saved_at: TWO.saved_at,
      sessions: [{ sid: SID_B, name: "my name", cwd: "/w/scratch", repo: null, ws: null }],
    });
    const row = fold.querySelector("li.session-row");
    expect(row?.querySelector(".session-title")?.textContent).toBe("my name");
    expect(row?.querySelector(".session-cwd")?.textContent).toBe("/w/scratch");
  });

  // 閉じても聞かず、開き直すたびに聞き直す (押した時点の一覧を出す)。聞き直している間は
  // 前の答えを出したままにする。
  test("closing asks nothing and each opening asks again", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await setOpen(fold, true);
    await answer(asks[0], TWO);
    await setOpen(fold, false);
    expect(asks).toHaveLength(1);
    await setOpen(fold, true);
    expect(asks).toHaveLength(2);
    expect(fold.querySelectorAll("li.session-row")).toHaveLength(2);
    await answer(asks[1], { ok: true, saved_at: TWO.saved_at, sessions: [] });
    expect(fold.querySelectorAll("li.session-row")).toHaveLength(0);
    expect(fold.textContent).toContain("居なくなったセッションはありません");
  });

  // 閉じて開き直した後に前の問い合わせの答えが来ても、それは出さない (後の答えだけを出す)。
  test("an answer to an earlier ask is dropped", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await setOpen(fold, true);
    await setOpen(fold, false);
    await setOpen(fold, true);
    await answer(asks[1], { ok: true, saved_at: TWO.saved_at, sessions: [] });
    await answer(asks[0], TWO);
    expect(fold.querySelectorAll("li.session-row")).toHaveLength(0);
  });

  // 前のログインの記録が無い (saved_at が無い) ことと、居なくなったセッションが無いことは
  // 別の文で出す。断られた・届かなかった問い合わせは理由を出す。
  test("no record, a refusal and a failure each say what happened", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await setOpen(fold, true);
    await answer(asks[0], { ok: true, sessions: [] });
    expect(fold.textContent).toContain("前のログインの記録はありません");
    await setOpen(fold, false);
    await setOpen(fold, true);
    await answer(asks[1], {
      ok: false,
      error: { code: "bad_request", msg: "op 'gone_sessions' requires user role" },
    });
    expect(fold.textContent).toContain("op 'gone_sessions' requires user role");
    await setOpen(fold, false);
    await setOpen(fold, true);
    await act(async () => {
      asks[2]?.fail(new Error("socket is not open"));
      await Promise.resolve();
    });
    expect(fold.textContent).toContain("socket is not open");
  });
});
