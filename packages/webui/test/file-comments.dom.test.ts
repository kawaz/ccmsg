// A comment on a quote in a file the Files tab shows (DR-0062 §2, §3, §7,
// §12, §13, P20, P26), mounted.
// 保証内容:
//   - Files のソース表示・md プレビューは引用できる要素 (`.quotable`) で、その中の文字を選ぶと
//     閉じた FAB が 💬 (「選んだ箇所にコメントする」) になり、押すと入力パネルが comment のタブで
//     開いて、頭にパス・行番号・引用が出る。
//     3 分割ボタンは「後で」が選ばれている (引用へのコメント)。
//     保存時の comment_add は cwd 相対パス・source・引用・前後コンテキスト・行/列・行テキストの file アンカー
//   - 💬 は今の選択で決まり、選択が変われば付いて変わり、選択が無くなれば + に戻る
//   - 行番号のみの選択、表示の外・表示をはみ出す選択では 💬 にならない (対象は本文テキストのみ)
//   - md プレビュー選択時は preview アンカーとなり、行範囲は対応する md ブロックの開始〜終了行 (列なし)
//   - comment のタブが書いている最中の引用と同じ選択は、もう一度は差し出さない。パネルを閉じれば
//     (✕・保存)、残っている選択をまた差し出す。開いたまま別の範囲を選べば、タブがそれを差し出す
//   - 対象ファイルのコメントは現在内容からテキスト再探索した位置の末尾に 💬 マーカーを表示する (行ずれにも対応)。
//     💬 は本文を変更しない層に置き、💬 フィルタへのリンクになる (記憶した TL 位置があればフィルタ付きで復元)
//   - 再探索に失敗したコメントは 💬 フィルタで「元の場所が無くなった」を表示する (見つかったものは出さない)
//   - comment のタブが引用に書いている間は、フォーカス移動で選択が消えても、付け済みの引用とは
//     別の CSS Highlight (`ccmsg-comment-writing`) でその範囲を塗り (💬 は付けない)、パネルを
//     閉じると解除する
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h, type ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import type { CommentRecord, FileAnchor, QueueSendItem, UserComment } from "@ccmsg/protocol";
import { FileViewer } from "../src/client/components/FileViewer.tsx";
import { SessionInputComposer } from "../src/client/components/SessionInputComposer.tsx";
import { useSessionCommentsState } from "../src/client/components/session-comments.ts";
import { resetSessionInputPageState } from "../src/client/components/session-input-store.ts";
import { resetTabDrafts } from "../src/client/components/tab-drafts.ts";
import { SessionCommentsContext } from "../src/client/components/timeline/comment-context.ts";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import { timelineHref } from "../src/client/locator.ts";
import { rememberTimelinePosition } from "../src/client/navigation.ts";
import { saveFilesView } from "../src/client/files-view-store.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import type { SessionTreeState } from "../src/client/store.ts";
import { useStoreState, type Store } from "../src/client/useStore.ts";
import { MemStorage, stubGlobal } from "./helpers.ts";
import { stubHighlights } from "./fake-highlights.ts";
import { withDom } from "./dom.ts";
import { holdSelectionSettle, type SelectionSettle } from "./selection-settle.ts";
import {
  exchange,
  FakeTranscriptWs,
  Mounted,
  page,
  SID,
  timelineStore,
} from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
const restores: Array<() => void> = [];
let settle: SelectionSettle;

beforeEach(() => {
  resetSessionInputPageState();
  resetTabDrafts();
  settle = holdSelectionSettle();
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.splice(0)) restore();
  document.getSelection()?.removeAllRanges();
  settle.restore();
});

const ROOT = "/r";
const FILE = "docs/Q.md";
const SOURCE = [
  "# 問い",
  "",
  "## 裁定待ち",
  "",
  "起動の順を決める。",
  "片付けの時機も決める。",
  "",
  "## 確認待ち",
  "",
].join("\n");

function comment(cid: string, anchor: FileAnchor): UserComment {
  return {
    kind: "comment",
    author: "user",
    cid,
    session_id: SID,
    anchor,
    body: "ここは?",
    written: { at: "2030-01-01T00:00:00.000Z" },
    updated_at: "2030-01-01T00:00:00.000Z",
    btw: false,
    status: "draft",
  };
}

/** The session's screen as far as comments go: the one host, its Files'
 * viewer of `FILE` (the tree as it stood once the file loaded), its input,
 * and its Timeline. */
function Screen({
  tree,
  filesLater = false,
  children,
}: {
  tree: SessionTreeState;
  /** The Files tab comes up only once the locator is on it (as it does when
   * the 💬 filter's 「コメントした場所へ」 is followed from the Timeline). */
  filesLater?: boolean;
  children?: ComponentChildren;
}) {
  const host = useSessionCommentsState(ROOT, ROOT, true);
  const { store } = useApp();
  const timelineTree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  const onFiles = useStoreState(store, (s) => s.view === "session");
  return h(
    SessionCommentsContext.Provider,
    { value: host },
    !filesLater || onFiles
      ? h(FileViewer, { sid: SID, tree, peer: undefined, workspaceFolders: [] })
      : null,
    h(SessionInputComposer, { sid: SID }),
    timelineTree === undefined
      ? null
      : h(Timeline, {
          key: SID,
          sid: SID,
          timeline: timelineTree.timeline,
          search: timelineTree.timelineSearch,
          sessionStatus: undefined,
          agent: null,
          active: true,
          visible: true,
        }),
    children,
  );
}

interface Opened {
  root: HTMLElement;
  store: Store;
  adds: Array<Parameters<FakeTranscriptWs["handle"]["commentAdd"]>[1]>;
}

/** The file loaded in the Files tab, the Timeline under the 💬 filter, and
 * `records` the session's comments. */
async function open(
  records: readonly CommentRecord[] = [],
  options: { before?: () => void; filesLater?: boolean } = {},
): Promise<Opened> {
  restores.push(stubGlobal("localStorage", new MemStorage()));
  // The file is seen in its source unless `before` says otherwise: markdown
  // opens in the preview when the session has no choice remembered.
  (options.before ?? (() => saveFilesView(SID, { path: FILE, viewMode: "code" })))();
  // happy-dom has no Navigation API: no entry (nothing to restore) and no
  // change of it.
  restores.push(
    stubGlobal("navigation", {
      currentEntry: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  );
  const store = timelineStore();
  store.dispatch({
    type: "locator/changed",
    locator: { view: "session", sid: SID, path: FILE },
    sidebar: EMPTY_SIDEBAR_URL,
  });
  store.dispatch({ type: "fs/file-loading", sid: SID, path: FILE, generation: 1 });
  store.dispatch({
    type: "fs/file-loaded",
    sid: SID,
    path: FILE,
    generation: 1,
    response: {
      ok: true,
      sid: SID,
      path: FILE,
      size: SOURCE.length,
      truncated: false,
      binary: false,
      content: SOURCE,
      mtime: "2030-01-01T00:00:00.000Z",
    },
  });
  const tree = store.getState().sessionTrees.get(SID);
  if (tree === undefined) throw new Error("expected the session's tree");
  store.dispatch({
    type: "locator/changed",
    locator: { view: "timeline", sid: SID, filter: "comment" },
    sidebar: EMPTY_SIDEBAR_URL,
  });
  store.dispatch({
    type: "comments/loaded",
    readMarks: [],
    sid: SID,
    comments: [...records],
    threads: [],
    drafts: [],
  });
  const ws = new FakeTranscriptWs(store);
  const adds: Opened["adds"] = [];
  const handle = {
    ...ws.handle,
    commentAdd: (_sid: string, input: Opened["adds"][number]) => {
      adds.push(input);
      return Promise.resolve({
        ok: true as const,
        comment: comment("c9999", {
          kind: "file",
          path: FILE,
          view: "source",
          text: "x",
          before: "",
          after: "",
          line: 1,
          line_text: "x",
        }),
      });
    },
    // 送るは保存の後に溜めた分ごと送る (§11): 送れたと答え、パネルが閉じる。
    queueSend: (_sid: string, items: readonly QueueSendItem[]) =>
      Promise.resolve({
        ok: true as const,
        results: items.map((item) =>
          item.kind === "comment"
            ? { kind: "comment" as const, id: item.cid, outcome: "sent" as const }
            : { kind: "draft" as const, id: item.id, outcome: "sent" as const },
        ),
      }),
  };
  const root = await mounted.mount(
    store,
    handle,
    h(Screen, { tree, filesLater: options.filesLater ?? false }),
  );
  const read = ws.reads.at(-1);
  if (read === undefined) throw new Error("expected the initial read");
  await read.answer(page(exchange(1)));
  return { root, store, adds };
}

/** Chooses `words` in the text below `scope`, as a person's drag does; the
 * page hears of it and the selection stays long enough to be read. */
async function choose(scope: Element, words: string): Promise<void> {
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const at = node.nodeValue?.indexOf(words) ?? -1;
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + words.length);
    await selected(() => {
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    return;
  }
  throw new Error(`no ${words} below the scope`);
}

/** The selection changed by `change`: the page hears of it, and it stays as
 * it is long enough to be read. */
async function selected(change: () => void): Promise<void> {
  await act(() => {
    change();
    document.dispatchEvent(new Event("selectionchange"));
    settle.settle();
  });
}

function element(found: Element | null, what: string): HTMLElement {
  if (!(found instanceof HTMLElement)) throw new Error(`expected ${what}`);
  return found;
}

function fab(): HTMLButtonElement {
  const found = document.querySelector(".session-input-fab");
  if (!(found instanceof HTMLButtonElement)) throw new Error("expected the closed FAB");
  return found;
}

/** Whether the closed FAB offers a comment on what is chosen (its 💬). */
function offered(): boolean {
  return fab().getAttribute("aria-label") === "選んだ箇所にコメントする";
}

function panel(): HTMLElement | null {
  const found = document.querySelector(".session-input-panel");
  return found instanceof HTMLElement ? found : null;
}

/** The comment tab of the open panel. */
function commentTab(): HTMLElement {
  const found = [...(panel()?.querySelectorAll('[role="tab"]') ?? [])].find((tab) =>
    (tab.textContent ?? "").endsWith("comment"),
  );
  return element(found ?? null, "the comment tab");
}

/** Presses the FAB while it offers a comment: the panel opens on its comment
 * tab, whose head says what the comment is on. */
async function openComment(): Promise<HTMLElement> {
  expect(offered()).toBe(true);
  const button = fab();
  await act(() => button.click());
  expect(commentTab().getAttribute("aria-selected")).toBe("true");
  return element(document.querySelector(".session-input-comment-on"), "the comment tab's head");
}

/** ✕ of the open panel. */
async function close(): Promise<void> {
  const button = panel()?.querySelector(".composer-panel-close");
  if (!(button instanceof HTMLButtonElement)) throw new Error("no ✕");
  await act(() => button.click());
}

/** Writes `body` in the comment tab and presses the chosen side (後で, as
 * the comment is on a quote: kept unsent). */
async function save(body: string): Promise<void> {
  const input = element(panel(), "the panel").querySelector("textarea");
  if (!(input instanceof HTMLTextAreaElement)) throw new Error("expected the text");
  await act(() => {
    input.value = body;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = panel()?.querySelector('.send-split > [aria-current="true"]');
  if (!(send instanceof HTMLButtonElement)) throw new Error("expected the chosen side");
  await act(async () => {
    send.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe("a comment on a quote in a file's source", () => {
  test("choose → the FAB's 💬 → the comment tab with the file, its line and the text → a file anchor", async () => {
    const { root, adds } = await open();
    const body = element(root.querySelector(".viewer-body"), "the source");
    expect(offered()).toBe(false);
    await choose(body, "順を決める");
    const head = await openComment();
    expect(head.querySelector(".tl-comment-kind")?.textContent).toBe(`${FILE}:5`);
    expect(head.querySelector(".tl-comment-chosen")?.textContent).toBe("順を決める");
    // A comment on a quote starts with 後で chosen.
    expect(panel()?.querySelector('.send-split > [aria-current="true"]')?.textContent).toBe("後で");
    await save("ここは?");
    expect(adds).toHaveLength(1);
    expect(adds[0]?.anchor).toEqual({
      kind: "file",
      path: FILE,
      view: "source",
      text: "順を決める",
      before: "# 問い ## 裁定待ち 起動の",
      after: "。 片付けの時機も決める。 ## 確認待ち",
      line: 5,
      col: 4,
      line_text: "起動の順を決める。",
    });
    expect(adds[0]?.body).toBe("ここは?");
    // Kept (unsent, 後で): the panel closes.
    expect(panel()).toBeNull();
  });

  test("the line numbers alone chosen offer no comment", async () => {
    const { root } = await open();
    const lineNo = element(root.querySelector(".viewer-line .viewer-lineno"), "a line number");
    await choose(lineNo, "1");
    expect(document.getSelection()?.toString()).toBe("1");
    expect(offered()).toBe(false);
  });

  // 何を保証するか (DR-0062 §3): 💬 は今の選択で決まる。選び方は問わず (ドラッグ、Shift + 矢印、
  // 長押し)、選択が変われば付いて変わり、選択が無くなれば + に戻る。
  test("the offer follows the choice: there while text is chosen, on what is chosen then, gone with it", async () => {
    const { root } = await open();
    const body = element(root.querySelector(".viewer-body"), "the source");
    await choose(body, "順を決める");
    expect(offered()).toBe(true);
    await choose(body, "起動の順を決める");
    expect(offered()).toBe(true);
    await selected(() => document.getSelection()?.removeAllRanges());
    expect(offered()).toBe(false);
    await choose(body, "起動の順を決める");
    const head = await openComment();
    expect(head.querySelector(".tl-comment-chosen")?.textContent).toBe("起動の順を決める");
  });

  test("a comment is found again by its text after lines moved, with a 💬 in a layer of its own", async () => {
    // Kept when 「起動の順を決める。」 was line 3.
    const moved = comment("c1111", {
      kind: "file",
      path: FILE,
      view: "source",
      text: "順を決める",
      before: "## 裁定待ち 起動の",
      after: "。 片付けの",
      line: 3,
      col: 4,
      line_text: "起動の順を決める。",
    });
    const { root } = await open([moved]);
    const body = element(root.querySelector(".viewer-body"), "the source");
    const marks = body.querySelectorAll(".tl-comment-quote-marks .tl-comment-quote-mark");
    expect(marks).toHaveLength(1);
    const mark = element(marks[0] ?? null, "the 💬");
    expect(mark.getAttribute("href")).toContain("filter=comment");
    // The source's lines draw what they drew.
    expect([...body.querySelectorAll(".viewer-text")].map((t) => t.textContent)).toEqual(
      SOURCE.split("\n").slice(0, -1),
    );
    // Found: the 💬 filter says nothing of its place.
    expect(root.textContent).not.toContain("元の場所が無くなった");
  });

  test("the 💬 goes to the 💬 filter at the position the Timeline last stood at", async () => {
    rememberTimelinePosition(SID, "u-42");
    restores.push(() => rememberTimelinePosition(SID, "head"));
    const found = comment("c1112", {
      kind: "file",
      path: FILE,
      view: "source",
      text: "順を決める",
      before: "## 裁定待ち 起動の",
      after: "。 片付けの",
      line: 5,
      col: 4,
      line_text: "起動の順を決める。",
    });
    const { root } = await open([found]);
    const mark = element(root.querySelector(".viewer-body .tl-comment-quote-mark"), "the 💬");
    expect(mark.getAttribute("href")).toBe(timelineHref(SID, "u-42", "comment"));
  });

  test("a comment whose text is gone from the file is said gone in the 💬 filter", async () => {
    const gone = comment("c2222", {
      kind: "file",
      path: FILE,
      view: "source",
      text: "(なし)",
      before: "## 裁定待ち",
      after: "## 確認待ち",
      line: 5,
      col: 1,
      line_text: "(なし)",
    });
    const { root } = await open([gone]);
    expect(root.querySelector(".viewer-body .tl-comment-quote-mark")).toBeNull();
    const lost = [...root.querySelectorAll(".tl-comment-lost")].map((el) => el.textContent);
    expect(lost).toEqual(["元の場所が無くなった"]);
    // The way back to the file stays.
    const place = [...root.querySelectorAll("a.tl-comment-place")].map((el) =>
      el.getAttribute("href"),
    );
    expect(place).toHaveLength(1);
    expect(place[0]).toContain(`path=${encodeURIComponent(FILE)}`);
  });

  // 何を保証するか (DR-0062 §13「元の場所へ」): 「コメントした場所へ」はファイルを付けた表示
  // (ここではソース) で開く。Files が前にプレビューで開かれていて、その記憶から開き直す時も。
  test("「コメントした場所へ」 opens the file in the view it was made in, over the view Files last had", async () => {
    const here = comment("c3333", {
      kind: "file",
      path: FILE,
      view: "source",
      text: "順を決める",
      before: "起動の",
      after: "。",
      line: 5,
      col: 4,
      line_text: "起動の順を決める。",
    });
    const { root, store } = await open([here], {
      before: () => saveFilesView(SID, { path: FILE, viewMode: "preview" }),
      filesLater: true,
    });
    const place = element(root.querySelector("a.tl-comment-place"), "コメントした場所へ");
    await act(() => {
      place.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "session", sid: SID, path: FILE },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(root.querySelector(".viewer-preview")).toBeNull();
    const body = element(root.querySelector(".viewer-body"), "the source");
    expect(body.querySelector(".tl-comment-quote-mark")).not.toBeNull();
  });
});

describe("a comment on a quote in a file's markdown preview", () => {
  test("a choice is on the lines of the markdown block it is in, with no column", async () => {
    const { root, adds } = await open();
    const previewTab = [...root.querySelectorAll(".viewer-mode-btn")].find(
      (tab) => tab.textContent === "プレビュー",
    );
    await act(() => (previewTab instanceof HTMLElement ? previewTab.click() : undefined));
    const preview = element(root.querySelector(".viewer-preview"), "the preview");
    await choose(preview, "片付け");
    const head = await openComment();
    // The paragraph of lines 5-6.
    expect(head.querySelector(".tl-comment-kind")?.textContent).toBe(`${FILE}:5-6`);
    await save("ここは?");
    expect(adds[0]?.anchor).toMatchObject({
      kind: "file",
      path: FILE,
      view: "preview",
      text: "片付け",
      line: 5,
      end_line: 6,
      line_text: "起動の順を決める。",
    });
    expect(adds[0]?.anchor).not.toHaveProperty("col");
  });

  // 何を保証するか (DR-0062 §3): 選択がプレビュー (引用できる要素) の中にあれば差し出す。
  // プレビューとその外 (表示の切り替えのタブ) にまたがる選択、プレビューの外だけの選択は
  // 差し出さない。
  test("a choice in the preview is offered; none outside it, nor one that goes out of it", async () => {
    const { root } = await open();
    const previewTab = [...root.querySelectorAll(".viewer-mode-btn")].find(
      (tab) => tab.textContent === "プレビュー",
    );
    if (!(previewTab instanceof HTMLElement)) throw new Error("no プレビュー");
    await act(() => previewTab.click());
    const preview = element(root.querySelector(".viewer-preview"), "the preview");
    await choose(preview, "片付け");
    expect(offered()).toBe(true);

    await choose(previewTab, "プレビュー");
    expect(offered()).toBe(false);

    const tabText = previewTab.firstChild;
    const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
    let inside: Node | null = null;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node.nodeValue?.includes("片付け") === true) inside = node;
    }
    if (tabText === null || inside === null) throw new Error("no text to choose");
    const range = document.createRange();
    range.setStart(tabText, 0);
    range.setEnd(inside, (inside.nodeValue ?? "").indexOf("片付け") + 3);
    await selected(() => {
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    expect(document.getSelection()?.isCollapsed).toBe(false);
    expect(offered()).toBe(false);
  });
});

describe("the quote the comment tab writes on (DR-0062 §3)", () => {
  /** Lets the highlight's registration (once per turn of the event loop) run. */
  async function painted(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
    });
  }

  // 何を保証するか (DR-0062 §3): comment のタブが引用に書いている間は、同じ選択が残っていても
  // (読み直されても) もう一度は差し出さない。パネルを閉じたら (✕・保存)、選び直さなくても残って
  // いる選択をまた差し出す。ソースとプレビューの両方で。
  for (const view of ["source", "preview"] as const) {
    test(`in the ${view}: the choice written on is not offered again, and is once the panel closes`, async () => {
      const { root } = await open();
      if (view === "preview") {
        const previewTab = [...root.querySelectorAll(".viewer-mode-btn")].find(
          (tab) => tab.textContent === "プレビュー",
        );
        await act(() => (previewTab instanceof HTMLElement ? previewTab.click() : undefined));
      }
      const scope = element(
        root.querySelector(view === "source" ? ".viewer-body" : ".viewer-preview"),
        `the ${view}`,
      );
      await choose(scope, "片付け");
      await openComment();
      expect(document.getSelection()?.toString()).toBe("片付け");
      expect(commentTab().getAttribute("title")).toBe("コメントを書いている");
      await selected(() => undefined);
      expect(commentTab().getAttribute("title")).toBe("コメントを書いている");
      await close();
      expect(panel()).toBeNull();
      expect(offered()).toBe(true);

      await openComment();
      await save("ここは?");
      expect(panel()).toBeNull();
      expect(offered()).toBe(true);
    });
  }

  // 何を保証するか (DR-0062 §3): パネルが開いている間に別の範囲を選び直せば、comment のタブが
  // その選択を差し出し (💬)、押すとそちらの引用に切り替わる。
  test("in the source: another choice made while the panel is open is offered on the tab, and taken by a press", async () => {
    const { root } = await open();
    const body = element(root.querySelector(".viewer-body"), "the source");
    await choose(body, "順を決める");
    await openComment();
    await choose(body, "片付け");
    expect(panel()).not.toBeNull();
    expect(commentTab().getAttribute("title")).toBe("選んだ箇所にコメントする");
    await act(() => commentTab().click());
    const head = element(document.querySelector(".session-input-comment-on"), "the head");
    expect(head.querySelector(".tl-comment-chosen")?.textContent).toBe("片付け");
    expect(head.querySelector(".tl-comment-kind")?.textContent).toBe(`${FILE}:6`);
  });

  test("in the source: painted while it is written on after the choice is gone, until the panel closes", async () => {
    const { root } = await open();
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const body = element(root.querySelector(".viewer-body"), "the source");
    await choose(body, "順を決める");
    await openComment();
    // The input takes the focus, and the choice goes.
    await selected(() => document.getSelection()?.removeAllRanges());
    await painted();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual(["順を決める"]);
    // Its own highlight: not among the kept comments' quotes.
    expect(highlights.painted("ccmsg-comment")).toEqual([]);
    // It is no comment yet: no 💬 after it.
    expect(body.querySelector(".tl-comment-quote-mark")).toBeNull();
    await close();
    await painted();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual([]);
  });

  test("in the markdown preview: painted while it is written on, until the panel closes", async () => {
    const { root } = await open();
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const previewTab = [...root.querySelectorAll(".viewer-mode-btn")].find(
      (tab) => tab.textContent === "プレビュー",
    );
    await act(() => (previewTab instanceof HTMLElement ? previewTab.click() : undefined));
    const preview = element(root.querySelector(".viewer-preview"), "the preview");
    await choose(preview, "片付け");
    await openComment();
    await painted();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual(["片付け"]);
    expect(highlights.painted("ccmsg-comment")).toEqual([]);
    await close();
    await painted();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual([]);
  });
});
