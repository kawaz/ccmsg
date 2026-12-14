// How a navigation is stacked in the browser's history (DR-0075).
//
// 何を保証するか (kawaz 2026-12-08):
//   - 場所の移動は push のまま入る (同じセッションのタブの切替、Timeline から Files の
//     ファイルを開くリンク、Files の中でのファイルの選択、Files / Status や別のセッション・
//     サブエージェントの Timeline からフィルタ付きの Timeline へのリンク、/usage のタブ・
//     期間・日数)
//   - 同じ Timeline (同じセッションの同じエージェントの Timeline) の中で位置・filter・
//     seek のみが変わる移動は、どの操作から来ても replace になる
//   - 表示中の URL への移動は何も起こさない (履歴を積まず、読み込み直さない)
//   - パネルの開閉は URL にも履歴にも載せない。パネルの中身 (`sb.*`) はパネルを開いて
//     いる間のみリンクの移動に持ち越し、パネルを閉じるとそのパネルの `sb.*` を現在の
//     エントリから replace で外す (「+ 新規」で開き直した起動フォームは前の fork 元を
//     引き継がない)。`sb.*` の付いた URL に新規に到達するとそのパネルが開き、戻る /
//     進む・リロードでは開閉が変わらない
//   - 新規の到達 (push / replace) と、戻る / 進む・リロードでの到達を、エントリごとに区別する
//   - 存在しないセッションへの戻る / 進むは取り消さず、着地して「見つからない」を表示する。
//     存在するセッションの `/s/<sid>` に戻る / 進むで着地すると、URL を書き換えずに
//     そのセッションの Timeline を表示する
import { afterEach, describe, expect, test } from "bun:test";
import type { PeerInfo, ReplyOf } from "@ccmsg/protocol";
import {
  currentEntryIsNewArrival,
  openStatusDialog,
  pushNavigation,
  replaceNavigation,
  setupNavigation,
  switchSidebarPanel,
} from "../src/client/navigation.ts";
import { SIDEBAR_PANEL_KEY } from "../src/client/sidebar-panel.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient } from "../src/client/ws.ts";
import { timelineHref } from "../src/client/locator.ts";
import { withDom } from "./dom.ts";
import { peerLocation } from "./helpers.ts";
import { installFakeNavigation, type FakeNavigation } from "./fake-navigation.ts";

withDom();

const SID = "aaaaaaaa-0000-4000-8000-0000000000a1";
const OTHER = "aaaaaaaa-0000-4000-8000-0000000000b1";
const NOWHERE = "aaaaaaaa-0000-4000-8000-0000000000f0";
const S = `/s/${SID}`;
const AGENT = `${S}/timeline/agent/sub/a0123456789abcdef`;

const peer = (sid: string): PeerInfo => ({
  sid,
  cwd: "/work/repo",
  ...peerLocation("owner/repo", "main"),
});

let restoreNavigation = (): void => {};
afterEach(() => {
  restoreNavigation();
  history.replaceState(null, "", "/");
  sessionStorage.clear();
});

/** A store with two live sessions and the lists in. */
function hydratedStore(): Store {
  const store = createStore(initialState());
  store.dispatch({ type: "conn/status", status: "connected" });
  store.dispatch({ type: "peers/loaded", peers: [peer(SID), peer(OTHER)] });
  store.dispatch({ type: "agents/loaded", agents: [] });
  return store;
}

/** A ws whose session_search finds no transcript for any sid. */
function wsOf(store: Store) {
  const base = createWsClient((action) => store.dispatch(action));
  return {
    ...base,
    sessionSearch: (): Promise<ReplyOf<"session_search">> =>
      Promise.resolve({
        ok: true,
        hits: [],
        files_total: 1,
        files_searched: 1,
        oldest_searched_mtime: null,
        ended_by: "all",
      }),
  };
}

/** The webui's navigation started on `path` with a fresh stand-in. */
function load(
  path: string,
  store: Store = hydratedStore(),
  activation: NavigationType | null = null,
): FakeNavigation {
  const installed = installFakeNavigation(path, activation);
  restoreNavigation = installed.restore;
  setupNavigation(store, wsOf(store));
  return installed.navigation;
}

/** Lets the lookups' replies and what they set off run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("a move to another place is pushed", () => {
  test("a tab change within one session", () => {
    const navigation = load(`${S}/files`);
    navigation.navigate(`${S}/timeline/head`, { history: "push" });
    navigation.navigate(`${S}/status`, { history: "push" });
    navigation.navigate(`${S}/terminal`, { history: "push" });
    expect(navigation.committed).toEqual([
      `push ${S}/timeline/head`,
      `push ${S}/status`,
      `push ${S}/terminal`,
    ]);
  });

  test("a link from the Timeline to a file, and a file chosen inside Files", () => {
    const navigation = load(`${S}/timeline/head`);
    navigation.navigate(`${S}/files?path=README.md`, { history: "push" });
    navigation.navigate(`${S}/files?path=docs%2Fb.md`, { history: "push" });
    expect(navigation.committed).toEqual([
      `push ${S}/files?path=README.md`,
      `push ${S}/files?path=docs%2Fb.md`,
    ]);
  });

  test("a filter link from the session's Files or Status, a subagent's Timeline, another session", () => {
    const navigation = load(`${S}/files?path=README.md`);
    navigation.navigate(`${S}/timeline/head?filter=comment`, { history: "push" });
    navigation.navigate(`${S}/status`, { history: "push" });
    navigation.navigate(`${S}/timeline/head?filter=say`, { history: "push" });
    navigation.navigate(AGENT, { history: "push" });
    navigation.navigate(`${S}/timeline/head?filter=permit`, { history: "push" });
    navigation.navigate(`/s/${OTHER}/timeline/head?filter=say`, { history: "push" });
    expect(navigation.committed).toEqual([
      `push ${S}/timeline/head?filter=comment`,
      `push ${S}/status`,
      `push ${S}/timeline/head?filter=say`,
      `push ${AGENT}`,
      `push ${S}/timeline/head?filter=permit`,
      `push /s/${OTHER}/timeline/head?filter=say`,
    ]);
  });

  test("the /usage tabs, its periods and its days", () => {
    const navigation = load(`${S}/timeline/head`);
    pushNavigation("/usage");
    pushNavigation("/usage/stats/daily");
    pushNavigation("/usage/stats/weekly");
    pushNavigation("/usage/stats/weekly?days=14");
    pushNavigation("/catalog");
    expect(navigation.committed).toEqual([
      "push /usage",
      "push /usage/stats/daily",
      "push /usage/stats/weekly",
      "push /usage/stats/weekly?days=14",
      "push /catalog",
    ]);
  });
});

describe("a move within the same Timeline replaces the entry, whatever starts it", () => {
  test("the Timeline tab pressed on a filtered Timeline", () => {
    const navigation = load(`${S}/timeline/head?filter=say`);
    navigation.navigate(`${S}/timeline/head`, { history: "push" });
    expect(navigation.committed).toEqual([`replace ${S}/timeline/head`]);
  });

  test("the agent list's main on the session's own Timeline at a position", () => {
    const navigation = load(`${S}/timeline/u-1`);
    navigation.navigate(`${S}/timeline/head`, { history: "push" });
    expect(navigation.committed).toEqual([`replace ${S}/timeline/head`]);
  });

  test("the session's own search hit opened on its Timeline", () => {
    const navigation = load(`${S}/timeline/u-1?filter=prompt`);
    pushNavigation(timelineHref(SID));
    expect(navigation.committed).toEqual([`replace ${S}/timeline/head`]);
  });

  test("a badge (toolbar or Sessions row) changing the position and the filter at once", () => {
    const navigation = load(`${S}/timeline/u-1`);
    navigation.navigate(`${S}/timeline/head?filter=say`, { history: "push" });
    navigation.navigate(`${S}/timeline/head?filter=permit`, { history: "push" });
    navigation.navigate(`${S}/timeline/u-1`, { history: "push" });
    expect(navigation.committed).toEqual([
      `replace ${S}/timeline/head?filter=say`,
      `replace ${S}/timeline/head?filter=permit`,
      `replace ${S}/timeline/u-1`,
    ]);
  });

  test("a 💬 mark into the comments' filter", () => {
    const navigation = load(`${S}/timeline/u-1`);
    navigation.navigate(`${S}/timeline/u-1?filter=comment`, { history: "push" });
    expect(navigation.committed).toEqual([`replace ${S}/timeline/u-1?filter=comment`]);
  });

  test("a position within a subagent's Timeline", () => {
    const navigation = load(`${AGENT}/u-1`);
    navigation.navigate(AGENT, { history: "push" });
    expect(navigation.committed).toEqual([`replace ${AGENT}`]);
  });

  test("landOn and leaveFilter go in as the replaces they are", () => {
    const navigation = load(`${S}/timeline/head?filter=say`);
    replaceNavigation(`${S}/timeline/u-3?seek=true`);
    navigation.navigate(`${S}/timeline/head?filter=say`, { history: "push" });
    replaceNavigation(`${S}/timeline/head`);
    expect(navigation.committed).toEqual([
      `replace ${S}/timeline/u-3?seek=true`,
      `replace ${S}/timeline/head?filter=say`,
      `replace ${S}/timeline/head`,
    ]);
  });
});

describe("a move to the URL already shown does nothing", () => {
  test("nothing is stacked or loaded again", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/u-1?filter=comment`, store);
    const before = store.getState();
    navigation.navigate(`${S}/timeline/u-1?filter=comment`, { history: "push" });
    pushNavigation(`${S}/timeline/u-1?filter=comment`);
    expect(navigation.committed).toEqual([]);
    expect(store.getState()).toBe(before);
  });

  test("a 404 shown over the screen is taken off, as arriving at it would", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    store.dispatch({ type: "navigation/missing", target: { kind: "session", id: NOWHERE } });
    navigation.navigate(`${S}/timeline/head`, { history: "push" });
    expect(navigation.committed).toEqual([]);
    expect(store.getState().missingTarget).toBeNull();
  });
});

describe("the sidebar's panels", () => {
  test("opening and closing an empty panel touches neither the URL nor the history", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    switchSidebarPanel(store, "session-search");
    expect(store.getState().sidebarPanel).toBe("session-search");
    expect(sessionStorage.getItem(SIDEBAR_PANEL_KEY)).toBe('"session-search"');
    switchSidebarPanel(store, null);
    expect(store.getState().sidebarPanel).toBeNull();
    expect(navigation.committed).toEqual([]);
    expect(location.pathname + location.search).toBe(`${S}/timeline/head`);
  });

  test("a panel's contents travel along a link while it is open, and closing it takes them off", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head?sb.search=deploy`, store);
    expect(store.getState().sidebarPanel).toBe("session-search");
    navigation.navigate(`/s/${OTHER}/timeline/head`, { history: "push" });
    switchSidebarPanel(store, null);
    navigation.navigate(`${S}/status`, { history: "push" });
    expect(navigation.committed).toEqual([
      `push /s/${OTHER}/timeline/head?sb.search=deploy`,
      `replace /s/${OTHER}/timeline/head`,
      `push ${S}/status`,
    ]);
  });

  test("closing the launch panel takes its fields off: 「+ 新規」 opens it empty, not on the last fork", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head?sb.resume=sid-9&sb.fork_session=true`, store);
    expect(store.getState().sidebarPanel).toBe("session-creator");
    expect(store.getState().sidebar.launch).toEqual({ resume: "sid-9", fork_session: "true" });
    switchSidebarPanel(store, null);
    switchSidebarPanel(store, "session-creator");
    expect(navigation.committed).toEqual([`replace ${S}/timeline/head`]);
    expect(store.getState().sidebarPanel).toBe("session-creator");
    expect(store.getState().sidebar.launch).toEqual({});
  });

  test("swapping panels takes the closed one's contents off and keeps the other's", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head?sb.search=deploy`, store);
    switchSidebarPanel(store, "session-creator");
    expect(navigation.committed).toEqual([`replace ${S}/timeline/head`]);
    expect(store.getState().sidebarPanel).toBe("session-creator");
  });

  test("with a panel open and nothing in it, a move to another session is one navigation", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    switchSidebarPanel(store, "session-search");
    navigation.navigate(`/s/${OTHER}/timeline/head`, { history: "push" });
    expect(navigation.committed).toEqual([`push /s/${OTHER}/timeline/head`]);
  });

  test("a URL with sb.* reached anew opens the panel its values belong to (opened directly, a link, resume)", () => {
    const store = hydratedStore();
    load(`${S}/timeline/head?sb.search=deploy`, store);
    expect(store.getState().sidebarPanel).toBe("session-search");
    restoreNavigation();
    // Another window: nothing remembered in it.
    sessionStorage.clear();

    const other = hydratedStore();
    const navigation = load(`${S}/timeline/head`, other);
    expect(other.getState().sidebarPanel).toBeNull();
    navigation.navigate(`${S}/status?sb.search=deploy`, { history: "push" });
    expect(other.getState().sidebarPanel).toBe("session-search");
    // Session Search's resume: the launch form's values replace the entry.
    replaceNavigation(`${S}/status`, { search: null, launch: { resume: "sid-9" } });
    expect(other.getState().sidebarPanel).toBe("session-creator");
    expect(sessionStorage.getItem(SIDEBAR_PANEL_KEY)).toBe('"session-creator"');
  });

  test("a back / forward or a reload onto sb.* leaves the panels as they are", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    navigation.navigate(`${S}/status?sb.search=deploy`, { history: "push" });
    navigation.navigate(`/s/${OTHER}/timeline/head`, { history: "push" });
    // Closed without touching the entries (the values stay in the earlier one).
    store.dispatch({ type: "sidebar-panel/set", panel: null });
    navigation.traverse(`${S}/status?sb.search=deploy`);
    expect(store.getState().sidebarPanel).toBeNull();
    expect(store.getState().sidebar.search).toBe("deploy");
    restoreNavigation();
    // A reload of a window whose panels were closed.
    sessionStorage.clear();

    const reloaded = hydratedStore();
    load(`${S}/timeline/head?sb.search=deploy`, reloaded, "reload");
    expect(reloaded.getState().sidebarPanel).toBeNull();
  });

  // P1: only the open panel's `sb.*` are carried, and a link does not swap
  // the open panel for the one whose values were left in the entry.
  test("the launch panel open on an entry with search words: a link carries nothing and keeps the panel", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    switchSidebarPanel(store, "session-search");
    replaceNavigation(`${S}/timeline/head`, { search: "foo", launch: {} });
    navigation.navigate(`${S}/files`, { history: "push" });
    switchSidebarPanel(store, "session-creator");
    navigation.traverse(`${S}/timeline/head?sb.search=foo`);
    navigation.navigate(`${S}/status`, { history: "push" });
    expect(navigation.committed.at(-1)).toBe(`push ${S}/status`);
    expect(store.getState().sidebarPanel).toBe("session-creator");
  });

  // P2: closing one panel of a URL holding both panels' values does not open
  // the other.
  test("closing the launch panel of a URL with both panels' values opens no other panel", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head?sb.search=foo&sb.resume=sid-9`, store);
    expect(store.getState().sidebarPanel).toBe("session-creator");
    switchSidebarPanel(store, null);
    expect(navigation.committed).toEqual([`replace ${S}/timeline/head?sb.search=foo`]);
    expect(store.getState().sidebarPanel).toBeNull();
  });

  // P4: no panel open, nothing is carried.
  test("no panel open on an entry with search words: 「+ 新規」 then a link carries nothing", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    switchSidebarPanel(store, "session-search");
    replaceNavigation(`${S}/timeline/head`, { search: "foo", launch: {} });
    navigation.navigate(`${S}/files`, { history: "push" });
    switchSidebarPanel(store, null);
    navigation.traverse(`${S}/timeline/head?sb.search=foo`);
    switchSidebarPanel(store, "session-creator");
    navigation.navigate(`${S}/status`, { history: "push" });
    expect(navigation.committed.at(-1)).toBe(`push ${S}/status`);
    expect(store.getState().sidebarPanel).toBe("session-creator");
  });

  // Q3: 「+ 新規」 opens the launch form empty, the fork values left in the
  // entry taken off.
  test("「+ 新規」 on an entry reached by 戻る with launch values opens empty and takes them off", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    switchSidebarPanel(store, "session-search");
    replaceNavigation(`${S}/timeline/head`, {
      search: null,
      launch: { resume: "sid-9", fork_session: "true" },
    });
    expect(store.getState().sidebarPanel).toBe("session-creator");
    navigation.navigate(`${S}/files`, { history: "push" });
    switchSidebarPanel(store, null);
    navigation.traverse(`${S}/timeline/head?sb.resume=sid-9&sb.fork_session=true`);
    switchSidebarPanel(store, "session-creator");
    expect(location.pathname + location.search).toBe(`${S}/timeline/head`);
    expect(store.getState().sidebarPanel).toBe("session-creator");
    expect(store.getState().sidebar.launch).toEqual({});
  });

  test("the Session Search panel opened by its toggle opens on the words the URL has", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    navigation.navigate(`${S}/files?sb.search=foo`, { history: "push" });
    store.dispatch({ type: "sidebar-panel/set", panel: null });
    switchSidebarPanel(store, "session-search");
    expect(navigation.committed).toEqual([`push ${S}/files?sb.search=foo`]);
    expect(store.getState().sidebar.search).toBe("foo");
  });

  test("closing a panel keeps the URL's other parts: page queries and the fragment", () => {
    for (const url of [
      `${S}/timeline/u-7?filter=say&sb.search=foo`,
      `${S}/files?path=a.md&lines=3-5&section=touched&sb.search=foo#L3`,
      `/usage/stats/weekly?days=14&sb.search=foo`,
    ]) {
      const store = hydratedStore();
      const navigation = load(url, store);
      switchSidebarPanel(store, null);
      expect(navigation.committed).toEqual([`replace ${url.replace("&sb.search=foo", "")}`]);
      restoreNavigation();
      sessionStorage.clear();
    }
  });
});

describe("the place recorded for a session's root URL", () => {
  // P6: a file's 編集 is recorded as the file seen.
  test("a file's 編集 is recorded as the file seen", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/files?path=README.md&edit=true`, store);
    navigation.navigate(`/s/${OTHER}/timeline/head`, { history: "push" });
    const recorded = localStorage.getItem(`ccmsg.recent.${SID}`) ?? "";
    expect(recorded).toContain(`${S}/files?path=README.md"`);
    expect(recorded).not.toContain("edit");
  });
});

describe("how the current entry was reached", () => {
  test("a push is a new arrival, a back / forward is not, and the push that follows it is", () => {
    const navigation = load(`${S}/timeline/head`);
    navigation.navigate(`${S}/files`, { history: "push" });
    expect(currentEntryIsNewArrival()).toBe(true);
    navigation.traverse(`${S}/timeline/head`);
    expect(currentEntryIsNewArrival()).toBe(false);
    navigation.navigate(`${S}/status`, { history: "push" });
    expect(currentEntryIsNewArrival()).toBe(true);
  });

  // A replace keeps the entry (its key): the entry the user went back to
  // stays one reached by 戻る / 進む when its URL is rewritten.
  test("a replace keeps how the entry was reached", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    navigation.navigate(`${S}/files`, { history: "push" });
    navigation.navigate(`${S}/files?path=README.md`, { history: "replace" });
    expect(currentEntryIsNewArrival()).toBe(true);
    navigation.traverse(`${S}/timeline/head`);
    navigation.navigate(`${S}/timeline/u-1`, { history: "replace" });
    expect(currentEntryIsNewArrival()).toBe(false);
    expect(store.getState().entryArrivedAnew).toBe(false);
  });

  // Q4: closing a panel on an entry reached by 戻る rewrites its URL (a
  // replace); restoring and putting right still do not run on it.
  test("closing a panel on an entry reached by 戻る leaves it one reached by 戻る", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/files?sb.search=foo`, store);
    navigation.navigate(`${S}/status`, { history: "push" });
    navigation.traverse(`${S}/files?sb.search=foo`);
    expect(store.getState().entryArrivedAnew).toBe(false);
    switchSidebarPanel(store, null);
    expect(navigation.committed.at(-1)).toBe(`replace ${S}/files`);
    expect(currentEntryIsNewArrival()).toBe(false);
    expect(store.getState().entryArrivedAnew).toBe(false);
  });

  test("a hash-only move is a new entry, newly reached; its replace keeps that", () => {
    const navigation = load(`${S}/files?path=a.md`);
    navigation.navigate(`${S}/status`, { history: "push" });
    navigation.traverse(`${S}/files?path=a.md`);
    expect(currentEntryIsNewArrival()).toBe(false);
    navigation.navigate(`${S}/files?path=a.md#intro`, { history: "push" });
    expect(navigation.committed.at(-1)).toBe(`push ${S}/files?path=a.md#intro`);
    expect(currentEntryIsNewArrival()).toBe(true);
    navigation.navigate(`${S}/files?path=a.md#usage`, { history: "replace" });
    expect(currentEntryIsNewArrival()).toBe(true);
  });

  test("the arrival comes to the store with the URL", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    expect(store.getState().entryArrivedAnew).toBe(true);
    navigation.navigate(`${S}/files`, { history: "push" });
    navigation.traverse(`${S}/timeline/head`);
    expect(store.getState().entryArrivedAnew).toBe(false);
    navigation.navigate(`${S}/status`, { history: "push" });
    expect(store.getState().entryArrivedAnew).toBe(true);
  });

  test("a reloaded document is not a new arrival, a loaded one is", () => {
    load(`${S}/files`, hydratedStore(), "reload");
    expect(currentEntryIsNewArrival()).toBe(false);
    restoreNavigation();
    load(`${S}/files`, hydratedStore(), "push");
    expect(currentEntryIsNewArrival()).toBe(true);
  });
});

describe("a back / forward to a session's root URL (R4)", () => {
  // P3: the screen shown (the session's Timeline) is where the user is.
  test("landed on, a link within the Timeline it shows replaces the entry", async () => {
    const store = hydratedStore();
    const navigation = load(`/s/${OTHER}/timeline/head`, store);
    navigation.traverse(S);
    await settle();
    navigation.navigate(`${S}/timeline/head?filter=say`, { history: "push" });
    expect(navigation.committed.at(-1)).toBe(`replace ${S}/timeline/head?filter=say`);
  });

  // P5: the place recorded for `/s/<sid>` stays the one the user was at.
  test("landed on, leaving for another session keeps the place recorded for the session", async () => {
    const store = hydratedStore();
    const navigation = load(`${S}/files?path=README.md`, store);
    navigation.navigate(`/s/${OTHER}/timeline/head`, { history: "push" });
    const recorded = localStorage.getItem(`ccmsg.recent.${SID}`);
    expect(recorded).toContain("README.md");
    navigation.traverse(S);
    await settle();
    navigation.navigate(`/s/${OTHER}/timeline/head`, { history: "push" });
    expect(localStorage.getItem(`ccmsg.recent.${SID}`)).toBe(recorded);
  });

  // Q2: a reload of a `/s/<sid>` entry, or 戻る into it from another document.
  for (const activation of ["reload", "traverse"] as const) {
    test(`loaded by ${activation}, the entry stays and shows the session's Timeline`, async () => {
      const store = hydratedStore();
      const navigation = load(S, store, activation);
      await settle();
      expect(navigation.committed).toEqual([]);
      expect(location.pathname).toBe(S);
      expect([store.getState().view, store.getState().currentSid]).toEqual(["timeline", SID]);
    });
  }

  test("loaded anew, it goes on to the place the session was left on", async () => {
    // The live lists arrive after the load, as from the daemon.
    const store = createStore(initialState());
    const navigation = load(S, store, "push");
    store.dispatch({ type: "conn/status", status: "connected" });
    store.dispatch({ type: "peers/loaded", peers: [peer(SID), peer(OTHER)] });
    store.dispatch({ type: "agents/loaded", agents: [] });
    await settle();
    expect(navigation.committed).toEqual([`replace ${S}/timeline/head`]);
  });

  test("a session with no transcript: it lands, and the 404 goes over it", async () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    navigation.traverse(`/s/${NOWHERE}`);
    await settle();
    expect(navigation.committed).toEqual([`traverse /s/${NOWHERE}`]);
    expect(location.pathname).toBe(`/s/${NOWHERE}`);
    expect(store.getState().missingTarget).toEqual({ kind: "session", id: NOWHERE });
  });

  test("a live session: it lands and its Timeline shows under the URL, not rewritten", async () => {
    const store = hydratedStore();
    const navigation = load(`/s/${OTHER}/timeline/head`, store);
    navigation.traverse(S);
    await settle();
    expect(navigation.committed).toEqual([`traverse ${S}`]);
    expect(location.pathname).toBe(S);
    const state = store.getState();
    expect([state.view, state.currentSid, state.timelinePosition]).toEqual([
      "timeline",
      SID,
      "head",
    ]);
    expect(state.missingTarget).toBeNull();
  });
});

// DR-0080 §3: the Timeline's 再起動 moves to the Status tab with its 再起動
// dialog asked for in the navigation's info, never in the URL, so the dialog
// comes to the store with that arrival only.
describe("a move to the Status tab asking for a dialog there", () => {
  test("pushes the Status tab's URL, and the dialog comes to the store with the arrival", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    openStatusDialog(SID, "restart");
    expect(navigation.committed).toEqual([`push ${S}/status`]);
    expect(store.getState().arrivalDialog).toEqual({ sid: SID, dialog: "restart" });
  });

  test("a 戻る / 進む onto the entry, or a move away, brings no dialog", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    openStatusDialog(SID, "restart");
    navigation.traverse(`${S}/timeline/head`);
    expect(store.getState().arrivalDialog).toBeNull();
    navigation.traverse(`${S}/status`);
    expect(store.getState().arrivalDialog).toBeNull();
    navigation.navigate(`${S}/files`, { history: "push" });
    expect(store.getState().arrivalDialog).toBeNull();
  });

  test("the entry reloaded brings no dialog", () => {
    const store = hydratedStore();
    load(`${S}/status`, store, "reload");
    expect(store.getState().arrivalDialog).toBeNull();
  });

  test("with a panel open, its contents travel along and the dialog still comes", () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head?sb.search=foo`, store);
    switchSidebarPanel(store, "session-search");
    openStatusDialog(SID, "restart");
    expect(navigation.committed.at(-1)).toBe(`push ${S}/status?sb.search=foo`);
    expect(store.getState().arrivalDialog).toEqual({ sid: SID, dialog: "restart" });
  });

  test("a session asked of the daemon first (nothing here locates it) keeps the dialog it asked for", async () => {
    const store = hydratedStore();
    const installed = installFakeNavigation(`${S}/timeline/head`, null);
    restoreNavigation = installed.restore;
    // No answer from the daemon: the navigation is let in, re-issued.
    setupNavigation(store, {
      ...wsOf(store),
      sessionSearch: () => Promise.reject(new Error("socket closed")),
    });
    openStatusDialog(NOWHERE, "restart");
    await settle();
    expect(installed.navigation.committed).toEqual([`push /s/${NOWHERE}/status`]);
    expect(store.getState().arrivalDialog).toEqual({ sid: NOWHERE, dialog: "restart" });
  });

  test("a session the daemon says names nothing: the 404, and no dialog", async () => {
    const store = hydratedStore();
    const navigation = load(`${S}/timeline/head`, store);
    openStatusDialog(NOWHERE, "restart");
    await settle();
    expect(navigation.committed).toEqual([]);
    expect(store.getState().missingTarget).toEqual({ kind: "session", id: NOWHERE });
    expect(store.getState().arrivalDialog).toBeNull();
  });
});
