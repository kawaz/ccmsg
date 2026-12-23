// A comment on a quote inside a Timeline bubble (DR-0062 §2, §3, §12, P31),
// mounted with the session's input.
// 保証内容:
//   - コメント可能なバブルの表示テキスト (応答・ユーザ発言の md、送信済みコメント本文。`.quotable`
//     の要素) の中を選択すると、選択が落ち着いてから (SELECTION_SETTLE_MS)、閉じた FAB の字が 💬 に
//     なり、押すと入力パネルが comment のタブで開いてその引用へのコメントを書く。パネルが開いて
//     いる時は comment のタブに 💬 が付いて押せるようになり、押すとその引用に切り替わる。
//     選択の両端に出すボタンは無い。保存時は応答・ユーザ発言の中なら selection アンカー、
//     コメントの中なら comment アンカーの comment_add を送る
//   - comment のタブの 3 分割ボタンは、引用へのコメントを書き始めた時は「後で」が選ばれている
//     (そのまま実行すると保存だけして送らない)。吹き出し全体へのコメントは「送る」が選ばれている
//   - 吹き出しの「返信」は、引用できる選択がその吹き出しの中にあれば (押す前に選択が解かれていれば
//     最後に読んだ選択)、FAB の 💬 と同じ引用へのコメントを書く。選択が無い・別の吹き出しの中に
//     ある時は、その吹き出し全体へのコメントを書く
//   - 差し出すのは選択が 1 つの `.quotable` の中に収まっている時だけ: 外へはみ出す選択、
//     `.quotable` の外 (吹き出しの頭) の選択には差し出さない
//   - 選択は読むだけで書き換えない。comment のタブを押した時は、その時の選択を取る
//     (落ち着くのを待たない)。書いている最中の引用と同じ選択は、再び差し出さない
//   - 選択の監視は document の selectionchange だけで、document / window に pointerdown /
//     pointerup / pointercancel / scroll のリスナーを残さない
//   - 送信済みコメント本文は markdown 描画 (DR-0010 §6) であり、選択文字列・前後コンテキストは
//     描画後テキストから取得し (記法記号を含めない)、範囲コメントも描画後テキスト上で再探索してハイライトする
//   - source 表示・agent の TL では差し出さない (agent の TL には `.quotable` も「返信」も無い)
//   - 範囲コメント付きバブルは再探索した範囲の末尾に 💬 マーカーを表示する (本文テキストを変更しない層に置き、
//     クリックでそのコメント 1 件を選択して 💬 フィルタへ遷移)
//   - 再探索に失敗したコメントは 💬 フィルタで「元の場所が見つからない」を表示する
//   - 範囲コメントの範囲は CSS Highlight (`ccmsg-comment`) に登録される
//   - comment のタブが引用へのコメントを書いている間は、入力欄へフォーカスが移ってブラウザ選択が
//     消えても、付け済みの引用とは別の CSS Highlight (`ccmsg-comment-writing`) でその範囲を塗る
//     (💬 は付けず、✕ 閉じや別対象切替で解除。付け済みの引用の `ccmsg-comment` には入れない)
import { afterEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import {
  commentsPromptText,
  type CommentRecord,
  type QueueSendItem,
  type UserComment,
} from "@ccmsg/protocol";
import type { AgentRef } from "../src/client/locator.ts";
import { resetTabDrafts } from "../src/client/components/tab-drafts.ts";
import { quotableChoiceIn } from "../src/client/components/timeline/comment-quotes.tsx";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import type { Store } from "../src/client/useStore.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { instanceOf, MemStorage, stubGlobal, stubProperty } from "./helpers.ts";
import { stubHighlights } from "./fake-highlights.ts";
import { withDom } from "./dom.ts";
import {
  chooseRange,
  chooseText,
  chosenInputTab,
  commentText,
  holdTimers,
  inputClose,
  inputFab,
  inputPanel,
  inputPanelOf,
  inputTab,
  TimelineWithInput,
  type HeldTimers,
} from "./timeline-comment-input.ts";
import { FakeTranscriptWs, Mounted, page, SID, timelineStore, uuidOf } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
const restores: Array<() => void> = [];

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.splice(0).reverse()) restore();
  resetTabDrafts();
  document.getSelection()?.removeAllRanges();
});

const ANSWER = "起動手順を終えました。次は状態ファイルを書き直すことです。";
const ANSWER_UUID = uuidOf("a", 1);

function comment(patch: Partial<UserComment> & Pick<UserComment, "cid">): UserComment {
  return {
    kind: "comment",
    author: "user",
    session_id: SID,
    anchor: { kind: "message", uuid: ANSWER_UUID, msg_start_with: ANSWER },
    body: "ここは?",
    written: { at: "2030-01-01T00:00:00.000Z", after_uuid: ANSWER_UUID },
    updated_at: "2030-01-01T00:00:00.000Z",
    btw: false,
    status: "draft",
    ...patch,
  };
}

const rows = (answer = ANSWER): string[] => [
  jsonl(userContentRow("question 1", { uuid: uuidOf("u", 1) })),
  jsonl(assistantContentRow([textBlock(answer)], { uuid: ANSWER_UUID })),
];

interface Opened {
  root: HTMLElement;
  store: Store;
  adds: Array<Parameters<FakeTranscriptWs["handle"]["commentAdd"]>[1]>;
  /** The items of each queue_send asked. */
  sends: QueueSendItem[][];
  /** The page's timers, held from here on: what waits for the selection to
   * settle runs when the test runs them. */
  timers: HeldTimers;
}

async function open(
  lines: readonly string[],
  records: readonly CommentRecord[] = [],
  options: { filter?: "comment"; agent?: AgentRef; position?: string } = {},
): Promise<Opened> {
  restores.push(stubGlobal("localStorage", new MemStorage()));
  const store = timelineStore({
    ...(options.agent === undefined ? {} : { agent: options.agent }),
    ...(options.position === undefined ? {} : { position: options.position }),
  });
  if (options.filter !== undefined) {
    store.dispatch({
      type: "locator/changed",
      locator: { view: "timeline", sid: SID, filter: options.filter },
      sidebar: EMPTY_SIDEBAR_URL,
    });
  }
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
  const sends: Opened["sends"] = [];
  const handle = {
    ...ws.handle,
    commentAdd: (sid: string, input: Opened["adds"][number]) => {
      adds.push(input);
      return Promise.resolve({
        ok: true as const,
        comment: comment({ cid: "c9999", session_id: sid, body: input.body }),
      });
    },
    // 送るは保存の後に溜めた分ごと送る (§11): 送れたと答え、パネルが閉じる。
    queueSend: (_sid: string, items: readonly QueueSendItem[]) => {
      sends.push([...items]);
      return Promise.resolve({
        ok: true as const,
        results: items.map((item) =>
          item.kind === "comment"
            ? { kind: "comment" as const, id: item.cid, outcome: "sent" as const }
            : { kind: "draft" as const, id: item.id, outcome: "sent" as const },
        ),
      });
    },
  };
  const root = await mounted.mount(
    store,
    handle,
    h(TimelineWithInput, { agent: options.agent ?? null }),
  );
  const read = ws.reads.at(-1);
  if (read === undefined) throw new Error("expected the initial read");
  await read.answer(page([...lines]));
  const timers = holdTimers();
  restores.push(timers.restore);
  return { root, store, adds, sends, timers };
}

/** Chooses `words` in the text below `scope`, and lets the selection settle:
 * what watches it has read it. */
async function choose(timers: HeldTimers, scope: Element, words: string): Promise<void> {
  await chooseText(scope, words);
  await timers.run();
}

/** Whether the closed FAB offers a comment on the quote chosen (its 💬). */
function fabOffers(root: HTMLElement): boolean {
  const fab = inputFab(root);
  const offers = fab.getAttribute("data-offers") === "comment";
  expect(fab.getAttribute("aria-label")).toBe(
    offers ? "選んだ箇所にコメントする" : "このセッションに入力を送る",
  );
  expect(fab.querySelector(".session-input-fab-mark")?.getAttribute("data-shown")).toBe(
    offers ? "1" : "0",
  );
  return offers;
}

/** Whether the open panel's comment tab offers a comment on the quote chosen
 * (its 💬). */
function tabOffers(root: HTMLElement): boolean {
  const tab = instanceOf(inputTab(root, "comment"), HTMLElement, "the comment tab");
  const offers = tab.querySelector(".session-input-tab-mark")?.hasAttribute("data-on") === true;
  if (offers) expect(tab.title).toBe("選んだ箇所にコメントする");
  return offers;
}

/** The text chosen the comment tab's head shows, undefined when it writes
 * on no quote. */
function quoteWritten(root: HTMLElement): string | undefined {
  return inputPanel(root).querySelector(".tl-comment-chosen")?.textContent ?? undefined;
}

function bubbleOf(root: HTMLElement, uuid: string): HTMLElement {
  return instanceOf(
    root.querySelector(`[data-timeline-uuid="${uuid}"] .tl-bubble`),
    HTMLElement,
    `the bubble of ${uuid}`,
  );
}

/** The element of the bubble of `uuid` a quote is chosen in. */
function quotableOf(root: HTMLElement, uuid: string): HTMLElement {
  return instanceOf(
    bubbleOf(root, uuid).querySelector(".quotable"),
    HTMLElement,
    `the text of ${uuid} a quote is chosen in`,
  );
}

/** The text of the side chosen on the panel's split button. */
function chosenSide(root: HTMLElement): string | null | undefined {
  return inputPanel(root).querySelector('.send-split > [aria-current="true"]')?.textContent;
}

/** Writes `text` as the comment in the open panel and presses the chosen
 * side (後で on a quote: kept unsent; 送る on a whole bubble: kept, then
 * sent). */
async function save(root: HTMLElement, text: string): Promise<void> {
  const input = commentText(root);
  await act(() => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const run = instanceOf(
    inputPanel(root).querySelector('.send-split > [aria-current="true"]'),
    HTMLButtonElement,
    "the chosen side",
  );
  await act(async () => {
    run.click();
    await Promise.resolve();
  });
}

const QUOTE = {
  kind: "selection" as const,
  uuid: ANSWER_UUID,
  msg_start_with: ANSWER,
  text: "状態ファイル",
  before: "起動手順を終えました。次は",
  after: "を書き直すことです。",
  start: 13,
  end: 19,
};

describe("choosing text in a bubble (DR-0062 §3)", () => {
  test("in a response's markdown: the FAB turns 💬, opens the comment tab on the quote, and a comment on it is kept", async () => {
    const { root, adds, timers } = await open(rows());
    expect(fabOffers(root)).toBe(false);
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    expect(fabOffers(root)).toBe(true);
    // The FAB itself: no other button comes out by the choice.
    expect(document.querySelectorAll('[aria-label="選んだ箇所にコメントする"]')).toHaveLength(1);
    await act(() => inputFab(root).click());
    expect(chosenInputTab(root)).toBe("comment");
    expect(quoteWritten(root)).toBe("状態ファイル");
    expect(document.activeElement).toBe(commentText(root));
    await save(root, "どこの?");
    expect(adds).toEqual([
      { anchor: QUOTE, body: "どこの?", attachments: [], btw: false, sendNow: false },
    ]);
    expect(inputPanelOf(root)).toBeNull();
  });

  // 何を保証するか (DR-0062 §3): 選択は変化のたびに読まず、落ち着いてから読む。選択が
  // 無くなれば FAB は + に戻る。
  test("the selection is read once it settles, and the FAB goes back to + when it chooses nothing", async () => {
    const { root, timers } = await open(rows());
    const text = quotableOf(root, ANSWER_UUID);
    await chooseText(text, "状態");
    await chooseText(text, "状態ファイル");
    expect(fabOffers(root)).toBe(false);
    await timers.run();
    expect(fabOffers(root)).toBe(true);
    await chooseRange(null);
    expect(fabOffers(root)).toBe(true);
    await timers.run();
    expect(fabOffers(root)).toBe(false);
    // + opens on main.
    await act(() => inputFab(root).click());
    expect(chosenInputTab(root)).toBe("main");
  });

  // 何を保証するか (DR-0062 §3): パネルが開いている時は、引用できる選択があると comment の
  // タブに 💬 が付いて押せるようになり、押すとその引用へのコメントに切り替わる。
  test("with the panel open, a quote chosen puts 💬 on the comment tab, and pressing it takes the quote", async () => {
    const { root, adds, timers } = await open(rows());
    await act(() => inputFab(root).click());
    expect(inputTab(root, "comment")?.getAttribute("aria-disabled")).toBe("true");
    expect(tabOffers(root)).toBe(false);
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    expect(tabOffers(root)).toBe(true);
    expect(chosenInputTab(root)).toBe("main");
    await act(() => instanceOf(inputTab(root, "comment"), HTMLButtonElement, "the tab").click());
    expect(chosenInputTab(root)).toBe("comment");
    expect(quoteWritten(root)).toBe("状態ファイル");
    await save(root, "どこの?");
    expect(adds.map((add) => add.anchor)).toEqual([QUOTE]);
  });

  // 何を保証するか (DR-0062 §3): 書いている最中の引用と同じ選択は、選択が残っていても再び
  // 差し出さない (押すと同じ引用のコメントをもう 1 つ始めてしまう)。別の範囲を選べば差し出し、
  // comment のタブを押すとその引用に切り替わる (前の引用の欄の文は持ち越さない)。
  test("the choice being written on is not offered again; another one is, and the tab pressed takes it", async () => {
    const { root, timers } = await open(rows());
    const text = quotableOf(root, ANSWER_UUID);
    await choose(timers, text, "状態ファイル");
    await act(() => inputFab(root).click());
    expect(quoteWritten(root)).toBe("状態ファイル");
    // The same choice read again (the page hears of a change of the selection).
    await act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    await timers.run();
    expect(tabOffers(root)).toBe(false);
    expect(inputTab(root, "comment")?.title).toBe("コメントを書いている");
    const input = commentText(root);
    await act(() => {
      input.value = "一つ目の引用へ";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await choose(timers, text, "起動手順");
    expect(tabOffers(root)).toBe(true);
    expect(quoteWritten(root)).toBe("状態ファイル");
    await act(() => instanceOf(inputTab(root, "comment"), HTMLButtonElement, "the tab").click());
    expect(quoteWritten(root)).toBe("起動手順");
    expect(commentText(root).value).toBe("");
    expect(tabOffers(root)).toBe(false);
  });

  // 何を保証するか (DR-0062 §3): comment のタブを押した時は、その時の選択を取る。選択が
  // 落ち着いて 💬 が付くのを待たない (選んだ直後に押しても、選んだ引用へのコメントになる)。
  // FAB は 💬 になっていない間は main で開く。
  test("the comment tab pressed takes the selection as it is then, settled or not; the FAB not yet 💬 opens on main", async () => {
    // The response's item is selected, so the tab can be pressed without a quote.
    const { root, timers } = await open(rows(), [], { position: ANSWER_UUID });
    const text = quotableOf(root, ANSWER_UUID);
    await chooseText(text, "状態ファイル");
    expect(fabOffers(root)).toBe(false);
    await act(() => inputFab(root).click());
    expect(chosenInputTab(root)).toBe("main");
    expect(tabOffers(root)).toBe(false);
    await act(() => instanceOf(inputTab(root, "comment"), HTMLButtonElement, "the tab").click());
    expect(quoteWritten(root)).toBe("状態ファイル");
    await timers.run();
    expect(tabOffers(root)).toBe(false);
  });

  // 何を保証するか (DR-0062 §3): 選択 (Selection) は読むだけで、書き換えない。差し出す時も、
  // FAB やタブを押して引用を取る時も、選択を作り直したり解除したりしない。
  test("the selection is only read: offering it and taking it change nothing of it", async () => {
    const { root, timers } = await open(rows());
    await chooseText(quotableOf(root, ANSWER_UUID), "状態ファイル");
    const selection = instanceOf(document.getSelection(), Selection, "the selection");
    const changes: string[] = [];
    for (const name of [
      "addRange",
      "removeRange",
      "removeAllRanges",
      "empty",
      "collapse",
      "collapseToStart",
      "collapseToEnd",
      "extend",
      "setBaseAndExtent",
      "selectAllChildren",
      "deleteFromDocument",
    ]) {
      restores.push(
        stubProperty(selection, name, {
          value: () => {
            changes.push(name);
          },
          configurable: true,
          writable: true,
        }),
      );
    }
    // The one selection of the page: what reads it reads this one.
    expect(document.getSelection()).toBe(selection);
    await timers.run();
    expect(fabOffers(root)).toBe(true);
    await act(() => inputFab(root).click());
    expect(quoteWritten(root)).toBe("状態ファイル");
    await act(() => inputTab(root, "main")?.click());
    await act(() => instanceOf(inputTab(root, "comment"), HTMLButtonElement, "the tab").click());
    expect(quoteWritten(root)).toBe("状態ファイル");
    expect(changes).toEqual([]);
  });

  // 何を保証するか (DR-0062 §3): 差し出すのは選択が 1 つの `.quotable` の中に収まっている時だけ。
  // 吹き出しから別の吹き出しへはみ出す選択、吹き出しの頭と本文にまたがる選択、`.quotable` の外
  // だけの選択には差し出さない。
  test("nothing is offered for a selection that goes out of the element a quote is chosen in, or is outside one", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "一つ目のコメントの本文" }]);
    const { root, timers } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", body: "一つ目のコメントの本文", status: "delivered" })],
    );
    const textNodeWith = (scope: Element, words: string): { node: Text; at: number } => {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const at = node.nodeValue?.indexOf(words) ?? -1;
        if (at >= 0 && node instanceof Text) return { node, at };
      }
      throw new Error(`no ${words} below the scope`);
    };
    const between = (
      from: { node: Text; at: number },
      to: { node: Text; at: number },
      words: string,
    ): Range => {
      const range = document.createRange();
      range.setStart(from.node, from.at);
      range.setEnd(to.node, to.at + words.length);
      return range;
    };
    const screen = instanceOf(root.querySelector(".session-view"), HTMLElement, "the screen");
    const offered = async (range: Range): Promise<boolean> => {
      await chooseRange(range);
      await timers.run();
      expect(document.getSelection()?.isCollapsed).toBe(false);
      expect(quotableChoiceIn(document, screen) !== null).toBe(fabOffers(root));
      return fabOffers(root);
    };
    const question = textNodeWith(quotableOf(root, uuidOf("u", 1)), "question");
    const answer = textNodeWith(quotableOf(root, ANSWER_UUID), "状態ファイル");
    // From the person's prompt into the response.
    expect(await offered(between(question, answer, "状態ファイル"))).toBe(false);
    // Inside either alone it is.
    expect(await offered(between(answer, answer, "状態ファイル"))).toBe(true);
    expect(await offered(between(question, question, "question"))).toBe(true);
    // From a comment's head into its text, and in its head alone.
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
    const head = textNodeWith(
      instanceOf(bubble.querySelector(".tl-comment-on"), HTMLElement, "the comment's head"),
      "コメント",
    );
    const body = textNodeWith(
      instanceOf(bubble.querySelector(".quotable"), HTMLElement, "the comment's text"),
      "本文",
    );
    expect(await offered(between(head, body, "本文"))).toBe(false);
    expect(await offered(between(head, head, "コメント"))).toBe(false);
    expect(await offered(between(body, body, "本文"))).toBe(true);
  });

  // 何を保証するか (DR-0062 §2): ユーザの発言の吹き出しの中の引用にも、応答と同じく
  // コメントできる (その行の uuid と冒頭の文字の selection アンカー)。
  test("in a person's prompt: a comment on a quote in that row", async () => {
    const { root, adds, timers } = await open(rows());
    const text = quotableOf(root, uuidOf("u", 1));
    expect(text.getAttribute("data-quote-kind")).toBe("message");
    expect(text.getAttribute("data-quote-uuid")).toBe(uuidOf("u", 1));
    await choose(timers, text, "question");
    expect(fabOffers(root)).toBe(true);
    await act(() => inputFab(root).click());
    await save(root, "これは?");
    expect(adds.map((add) => add.anchor)).toEqual([
      {
        kind: "selection",
        uuid: uuidOf("u", 1),
        msg_start_with: "question 1",
        text: "question",
        before: "",
        after: " 1",
        start: 0,
        end: 8,
      },
    ]);
  });

  test("in a comment sent: a comment on that cid, with the text chosen", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "一つ目のコメントの本文" }]);
    const { root, adds, timers } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", body: "一つ目のコメントの本文", status: "delivered" })],
    );
    const body = instanceOf(
      root.querySelector(".tl-bubble-comment .tl-comment-body"),
      HTMLElement,
      "the comment's text",
    );
    await choose(timers, body, "コメント");
    await act(() => inputFab(root).click());
    await save(root, "続き");
    expect(adds.map((add) => add.anchor)).toEqual([
      {
        kind: "comment",
        cid: "c0001",
        text: "コメント",
        before: "一つ目の",
        after: "の本文",
        start: 4,
        end: 8,
      },
    ]);
  });

  test("in a comment sent drawn as markdown: the text chosen and around it as drawn", async () => {
    const body = "## 手順\n\n- **状態**ファイルを読む\n- 書き直す";
    const prompt = commentsPromptText([{ comment: "c0001", body }]);
    const { root, adds, timers } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", body, status: "delivered" })],
    );
    const text = instanceOf(
      root.querySelector(".tl-bubble-comment .tl-comment-body li"),
      HTMLElement,
      "the comment's first item",
    );
    await choose(timers, text, "ファイル");
    await act(() => inputFab(root).click());
    await save(root, "続き");
    expect(adds.map((add) => add.anchor)).toEqual([
      {
        kind: "comment",
        cid: "c0001",
        text: "ファイル",
        before: "手順 状態",
        after: "を読む 書き直す",
        start: 5,
        end: 9,
      },
    ]);
  });

  test("nothing is offered for a comment's source view", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "**状態**ファイルを読む" }]);
    const { root, timers } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", body: "**状態**ファイルを読む", status: "delivered" })],
    );
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
    const sourceTab = [...bubble.querySelectorAll("[role=tab]")].find(
      (tab) => tab.textContent === "source",
    );
    await act(() => (sourceTab instanceof HTMLElement ? sourceTab.click() : undefined));
    await choose(
      timers,
      instanceOf(bubble.querySelector(".tl-bubble-source"), HTMLElement, "source"),
      "ファイル",
    );
    expect(fabOffers(root)).toBe(false);
  });

  test("nothing is offered for a response's source view", async () => {
    const { root, timers } = await open(rows());
    const bubble = bubbleOf(root, ANSWER_UUID);
    const item = instanceOf(bubble.closest(".tl-item"), HTMLElement, "the response's item");
    const sourceTab = [...item.querySelectorAll("[role=tab]")].find(
      (tab) => tab.textContent === "source",
    );
    expect(sourceTab).toBeDefined();
    await act(() => (sourceTab instanceof HTMLElement ? sourceTab.click() : undefined));
    expect(bubble.querySelector(".quotable")).toBeNull();
    await choose(
      timers,
      instanceOf(bubble.querySelector(".tl-bubble-source"), HTMLElement, "source"),
      "状態ファイル",
    );
    expect(fabOffers(root)).toBe(false);
  });

  // 何を保証するか (DR-0062 §2): agent の TL はコメントの対象外。吹き出しに「返信」も
  // `.quotable` も付かず、選んでも何も差し出さない。
  test("an agent's Timeline has neither 返信 nor an element a quote is chosen in, and offers nothing", async () => {
    const agent: AgentRef = { agentId: "a0123456789abcdef" };
    const sidechain = { isSidechain: true, agentId: "a0123456789abcdef" };
    const { root, timers } = await open(
      [
        jsonl(userContentRow("調べて", { ...sidechain, uuid: uuidOf("u", 1), parentUuid: null })),
        jsonl(assistantContentRow([textBlock(ANSWER)], { ...sidechain, uuid: ANSWER_UUID })),
      ],
      [],
      { agent },
    );
    expect(root.querySelector(".tl-comment-reply")).toBeNull();
    expect(root.querySelector(".quotable")).toBeNull();
    const text = [...root.querySelectorAll(".tl-bubble-assistant")].at(-1);
    expect(text).toBeDefined();
    if (text === undefined) return;
    await choose(timers, text, "状態ファイル");
    expect(fabOffers(root)).toBe(false);
  });
});

// 何を保証するか (DR-0062 §3): 選択の監視は document の selectionchange だけ。コメントのために
// document / window に pointerdown / pointerup / pointercancel / scroll のリスナーを置かない
// (開いているパネルが外側の押下を見るための pointerdown は、パネルを閉じると外れる)。
describe("what the page listens to for a comment (DR-0062 §3)", () => {
  /** The listeners `target` holds from here on, by their type: how many were
   * added less how many were taken off. */
  function listenersOf(target: EventTarget): Map<string, number> {
    const held = new Map<string, number>();
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    const count = (type: string, by: number) => held.set(type, (held.get(type) ?? 0) + by);
    restores.push(
      stubProperty(target, "addEventListener", {
        value: (...args: Parameters<EventTarget["addEventListener"]>) => {
          count(args[0], 1);
          add(...args);
        },
        configurable: true,
        writable: true,
      }),
      stubProperty(target, "removeEventListener", {
        value: (...args: Parameters<EventTarget["removeEventListener"]>) => {
          count(args[0], -1);
          remove(...args);
        },
        configurable: true,
        writable: true,
      }),
    );
    return held;
  }
  const POINTER_AND_SCROLL = ["pointerdown", "pointerup", "pointercancel", "scroll"];
  const heldOf = (held: Map<string, number>, types: readonly string[]): number[] =>
    types.map((type) => held.get(type) ?? 0);

  test("selectionchange on the document alone: no pointer or scroll listener is left on the document or the window", async () => {
    const onDocument = listenersOf(document);
    const onWindow = listenersOf(window);
    const { root, timers } = await open(rows());
    // A quote chosen and offered, the panel still closed.
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    expect(fabOffers(root)).toBe(true);
    expect(onDocument.get("selectionchange")).toBe(1);
    expect(heldOf(onDocument, POINTER_AND_SCROLL)).toEqual([0, 0, 0, 0]);
    expect(heldOf(onWindow, POINTER_AND_SCROLL)).toEqual([0, 0, 0, 0]);
    // Written on (the FAB's 💬, then a bubble's 返信), and the panel closed:
    // what the open panel listened to is taken off with it.
    await act(() => inputFab(root).click());
    await timers.run();
    // The open panel's own, for a press outside it.
    expect(onDocument.get("pointerdown")).toBe(1);
    const reply = instanceOf(
      bubbleOf(root, ANSWER_UUID).querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "返信",
    );
    await act(() => reply.click());
    expect(chosenInputTab(root)).toBe("comment");
    await act(() => inputClose(root).click());
    await timers.run();
    expect(inputPanelOf(root)).toBeNull();
    expect(onDocument.get("selectionchange")).toBe(1);
    expect(heldOf(onDocument, POINTER_AND_SCROLL)).toEqual([0, 0, 0, 0]);
    expect(heldOf(onWindow, POINTER_AND_SCROLL)).toEqual([0, 0, 0, 0]);
  });
});

describe("a quote's comment on its bubble (DR-0062 §12, P31)", () => {
  const quoted = (patch: Partial<Extract<UserComment["anchor"], { kind: "selection" }>> = {}) =>
    comment({
      cid: "c0002",
      anchor: {
        kind: "selection",
        uuid: ANSWER_UUID,
        msg_start_with: ANSWER,
        text: "状態ファイル",
        before: "起動手順を終えました。次は",
        after: "を書き直すことです。",
        start: 13,
        end: 19,
        ...patch,
      },
    });

  test("a 💬 after the quote, in a layer that adds no text; pressing it selects that comment", async () => {
    const { root } = await open(rows(), [quoted()]);
    const bubble = bubbleOf(root, ANSWER_UUID);
    const mark = instanceOf(
      bubble.querySelector(".tl-comment-quote-marks .tl-comment-quote-mark"),
      HTMLAnchorElement,
      "the quote's 💬",
    );
    expect(mark.textContent).toBe("");
    expect(mark.getAttribute("aria-label")).toContain("c0002");
    expect(bubble.querySelector(".quotable")?.textContent?.trim()).toBe(ANSWER);
    expect(mark.getAttribute("href")).toContain("filter=comment");
  });

  test("pressing a quote's 💬 selects that one comment in the 💬 filter", async () => {
    const other = comment({
      cid: "c0003",
      body: "もう一つ",
      anchor: {
        kind: "selection",
        uuid: ANSWER_UUID,
        msg_start_with: ANSWER,
        text: "書き直す",
        before: "",
        after: "",
      },
    });
    const { root, store } = await open(rows(), [quoted(), other]);
    const mark = [...bubbleOf(root, ANSWER_UUID).querySelectorAll(".tl-comment-quote-mark")].find(
      (el) => el.getAttribute("aria-label")?.includes("c0002") === true,
    );
    expect(mark).toBeDefined();
    await act(() => {
      mark?.dispatchEvent(new MouseEvent("click", { bubbles: false, cancelable: true }));
    });
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID, filter: "comment" },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    const selected = [
      ...root.querySelectorAll(".tl-bubble-comment[data-unsent][data-comment-selected]"),
    ].map((bubble) => bubble.querySelector(".tl-comment-body")?.textContent);
    expect(selected).toEqual(["ここは?\n"]);
  });

  test("a quote no longer drawn is said lost in the 💬 filter", async () => {
    // What the bubble draws no longer holds it (a translation, a drawing
    // changed): here a quote the response never drew.
    const { root } = await open(
      rows(),
      [quoted({ text: "どこにも無い文字", before: "", after: "" })],
      {
        filter: "comment",
      },
    );
    const bubble = bubbleOf(root, ANSWER_UUID);
    expect(bubble.querySelector(".tl-comment-quote-mark")).toBeNull();
    // Drawn again as the region reports.
    await act(async () => {
      await Promise.resolve();
    });
    const unsent = instanceOf(
      root.querySelector(".tl-bubble-comment[data-unsent]"),
      HTMLElement,
      "the unsent comment",
    );
    expect(unsent.querySelector(".tl-comment-lost")?.textContent).toBe("元の場所が見つからない");
    expect(unsent.querySelector(".tl-comment-selection")?.textContent).toBe("どこにも無い文字");
  });
});

/** Lets the highlight's registration (once per turn of the event loop) run. */
async function painted(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe("the quotes painted (DR-0062 §12, §3, P31)", () => {
  test("a quote's comment is painted under ccmsg-comment", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    await open(rows(), [
      comment({
        cid: "c0002",
        anchor: {
          kind: "selection",
          uuid: ANSWER_UUID,
          msg_start_with: ANSWER,
          text: "状態ファイル",
          before: "起動手順を終えました。次は",
          after: "を書き直すことです。",
          start: 13,
          end: 19,
        },
      }),
    ]);
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["状態ファイル"]);
  });

  test("a quote in a comment drawn as markdown is found again and painted, with its 💬", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const body = "## 手順\n\n- **状態**ファイルを読む\n- 書き直す";
    const prompt = commentsPromptText([{ comment: "c0001", body }]);
    const { root } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [
        comment({ cid: "c0001", body, status: "delivered" }),
        comment({
          cid: "c0002",
          anchor: {
            kind: "comment",
            cid: "c0001",
            text: "ファイル",
            before: "手順 状態",
            after: "を読む 書き直す",
            start: 5,
            end: 9,
          },
        }),
      ],
    );
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["ファイル"]);
    const bubble = instanceOf(
      root.querySelector(`.tl-bubble-comment:not([data-unsent])`),
      HTMLElement,
      "the comment sent",
    );
    expect(bubble.closest(".tl-item")?.querySelector(".tl-comment-quote-mark")).not.toBeNull();
  });

  test("the quote the comment tab writes on is painted under ccmsg-comment-writing after the choice is gone, until ✕", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const { root, timers } = await open(rows());
    const bubble = bubbleOf(root, ANSWER_UUID);
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    await act(() => inputFab(root).click());
    // The input takes the focus, and the choice goes.
    await chooseRange(null);
    await timers.run();
    await painted();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual(["状態ファイル"]);
    // Its own highlight: not among the kept comments' quotes.
    expect(highlights.painted("ccmsg-comment")).toEqual([]);
    // It is no comment yet: no 💬 after it. A quote is written on, not the
    // whole bubble: the bubble's 返信 row is not marked.
    expect(bubble.querySelector(".tl-comment-quote-mark")).toBeNull();
    expect(bubble.querySelector("[data-comment-writing]")).toBeNull();
    await act(() => inputClose(root).click());
    await painted();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual([]);
  });

  test("a kept comment's quote and the quote written on in the same bubble are painted apart", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const { root, timers } = await open(rows(), [
      comment({
        cid: "c0002",
        anchor: {
          kind: "selection",
          uuid: ANSWER_UUID,
          msg_start_with: ANSWER,
          text: "状態ファイル",
          before: "起動手順を終えました。次は",
          after: "を書き直すことです。",
          start: 13,
          end: 19,
        },
      }),
    ]);
    await choose(timers, quotableOf(root, ANSWER_UUID), "起動手順");
    await act(() => inputFab(root).click());
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["状態ファイル"]);
    expect(highlights.painted("ccmsg-comment-writing")).toEqual(["起動手順"]);
    // The panel closed: the one written on goes, the kept one stays.
    await act(() => inputClose(root).click());
    await painted();
    expect(highlights.painted("ccmsg-comment")).toEqual(["状態ファイル"]);
    expect(highlights.painted("ccmsg-comment-writing")).toEqual([]);
  });

  test("the tab taking another target takes it off; writing on the whole bubble paints nothing", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const { root, timers } = await open(rows());
    const bubble = bubbleOf(root, ANSWER_UUID);
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    await act(() => inputFab(root).click());
    await painted();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual(["状態ファイル"]);
    const reply = instanceOf(
      bubble.querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "the bubble's 返信",
    );
    await act(() => reply.click());
    await painted();
    expect(quoteWritten(root)).toBeUndefined();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual([]);
    expect(bubble.querySelector("[data-comment-writing]")).not.toBeNull();
  });
});

function replyOf(root: HTMLElement, uuid: string): HTMLButtonElement {
  return instanceOf(
    bubbleOf(root, uuid).querySelector(".tl-comment-reply"),
    HTMLButtonElement,
    `the 返信 of ${uuid}`,
  );
}

describe("the side chosen when the comment tab starts a comment (DR-0062 §3)", () => {
  // 何を保証するか (DR-0062 §3): 引用へのコメントを書き始めた時は「後で」が選ばれていて、
  // そのまま実行すると保存だけして送らない (queue_send を呼ばない)。パネルは閉じる。
  test("on a quote in a response: 後で is chosen, and running it keeps the comment unsent", async () => {
    const { root, adds, sends, timers } = await open(rows());
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    await act(() => inputFab(root).click());
    expect(chosenSide(root)).toBe("後で");
    await save(root, "どこの?");
    expect(adds).toEqual([
      { anchor: QUOTE, body: "どこの?", attachments: [], btw: false, sendNow: false },
    ]);
    expect(sends).toEqual([]);
    expect(inputPanelOf(root)).toBeNull();
  });

  // 何を保証するか (DR-0062 §3): 「返信」から取った引用でも、コメントの中の引用でも同じく
  // 「後で」が選ばれている。
  test("on a quote taken by 返信, and on a quote in a comment sent: 後で is chosen", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "一つ目のコメントの本文" }]);
    const { root, timers } = await open(
      [...rows(), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", body: "一つ目のコメントの本文", status: "delivered" })],
    );
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    await act(() => replyOf(root, ANSWER_UUID).click());
    expect(quoteWritten(root)).toBe("状態ファイル");
    expect(chosenSide(root)).toBe("後で");
    const body = instanceOf(
      root.querySelector(".tl-bubble-comment .tl-comment-body"),
      HTMLElement,
      "the comment's text",
    );
    await choose(timers, body, "コメント");
    await act(() => instanceOf(inputTab(root, "comment"), HTMLButtonElement, "the tab").click());
    expect(quoteWritten(root)).toBe("コメント");
    expect(chosenSide(root)).toBe("後で");
  });

  // 何を保証するか (DR-0062 §3): 吹き出し全体へのコメントは「送る」が選ばれていて、
  // そのまま実行すると保存してから送る。
  test("on a whole bubble: 送る is chosen, and running it keeps the comment and sends it", async () => {
    const { root, adds, sends, timers } = await open(rows());
    await timers.run();
    await act(() => replyOf(root, ANSWER_UUID).click());
    expect(quoteWritten(root)).toBeUndefined();
    expect(chosenSide(root)).toBe("送る");
    await save(root, "全体へ");
    expect(adds).toHaveLength(1);
    expect(sends).toEqual([
      [{ kind: "comment", cid: "c9999", seen_updated_at: "2030-01-01T00:00:00.000Z" }],
    ]);
  });

  // 何を保証するか (DR-0062 §3): 引用へのコメントでも「送る」を選び直せば、保存してから送る。
  test("on a quote with 送る chosen over 後で: the comment is kept and sent", async () => {
    const { root, adds, sends, timers } = await open(rows());
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    await act(() => inputFab(root).click());
    await act(() =>
      instanceOf(
        inputPanel(root).querySelector(".send-split-now"),
        HTMLButtonElement,
        "送る",
      ).click(),
    );
    expect(chosenSide(root)).toBe("送る");
    await save(root, "どこの?");
    expect(adds.map((add) => add.anchor)).toEqual([QUOTE]);
    expect(sends).toHaveLength(1);
  });
});

describe("a bubble's 返信 with a quote chosen (DR-0062 §3)", () => {
  // 何を保証するか (DR-0062 §3): 選択がその吹き出しの中にある時に「返信」を押すと、
  // FAB の 💬 から開いた時と同じ引用へのコメントを書く (同じ selection アンカー、同じ
  // 書いている途中のハイライト、吹き出しの縁は付けない)。選択は読むだけで書き換えない。
  test("a quote chosen in its own bubble: 返信 writes on that quote, as the FAB's 💬 does", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const { root, adds, timers } = await open(rows());
    const bubble = bubbleOf(root, ANSWER_UUID);
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    const selection = document.getSelection();
    const before = selection?.getRangeAt(0).cloneRange();
    await act(() => replyOf(root, ANSWER_UUID).click());
    expect(chosenInputTab(root)).toBe("comment");
    expect(quoteWritten(root)).toBe("状態ファイル");
    expect(document.activeElement).toBe(commentText(root));
    expect(bubble.querySelector("[data-comment-writing]")).toBeNull();
    expect(replyOf(root, ANSWER_UUID).getAttribute("aria-expanded")).toBe("false");
    // The selection is as it was: only read.
    const after = selection?.getRangeAt(0);
    expect(after?.startContainer).toBe(before?.startContainer);
    expect(after?.startOffset).toBe(before?.startOffset);
    expect(after?.endOffset).toBe(before?.endOffset);
    // The input takes the focus, and the choice goes.
    await chooseRange(null);
    await timers.run();
    await painted();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual(["状態ファイル"]);
    await save(root, "どこの?");
    expect(adds.map((add) => add.anchor)).toEqual([QUOTE]);
  });

  // 何を保証するか (DR-0062 §3): 押した時に選択が先に解かれていても (タップで選択が消える
  // 端末)、最後に読んだ選択がその吹き出しの中なら、その引用へのコメントを書く。
  test("the choice last read in its own bubble is taken when the selection has gone before the press", async () => {
    const { root, adds, timers } = await open(rows());
    await choose(timers, quotableOf(root, ANSWER_UUID), "状態ファイル");
    await chooseRange(null);
    await act(() => replyOf(root, ANSWER_UUID).click());
    expect(quoteWritten(root)).toBe("状態ファイル");
    await save(root, "どこの?");
    expect(adds.map((add) => add.anchor)).toEqual([QUOTE]);
  });

  // 何を保証するか (DR-0062 §3): 選択が無い時の「返信」は、その吹き出し全体へのコメントを書く。
  test("with nothing chosen, 返信 writes on the whole bubble", async () => {
    const highlights = stubHighlights();
    restores.push(highlights.restore);
    const { root, adds, timers } = await open(rows());
    await timers.run();
    await act(() => replyOf(root, ANSWER_UUID).click());
    await painted();
    expect(chosenInputTab(root)).toBe("comment");
    expect(quoteWritten(root)).toBeUndefined();
    expect(bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-writing]")).not.toBeNull();
    expect(highlights.painted("ccmsg-comment-writing")).toEqual([]);
    await save(root, "全体へ");
    expect(adds.map((add) => add.anchor)).toEqual([
      { kind: "message", uuid: ANSWER_UUID, msg_start_with: ANSWER },
    ]);
  });

  // 何を保証するか (DR-0062 §3): 選択が別の吹き出しの中にある時の「返信」は、押した吹き出し
  // 全体へのコメントを書く (別の吹き出しの引用は取らない)。選択が落ち着く前でも後でも同じ。
  test("with a quote chosen in another bubble, 返信 writes on its own whole bubble", async () => {
    const { root, adds, timers } = await open(rows());
    await chooseText(quotableOf(root, uuidOf("u", 1)), "question");
    await act(() => replyOf(root, ANSWER_UUID).click());
    expect(quoteWritten(root)).toBeUndefined();
    expect(bubbleOf(root, ANSWER_UUID).querySelector("[data-comment-writing]")).not.toBeNull();
    await act(() => inputClose(root).click());
    await timers.run();
    // Settled, and the selection gone before the press: the choice last read
    // is in the other bubble.
    await chooseRange(null);
    await act(() => replyOf(root, ANSWER_UUID).click());
    expect(quoteWritten(root)).toBeUndefined();
    await save(root, "全体へ");
    expect(adds.map((add) => add.anchor)).toEqual([
      { kind: "message", uuid: ANSWER_UUID, msg_start_with: ANSWER },
    ]);
  });
});
