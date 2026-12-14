// The sidebar's Show gones, mounted in the SESSIONS list: the sessions of the
// saved macOS logins (the daemon's own left out) that are not here now.
//
// - It sits right after the list of the live sessions (`#session-list`, the
//   tree and the Non-interactive fold at its end), not inside it: the gone
//   sessions are not among the live ones the quick filter narrows. GLOBALS
//   is below it, outside SessionList.
// - It starts closed on every load, and asks the daemon (`gone_sessions`)
//   each time it is opened, never before and never on closing: the list is
//   seldom looked at, so it is not pushed nor followed.
// - Inside, one fold per saved login, newest first, headed by when it was
//   saved, how many are gone in it and a short login id; the newest is open
//   at first, the others closed.
// - Each row is drawn with the parts of a row of the tree (repo@ws, or the
//   cwd's last segment with the whole cwd below; the time since its last
//   activity; model/effort; the sid's head) and is a link to the session's
//   page; starting the session again is its page's Status tab's. The row's
//   one operation is taking it off the list (DR-0082 §7): a × beside the
//   link (not in it), shown by the CSS the kept words' × share
//   (`hover-remove`), and a long touch on the row (`contextmenu`) where
//   nothing hovers asks (window.confirm) before it goes. The daemon's answer
//   is the list then; a failure shows beside the row and the row stays.
// - The quick filter narrows the rows of every save as it narrows the tree's;
//   a save left with no row is hidden.
// - With no other login saved it says so; with none gone it says so; a
//   refused or failed ask shows why.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { ErrorResponse, GoneSessionsResponse, LoginIdentity } from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { SessionList } from "../src/client/components/SessionList.tsx";
import { initialState } from "../src/client/store.ts";
import { createStore } from "../src/client/useStore.ts";
import { createWsClient } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { instanceOf, stubGlobal } from "./helpers.ts";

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
type Ask = { settle: (reply: Reply) => void; fail: (e: Error) => void };

async function mount(): Promise<{
  root: HTMLElement;
  asks: Ask[];
  removals: { login: LoginIdentity; sid: string; ask: Ask }[];
}> {
  const store = createStore(initialState());
  const asks: Ask[] = [];
  const removals: { login: LoginIdentity; sid: string; ask: Ask }[] = [];
  const ws = {
    ...createWsClient((action) => store.dispatch(action)),
    goneSessions: () =>
      new Promise<Reply>((resolve, reject) => {
        asks.push({ settle: resolve, fail: reject });
      }),
    goneSessionRemove: (login: LoginIdentity, sid: string) =>
      new Promise<Reply>((resolve, reject) => {
        removals.push({ login, sid, ask: { settle: resolve, fail: reject } });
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
  return { root, asks, removals };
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

const L1: LoginIdentity = { bootsessionuuid: "F43D1F64-B0CE-4F28-B399-0D881D03E2F0", asid: 100005 };
const L2: LoginIdentity = { bootsessionuuid: "0A6C2B4E-1D3F-4A5B-8C7D-9E0F1A2B3C4D", asid: 100010 };

const TWO: GoneSessionsResponse = {
  ok: true,
  saves: [
    {
      login: L1,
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
    },
  ],
};

/** A save in which no session is gone. */
const NONE_GONE: GoneSessionsResponse = {
  ok: true,
  saves: [{ login: L1, saved_at: "2026-12-14T02:30:00.000Z", sessions: [] }],
};

/** `reply` without the rows of `sid`. */
function without(reply: GoneSessionsResponse, sid: string): GoneSessionsResponse {
  return {
    ok: true,
    saves: reply.saves.map((save) => ({
      ...save,
      sessions: save.sessions.filter((session) => session.sid !== sid),
    })),
  };
}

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
    // 行の操作は × だけ。リンクの中には入れず、1 行目の兄弟に置く。
    for (const row of rows) {
      const buttons = row.querySelectorAll("button");
      expect(buttons).toHaveLength(1);
      expect(buttons[0]?.closest("a")).toBeNull();
      expect(buttons[0]?.parentElement).toBe(row.querySelector(".session-line1"));
    }
  });

  // 名前のある repo の無い行は、1 行目の見出しに cwd の最後の段の代わりに名前を出す (cwd は 4 行目のまま)。
  test("a named session outside the layout is headed by its name", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await setOpen(fold, true);
    await answer(asks[0], {
      ok: true,
      saves: [
        {
          login: L1,
          saved_at: "2026-12-14T02:30:00.000Z",
          sessions: [{ sid: SID_B, name: "my name", cwd: "/w/scratch", repo: null, ws: null }],
        },
      ],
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
    await answer(asks[1], NONE_GONE);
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
    await answer(asks[1], NONE_GONE);
    await answer(asks[0], TWO);
    expect(fold.querySelectorAll("li.session-row")).toHaveLength(0);
  });

  // 保存が 1 つも無いことと、居なくなったセッションが無いことは
  // 別の文で出す。断られた・届かなかった問い合わせは理由を出す。
  test("no record, a refusal and a failure each say what happened", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await setOpen(fold, true);
    await answer(asks[0], { ok: true, saves: [] });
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

function removeButton(row: Element | null | undefined): HTMLButtonElement {
  return instanceOf(row?.querySelector("button.session-gone-remove"), HTMLButtonElement, "the ×");
}

async function longTouch(el: Element | undefined): Promise<void> {
  await act(() => {
    el?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
}

async function openWith(fold: HTMLDetailsElement, asks: Ask[], reply: Reply = TWO): Promise<void> {
  await setOpen(fold, true);
  await answer(asks[0], reply);
}

describe("taking a gone session off the list", () => {
  // × で daemon に頼み (その行の sid)、答えの一覧に差し替える。答えを待つ間も行は残る。
  test("the × asks the daemon and the answer's list replaces the rows", async () => {
    const { root, asks, removals } = await mount();
    const fold = goneFold(root);
    await openWith(fold, asks);
    const rows = [...fold.querySelectorAll("li.session-row")];
    await act(() => {
      removeButton(rows[0]).click();
    });
    expect(removals.map((r) => [r.login, r.sid])).toEqual([[L1, SID_A]]);
    expect(fold.querySelectorAll("li.session-row")).toHaveLength(2);
    await answer(removals[0]?.ask, without(TWO, SID_A));
    const left = [...fold.querySelectorAll("li.session-row")];
    expect(left).toHaveLength(1);
    expect(left[0]?.querySelector("a")?.getAttribute("href")).toBe(`/s/${SID_B}`);
    // 開いたままなので、聞き直さない。
    expect(asks).toHaveLength(1);
  });

  // 失敗 (断られた・届かなかった) は理由をその行の近くに出し、行は残す。他の行には出さない。
  test("a refusal or a failure shows beside its row and the row stays", async () => {
    const { root, asks, removals } = await mount();
    const fold = goneFold(root);
    await openWith(fold, asks);
    await act(() => {
      removeButton(fold.querySelectorAll("li.session-row")[0]).click();
    });
    await answer(removals[0]?.ask, {
      ok: false,
      error: { code: "state_not_writable", msg: "login-sessions: not written: disk full" },
    });
    let rows = [...fold.querySelectorAll("li.session-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelector(".session-error-text")?.textContent).toBe(
      "login-sessions: not written: disk full",
    );
    expect(rows[1]?.querySelector(".session-error-text")).toBeNull();
    await act(() => {
      removeButton(rows[1]).click();
    });
    await act(async () => {
      removals[1]?.ask.fail(new Error("socket is not open"));
      await Promise.resolve();
    });
    rows = [...fold.querySelectorAll("li.session-row")];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelector(".session-error-text")).toBeNull();
    expect(rows[1]?.querySelector(".session-error-text")?.textContent).toBe("socket is not open");
  });

  // 開いて聞いた一覧の答えが、× の答えより後に届いても、× の答えの一覧を上書きしない。
  test("a list asked before the removal does not come back over its answer", async () => {
    const { root, asks, removals } = await mount();
    const fold = goneFold(root);
    await setOpen(fold, true);
    await answer(asks[0], TWO);
    await setOpen(fold, false);
    await setOpen(fold, true);
    await act(() => {
      removeButton(fold.querySelectorAll("li.session-row")[0]).click();
    });
    await answer(removals[0]?.ask, without(TWO, SID_A));
    await answer(asks[1], TWO);
    expect(fold.querySelectorAll("li.session-row")).toHaveLength(1);
  });

  // 見た目: × は保存した語の × と同じ hover-remove の CSS で出し分ける (hover できる端末では
  // 普段は隠して場所も取らず (display: none)、data-mod-meta / shift / ctrl の間だけ出す。hover
  // できない端末では出さない)。保存した語の × も同じ class を持つ。行の長押しの呼び出しメニューと
  // 文字選択は CSS だけで抑える。
  test("the × is shown by the CSS the kept words' × share", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await openWith(fold, asks);
    expect(
      removeButton(fold.querySelector("li.session-row")).classList.contains("hover-remove"),
    ).toBe(true);
    const css = fs.readFileSync(new URL("../src/public/app.css", import.meta.url), "utf-8");
    const hoverBlock = css.slice(css.indexOf("@media (hover: hover) {\n  .hover-remove"));
    expect(hoverBlock).toMatch(
      /^@media \(hover: hover\) \{\n {2}\.hover-remove \{\n {4}display: none;/u,
    );
    for (const mod of ["meta", "shift", "ctrl"]) {
      expect(hoverBlock).toContain(`:root[data-mod-${mod}] .hover-remove`);
    }
    expect(hoverBlock.slice(0, 500)).not.toContain("focus-visible");
    expect(hoverBlock.slice(0, 500)).not.toContain("opacity");
    const noHover = css.slice(css.indexOf("@media (hover: none) {\n  .hover-remove"));
    expect(noHover).toMatch(
      /^@media \(hover: none\) \{\n {2}\.hover-remove \{\n {4}display: none;/u,
    );
    expect(noHover.slice(0, 400)).toMatch(/\.session-gone-row \{[^}]*user-select: none/u);
    expect(noHover.slice(0, 400)).toMatch(/\.session-gone-row \{[^}]*-webkit-touch-callout: none/u);
  });

  describe("a long touch on a row (contextmenu where nothing hovers)", () => {
    let asked: string[] = [];
    let answerYes = true;
    let hover = false;
    let restores: (() => void)[] = [];
    beforeEach(() => {
      asked = [];
      answerYes = true;
      hover = false;
      restores = [
        stubGlobal("confirm", (message: string) => {
          asked.push(message);
          return answerYes;
        }),
        stubGlobal("matchMedia", (query: string) => ({
          matches: query === "(hover: none)" && !hover,
        })),
      ];
    });
    afterEach(() => restores.forEach((restore) => restore()));

    test("asks what it removes and, once accepted, asks the daemon", async () => {
      const { root, asks, removals } = await mount();
      const fold = goneFold(root);
      await openWith(fold, asks);
      const row = fold.querySelectorAll("li.session-row")[0];
      await longTouch(row);
      expect(asked).toEqual(["「fix the build」を一覧から消しますか?"]);
      expect(removals.map((r) => r.sid)).toEqual([SID_A]);
    });

    test("asks the daemon nothing when refused", async () => {
      answerYes = false;
      const { root, asks, removals } = await mount();
      const fold = goneFold(root);
      await openWith(fold, asks);
      await longTouch(fold.querySelectorAll("li.session-row")[1]);
      expect(asked).toEqual(["「scratch」を一覧から消しますか?"]);
      expect(removals).toEqual([]);
      expect(fold.querySelectorAll("li.session-row")).toHaveLength(2);
    });

    test("where a pointer hovers (a right click) it asks nothing", async () => {
      hover = true;
      const { root, asks, removals } = await mount();
      const fold = goneFold(root);
      await openWith(fold, asks);
      await longTouch(fold.querySelectorAll("li.session-row")[0]);
      expect(asked).toEqual([]);
      expect(removals).toEqual([]);
    });
  });
});

describe("the quick filter on Show gones", () => {
  async function type(root: HTMLElement, text: string): Promise<void> {
    const box = instanceOf(
      root.querySelector("input.session-filter-input"),
      HTMLInputElement,
      "box",
    );
    await act(() => {
      box.value = text;
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  const heads = (fold: HTMLElement) =>
    [...fold.querySelectorAll("li.session-row .session-sid")].map((e) => e.textContent);

  // 木と同じ照合 (session-filter.ts) で行を絞る: 名前・repo・ws・cwd (repo も ws も無い行だけ)・sid の頭。
  // 取り直さず、取った答えを絞る。語を消せば戻る。
  test("the box's words narrow the rows as they narrow the tree's, without asking again", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await openWith(fold, asks);
    await type(root, "fix");
    expect(heads(fold)).toEqual(["aaaaaaaa"]);
    await type(root, "scratch");
    expect(heads(fold)).toEqual(["bbbbbbbb"]);
    await type(root, "alice/app -fix");
    expect(heads(fold)).toEqual([]);
    await type(root, "-fix");
    expect(heads(fold)).toEqual(["bbbbbbbb"]);
    await type(root, "");
    expect(heads(fold)).toEqual(["aaaaaaaa", "bbbbbbbb"]);
    expect(asks).toHaveLength(1);
  });

  // 絞って 0 件の文言は、取った答えが 0 件の文言と別。
  test("no match under the filter says so apart from none gone", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await openWith(fold, asks);
    await type(root, "zzz");
    expect(fold.textContent).toContain("絞り込みに合うセッションはありません");
    expect(fold.textContent).not.toContain("居なくなった");
    await type(root, "");
    await setOpen(fold, false);
    await setOpen(fold, true);
    await answer(asks[1], NONE_GONE);
    await type(root, "zzz");
    expect(fold.textContent).toContain("居なくなったセッションはありません");
    expect(fold.textContent).not.toContain("絞り込み");
  });

  // 閉じている間は何もしない: 語を入れても聞かない。
  test("typing asks nothing while the fold is closed", async () => {
    const { root, asks } = await mount();
    await type(root, "fix");
    expect(asks).toHaveLength(0);
  });
});

const SID_C = "cccccccc-0000-4000-8000-000000000003";

/** Two saves, the newer with two rows, the older with one. */
const SAVES: GoneSessionsResponse = {
  ok: true,
  saves: [
    ...TWO.saves,
    {
      login: L2,
      saved_at: "2026-12-13T01:00:00.000Z",
      sessions: [{ sid: SID_C, name: "older one", cwd: "/w/old", repo: null, ws: null }],
    },
  ],
};

const saveFolds = (fold: HTMLElement) => [
  ...fold.querySelectorAll<HTMLDetailsElement>("details.session-gone-save"),
];

describe("one fold per saved login", () => {
  // 保存ごとに開閉できる fold が新しい順に並ぶ。見出しは保存した時刻・居なくなったセッションの件数・
  // ログインの短い ID (bootsessionuuid の先頭 8 桁と asid)。一番新しい保存だけ初めから開いている。
  test("newest first, headed by time, count and short id, the newest open", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await openWith(fold, asks, SAVES);
    const folds = saveFolds(fold);
    expect(folds).toHaveLength(2);
    expect(folds.map((d) => d.open)).toEqual([true, false]);
    const heads = folds.map((d) => d.querySelector("summary")?.textContent ?? "");
    expect(heads[0]).toMatch(/^2026-12-14 .* · 2 件 · F43D1F64\.100005$/u);
    expect(heads[1]).toMatch(/^2026-12-1[23] .* · 1 件 · 0A6C2B4E\.100010$/u);
    expect(folds[1]?.querySelectorAll("li.session-row")).toHaveLength(1);
    expect(folds[1]?.querySelector("a")?.getAttribute("href")).toBe(`/s/${SID_C}`);
  });

  // 行の × は、その行がある保存のログインを添えて頼む。空になった保存は答えの一覧から消える。
  test("the × names the save's login, and an emptied save is gone from the answer", async () => {
    const { root, asks, removals } = await mount();
    const fold = goneFold(root);
    await openWith(fold, asks, SAVES);
    await act(() => {
      removeButton(saveFolds(fold)[1]?.querySelector("li.session-row")).click();
    });
    expect(removals.map((r) => [r.login, r.sid])).toEqual([[L2, SID_C]]);
    await answer(removals[0]?.ask, TWO);
    expect(saveFolds(fold)).toHaveLength(1);
  });

  // クイックフィルタは全部の保存の行に効き、行が 0 件になった保存は見出しごと隠す。
  test("the quick filter narrows every save and hides a save left with no row", async () => {
    const { root, asks } = await mount();
    const fold = goneFold(root);
    await openWith(fold, asks, SAVES);
    const box = instanceOf(
      root.querySelector("input.session-filter-input"),
      HTMLInputElement,
      "box",
    );
    const type = async (text: string) => {
      await act(() => {
        box.value = text;
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await type("older");
    expect(saveFolds(fold)).toHaveLength(1);
    expect(saveFolds(fold)[0]?.querySelector("summary")?.textContent).toContain("0A6C2B4E.100010");
    expect(saveFolds(fold)[0]?.querySelector("summary")?.textContent).toContain("1/1 件");
    await type("fix");
    expect(saveFolds(fold)).toHaveLength(1);
    expect(saveFolds(fold)[0]?.querySelector("summary")?.textContent).toContain("1/2 件");
    await type("zzz");
    expect(saveFolds(fold)).toHaveLength(0);
    expect(fold.textContent).toContain("絞り込みに合うセッションはありません");
    await type("");
    expect(saveFolds(fold)).toHaveLength(2);
  });
});
