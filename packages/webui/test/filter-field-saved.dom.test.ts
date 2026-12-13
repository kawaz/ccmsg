// The words kept for a filter box (DR-0043 §9), mounted in the SESSIONS list
// and the Files pane.
// 保証内容:
//   - ⌘Enter / Ctrl+Enter または入力欄内の save ピルで、前後空白を除いた入力語を末尾に追加保存する
//     (save ピルは未保存の非空入力時のみ表示)
//   - 重複語・空白のみ・IME 変換中 Enter では保存しない
//   - 保存済みピル押下で入力欄へ反映して即時絞り込み、現在の入力と一致するピルを選択状態にする
//   - ピルの × で一覧から削除する (入力欄の現在値は変えない)
//   - localStorage に永続化し再マウント後も順序を保持する (破損値は空一覧にフォールバック)
//   - SESSIONS と Files で一覧を分離し、Files 側は全セッション共通とする
//   - 入力欄フォーカス中の mousedown でフォーカスを奪わず、キーボード操作で消えるボタン (save・×)
//     実行後は入力欄へフォーカスを戻す
//   - hover できない端末では語ボタンの長押し (contextmenu) で確認を出し、承諾なら語を消す。
//     拒否、または hover できる端末の右クリックでは消さない
//   - アクセシビリティ: 語ボタンと × ボタンを分離し、それぞれ意図が伝わる名前を持つ
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { AgentInfo, PeerInfo } from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { SessionList } from "../src/client/components/SessionList.tsx";
import { FilesPanes } from "../src/client/components/FilesPanes.tsx";
import {
  _resetSavedFiltersForTest,
  FILE_SAVED_FILTERS_KEY,
  SESSION_SAVED_FILTERS_KEY,
} from "../src/client/saved-filters.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { initialState } from "../src/client/store.ts";
import { createStore } from "../src/client/useStore.ts";
import { createWsClient } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { defined, instanceOf, peerLocation, stubGlobal } from "./helpers.ts";

withDom();

const ALPHA = "aaaaaaaa-0000-4000-8000-000000000001";
const GAMMA = "cccccccc-0000-4000-8000-000000000003";
const SINCE = "2026-11-21T01:00:00.000Z";
const FILES_SID = "sess-files";

let roots: HTMLElement[] = [];
let restoreGlobals: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  _resetSavedFiltersForTest();
  // happy-dom has no Navigation API; FileViewer only reads the current entry.
  restoreGlobals = [stubGlobal("navigation", { currentEntry: null })];
});

afterEach(async () => {
  for (const root of roots) {
    await act(() => render(null, root));
    root.remove();
  }
  roots = [];
  for (const restore of restoreGlobals.reverse()) restore();
  restoreGlobals = [];
  localStorage.clear();
  _resetSavedFiltersForTest();
});

function peer(sid: string, repo: string, ws: string): PeerInfo {
  return {
    sid,
    ...peerLocation(repo, ws),
    cwd: `/w/${ws}`,
    connected_at: SINCE,
    transcript_path: `/p/${sid}.jsonl`,
  };
}

function agent(sid: string): AgentInfo {
  return {
    pid: 1,
    cwd: `/w/${sid}`,
    kind: "interactive",
    startedAt: 1,
    sessionId: sid,
    config_dir: "/c",
    status: "idle",
    turn: { state: "idle", since: SINCE },
  };
}

function attach(): HTMLElement {
  const root = document.createElement("div");
  document.body.append(root);
  roots.push(root);
  return root;
}

async function mountSessions(): Promise<HTMLElement> {
  const store = createStore(initialState());
  store.dispatch({ type: "agents/loaded", agents: [agent(ALPHA), agent(GAMMA)] });
  const ws = createWsClient((action) => store.dispatch(action));
  const root = attach();
  const peers = [
    peer(ALPHA, "kawaz/claude-ccmsg", "parser-fix"),
    peer(GAMMA, "kawaz/dotfiles", "main"),
  ];
  await act(() =>
    render(
      h(AppContext.Provider, { value: { store, ws } }, h(SessionList, { peers, currentSid: null })),
      root,
    ),
  );
  return root;
}

/** The Files pane of a session `sid` whose peer row is `peer` (by default one
 * on github.com/owner/repo), or none (`null`: the store knows no peer row, so
 * the cwd comes from the agents row when there is one). */
async function mountFiles(
  sid: string = FILES_SID,
  peer: PeerInfo | null = { sid, ...peerLocation("owner/repo", "main"), cwd: "/repo/main" },
  agents: AgentInfo[] = [],
): Promise<HTMLElement> {
  const store = createStore(initialState());
  if (peer !== null) store.dispatch({ type: "peers/loaded", peers: [peer] });
  if (agents.length > 0) store.dispatch({ type: "agents/loaded", agents });
  store.dispatch({
    type: "locator/changed",
    locator: { view: "session", sid, path: null },
    sidebar: EMPTY_SIDEBAR_URL,
  });
  store.dispatch({
    type: "fs/dir-loaded",
    sid,
    path: "",
    entries: [{ name: "package.json", type: "file" }],
  });
  store.dispatch({ type: "fs/dirs-expanded", sid, paths: [""] });
  const tree = defined(store.getState().sessionTrees.get(sid), "session tree");
  const ws = createWsClient((action) => store.dispatch(action));
  const root = attach();
  await act(() =>
    render(
      h(
        AppContext.Provider,
        { value: { store, ws } },
        h(FilesPanes, {
          sid,
          tree,
          peer: peer ?? undefined,
          touchedFiles: [],
          workspaceFolders: [],
        }),
      ),
      root,
    ),
  );
  return root;
}

/** The Files list's project key of the default Files session. */
const PROJECT = "repo:github.com/owner/repo";

function storedValue(key: string): unknown {
  const raw = localStorage.getItem(key);
  return raw === null ? null : JSON.parse(raw);
}

/** The stored Files lists, by project key. */
function storedFiles(): Record<string, unknown> {
  const value = storedValue(FILE_SAVED_FILTERS_KEY);
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

const SESSIONS = {
  mount: () => mountSessions(),
  box: ".session-filter",
  key: SESSION_SAVED_FILTERS_KEY,
  seed: (value: string) => localStorage.setItem(SESSION_SAVED_FILTERS_KEY, value),
  stored: (): unknown => storedValue(SESSION_SAVED_FILTERS_KEY),
};
const FILES = {
  mount: () => mountFiles(),
  box: ".tree-search",
  key: FILE_SAVED_FILTERS_KEY,
  seed: (value: string) =>
    localStorage.setItem(FILE_SAVED_FILTERS_KEY, `{${JSON.stringify(PROJECT)}:${value}}`),
  stored: (): unknown =>
    localStorage.getItem(FILE_SAVED_FILTERS_KEY) === null ? null : (storedFiles()[PROJECT] ?? null),
};

function input(root: HTMLElement, place: string): HTMLInputElement {
  return instanceOf(
    root.querySelector(`${place} input[type="search"]`),
    HTMLInputElement,
    `the box in ${place}`,
  );
}

async function type(root: HTMLElement, place: string, value: string): Promise<void> {
  const el = input(root, place);
  await act(() => {
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function keyDown(
  root: HTMLElement,
  place: string,
  init: KeyboardEventInit,
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(() => {
    input(root, place).dispatchEvent(event);
  });
  return event;
}

function saveButton(root: HTMLElement, place: string): HTMLButtonElement | null {
  const found = root.querySelector(`${place} .filter-field-save`);
  return found === null ? null : instanceOf(found, HTMLButtonElement, "the save pill");
}

/** The kept words under the box, in order, whole (each pill's title). */
function savedWords(root: HTMLElement, place: string): string[] {
  return [...root.querySelectorAll(`${place} .saved-filter-word`)].map(
    (el) => el.getAttribute("title") ?? "",
  );
}

/** What the kept words' pills show, in order. */
function savedLabels(root: HTMLElement, place: string): string[] {
  return [...root.querySelectorAll(`${place} .saved-filter-word`)].map(
    (el) => el.textContent ?? "",
  );
}

function button(root: HTMLElement, place: string, name: string): HTMLButtonElement {
  const found = [...root.querySelectorAll(`${place} button`)].find(
    (el) => el.getAttribute("aria-label") === name,
  );
  return instanceOf(found, HTMLButtonElement, `the button named ${name}`);
}

async function click(el: HTMLElement, detail = 1): Promise<void> {
  await act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
  });
}

/** The short sids of the SESSIONS rows shown. */
function shownSids(root: HTMLElement): string[] {
  return [...root.querySelectorAll("#session-list li.session-row .session-sid")].map(
    (el) => el.textContent ?? "",
  );
}

for (const side of [
  { name: "SESSIONS", ...SESSIONS },
  { name: "Files", ...FILES },
]) {
  describe(`the ${side.name} box's kept words`, () => {
    test("⌘Enter and Ctrl+Enter keep the word, at the end, without the blanks at its ends", async () => {
      const root = await side.mount();
      await type(root, side.box, "  ccmsg ");
      const meta = await keyDown(root, side.box, { key: "Enter", metaKey: true });
      expect(meta.defaultPrevented).toBe(true);
      await type(root, side.box, "dot");
      await keyDown(root, side.box, { key: "Enter", ctrlKey: true });
      expect(savedWords(root, side.box)).toEqual(["ccmsg", "dot"]);
      expect(side.stored()).toEqual(["ccmsg", "dot"]);
      // The box keeps what was typed.
      expect(input(root, side.box).value).toBe("dot");
    });

    test("the save pill shows only for a word not kept yet, and keeps it", async () => {
      const root = await side.mount();
      expect(saveButton(root, side.box)).toBeNull();
      await type(root, side.box, "   ");
      expect(saveButton(root, side.box)).toBeNull();
      await type(root, side.box, "ccmsg");
      const save = defined(saveButton(root, side.box), "the save pill");
      expect(save.textContent).toBe("save");
      expect(save.getAttribute("aria-label")).toBe("ccmsg を保存");
      // Inside the box's frame, left of the ×.
      expect(save.nextElementSibling?.classList.contains("filter-field-clear")).toBe(true);
      await click(save);
      expect(savedWords(root, side.box)).toEqual(["ccmsg"]);
      expect(saveButton(root, side.box)).toBeNull();
      await type(root, side.box, " ccmsg  ");
      expect(saveButton(root, side.box)).toBeNull();
    });

    test("a word kept already, or a blank box, adds nothing", async () => {
      const root = await side.mount();
      await type(root, side.box, "ccmsg");
      await keyDown(root, side.box, { key: "Enter", metaKey: true });
      await type(root, side.box, " ccmsg ");
      await keyDown(root, side.box, { key: "Enter", metaKey: true });
      await type(root, side.box, "   ");
      await keyDown(root, side.box, { key: "Enter", metaKey: true });
      await type(root, side.box, "");
      await keyDown(root, side.box, { key: "Enter", metaKey: true });
      expect(savedWords(root, side.box)).toEqual(["ccmsg"]);
      expect(side.stored()).toEqual(["ccmsg"]);
    });

    test("an Enter that ends an IME composition keeps nothing", async () => {
      const root = await side.mount();
      await type(root, side.box, "かな");
      const composing = await keyDown(root, side.box, {
        key: "Enter",
        metaKey: true,
        isComposing: true,
      });
      expect(composing.defaultPrevented).toBe(false);
      await keyDown(root, side.box, { key: "Enter" });
      expect(savedWords(root, side.box)).toEqual([]);
      expect(side.stored()).toBeNull();
    });

    test("a kept word's × takes it off the list and leaves the box as it is", async () => {
      const root = await side.mount();
      for (const word of ["one", "two", "three"]) {
        await type(root, side.box, word);
        await keyDown(root, side.box, { key: "Enter", metaKey: true });
      }
      await type(root, side.box, "typed");
      await click(button(root, side.box, "two を保存から消す"));
      expect(savedWords(root, side.box)).toEqual(["one", "three"]);
      expect(side.stored()).toEqual(["one", "three"]);
      expect(input(root, side.box).value).toBe("typed");
    });

    describe("a long touch on a kept word (contextmenu where nothing hovers)", () => {
      const keepTwo = async () => {
        const root = await side.mount();
        for (const word of ["one", "two"]) {
          await type(root, side.box, word);
          await keyDown(root, side.box, { key: "Enter", metaKey: true });
        }
        await type(root, side.box, "typed");
        return root;
      };
      const wordPill = (r: HTMLElement, word: string): HTMLButtonElement => {
        const found = [
          ...r.querySelectorAll<HTMLButtonElement>(`${side.box} .saved-filter-word`),
        ].find((b) => b.title === word);
        return defined(found, `the pill of ${word}`);
      };
      const longTouch = async (el: HTMLElement) => {
        await act(() => {
          el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        });
      };
      let asked: string[] = [];
      let answer = true;
      let hover = false;
      let restores: (() => void)[] = [];
      beforeEach(() => {
        asked = [];
        answer = true;
        hover = false;
        restores = [
          stubGlobal("confirm", (message: string) => {
            asked.push(message);
            return answer;
          }),
          stubGlobal("matchMedia", (query: string) => ({
            matches: query === "(hover: none)" && !hover,
          })),
        ];
      });
      afterEach(() => restores.forEach((restore) => restore()));

      test("asks what it removes and, once accepted, takes the word off the list", async () => {
        const root = await keepTwo();
        await longTouch(wordPill(root, "two"));
        expect(asked).toEqual(["保存した語「two」を消しますか?"]);
        expect(savedWords(root, side.box)).toEqual(["one"]);
        expect(input(root, side.box).value).toBe("typed");
      });

      test("keeps the word when refused", async () => {
        answer = false;
        const root = await keepTwo();
        await longTouch(wordPill(root, "two"));
        expect(asked).toHaveLength(1);
        expect(savedWords(root, side.box)).toEqual(["one", "two"]);
      });

      test("where a pointer hovers (a right click) it asks nothing", async () => {
        hover = true;
        const root = await keepTwo();
        await longTouch(wordPill(root, "two"));
        expect(asked).toEqual([]);
        expect(savedWords(root, side.box)).toEqual(["one", "two"]);
      });
    });

    test("the kept words come back after the page is made again, in their order", async () => {
      const first = await side.mount();
      for (const word of ["b", "a", "c"]) {
        await type(first, side.box, word);
        await keyDown(first, side.box, { key: "Enter", metaKey: true });
      }
      for (const root of roots) {
        await act(() => render(null, root));
        root.remove();
      }
      roots = [];
      _resetSavedFiltersForTest();
      const again = await side.mount();
      expect(savedWords(again, side.box)).toEqual(["b", "a", "c"]);
    });

    test("a broken stored value reads as no words", async () => {
      for (const raw of ["{not json", '{"a":1}', "[1,2]", '"ccmsg"', "null"]) {
        localStorage.setItem(side.key, raw);
        _resetSavedFiltersForTest();
        const root = await side.mount();
        expect(savedWords(root, side.box)).toEqual([]);
        // and saving over it starts a fresh list
        await type(root, side.box, "fresh");
        await keyDown(root, side.box, { key: "Enter", metaKey: true });
        expect(side.stored()).toEqual(["fresh"]);
        await act(() => render(null, root));
      }
    });

    test("a stored list with blank or repeated words reads each word once", async () => {
      side.seed(JSON.stringify(["a", " a ", "", "b", "a"]));
      const root = await side.mount();
      expect(savedWords(root, side.box)).toEqual(["a", "b"]);
    });

    test("the word and its × are separate buttons named for what they do", async () => {
      side.seed(JSON.stringify(["ccmsg"]));
      const root = await side.mount();
      const word = root.querySelector(`${side.box} .saved-filter-word`);
      expect(word?.getAttribute("aria-label")).toBe(
        side.name === "SESSIONS" ? "ccmsg で絞り込む" : "ccmsg で検索する",
      );
      expect(word?.getAttribute("title")).toBe("ccmsg");
      const remove = button(root, side.box, "ccmsg を保存から消す");
      expect(remove.textContent).toBe("×");
      expect(root.querySelector(`${side.box} .saved-filters`)?.getAttribute("aria-label")).toBe(
        "保存した語",
      );
    });

    test("presses that start on the box's controls leave the input's focus where it is", async () => {
      side.seed(JSON.stringify(["kept"]));
      const root = await side.mount();
      await type(root, side.box, "new");
      const box = input(root, side.box);
      box.focus();
      for (const control of [
        defined(saveButton(root, side.box), "the save pill"),
        button(root, side.box, "入力を消す"),
        button(root, side.box, "kept を保存から消す"),
        instanceOf(
          root.querySelector(`${side.box} .saved-filter-word`),
          HTMLButtonElement,
          "the kept word",
        ),
      ]) {
        const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
        control.dispatchEvent(down);
        expect(down.defaultPrevented).toBe(true);
      }
      // Not while the input does not have the focus.
      box.blur();
      const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
      defined(saveButton(root, side.box), "the save pill").dispatchEvent(down);
      expect(down.defaultPrevented).toBe(false);
    });

    test("a press from the keyboard on the save pill gives the focus to the input", async () => {
      const root = await side.mount();
      await type(root, side.box, "kb");
      const save = defined(saveButton(root, side.box), "the save pill");
      save.focus();
      await click(save, 0);
      expect(savedWords(root, side.box)).toEqual(["kb"]);
      expect(document.activeElement).toBe(input(root, side.box));
    });

    test("the box's × empties it", async () => {
      const root = await side.mount();
      expect(root.querySelector(`${side.box} .filter-field-clear`)).toBeNull();
      await type(root, side.box, "abc");
      await click(button(root, side.box, "入力を消す"));
      expect(input(root, side.box).value).toBe("");
      expect(root.querySelector(`${side.box} .filter-field-clear`)).toBeNull();
    });
  });
}

describe("pressing a kept word", () => {
  test("in SESSIONS puts it in the box and narrows the rows at once, and marks the pill", async () => {
    localStorage.setItem(SESSION_SAVED_FILTERS_KEY, JSON.stringify(["dotfiles", "ccmsg"]));
    const root = await mountSessions();
    expect(shownSids(root).toSorted()).toEqual([ALPHA.slice(0, 8), GAMMA.slice(0, 8)]);
    await click(button(root, ".session-filter", "dotfiles で絞り込む"));
    expect(input(root, ".session-filter").value).toBe("dotfiles");
    expect(shownSids(root)).toEqual([GAMMA.slice(0, 8)]);
    const current = [...root.querySelectorAll(".session-filter .saved-filter-word")].map((el) =>
      el.getAttribute("aria-current"),
    );
    expect(current).toEqual(["true", null]);
  });

  test("pressed again while its word is in the box, empties the box and takes the mark off", async () => {
    localStorage.setItem(SESSION_SAVED_FILTERS_KEY, JSON.stringify(["dotfiles", "ccmsg"]));
    const root = await mountSessions();
    await click(button(root, ".session-filter", "dotfiles で絞り込む"));
    await click(button(root, ".session-filter", "dotfiles で絞り込む"));
    expect(input(root, ".session-filter").value).toBe("");
    expect(shownSids(root).toSorted()).toEqual([ALPHA.slice(0, 8), GAMMA.slice(0, 8)]);
    const current = [...root.querySelectorAll(".session-filter .saved-filter-word")].map((el) =>
      el.getAttribute("aria-current"),
    );
    expect(current).toEqual([null, null]);
    // Another kept word pressed while one is in the box replaces it.
    await click(button(root, ".session-filter", "dotfiles で絞り込む"));
    await click(button(root, ".session-filter", "ccmsg で絞り込む"));
    expect(input(root, ".session-filter").value).toBe("ccmsg");
  });

  test("in Files puts it in the box and replaces the tree with the search", async () => {
    FILES.seed(JSON.stringify(["pack"]));
    const root = await mountFiles();
    expect(root.querySelector(".file-tree")?.textContent).toContain("package.json");
    expect(root.querySelector(".file-tree .tree-row-line")).not.toBeNull();
    expect(root.querySelector(".tree-search-option")).toBeNull();
    await click(button(root, ".tree-search", "pack で検索する"));
    expect(input(root, ".tree-search").value).toBe("pack");
    expect(
      root.querySelector(".tree-search .saved-filter-word")?.getAttribute("aria-current"),
    ).toBe("true");
    // The tree body gave way to the search (FileTree): no tree row is left.
    expect(root.querySelector(".file-tree .tree-row-line")).toBeNull();
    expect(root.querySelector(".tree-search-option")).not.toBeNull();
  });
});

describe("the two lists", () => {
  test("SESSIONS and Files keep separate words", async () => {
    const sessions = await mountSessions();
    await type(sessions, ".session-filter", "only-sessions");
    await keyDown(sessions, ".session-filter", { key: "Enter", metaKey: true });
    const files = await mountFiles();
    await type(files, ".tree-search", "only-files");
    await keyDown(files, ".tree-search", { key: "Enter", metaKey: true });
    expect(savedWords(sessions, ".session-filter")).toEqual(["only-sessions"]);
    expect(savedWords(files, ".tree-search")).toEqual(["only-files"]);
    expect(SESSIONS.stored()).toEqual(["only-sessions"]);
    expect(storedFiles()).toEqual({ [PROJECT]: ["only-files"] });
  });

  test("every Files box of one project on the page shows its list", async () => {
    const first = await mountFiles();
    const second = await mountFiles();
    await type(first, ".tree-search", "shared");
    await keyDown(first, ".tree-search", { key: "Enter", metaKey: true });
    expect(savedWords(second, ".tree-search")).toEqual(["shared"]);
  });
});

describe("an OR kept as one word", () => {
  test("keeps as typed, and pressing it narrows by the OR", async () => {
    const root = await mountSessions();
    await type(root, ".session-filter", "dotfiles|nowhere");
    await keyDown(root, ".session-filter", { key: "Enter", metaKey: true });
    // Kept as the string typed: another order is another word.
    await type(root, ".session-filter", "nowhere|dotfiles");
    expect(saveButton(root, ".session-filter")).not.toBeNull();
    await type(root, ".session-filter", "");
    expect(savedWords(root, ".session-filter")).toEqual(["dotfiles|nowhere"]);
    await click(button(root, ".session-filter", "dotfiles|nowhere で絞り込む"));
    expect(input(root, ".session-filter").value).toBe("dotfiles|nowhere");
    expect(shownSids(root).toSorted()).toEqual([GAMMA.slice(0, 8)]);
  });
});

describe("the Files lists are per project", () => {
  const OTHER = "sess-other-repo";
  const SAME = "sess-same-repo";
  const LOOSE = "sess-no-repo";
  const LOOSE2 = "sess-no-repo-2";
  const GONE = "sess-gone";

  async function keep(root: HTMLElement, word: string): Promise<void> {
    await type(root, ".tree-search", word);
    await keyDown(root, ".tree-search", { key: "Enter", metaKey: true });
  }

  test("a session of another repository does not show the words, one of the same does", async () => {
    await keep(await mountFiles(), "kept");
    const other = await mountFiles(OTHER, {
      sid: OTHER,
      ...peerLocation("owner/elsewhere", "main"),
      cwd: "/elsewhere/main",
    });
    expect(savedWords(other, ".tree-search")).toEqual([]);
    // Another workspace of the same repository shares the list.
    const same = await mountFiles(SAME, {
      sid: SAME,
      ...peerLocation("owner/repo", "feature"),
      cwd: "/repo/feature",
    });
    expect(savedWords(same, ".tree-search")).toEqual(["kept"]);
  });

  test("the same owner/name on another host is another repository", async () => {
    await keep(await mountFiles(), "kept");
    const located = peerLocation("owner/repo", "main");
    const repository = defined(located.repository, "repository");
    const elsewhere = await mountFiles(OTHER, {
      sid: OTHER,
      ...located,
      repository: { ...repository, host: "gitlab.example" },
      cwd: "/repo/main",
    });
    expect(savedWords(elsewhere, ".tree-search")).toEqual([]);
  });

  test("a session with no repository keeps its words by its cwd", async () => {
    const loose = await mountFiles(LOOSE, { sid: LOOSE, ...peerLocation("", ""), cwd: "/notes" });
    await keep(loose, "jot");
    expect(storedFiles()).toEqual({ "cwd:/notes": ["jot"] });
    const sameCwd = await mountFiles(LOOSE2, {
      sid: LOOSE2,
      ...peerLocation("", ""),
      cwd: "/notes",
    });
    expect(savedWords(sameCwd, ".tree-search")).toEqual(["jot"]);
    const otherCwd = await mountFiles(OTHER, {
      sid: OTHER,
      ...peerLocation("", ""),
      cwd: "/scratch",
    });
    expect(savedWords(otherCwd, ".tree-search")).toEqual([]);
  });

  test("a session known only by its agents row keeps its words by that row's cwd", async () => {
    const offline = await mountFiles(GONE, null, [{ ...agent(GONE), cwd: "/offline" }]);
    await keep(offline, "late");
    expect(storedFiles()).toEqual({ "cwd:/offline": ["late"] });
  });

  test("a session with neither a repository nor a cwd has no save and no kept words", async () => {
    FILES.seed(JSON.stringify(["kept"]));
    const root = await mountFiles(GONE, null);
    await type(root, ".tree-search", "word");
    expect(saveButton(root, ".tree-search")).toBeNull();
    await keyDown(root, ".tree-search", { key: "Enter", metaKey: true });
    expect(root.querySelector(".tree-search .saved-filters")).toBeNull();
    expect(storedFiles()).toEqual({ [PROJECT]: ["kept"] });
    // The box still searches, and its × still empties it.
    await click(button(root, ".tree-search", "入力を消す"));
    expect(input(root, ".tree-search").value).toBe("");
  });

  test("taking a project's last word off drops its entry and leaves the others", async () => {
    await keep(await mountFiles(), "kept");
    const other = await mountFiles(OTHER, {
      sid: OTHER,
      ...peerLocation("owner/elsewhere", "main"),
      cwd: "/elsewhere/main",
    });
    await keep(other, "there");
    await click(button(other, ".tree-search", "there を保存から消す"));
    expect(storedFiles()).toEqual({ [PROJECT]: ["kept"] });
  });
});

describe("a kept word's pill", () => {
  test("shows a long word's first five characters and carries the whole word", async () => {
    const word = "frontend|backend";
    SESSIONS.seed(JSON.stringify(["ccmsg", word]));
    const root = await mountSessions();
    expect(savedLabels(root, ".session-filter")).toEqual(["ccmsg", "front…"]);
    expect(savedWords(root, ".session-filter")).toEqual(["ccmsg", word]);
    const pill = button(root, ".session-filter", `${word} で絞り込む`);
    expect(pill.getAttribute("title")).toBe(word);
    button(root, ".session-filter", `${word} を保存から消す`);
    // Pressing it puts the whole word in the box, and the pill reads as the
    // current one by the whole word.
    await click(pill);
    expect(input(root, ".session-filter").value).toBe(word);
    expect(pill.getAttribute("aria-current")).toBe("true");
  });
});
