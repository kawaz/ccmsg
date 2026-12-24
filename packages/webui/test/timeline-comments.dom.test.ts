// A session's comments in its Timeline (DR-0062 §3, §12, §13), mounted.
// 保証内容:
//   - 送信したコメントのブロックのみで構成されたユーザ発言の行は、ブロックごとのコメント
//     バブルになり、通常の発言バブルにならない
//   - 応答バブル・ユーザ発言バブル・SendMessage の項目は「返信」を持ち、クリックすると
//     セッションの入力パネルが comment のタブで開く (TL の項目列には何も足さない。どの項目への
//     コメントかをタブの頭に表示し、本文にフォーカスする。Esc と ✕ はパネルを閉じる)。
//     送信するとその行の uuid と冒頭テキスト (msg_start_with) のアンカーによる comment_add になる。
//     say と tool の呼び出しは「返信」を持たない。入力パネルの無い画面では「返信」「編集」は押せない
//   - comment のタブの下段は main のタブと同じ btw・後で・送る の 3 分割ボタン: 選択されるのは 1 つで、
//     既定は送る (保存して溜めたものと一緒に送信する)。btw は即時に質問し、後では送信せずに保存する。
//     非選択の区画をクリックすると選択が移るのみで何も実行せず、選択中の区画をクリックするとそれを
//     実行する。送るが選択中なら、本文の欄で ⌘+Shift を押している間だけ後でになる。区画のラベルは変わらない。選択は記憶せず (localStorage に書き込まない)、開き直すと送るに戻る
//   - メッセージ全体へのコメントを書いている間、その吹き出しの「返信」の行に印 (data-comment-writing)
//     が付き、編集中の未送信コメントの吹き出しにも付く
//   - Timeline で選ばれている項目がコメントできるものなら、開いたパネルの comment のタブを押せる
//   - コメント付きの項目は 💬 と件数を持つ
//   - 送信済みだが transcript にまだ反映されていないコメントは、送信時点の行の後に記録から
//     描画される
//   - 💬 フィルタは、未送信コメントと FAB 下書きを送信済みのものと同じ列に同じバブル
//     (コメントバブル / ユーザ発言バブル) で表示し、未送信マーク (data-unsent と
//     「未送信」を含む名前) を付ける。プレビューのエリア・セクション・状態ラベルは表示しない
//   - ヘッダ (TL ツールバー内) のチェックボックスは sent / comment / btw / resolved の順で、
//     既定は先頭 3 つが ON であり、ON / OFF は行の列の data-comment-show の語に反映される。
//     フィルタに再入場するたびに既定に戻る
//   - 「全部送信 (N)」は溜めた未送信コメントと FAB 下書きの全件を、書いた時刻順に
//     queue_send で送信する。チェックボックスで非表示のもの・解決済みスレッドのものも送信する。
//     未送信が無ければ無効
//   - comment のタブの「送る」は comment_add で保存してから、溜めたものの末尾にそのコメントを置いた
//     queue_send で送信する。「後で」は保存のみ、btw は send_now で 1 件のみ質問する
//   - 書きかけは対象ごとにページ内メモリで保持し (localStorage に書かない)、書きかけが残っていて
//     今そこに書いていない吹き出しの「返信」は、閉じた FAB の下書きと同じ表示になる
//   - 未送信コメントの 送る・編集・削除 は、閲覧時のリビジョンでそのコメント 1 件に適用される
//   - 解決済みスレッドのバブルは解決済みマークを持ち、resolved で行の列にマークが付く
//   - 記録された comment_reply の呼び出しの行はエージェント返信バブルになり、
//     先頭に返信先の cid と引用と元コメントへのリンクを、本文を markdown で持つ。「返信」で
//     送信するのはその返信の cid への comment_add。💬 フィルタ中も表示され、読み込み範囲外の返信は
//     記録の本文の冒頭 (body_start) で表示される。🔍 検索は返信の本文にヒットする
//   - 返信後の 1 行で nothing_to_reply を返すのみの応答はバブルにならず、「N items」の
//     fold 内の 1 項目 (「assistant: nothing_to_reply」) になる。この語を含む複数行の
//     本文は通常バブルのまま。返信バブルはどちらでも表示される
//   - 💬 フィルタでユーザコメントをクリックすると、クリックした項目は画面上の位置を保つ (上に返信が開いても
//     動かず、中央寄せもしない。位置を保つ動きは即時)
//   - コメントの行は、コメント記録が行より後に到達しても同一要素のまま (着地して保持している
//     位置が外れない)
//   - ユーザコメントの本文は、送信済みも未送信も、ユーザ発言バブルと同じ
//     markdown 描画 (単一改行も改行のまま) で、本文入力欄のプレビューと同じ DOM。
//     フッタの md | source で、source は入力された文字そのもの (リンク化せず、範囲選択
//     コメントの対象にしない)。選択した表示はバブルごと。
//     「編集」で comment のタブを開いている間も、バブルのフッタの md | source はそのまま残る (タブの欄は自身の md | source を持つ)
import { afterEach, describe, expect, test } from "bun:test";
import { resetTabDrafts } from "../src/client/components/tab-drafts.ts";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import {
  CCMSG_TOOLS,
  commentBlockText,
  commentsPromptText,
  type CommentRecord,
  type QueueSendItem,
  type PromptDraftRecord,
  type ThreadState,
  type UserComment,
} from "@ccmsg/protocol";
import { ComposePreview } from "../src/client/components/ComposePreview.tsx";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import type { Store } from "../src/client/useStore.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { instanceOf, MemStorage, stubGlobal, stubProperty } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { holdWait } from "./held-wait.ts";
import {
  chosenInputTab,
  commentFailure,
  commentText,
  inputClose,
  inputPanel,
  inputPanelOf,
  inputTab,
  TimelineWithInput,
} from "./timeline-comment-input.ts";
import {
  exchange,
  FakeTranscriptWs,
  Mounted,
  page,
  SID,
  timelineStore,
  uuidOf,
} from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
const restores: Array<() => void> = [];

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.splice(0)) restore();
  resetTabDrafts();
});

function comment(patch: Partial<UserComment> & Pick<UserComment, "cid">): UserComment {
  return {
    kind: "comment",
    author: "user",
    session_id: SID,
    anchor: { kind: "message", uuid: uuidOf("a", 1), msg_start_with: "answer 1" },
    body: "ここは?",
    written: { at: "2030-01-01T00:00:00.000Z", after_uuid: uuidOf("a", 1) },
    updated_at: "2030-01-01T00:00:00.000Z",
    btw: false,
    status: "draft",
    ...patch,
  };
}

/** A comment's text as its bubble draws it (the markdown), less the line
 * break its last paragraph ends with (DR-0010 §11): what tells the comments
 * apart here. */
function commentTextOf(scope: Element): string | undefined {
  return scope.querySelector(".tl-comment-body")?.textContent?.replace(/\n$/, "");
}

interface Opened {
  root: HTMLElement;
  store: Store;
  adds: Array<Parameters<FakeTranscriptWs["handle"]["commentAdd"]>[1]>;
  sends: QueueSendItem[][];
  updates: Array<{ cid: string; seen: string; body: string; btw: boolean | undefined }>;
  deletes: Array<{ cid: string; seen: string }>;
}

type AddReply = Awaited<ReturnType<FakeTranscriptWs["handle"]["commentAdd"]>>;
type SendReply = Awaited<ReturnType<FakeTranscriptWs["handle"]["queueSend"]>>;

async function open(
  lines: readonly string[],
  records: readonly CommentRecord[] = [],
  filter: "comment" | "prompt" | "search" | null = null,
  options: {
    addReply?: (added: UserComment) => AddReply;
    /** What queue_send answers (each item sent when absent). */
    sendReply?: (items: readonly QueueSendItem[]) => SendReply;
    threads?: ThreadState[];
    drafts?: PromptDraftRecord[];
    /** The Timeline's position (the item selected), none when absent. */
    position?: string;
    /** The screen has no input (a session that has ended) when false. */
    hasInput?: boolean;
  } = {},
): Promise<Opened> {
  restores.push(stubGlobal("localStorage", new MemStorage()));
  const store = timelineStore(options.position === undefined ? {} : { position: options.position });
  if (filter !== null) {
    store.dispatch({
      type: "locator/changed",
      locator: { view: "timeline", sid: SID, filter },
      sidebar: EMPTY_SIDEBAR_URL,
    });
  }
  store.dispatch({
    type: "comments/loaded",
    readMarks: [],
    sid: SID,
    comments: [...records],
    threads: options.threads ?? [],
    drafts: options.drafts ?? [],
  });
  const ws = new FakeTranscriptWs(store);
  const adds: Opened["adds"] = [];
  const sends: QueueSendItem[][] = [];
  const updates: Opened["updates"] = [];
  const deletes: Opened["deletes"] = [];
  const handle = {
    ...ws.handle,
    commentAdd: (sid: string, input: Opened["adds"][number]) => {
      adds.push(input);
      const added = comment({ cid: "c9999", session_id: sid, body: input.body });
      return Promise.resolve(options.addReply?.(added) ?? { ok: true as const, comment: added });
    },
    queueSend: (_sid: string, items: readonly QueueSendItem[]) => {
      sends.push([...items]);
      // A sendReply that throws is a send whose answer never came (the
      // connection lost).
      try {
        return Promise.resolve(
          options.sendReply?.(items) ?? {
            ok: true as const,
            results: items.map((item) =>
              item.kind === "comment"
                ? { kind: "comment" as const, id: item.cid, outcome: "sent" as const }
                : { kind: "draft" as const, id: item.id, outcome: "sent" as const },
            ),
          },
        );
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    },
    commentUpdate: (
      _sid: string,
      cid: string,
      seen: string,
      body: string,
      _attachments: unknown,
      btw?: boolean,
    ) => {
      updates.push({ cid, seen, body, btw });
      return Promise.resolve({
        ok: true as const,
        comment: comment({ cid, body, updated_at: `${seen}+1`, btw: btw ?? false }),
      });
    },
    commentDelete: (_sid: string, cid: string, seen: string) => {
      deletes.push({ cid, seen });
      return Promise.resolve({ ok: true as const });
    },
  };
  const root = await mounted.mount(
    store,
    handle,
    h(TimelineWithInput, { hasInput: options.hasInput ?? true }),
  );
  await ws.lastRead().answer(page([...lines]));
  return { root, store, adds, sends, updates, deletes };
}

describe("comments sent, in the Timeline", () => {
  test("a prompt of comment blocks is drawn as one comment bubble per block", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "一つ目" },
      { comment: "c0002", on: { kind: "comment", value: "c0001" }, body: "二つ目" },
    ]);
    const { root } = await open([
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
    ]);
    const bubbles = [...root.querySelectorAll(".tl-bubble-comment")];
    // Each body is its markdown: a paragraph, ending in its line break (DR-0010 §11).
    expect(bubbles.map((b) => b.querySelector(".tl-comment-body")?.textContent)).toEqual([
      "一つ目\n",
      "二つ目\n",
    ]);
    // Not drawn as the person's plain prompt as well.
    expect(root.textContent).not.toContain('"comment"');
    // Each is a comment (the 💬 filter's) and the person's prompt still (the
    // 👤 filter's, DR-0062 §12 does not take it out).
    for (const bubble of bubbles) {
      expect(bubble.closest(".tl-item")?.getAttribute("data-notif")).toBe("prompt comment");
    }
  });

  test("a person's prompt of JSON that is not only comment blocks stays the person's prompt", async () => {
    const block = commentBlockText({ comment: "c0001", body: "一つ目" });
    const prompts = [
      '{"comment":"c0001","body":"x","on":"応答"}',
      '{"a":1}',
      `${block}\nそれと、もう一つ`,
    ];
    const { root } = await open([
      ...exchange(1),
      ...prompts.map((prompt, i) => jsonl(userContentRow(prompt, { uuid: uuidOf("u", 10 + i) }))),
    ]);
    expect(root.querySelector(".tl-bubble-comment")).toBeNull();
    const shown = ['"on":"応答"', '{"a":1}', "それと、もう一つ"];
    for (const [i, text] of shown.entries()) {
      expect(itemOf(root, uuidOf("u", 10 + i)).textContent).toContain(text);
    }
  });

  test("one sent and not in the transcript yet is drawn from its record where it was sent", async () => {
    const { root } = await open(
      [...exchange(1), ...exchange(2)],
      [
        comment({
          cid: "c0003",
          status: "sent",
          body: "送った",
          sent: { at: "2030-01-01T00:00:01.000Z", after_uuid: uuidOf("a", 1) },
        }),
      ],
    );
    const items = [...root.querySelectorAll(".tl-lines > .tl-item")].map((item) =>
      item.querySelector(".tl-bubble-comment") !== null
        ? "comment"
        : (/(question|answer) \d/.exec(item.textContent ?? "")?.[0] ?? "?"),
    );
    expect(items).toEqual(["question 1", "answer 1", "comment", "question 2", "answer 2"]);
    // Sent: not marked unsent, no words of its state and no buttons (DR-0062 §13).
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "the bubble");
    expect(bubble.hasAttribute("data-unsent")).toBe(false);
    expect(bubble.querySelector(".tl-comment-actions")).toBeNull();
    expect(bubble.textContent).not.toContain("transcript に出るのを待っている");
  });

  for (const filter of [null, "comment"] as const) {
    test(`one waiting its turn, and one left unknown with no point sent, are drawn where written (filter ${filter ?? "none"})`, async () => {
      // DR-0062 §11: no moment where a comment is out of both the unsent list
      // and the Timeline. The daemon stopped on `unconfirmed` leaves no `sent`.
      const { root } = await open(
        [...exchange(1), ...exchange(2)],
        [
          comment({ cid: "c0003", status: "sending", body: "順番待ち" }),
          comment({ cid: "c0004", status: "unconfirmed", body: "分からない" }),
        ],
        filter,
      );
      const bubbles = [...root.querySelectorAll(".tl-bubble-comment")];
      expect(bubbles.map((b) => b.querySelector(".tl-comment-body")?.textContent)).toEqual([
        "順番待ち\n",
        "分からない\n",
      ]);
      const unknown = instanceOf(bubbles[1], HTMLElement, "the unconfirmed bubble");
      expect(
        [...unknown.querySelectorAll(".tl-comment-actions button")].map((b) => b.textContent),
      ).toEqual(["下書きに戻す", "送った扱いにする"]);
      const order = [...root.querySelectorAll(".tl-lines > .tl-item")].map((item) =>
        item.querySelector(".tl-bubble-comment") !== null
          ? "comment"
          : (/(question|answer) \d/.exec(item.textContent ?? "")?.[0] ?? "?"),
      );
      expect(order).toEqual([
        "question 1",
        "answer 1",
        "comment",
        "comment",
        "question 2",
        "answer 2",
      ]);
    });
  }
});

// ユーザコメントの本文は、ユーザ発言バブルと同じ markdown 描画 (DR-0010 §6、
// DR-0062 §12、kawaz 2026-11-25)。
describe("a person's comment's text, as markdown", () => {
  const TEXT = [
    "## 見出し",
    "",
    "- 項目 **太字**",
    "",
    "| 列 A | 列 B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "",
    "```",
    "a  *b*",
    "```",
    "",
    "1 行目",
    "2 行目 https://example.com/x",
  ].join("\n");
  const sentRows = () => [
    ...exchange(1),
    jsonl(
      userContentRow(commentsPromptText([{ comment: "c0001", body: TEXT }]), {
        uuid: uuidOf("u", 2),
      }),
    ),
  ];
  const sent = comment({ cid: "c0001", status: "delivered", body: TEXT, row_uuid: uuidOf("u", 2) });
  const tab = (bubble: Element, label: string): HTMLButtonElement =>
    instanceOf(
      [...bubble.querySelectorAll<HTMLButtonElement>(".tl-bubble-footer [role=tab]")].find(
        (b) => b.textContent === label,
      ),
      HTMLButtonElement,
      `the ${label} tab`,
    );
  const textIn = (bubble: Element): HTMLElement =>
    instanceOf(bubble.querySelector(".tl-comment-body"), HTMLElement, "the comment's text");

  test("a sent one draws its markdown under md and its text as typed under source", async () => {
    const { root } = await open(sentRows(), [sent]);
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
    const body = textIn(bubble);
    expect(tab(bubble, "md").getAttribute("aria-selected")).toBe("true");
    expect(tab(bubble, "md").title).toBe("markdown として表示");
    expect(tab(bubble, "source").title).toBe("打たれた文字をそのまま表示 (コピペ用)");
    expect(bubble.querySelector(".tl-bubble-footer .joined-buttons")).not.toBeNull();
    expect(body.querySelector(".tl-text.tl-text-user > .tl-scope > .md")).not.toBeNull();
    expect(body.querySelector("h2")?.textContent).toBe("見出し\n");
    expect(body.querySelector("li strong")?.textContent).toBe("太字");
    expect(body.querySelectorAll("table td")).toHaveLength(2);
    expect(body.querySelector("pre")?.textContent).toContain("a  *b*");
    expect(
      [...body.querySelectorAll("p")].find((p) => p.textContent?.includes("1 行目"))?.textContent,
    ).toContain("1 行目\n2 行目");
    expect(body.querySelector('a[href="https://example.com/x"]')).not.toBeNull();
    // The drawn markdown is what a quote is chosen from (DR-0062 §2).
    expect(body.querySelector(".quotable")?.textContent).toContain("項目 太字");
    expect(body.querySelector(".quotable")?.getAttribute("data-quote-cid")).toBe("c0001");
    await act(() => tab(bubble, "source").click());
    expect(tab(bubble, "source").getAttribute("aria-selected")).toBe("true");
    expect(body.querySelector(".md")).toBeNull();
    expect(body.querySelector(".tl-bubble-source")?.textContent).toBe(TEXT);
    expect(body.querySelector(".tl-bubble-source a")).toBeNull();
    expect(body.querySelector(".quotable")).toBeNull();
    // Its head and 返信 stay as they were.
    expect(bubble.querySelector(".tl-comment-on")).not.toBeNull();
    expect(bubble.querySelector(".tl-comment-reply")).not.toBeNull();
    await act(() => tab(bubble, "md").click());
    expect(body.querySelector("h2")).not.toBeNull();
  });

  test("each bubble keeps its own md | source", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", body: "**一つ目**" },
      { comment: "c0002", body: "**二つ目**" },
    ]);
    const { root } = await open([
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
    ]);
    const [first, second] = [...root.querySelectorAll(".tl-bubble-comment")];
    if (first === undefined || second === undefined) throw new Error("two bubbles");
    await act(() => tab(first, "source").click());
    expect(textIn(first).querySelector(".tl-bubble-source")?.textContent).toBe("**一つ目**");
    expect(textIn(second).querySelector("strong")?.textContent).toBe("二つ目");
  });

  test("an unsent one is drawn the same, and stays so while the comment tab changes it", async () => {
    const { root } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: TEXT, updated_at: "v1" })],
      "comment",
    );
    const bubble = instanceOf(
      root.querySelector(".tl-bubble-comment[data-unsent]"),
      HTMLElement,
      "the unsent bubble",
    );
    expect(textIn(bubble).querySelector("h2")?.textContent).toBe("見出し\n");
    expect(tab(bubble, "md").getAttribute("aria-selected")).toBe("true");
    // An unsent comment takes no reply: no quote is chosen in its text.
    expect(textIn(bubble).querySelector(".quotable")).toBeNull();
    await act(() => editButton(bubble).click());
    // It is written in the session's input: the bubble keeps its text and
    // tabs, and is marked as the one being changed.
    expect(bubble.querySelector("textarea")).toBeNull();
    expect(bubble.hasAttribute("data-comment-writing")).toBe(true);
    expect(textIn(bubble).querySelector("h2")?.textContent).toBe("見出し\n");
    expect(bubble.querySelectorAll(".tl-bubble-footer [role=tab]")).toHaveLength(2);
    expect(
      [...openForm(root).querySelectorAll(".session-input-actions [role=tab]")].map(
        (tab) => tab.textContent,
      ),
    ).toEqual(["md", "source"]);
  });

  // 本文を書く欄のプレビューは、送った後のコメントの吹き出しと同じ描画 (DR-0010 §15)。
  test("draws the same markup as the input box's preview of the same text", async () => {
    const { root } = await open(sentRows(), [sent]);
    const preview = document.createElement("div");
    document.body.append(preview);
    try {
      await act(() => {
        render(h(ComposePreview, { text: TEXT }), preview);
      });
      const drawn = (scope: Element) => scope.querySelector(".md")?.outerHTML;
      const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
      expect(drawn(preview)).toBeDefined();
      expect(drawn(textIn(bubble))).toBe(drawn(preview));
    } finally {
      await act(() => {
        render(null, preview);
      });
      preview.remove();
    }
  });
});

describe("commenting on a bubble", () => {
  test("返信 opens the input on its comment tab, and saving it adds a comment on that row", async () => {
    const { root, adds, sends } = await open([...exchange(1)]);
    const answer = itemOf(root, uuidOf("a", 1));
    const reply = instanceOf(answer.querySelector(".tl-comment-reply"), HTMLButtonElement, "返信");
    expect(inputPanelOf(root)).toBeNull();
    await act(() => reply.click());
    expect(chosenInputTab(root)).toBe("comment");
    await writeAndSubmit(root, "ここは?");
    // Kept first, then sent with everything stocked (none here) by queue_send.
    expect(adds).toEqual([
      {
        anchor: { kind: "message", uuid: uuidOf("a", 1), msg_start_with: "answer 1" },
        body: "ここは?",
        attachments: [],
        btw: false,
        sendNow: false,
      },
    ]);
    expect(sends).toEqual([
      [{ kind: "comment", cid: "c9999", seen_updated_at: "2030-01-01T00:00:00.000Z" }],
    ]);
    // Kept and sent: the panel closes, and writes on nothing.
    expect(inputPanelOf(root)).toBeNull();
    expect(reply.getAttribute("aria-expanded")).toBe("false");
  });

  // 保証内容 (DR-0062 §2): ユーザの発言の吹き出しも「返信」を持ち、その行の uuid と冒頭の
  // 文字をアンカーにしたコメントになる (応答の吹き出しと同じ扱い)。
  test("a person's prompt carries 返信 too, and a comment on it is on that row", async () => {
    const { root, adds } = await open([...exchange(1)]);
    await replyOn(itemOf(root, uuidOf("u", 1)), "これは?");
    expect(adds.map((add) => add.anchor)).toEqual([
      { kind: "message", uuid: uuidOf("u", 1), msg_start_with: "question 1" },
    ]);
  });

  // 保証内容 (DR-0062 §3): 入力パネルの無い画面 (終了したセッション) では、コメントを書く
  // 場所が無い。「返信」と「編集」は出すが押せず、理由を title で言う。
  test("without the session's input, 返信 and 編集 are there and cannot be pressed", async () => {
    const { root } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: "未送信" })],
      "comment",
      { hasInput: false },
    );
    const reply = instanceOf(
      itemOf(root, uuidOf("a", 1)).querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "返信",
    );
    const edit = editButton(unsentBubble(root));
    for (const button of [reply, edit]) {
      expect(button.disabled).toBe(true);
      expect(button.title).toBe("このセッションには入力欄が無いので、コメントを書けない");
    }
    await act(() => reply.click());
    expect(inputPanelOf(root)).toBeNull();
  });

  // 保証内容 (DR-0062 §3、§15、kawaz 2026-11-24): comment のタブの 3 分割ボタンは main の
  // タブと共通の部品・共通の仕様。左から btw・後で・送るで、既定は送る。非選択の区画をクリックすると選択が
  // そこへ移り、何も保存しない。区画のラベルは選択で変わらない。
  test("the comment tab's split button: btw, 後で and 送る, 送る chosen, and a side not chosen only takes the choice", async () => {
    const { root, adds } = await open([...exchange(1)]);
    await openReply(root);
    const float = openForm(root);
    const input = formInput(float);
    await act(() => {
      input.value = "書いた";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const btw = sideOf(float, "btw");
    expect(btw.closest("[role=group]")?.getAttribute("aria-label")).toBe("送信の形");
    expect(float.querySelector("input[type=checkbox]")).toBeNull();
    // A comment carries no effort: none is offered on its tab.
    expect(float.querySelector("select")).toBeNull();
    const state = () => [
      chosenOf(float),
      [...float.querySelectorAll(".send-split > button")].map((b) => b.textContent),
    ];
    const texts = ["btw", "後で", "送る"];
    expect(state()).toEqual(["送る", texts]);
    await act(() => btw.click());
    expect(state()).toEqual(["btw", texts]);
    await act(() => sideOf(float, "後で").click());
    expect(state()).toEqual(["後で", texts]);
    await act(() => sideOf(float, "btw").click());
    expect(state()).toEqual(["btw", texts]);
    await act(() => sideOf(float, "送る").click());
    expect(state()).toEqual(["送る", texts]);
    expect(adds).toEqual([]);
    expect(openForm(root)).toBe(float);
  });

  // ⌘Enter は選ばれている区画を実行する (押すのと同じ)。
  test("⌘Enter runs the chosen side: 後で keeps, btw asks", async () => {
    const { root, adds } = await open([...exchange(1)]);
    const write = async (side: "後で" | "btw", text: string) => {
      await openReply(root);
      const float = openForm(root);
      await act(() => sideOf(float, side).click());
      const input = formInput(float);
      await act(() => {
        input.value = text;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true }),
        );
        await Promise.resolve();
      });
    };
    await write("後で", "溜める");
    await write("btw", "聞く");
    expect(adds.map((add) => [add.body, add.btw, add.sendNow])).toEqual([
      ["溜める", false, false],
      ["聞く", true, true],
    ]);
  });

  // 保証内容 (DR-0062 §15、kawaz 2026-12-24): main のタブと同じく、送るが選択中なら ⌘+Shift を
  // 押している間だけ後でになり、⌘+Shift+Enter は保存のみ、⌘Enter は保存して送信する。
  // フォーカスが外れると送るに戻る。
  test("⌘+Shift held makes 送る 後で: ⌘+Shift+Enter keeps, ⌘Enter sends", async () => {
    const { root, adds, sends } = await open([...exchange(1)]);
    const key = async (input: HTMLTextAreaElement, name: string, held: KeyboardEventInit) => {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, ...held }));
        await settled();
      });
    };
    const both = { metaKey: true, shiftKey: true };
    await openReply(root);
    const float = openForm(root);
    const input = formInput(float);
    await write(input, "溜める");
    await key(input, "Shift", both);
    expect(chosenOf(float)).toBe("後で");
    await act(() => input.blur());
    expect(chosenOf(float)).toBe("送る");
    await act(() => input.focus());
    await key(input, "Enter", both);
    expect(adds.map((add) => add.body)).toEqual(["溜める"]);
    expect(sends).toEqual([]);
    expect(inputPanelOf(root)).toBeNull();
    await openReply(root);
    await write(formInput(openForm(root)), "送る文");
    await key(formInput(openForm(root)), "Enter", { metaKey: true });
    expect(adds.map((add) => add.body)).toEqual(["溜める", "送る文"]);
    expect(sends).toHaveLength(1);
  });

  // 本文が空の時の ⌘+Shift+Enter は ⌘Enter と同じ: 新規は閉じる。
  test("⌘+Shift+Enter with no text closes the panel on a new comment", async () => {
    const { root, adds } = await open([...exchange(1)]);
    await openReply(root);
    await act(() => {
      formInput(openForm(root)).dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(inputPanelOf(root)).toBeNull();
    expect(adds).toEqual([]);
  });

  // 実行できない時 (本文が空) は、選ばれている区画は押せず何も保存しない。選ばれていない区画
  // への切り替えはできる。区画を押しても本文の欄のフォーカスとキャレットは動かない。
  test("with no text the chosen side cannot run, the choice still moves, and the text keeps its focus", async () => {
    const { root, adds } = await open([...exchange(1)]);
    await openReply(root);
    const float = openForm(root);
    const input = formInput(float);
    expect(document.activeElement).toBe(input);
    expect(sideOf(float, "送る").getAttribute("aria-disabled")).toBe("true");
    await act(() => sideOf(float, "送る").click());
    expect(adds).toEqual([]);
    const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    sideOf(float, "後で").dispatchEvent(down);
    await act(() => sideOf(float, "後で").click());
    expect(down.defaultPrevented).toBe(true);
    expect(chosenOf(float)).toBe("後で");
    expect(sideOf(float, "後で").getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(input);
    await act(() => {
      input.value = "あいう";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    input.setSelectionRange(1, 1);
    const again = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    sideOf(float, "btw").dispatchEvent(again);
    await act(() => sideOf(float, "btw").click());
    expect(again.defaultPrevented).toBe(true);
    expect(chosenOf(float)).toBe("btw");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([1, 1]);
    expect(adds).toEqual([]);
  });

  test("後で keeps the comment unsent; btw asks it now as a btw", async () => {
    const { root, adds } = await open([...exchange(1)]);
    await openReply(root);
    await act(() => sideOf(openForm(root), "後で").click());
    await writeAndSubmit(root, "後で送る");
    await openReply(root);
    await act(() => sideOf(openForm(root), "btw").click());
    await writeAndSubmit(root, "btw で聞く");
    const anchor = { kind: "message" as const, uuid: uuidOf("a", 1), msg_start_with: "answer 1" };
    expect(adds).toEqual([
      { anchor, body: "後で送る", attachments: [], btw: false, sendNow: false },
      { anchor, body: "btw で聞く", attachments: [], btw: true, sendNow: true },
    ]);
  });

  test("the choice is kept nowhere: opened again 送る is chosen, and nothing is written to localStorage", async () => {
    const { root } = await open([...exchange(1)]);
    const keys = () =>
      Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i) ?? "").toSorted(
        (a, b) => a.localeCompare(b),
      );
    const before = keys();
    await openReply(root);
    await act(() => sideOf(openForm(root), "後で").click());
    expect(chosenOf(openForm(root))).toBe("後で");
    const close = inputClose(root);
    await act(() => close.click());
    expect(inputPanelOf(root)).toBeNull();
    await openReply(root);
    const float = openForm(root);
    expect(chosenOf(float)).toBe("送る");
    // Nor is what is written on the comment tab (DR-0062 §3): in memory only.
    await write(formInput(float), "書きかけ");
    expect(keys()).toEqual(before);
  });

  // 保証内容 (DR-0062 §3): コメントはセッションの入力パネルの comment のタブで書き、TL の
  // 項目列には何も足さない (列に要素が増えると、開いた位置から下の項目が押し下げられて
  // 閲覧位置がずれる)。列の外で書くので、どの項目へのコメントかをタブの頭に表示し、
  // メッセージ全体へのコメントを書いている間はその吹き出しの「返信」の行に印を付ける。
  // main のタブへ移ると書いている相手を手放し、印も外れる。
  test("it is written in the session's input, not among the Timeline's items: the tab says what it is on, and the bubble is marked", async () => {
    const { root } = await open([...exchange(1)]);
    const lines = instanceOf(root.querySelector(".tl-lines"), HTMLElement, "the Timeline's items");
    const before = lines.querySelectorAll("*").length;
    const reply = instanceOf(
      itemOf(root, uuidOf("a", 1)).querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "返信",
    );
    const row = instanceOf(reply.closest(".tl-comment-reply-row"), HTMLElement, "返信's row");
    expect(row.hasAttribute("data-comment-writing")).toBe(false);
    await act(() => reply.click());
    const float = openForm(root);
    expect(lines.contains(float)).toBe(false);
    expect(root.querySelector(".timeline-view")?.contains(float)).toBe(false);
    expect(lines.querySelectorAll("*").length).toBe(before);
    expect(float.getAttribute("role")).toBe("dialog");
    expect(float.querySelector(".tl-comment-on .tl-comment-quote")?.textContent).toBe("answer 1");
    expect(reply.getAttribute("aria-expanded")).toBe("true");
    expect(reply.getAttribute("aria-controls")).toBe(float.id);
    expect(row.hasAttribute("data-comment-writing")).toBe(true);
    // The other bubble is not the one written on.
    expect(root.querySelectorAll("[data-comment-writing]")).toHaveLength(1);
    await act(() => inputTab(root, "main")?.click());
    expect(chosenInputTab(root)).toBe("main");
    expect(row.hasAttribute("data-comment-writing")).toBe(false);
    expect(reply.getAttribute("aria-expanded")).toBe("false");
  });

  // 何を保証するか (DR-0062 §3): 開くと本文の欄にフォーカスが移る (書き始めるのに
  // もう一度押さない)。Esc はパネルを閉じ、書いている相手を手放す。IME の変換中の Esc は
  // 変換の取り消しで、パネルを閉じない。
  test("it focuses its text; Esc closes the panel, and not while a word is being converted", async () => {
    const { root, adds } = await open([...exchange(1)]);
    const reply = instanceOf(
      itemOf(root, uuidOf("a", 1)).querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "返信",
    );
    await act(() => reply.click());
    const input = commentText(root);
    expect(document.activeElement).toBe(input);
    await act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      );
    });
    expect(inputPanelOf(root)).not.toBeNull();
    await act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(inputPanelOf(root)).toBeNull();
    expect(reply.getAttribute("aria-expanded")).toBe("false");
    expect(adds).toEqual([]);
  });

  // 保証内容 (DR-0062 §3): Timeline で選ばれている項目 (URL の位置) がコメントできるものなら、
  // 開いたパネルの comment のタブを押せ、押すとその項目全体へのコメントを書く。コメントできない
  // 項目 (say) が選ばれている時と何も選ばれていない時は押せない。
  test("the item selected in the Timeline, when it can be commented on, makes the comment tab pressable", async () => {
    const sayRow = jsonl(
      assistantContentRow(
        [{ type: "tool_use", id: "toolu_s1", name: CCMSG_TOOLS.say, input: { text: "終わった" } }],
        { uuid: uuidOf("a", 7) },
      ),
    );
    const fab = (root: HTMLElement): HTMLButtonElement =>
      instanceOf(root.querySelector(".session-input-fab"), HTMLButtonElement, "the FAB");
    const none = await open([...exchange(1)]);
    await act(() => fab(none.root).click());
    expect(chosenInputTab(none.root)).toBe("main");
    expect(inputTab(none.root, "comment")?.getAttribute("aria-disabled")).toBe("true");
    await mounted.unmount();

    const say = await open([...exchange(1), sayRow], [], null, { position: uuidOf("a", 7) });
    await act(() => fab(say.root).click());
    expect(inputTab(say.root, "comment")?.getAttribute("aria-disabled")).toBe("true");
    await mounted.unmount();

    const { root, adds } = await open([...exchange(1)], [], null, { position: uuidOf("a", 1) });
    await act(() => fab(root).click());
    // The FAB opens on main: the item selected only offers the comment tab.
    expect(chosenInputTab(root)).toBe("main");
    const tab = instanceOf(inputTab(root, "comment"), HTMLButtonElement, "the comment tab");
    await act(() => tab.click());
    expect(openForm(root).querySelector(".tl-comment-quote")?.textContent).toBe("answer 1");
    await writeAndSubmit(root, "選んだ項目へ");
    expect(adds.map((add) => add.anchor)).toEqual([
      { kind: "message", uuid: uuidOf("a", 1), msg_start_with: "answer 1" },
    ]);
  });

  // 保証内容 (kawaz 2026-11-30): パネルの中で Tab / Shift+Tab が止まるのは本文欄と
  // 3 分割ボタンの選択中の区画のみで、その 2 つの間を循環する。見出しのタブ・✕・📎・📋・
  // md | source は Tab で止まらない (tabIndex -1)。
  test("Tab stops at its text and the chosen side alone, going round between them", async () => {
    const { root } = await open([...exchange(1)]);
    await openReply(root);
    const float = openForm(root);
    const input = formInput(float);
    await act(() => {
      input.value = "ここは?";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const stops = [...float.querySelectorAll("button, select, textarea, input, a[href]")]
      .filter((el) => el instanceof HTMLElement && el.tabIndex >= 0)
      .map((el) => el.className);
    expect(stops).toEqual(["session-input-textarea", "send-split-side send-split-now"]);
    const tab = async (shiftKey: boolean): Promise<boolean> => {
      const target = document.activeElement;
      if (!(target instanceof HTMLElement)) throw new Error("nothing has the focus");
      const event = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey,
        bubbles: true,
        cancelable: true,
      });
      await act(() => {
        target.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    const chosen = sideOf(float, "送る");
    expect(document.activeElement).toBe(input);
    expect(await tab(false)).toBe(true);
    expect(document.activeElement).toBe(chosen);
    expect(await tab(false)).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(await tab(true)).toBe(true);
    expect(document.activeElement).toBe(chosen);
    expect(await tab(true)).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  test("on a comment, the tab's head says the cid it answers and the start of that comment", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "一つ目のコメント" }]);
    const { root } = await open(
      [...exchange(1), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [
        comment({
          cid: "c0001",
          status: "delivered",
          body: "一つ目のコメント",
          row_uuid: uuidOf("u", 2),
        }),
      ],
    );
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
    const reply = instanceOf(bubble.querySelector(".tl-comment-reply"), HTMLButtonElement, "返信");
    await act(() => reply.click());
    const on = openForm(root).querySelector(".tl-comment-on");
    expect(on?.querySelector(".tl-comment-reply-to")?.textContent).toBe("↩ c0001 への返信");
    expect(on?.querySelector(".tl-comment-quote")?.textContent).toBe("一つ目のコメント");
  });

  test("an item with comments shows 💬 and how many", async () => {
    const { root } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001" }), comment({ cid: "c0002" })],
    );
    const answer = instanceOf(
      root.querySelector(`[data-timeline-uuid="${uuidOf("a", 1)}"]`),
      HTMLElement,
      "the answer's item",
    );
    expect(answer.querySelector(".tl-item-comments")?.textContent).toBe("💬2");
    const question = root.querySelector(`[data-timeline-uuid="${uuidOf("u", 1)}"]`);
    expect(question?.querySelector(".tl-item-comments")).toBeNull();
  });
});

describe("the 💬 filter", () => {
  /** The 💬 filter's head: its boxes by their label, and 全部送信. */
  function head(root: HTMLElement): {
    boxes: Map<string, HTMLInputElement>;
    sendAll: HTMLButtonElement;
  } {
    const at = instanceOf(root.querySelector(".tl-comments-head"), HTMLElement, "the head");
    const boxes = new Map(
      [...at.querySelectorAll("label")].map((label) => [
        label.textContent ?? "",
        instanceOf(label.querySelector("input"), HTMLInputElement, "a box"),
      ]),
    );
    const sendAll = instanceOf(
      at.querySelector(".tl-comments-send-all"),
      HTMLButtonElement,
      "全部送信",
    );
    return { boxes, sendAll };
  }

  test("the unsent comments and drafts stand among what is sent, in the same bubbles, marked unsent", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "送った" },
    ]);
    const records = [
      comment({ cid: "c0001", status: "delivered", body: "送った", row_uuid: uuidOf("u", 9) }),
      comment({
        cid: "c0002",
        body: "未送信",
        anchor: { kind: "message", uuid: uuidOf("a", 2), msg_start_with: "answer 2" },
      }),
    ];
    const drafts: PromptDraftRecord[] = [
      {
        kind: "draft",
        id: "d1",
        session_id: SID,
        written: { at: "2030-01-01T00:00:00.000Z", after_uuid: uuidOf("a", 1) },
        updated_at: "dv",
        text: "下書き",
        attachments: [],
        status: "queued",
      },
    ];
    const { root } = await open(
      [...exchange(1), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 9) })), ...exchange(2)],
      records,
      "comment",
      { drafts },
    );
    const items = [...root.querySelectorAll(".tl-lines > .tl-item")].map((item) => {
      const bubble = item.querySelector("[data-comment-kind]");
      if (bubble === null) return /(question|answer) \d/.exec(item.textContent ?? "")?.[0] ?? "?";
      const body = commentTextOf(bubble) ?? bubble.querySelector(".md")?.textContent?.trim();
      return `${bubble.getAttribute("data-comment-kind")}${bubble.hasAttribute("data-unsent") ? " unsent" : ""}: ${body}`;
    });
    // The draft after the row it was written at, the comment sent at its row,
    // the unsent comment after the item it is on.
    expect(items).toContain("draft unsent: 下書き");
    expect(items).toContain("comment: 送った");
    expect(items).toContain("comment unsent: 未送信");
    expect(items.indexOf("draft unsent: 下書き")).toBe(items.indexOf("answer 1") + 1);
    expect(items.indexOf("comment unsent: 未送信")).toBe(items.indexOf("answer 2") + 1);
    // The same bubbles as what is sent: a comment's, and the person's prompt's.
    const unsentComment = instanceOf(
      root.querySelector(".tl-bubble-comment[data-unsent]"),
      HTMLElement,
      "the unsent comment",
    );
    expect(unsentComment.classList.contains("tl-bubble-right")).toBe(true);
    expect(unsentComment.getAttribute("aria-label")).toBe("未送信のコメント");
    expect(
      [...unsentComment.querySelectorAll(".tl-comment-actions button")].map((b) => b.textContent),
    ).toEqual(["編集"]);
    const draft = instanceOf(
      root.querySelector(".tl-bubble-draft[data-unsent]"),
      HTMLElement,
      "the draft",
    );
    expect(draft.classList.contains("tl-bubble-right")).toBe(true);
    expect(draft.getAttribute("aria-label")).toBe("未送信の FAB の下書き");
    const sent = instanceOf(
      root.querySelector(".tl-bubble-comment:not([data-unsent])"),
      HTMLElement,
      "the comment sent",
    );
    expect(sent.hasAttribute("aria-label")).toBe(false);
    // One list: no preview area, sections or words of state.
    expect(root.querySelector(".tl-comments-preview, .tl-drafts-preview, h3")).toBeNull();
    for (const word of ["未送信", "FAB の下書き", "全部送る", "コメント ("]) {
      expect(root.querySelector(".tl-lines")?.textContent ?? "").not.toContain(
        word === "未送信" ? "未送信 (" : word,
      );
    }
  });

  test("the head's boxes are sent, comment, btw and resolved, the first three checked", async () => {
    const { root } = await open([...exchange(1)], [], "comment");
    const { boxes } = head(root);
    expect([...boxes.keys()]).toEqual(["sent", "comment", "btw", "resolved"]);
    expect([...boxes.values()].map((box) => box.checked)).toEqual([true, true, true, false]);
    const lines = instanceOf(root.querySelector(".tl-lines"), HTMLElement, "lines");
    expect(lines.getAttribute("data-comment-show")).toBe("sent comment btw");
    // Each box says what is shown; taking one off takes its word out.
    for (const [label, words] of [
      ["sent", "comment btw"],
      ["btw", "comment"],
      ["resolved", "comment resolved"],
    ] as const) {
      const box = boxes.get(label);
      if (box === undefined) throw new Error(`no box ${label}`);
      await act(() => box.click());
      expect(lines.getAttribute("data-comment-show")).toBe(words);
    }
  });

  test("the head is the filter's only, and the boxes are as they were each time it is entered", async () => {
    const { root, store } = await open([...exchange(1)], [], "comment");
    const at = instanceOf(root.querySelector(".tl-comments-head"), HTMLElement, "the head");
    expect(at.hidden).toBe(false);
    expect(at.closest(".tl-toolbar")).not.toBeNull();
    const sentBox = head(root).boxes.get("sent");
    await act(() => sentBox?.click());
    expect(head(root).boxes.get("sent")?.checked).toBe(false);
    for (const filter of [null, "comment"] as const) {
      await act(() =>
        store.dispatch({
          type: "locator/changed",
          locator: { view: "timeline", sid: SID, ...(filter !== null ? { filter } : {}) },
          sidebar: EMPTY_SIDEBAR_URL,
        }),
      );
    }
    expect(head(root).boxes.get("sent")?.checked).toBe(true);
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    expect(at.hidden).toBe(true);
  });

  // 全部送信は入力パネルの main と comment のタブの「送る」と同じ「全部送る」(kawaz 2026-11-24): 溜めたコメントと
  // FAB 下書きの全件を、書いた時刻順に 1 つの queue_send で渡す。チェックボックスで非表示の
  // ものも含め、件数はその全件数。同時刻ならコメントが先。
  test("全部送信 sends everything stocked in the order written, whatever the boxes hide", async () => {
    const first = comment({ cid: "c0001", body: "一つ目", updated_at: "v1" });
    const second = comment({
      cid: "c0002",
      body: "二つ目",
      written: { at: "2030-01-01T00:00:05.000Z", after_uuid: uuidOf("a", 1) },
      updated_at: "v2",
    });
    const drafts: PromptDraftRecord[] = [
      {
        kind: "draft",
        id: "d1",
        session_id: SID,
        written: { at: "2030-01-01T00:00:01.000Z" },
        updated_at: "dv",
        text: "下書き",
        attachments: [],
        status: "queued",
      },
    ];
    const { root, sends } = await open([...exchange(1)], [second, first], "comment", { drafts });
    const { sendAll, boxes } = head(root);
    expect(sendAll.textContent).toBe("全部送信 (3)");
    await act(async () => {
      sendAll.click();
      await Promise.resolve();
    });
    const all: QueueSendItem[] = [
      { kind: "comment", cid: "c0001", seen_updated_at: "v1" },
      { kind: "draft", id: "d1", seen_updated_at: "dv" },
      { kind: "comment", cid: "c0002", seen_updated_at: "v2" },
    ];
    expect(sends).toEqual([all]);
    // The comments hidden (comment off) are sent all the same.
    await act(() => boxes.get("comment")?.click());
    expect(head(root).sendAll.textContent).toBe("全部送信 (3)");
    await act(async () => {
      head(root).sendAll.click();
      await Promise.resolve();
    });
    expect(sends[1]).toEqual(all);
  });

  // 全部送信で同じ理由で入らなかったものは 1 行にまとめて数を添える (kawaz 2026-11-24)。
  test("全部送信 says one reason once, with how many it stopped", async () => {
    const stocked = ["c0001", "c0002", "c0003"].map((cid, i) =>
      comment({
        cid,
        body: `溜めた ${cid}`,
        written: { at: `2030-01-01T00:00:0${String(i + 1)}.000Z`, after_uuid: uuidOf("a", 1) },
        updated_at: `v-${cid}`,
      }),
    );
    const { root } = await open([...exchange(1)], stocked, "comment", {
      sendReply: (items) => ({
        ok: true as const,
        results: items.map((item) => ({
          kind: "comment" as const,
          id: item.kind === "comment" ? item.cid : item.id,
          outcome: "not_delivered" as const,
          reason: "no_module" as const,
        })),
      }),
    });
    await act(async () => {
      head(root).sendAll.click();
      await Promise.resolve();
    });
    const failure = root.querySelector(".tl-comments-head > .tl-comment-failure")?.textContent;
    expect(failure).toStartWith("3 件: 届けられなかった");
    expect(failure).not.toContain("c0001");
    expect(failure?.split("届けられなかった").length).toBe(2);
  });

  test("全部送信 is not pressed with no unsent one shown", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "送った" }]);
    const { root, sends } = await open(
      [...exchange(1), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", status: "delivered", body: "送った" })],
      "comment",
    );
    const { sendAll } = head(root);
    expect(sendAll.textContent).toBe("全部送信 (0)");
    expect(sendAll.disabled).toBe(true);
    await act(() => sendAll.click());
    expect(sends).toEqual([]);
  });

  // 解決済みのスレッドに付いた未送信のコメントも全部送信の対象 (resolved が切れて隠れていても)。
  test("an unsent comment in a resolved thread is sent while resolved is unchecked", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "済んだ話" }]);
    const { root, sends } = await open(
      [...exchange(1), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [
        comment({ cid: "c0001", status: "delivered", body: "済んだ話" }),
        comment({ cid: "c0002", body: "続き", anchor: { kind: "comment", cid: "c0001" } }),
      ],
      "comment",
      { threads: [{ kind: "thread", session_id: SID, root: "c0001", resolved_at: "t" }] },
    );
    expect(head(root).boxes.get("resolved")?.checked).toBe(false);
    expect(head(root).sendAll.disabled).toBe(false);
    await act(async () => {
      head(root).sendAll.click();
      await Promise.resolve();
    });
    expect(sends).toEqual([
      [{ kind: "comment", cid: "c0002", seen_updated_at: "2030-01-01T00:00:00.000Z" }],
    ]);
  });

  // 保証内容 (kawaz 2026-12-02): 未送信コメントの操作は「編集」1 つで、クリックすると
  // 入力パネルの comment のタブがそのコメントの本文で開き、後でが選択されている。後では同一
  // cid の記録を閲覧時のリビジョンで更新して閉じ、何も送信しない。
  test("an unsent comment's 編集 opens the comment tab with its text, and 後で changes it at the version shown", async () => {
    const { root, sends, updates, adds } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: "元の文", updated_at: "v1" })],
      "comment",
    );
    const bubble = unsentBubble(root);
    const edit = editButton(bubble);
    expect(edit.getAttribute("aria-haspopup")).toBe("dialog");
    expect(edit.getAttribute("aria-expanded")).toBe("false");
    await act(() => edit.click());
    expect(edit.getAttribute("aria-expanded")).toBe("true");
    const float = openForm(root);
    expect(edit.getAttribute("aria-controls")).toBe(float.id);
    const input = formInput(float);
    expect(input.value).toBe("元の文");
    expect(document.activeElement).toBe(input);
    expect(chosenOf(float)).toBe("後で");
    await write(input, "直した文");
    await pressed(sideOf(float, "後で"));
    expect(updates).toEqual([{ cid: "c0001", seen: "v1", body: "直した文", btw: undefined }]);
    expect(adds).toEqual([]);
    expect(sends).toEqual([]);
    expect(inputPanelOf(root)).toBeNull();
    expect(editButton(unsentBubble(root)).getAttribute("aria-expanded")).toBe("false");
    expect(unsentBubble(root).hasAttribute("data-comment-writing")).toBe(false);
  });

  // 送るは新規コメントの送ると同じ: 更新して保存し、溜めたもの全件の末尾に
  // そのコメントを置いて送信する (kawaz 2026-12-02)。
  test("送る on a comment being changed changes it, then sends it last after everything stocked", async () => {
    const { root, sends, updates } = await open(
      [...exchange(1)],
      [
        comment({ cid: "c0001", body: "元の文", updated_at: "v1" }),
        comment({
          cid: "c0002",
          body: "後の文",
          updated_at: "v2",
          written: { at: "2030-01-02T00:00:00.000Z", after_uuid: uuidOf("a", 1) },
        }),
      ],
      "comment",
    );
    const first = [...root.querySelectorAll(".tl-bubble-comment[data-unsent]")].find(
      (b) => commentTextOf(b) === "元の文",
    );
    await act(() => editButton(instanceOf(first, HTMLElement, "c0001")).click());
    const float = openForm(root);
    await write(formInput(float), "直した文");
    await act(() => sideOf(float, "送る").click());
    expect(updates).toEqual([]);
    await pressed(sideOf(float, "送る"));
    expect(updates).toEqual([{ cid: "c0001", seen: "v1", body: "直した文", btw: false }]);
    expect(sends).toEqual([
      [
        { kind: "comment", cid: "c0002", seen_updated_at: "v2" },
        { kind: "comment", cid: "c0001", seen_updated_at: "v1+1" },
      ],
    ]);
    expect(inputPanelOf(root)).toBeNull();
  });

  test("btw on a comment being changed makes it a btw and asks it alone, now", async () => {
    const { root, sends, updates } = await open(
      [...exchange(1)],
      [
        comment({ cid: "c0001", body: "元の文", updated_at: "v1" }),
        comment({ cid: "c0002", body: "他の文", updated_at: "v2" }),
      ],
      "comment",
    );
    const first = [...root.querySelectorAll(".tl-bubble-comment[data-unsent]")].find(
      (b) => commentTextOf(b) === "元の文",
    );
    await act(() => editButton(instanceOf(first, HTMLElement, "c0001")).click());
    const float = openForm(root);
    await act(() => sideOf(float, "btw").click());
    await pressed(sideOf(float, "btw"));
    expect(updates).toEqual([{ cid: "c0001", seen: "v1", body: "元の文", btw: true }]);
    expect(sends).toEqual([[{ kind: "comment", cid: "c0001", seen_updated_at: "v1+1" }]]);
  });

  // 削除は編集で開いた場合のみ 3 分割ボタンのすぐ左に表示される。Tab で止まらず、クリックしてもフォーカス
  // を奪わない (kawaz 2026-12-02)。
  test("削除 stands left of the split button for a comment being changed alone, and takes no focus", async () => {
    const { root } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: "元の文", updated_at: "v1" })],
      "comment",
    );
    // A new comment has none.
    await openReply(root);
    expect(openForm(root).querySelector(".tl-comment-delete")).toBeNull();
    await act(() => editButton(unsentBubble(root)).click());
    const float = openForm(root);
    const row = instanceOf(float.querySelector(".session-input-actions"), HTMLElement, "the row");
    expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "📎",
      "📋",
      "md",
      "source",
      "削除",
      "btw",
      "後で",
      "送る",
    ]);
    const remove = deleteButton(float);
    expect(remove.tabIndex).toBe(-1);
    expect(remove.nextElementSibling?.classList.contains("send-split")).toBe(true);
    const stops = [...float.querySelectorAll("button, select, textarea, input, a[href]")]
      .filter((el) => el instanceof HTMLElement && el.tabIndex >= 0)
      .map((el) => el.className);
    expect(stops).toEqual(["session-input-textarea", "send-split-side send-split-later"]);
    // A press takes no focus, whether the text has it or not.
    const input = formInput(float);
    for (const focused of [input, sideOf(float, "後で")]) {
      focused.focus();
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      remove.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
  });

  // 削除は 3 分割ボタンの区画と同じ押し方 (kawaz 2026-12-23): 1 回目は選択中になるだけで、
  // 選択中の 2 回目で削除する。1 秒で選択中が解け、その後の押下は 1 回目に数え直す。
  // 3 分割ボタンの選択は変わらない。
  test("削除 is chosen by the first press and takes the comment back by a press within a second, one after it being a first press again", async () => {
    const { root, deletes } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: "元の文", updated_at: "v1" })],
      "comment",
    );
    const second = holdWait(1000);
    restores.push(second.restore);
    await act(() => editButton(unsentBubble(root)).click());
    const float = openForm(root);
    const remove = deleteButton(float);
    expect(deleteShown(remove)).toEqual({ current: null, name: "削除 に切り替える" });
    for (let round = 0; round < 2; round++) {
      await pressed(remove);
      expect(deleteShown(remove)).toEqual({ current: "true", name: "削除" });
      expect(chosenOf(float)).toBe("後で");
      expect(second.pending()).toBe(1);
      await act(() => second.run());
      expect(deleteShown(remove)).toEqual({ current: null, name: "削除 に切り替える" });
    }
    expect(deletes).toEqual([]);
    expect(remove.textContent).toBe("削除");
    await pressed(remove);
    expect(deletes).toEqual([]);
    await pressed(remove);
    expect(deletes).toEqual([{ cid: "c0001", seen: "v1" }]);
    expect(inputPanelOf(root)).toBeNull();
    expect(second.pending()).toBe(0);
  });

  // 選択中のままパネルを閉じると選択は残らない: 開き直した後の押下は 1 回目に数える。
  test("削除 chosen is let go with the panel: opened again, a press is a first one", async () => {
    const { root, deletes } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: "元の文", updated_at: "v1" })],
      "comment",
    );
    const second = holdWait(1000);
    restores.push(second.restore);
    await act(() => editButton(unsentBubble(root)).click());
    await pressed(deleteButton(openForm(root)));
    const close = inputClose(root);
    await act(() => close.click());
    expect(second.pending()).toBe(0);
    await act(() => editButton(unsentBubble(root)).click());
    await pressed(deleteButton(openForm(root)));
    expect(deletes).toEqual([]);
    expect(deleteShown(deleteButton(openForm(root))).current).toBe("true");
  });

  // 本文が空の時の ⌘Enter: 編集で開いたものは「削除」を押すのと同じ (kawaz 2026-12-23)、
  // 新規は 1 回でパネルを閉じる (kawaz 2026-12-02)。キーを押し続けた時のリピートは 2 回目に
  // 数えない。空の時に区画をクリックしても何もしない。
  test("⌘Enter with no text presses 削除 on a comment being changed, and closes the panel on a new one", async () => {
    const { root, deletes, updates, adds } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: "元の文", updated_at: "v1" })],
      "comment",
    );
    const second = holdWait(1000);
    restores.push(second.restore);
    const commandEnter = async (input: HTMLTextAreaElement, repeat = false) => {
      await act(async () => {
        input.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, repeat }),
        );
        await settled();
      });
    };
    await openReply(root);
    await write(formInput(openForm(root)), "  ");
    await commandEnter(formInput(openForm(root)));
    expect(inputPanelOf(root)).toBeNull();
    expect(
      itemOf(root, uuidOf("a", 1))
        .querySelector(".tl-comment-reply")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(adds).toEqual([]);
    await act(() => editButton(unsentBubble(root)).click());
    const float = openForm(root);
    await write(formInput(float), "");
    // The side pressed with no text runs nothing.
    await pressed(sideOf(float, "後で"));
    expect(updates).toEqual([]);
    const remove = deleteButton(float);
    expect(deleteShown(remove).current).toBeNull();
    await commandEnter(formInput(float));
    expect(deleteShown(remove).current).toBe("true");
    await commandEnter(formInput(float), true);
    expect(deletes).toEqual([]);
    await act(() => second.run());
    expect(deleteShown(remove).current).toBeNull();
    await commandEnter(formInput(float), true);
    expect(deleteShown(remove).current).toBeNull();
    await commandEnter(formInput(float));
    expect(deletes).toEqual([]);
    await commandEnter(formInput(float));
    expect(deletes).toEqual([{ cid: "c0001", seen: "v1" }]);
    expect(inputPanelOf(root)).toBeNull();
  });

  test("✕ leaves the comment being changed as it was, and 編集 again starts from the comment", async () => {
    const { root, updates } = await open(
      [...exchange(1)],
      [comment({ cid: "c0001", body: "元の文", updated_at: "v1" })],
      "comment",
    );
    await act(() => editButton(unsentBubble(root)).click());
    await write(formInput(openForm(root)), "直しかけの文");
    const close = inputClose(root);
    await act(() => close.click());
    expect(updates).toEqual([]);
    expect(inputPanelOf(root)).toBeNull();
    expect(commentTextOf(unsentBubble(root))).toBe("元の文");
    await act(() => editButton(unsentBubble(root)).click());
    expect(formInput(openForm(root)).value).toBe("元の文");
  });

  test("a resolved thread's bubble is marked, and resolved marks the list", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "済んだ話" }]);
    const delivered = comment({ cid: "c0001", status: "delivered", body: "済んだ話" });
    const { root, store } = await open(
      [...exchange(1), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [delivered],
      "comment",
    );
    await act(() =>
      store.dispatch({
        type: "comment-thread/changed",
        thread: { kind: "thread", session_id: SID, root: "c0001", resolved_at: "t" },
      }),
    );
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
    expect(bubble.hasAttribute("data-resolved")).toBe(true);
    const lines = instanceOf(root.querySelector(".tl-lines"), HTMLElement, "lines");
    expect(lines.getAttribute("data-comment-show")?.split(" ")).not.toContain("resolved");
    await act(() => head(root).boxes.get("resolved")?.click());
    expect(lines.getAttribute("data-comment-show")?.split(" ")).toContain("resolved");
  });
});

// 保証内容 (DR-0062 §13、kawaz 2026-11-24): 💬 フィルタで解決状態が変わったスレッドの項目は
// 縮んで消える・開くアニメーションの属性 (data-thread-motion) を持ち、行の列はアニメーション中を示す属性 (data-comment-motion) を
// 持つ。フィルタに入った時の初回描画では、解決済みスレッドがあっても属性を持たない (アニメーションしない)。
// 別デバイスからの解決の通知 (comment_thread の push) でも同じ属性が付き、resolved のチェックを
// 切り替えると解決済みの項目が属性を持つ。属性の無いスレッドはアニメーションしない。
describe("what folds away and back as a thread is resolved (DR-0062 §13)", () => {
  const prompt = commentsPromptText([
    { comment: "c0001", body: "一つ目" },
    { comment: "c0002", body: "二つ目" },
  ]);
  const rows = [...exchange(1), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))];
  const records = [
    comment({ cid: "c0001", status: "delivered", body: "一つ目", row_uuid: uuidOf("u", 2) }),
    comment({ cid: "c0002", status: "delivered", body: "二つ目", row_uuid: uuidOf("u", 2) }),
  ];
  const itemOfBody = (root: HTMLElement, body: string): HTMLElement =>
    instanceOf(
      [...root.querySelectorAll(".tl-lines > .tl-item")].find(
        (item) => commentTextOf(item) === body,
      ),
      HTMLElement,
      body,
    );
  const marks = (root: HTMLElement) => ({
    list: root.querySelector(".tl-lines")?.hasAttribute("data-comment-motion"),
    moving: [
      ...root.querySelectorAll(".tl-lines > .tl-item[data-thread-motion] .tl-comment-body"),
    ].map((body) => body.textContent?.replace(/\n$/, "")),
  });

  test("entered with a thread resolved: nothing moves", async () => {
    const { root } = await open(rows, records, "comment", {
      threads: [{ kind: "thread", session_id: SID, root: "c0001", resolved_at: "t" }],
    });
    expect(itemOfBody(root, "一つ目").querySelector("[data-resolved]")).not.toBeNull();
    expect(marks(root)).toEqual({ list: false, moving: [] });
  });

  test("resolved by a push: its items move, the other thread's not; taken off, still marked", async () => {
    const { root, store } = await open(rows, records, "comment");
    expect(marks(root)).toEqual({ list: false, moving: [] });
    await act(() =>
      store.dispatch({
        type: "comment-thread/changed",
        thread: { kind: "thread", session_id: SID, root: "c0001", resolved_at: "t" },
      }),
    );
    expect(marks(root)).toEqual({ list: true, moving: ["一つ目"] });
    // Taken off again: it stays marked, to come back the same way.
    await act(() =>
      store.dispatch({
        type: "comment-thread/changed",
        thread: { kind: "thread", session_id: SID, root: "c0001" },
      }),
    );
    expect(marks(root)).toEqual({ list: true, moving: ["一つ目"] });
  });

  test("the resolved box turned: the resolved items move", async () => {
    const { root } = await open(rows, records, "comment", {
      threads: [{ kind: "thread", session_id: SID, root: "c0002", resolved_at: "t" }],
    });
    const resolvedBox = instanceOf(
      [...root.querySelectorAll(".tl-comments-head label")]
        .find((label) => label.textContent === "resolved")
        ?.querySelector("input"),
      HTMLInputElement,
      "resolved",
    );
    await act(() => resolvedBox.click());
    expect(marks(root)).toEqual({ list: true, moving: ["二つ目"] });
  });
});

// 保証内容 (DR-0062 §3、kawaz 2026-11-23): 本体に送信済みのコメント (キュー投入済み・到達済み・
// 到達未確認) のバブルは「返信」を持ち、送信するとそのコメントの cid への
// comment_add (冒頭テキストを持たない) になる。送信の順番待ち・btw のコメントと、
// 未送信コメントのバブルは「返信」を持たない。
describe("a reply to a comment sent (DR-0062 §3)", () => {
  test("a delivered comment's bubble carries 返信, and it adds a comment on that cid", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "一つ目" }]);
    const { root, adds } = await open(
      [...exchange(1), jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) }))],
      [comment({ cid: "c0001", status: "delivered", body: "一つ目", row_uuid: uuidOf("u", 2) })],
    );
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
    const item = instanceOf(bubble.closest(".tl-item"), HTMLElement, "the comment's item");
    await replyOn(item, "追記");
    expect(adds).toEqual([
      {
        anchor: { kind: "comment", cid: "c0001" },
        body: "追記",
        btw: false,
        attachments: [],
        sendNow: false,
      },
    ]);
  });

  test("one put in or not known carries 返信; one waiting its turn, a btw and an unsent one do not", async () => {
    const sent = { at: "2030-01-01T00:00:01.000Z", after_uuid: uuidOf("a", 1) };
    const records = [
      comment({ cid: "c0001", status: "sent", body: "入れた", sent }),
      comment({ cid: "c0002", status: "unconfirmed", body: "分からない", sent }),
      comment({ cid: "c0003", status: "sending", body: "順番待ち" }),
      comment({ cid: "c0004", status: "sent", body: "btw の質問", btw: true, sent }),
      comment({ cid: "c0005", status: "draft", body: "未送信" }),
    ];
    const { root } = await open([...exchange(1)], records, "comment");
    const hasReply = (body: string): boolean => {
      const holder = [...root.querySelectorAll(".tl-bubble-comment")].find(
        (node) => commentTextOf(node) === body,
      );
      if (holder === undefined) throw new Error(`no bubble of ${body}`);
      return holder.querySelector(".tl-comment-reply") !== null;
    };
    expect(["入れた", "分からない", "順番待ち", "btw の質問", "未送信"].map(hasReply)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

/** Opens the input's comment tab on `item` by its 返信, writes `text` and
 * presses the chosen side. */
async function replyOn(item: HTMLElement, text: string): Promise<void> {
  const reply = instanceOf(item.querySelector(".tl-comment-reply"), HTMLButtonElement, "返信");
  await act(() => reply.click());
  const root = item.closest(".session-view");
  if (!(root instanceof HTMLElement)) throw new Error("no session's screen around the item");
  await writeAndSubmit(root, text);
}

/** The session's input panel open under `root`, its comment tab chosen. */
function openForm(root: HTMLElement): HTMLElement {
  expect(chosenInputTab(root)).toBe("comment");
  return inputPanel(root);
}

/** Opens the input's comment tab on the answer of exchange 1 by its 返信. */
async function openReply(root: HTMLElement): Promise<void> {
  const reply = instanceOf(
    itemOf(root, uuidOf("a", 1)).querySelector(".tl-comment-reply"),
    HTMLButtonElement,
    "返信",
  );
  await act(() => reply.click());
}

const SIDE_CLASS = { btw: "send-split-btw", 後で: "send-split-later", 送る: "send-split-now" };

/** The side `label` of the panel's split button. */
function sideOf(float: HTMLElement, label: "btw" | "後で" | "送る"): HTMLButtonElement {
  return instanceOf(float.querySelector(`.${SIDE_CLASS[label]}`), HTMLButtonElement, label);
}

/** The text of the side chosen on the panel's split button. */
function chosenOf(float: HTMLElement): string | null | undefined {
  return float.querySelector('.send-split > [aria-current="true"]')?.textContent;
}

/** Writes `text` as the comment in the open panel and presses the chosen
 * side (it runs). */
async function writeAndSubmit(root: HTMLElement, text: string): Promise<void> {
  const float = openForm(root);
  const input = commentText(root);
  await act(() => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const run = instanceOf(
    float.querySelector('.send-split > [aria-current="true"]'),
    HTMLButtonElement,
    "the chosen side",
  );
  await act(async () => {
    run.click();
    await Promise.resolve();
  });
}

function itemOf(root: HTMLElement, uuid: string): HTMLElement {
  return instanceOf(
    root.querySelector(`[data-timeline-uuid="${uuid}"]`),
    HTMLElement,
    `the item of ${uuid}`,
  );
}

describe("a prompt of comments is the person's prompt still (DR-0062 §12)", () => {
  test("its first bubble carries ↑前 | 次↓, and the way back to the newest prompt is kept", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "一つ目" },
      { comment: "c0002", on: { kind: "msg_start_with", value: "answer 1" }, body: "二つ目" },
    ]);
    const { root } = await open([
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
    ]);
    const items = [...root.querySelectorAll(".tl-bubble-comment")].map((bubble) =>
      instanceOf(bubble.closest(".tl-item"), HTMLElement, "the comment's item"),
    );
    expect(items.map((item) => item.querySelector(".tl-item-prompt-steps") !== null)).toEqual([
      true,
      false,
    ]);
    const prev = instanceOf(
      items[0]?.querySelector(".tl-item-prompt-step"),
      HTMLButtonElement,
      "↑前",
    );
    expect(prev.disabled).toBe(false);
    // The newest prompt is the comments' row: the button stays for it.
    expect(root.querySelector(".tl-latest-prompt")).not.toBeNull();
  });
});

describe("which items carry 返信 (DR-0062 §3, §4, P2)", () => {
  test("a SendMessage carries 返信 and a comment on it names whom it tells; a say and a tool's call carry none", async () => {
    const sayRow = jsonl(
      assistantContentRow(
        [{ type: "tool_use", id: "toolu_s1", name: CCMSG_TOOLS.say, input: { text: "終わった" } }],
        { uuid: uuidOf("a", 7) },
      ),
    );
    const toolRow = jsonl(
      assistantContentRow([toolUseBlock("Grep", { pattern: "x" }, "toolu_g1")], {
        uuid: uuidOf("a", 8),
      }),
    );
    const sendRow = jsonl(
      assistantContentRow(
        [toolUseBlock("SendMessage", { to: "w1", summary: "直して", message: "全文" }, "toolu_m1")],
        { uuid: uuidOf("a", 9) },
      ),
    );
    const { root, adds } = await open([...exchange(1), toolRow, sendRow, sayRow, ...exchange(2)]);
    // DR-0062 §3: 返信 only on the items a person answers in a thread.
    expect(itemOf(root, uuidOf("a", 7)).querySelector(".tl-comment-reply")).toBeNull();
    // The tool's and the SendMessage's rows are in a fold: open it to reach
    // their items.
    const fold = instanceOf(root.querySelector(".tl-fold-group"), HTMLDetailsElement, "fold");
    await act(() => {
      fold.open = true;
      fold.dispatchEvent(new Event("toggle"));
    });
    expect(itemOf(root, uuidOf("a", 8)).querySelector(".tl-comment-reply")).toBeNull();
    await replyOn(itemOf(root, uuidOf("a", 9)), "それで進めて");
    expect(adds.map((add) => [add.anchor, add.body])).toEqual([
      [{ kind: "message", uuid: uuidOf("a", 9), msg_start_with: "直して" }, "それで進めて"],
    ]);
  });

  test("a block of a comment the daemon has no record of carries neither 返信 nor ✔️", async () => {
    const prompt = commentsPromptText([{ comment: "c0001", body: "掃除された" }]);
    const { root } = await open([
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
    ]);
    const bubble = instanceOf(root.querySelector(".tl-bubble-comment"), HTMLElement, "bubble");
    expect(bubble.querySelector(".tl-comment-reply")).toBeNull();
    expect(bubble.querySelector(".tl-comment-resolve")).toBeNull();
  });
});

describe("what the comment tab says when the comment is not sent (DR-0062 §11)", () => {
  test("kept and not put in: the panel stays, says why in words, and makes no second comment", async () => {
    const { root, adds } = await open([...exchange(1)], [], null, {
      sendReply: (items) => ({
        ok: true,
        results: items.map((item) =>
          item.kind === "comment"
            ? {
                kind: "comment" as const,
                id: item.cid,
                outcome: "not_delivered" as const,
                reason: "no_module" as const,
              }
            : {
                kind: "draft" as const,
                id: item.id,
                outcome: "not_delivered" as const,
                reason: "no_module" as const,
              },
        ),
      }),
    });
    const answer = itemOf(root, uuidOf("a", 1));
    await replyOn(answer, "ここは?");
    const failure = commentFailure(root);
    expect(failure).toContain("届けられなかった");
    expect(failure).toContain("plugin を更新して");
    expect(failure).not.toContain("no_module");
    const submit = instanceOf(
      openForm(root).querySelector('.send-split > [aria-current="true"]'),
      HTMLButtonElement,
      "送る",
    );
    expect(submit.getAttribute("aria-disabled")).toBe("true");
    expect(adds).toHaveLength(1);
  });

  test("no answer: it says to look at the list, and the same text is not asked again", async () => {
    const { root, adds } = await open([...exchange(1)], [], null, {
      addReply: () => ({
        ok: false,
        error: { code: "request_timeout", msg: "no reply within 60000 ms" },
      }),
    });
    const answer = itemOf(root, uuidOf("a", 1));
    await replyOn(answer, "ここは?");
    const failure = commentFailure(root);
    expect(failure).toContain("返事が来なかった");
    expect(failure).toContain("一覧で確かめる");
    expect(failure).not.toContain("no reply");
    await writeAndSubmit(root, "ここは?");
    expect(adds).toHaveLength(1);
    // Other text is a comment of its own.
    await writeAndSubmit(root, "ここは? (書き直し)");
    expect(adds).toHaveLength(2);
  });
});

// 保証内容 (DR-0062 §3、kawaz 2026-11-24): パネルを閉じる手段は右上の ✕ と Esc (と外側の
// クリック) で、「やめる」ボタンは無い。閉じても comment のタブの書きかけ (本文と添付) は
// 対象ごとにページ内メモリで保持し、同じ対象で開き直すと続きから書ける。別の対象に切り替えて
// 戻っても、main のタブへ移って戻っても残る。空で閉じると何も残らず、保存に成功すると削除され、
// 保存に失敗すると残る。localStorage には書き込まない。
describe("what the comment tab held is kept for its target", () => {
  function inputOf(root: HTMLElement): HTMLTextAreaElement {
    return commentText(root);
  }
  async function write(root: HTMLElement, text: string): Promise<void> {
    const input = inputOf(root);
    await act(() => {
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function closeBy(root: HTMLElement, way: "✕" | "Esc"): Promise<void> {
    if (way === "✕") {
      const close = inputClose(root);
      await act(() => close.click());
    } else {
      await act(() => {
        inputOf(root).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
    }
    expect(inputPanelOf(root)).toBeNull();
  }
  async function openOn(root: HTMLElement, n: number): Promise<void> {
    const reply = instanceOf(
      itemOf(root, uuidOf("a", n)).querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "返信",
    );
    await act(() => reply.click());
  }

  test("there is no やめる: the panel is closed by its ✕", async () => {
    const { root } = await open([...exchange(1)]);
    await openReply(root);
    const labels = [...openForm(root).querySelectorAll("button")].map(
      (b) => b.getAttribute("aria-label") ?? b.textContent ?? "",
    );
    expect(labels.some((label) => label.includes("やめる") || label === "閉じる")).toBe(false);
    expect(labels).toContain("入力欄を閉じる");
  });

  test("closed by ✕ or Esc and opened again, it goes on from what was written", async () => {
    // open() gives the page an empty localStorage: nothing is written to it.
    const { root } = await open([...exchange(1)]);
    await openReply(root);
    await write(root, "書きかけ");
    await closeBy(root, "✕");
    await openReply(root);
    expect(inputOf(root).value).toBe("書きかけ");
    await write(root, "書きかけの続き");
    await closeBy(root, "Esc");
    await openReply(root);
    expect(inputOf(root).value).toBe("書きかけの続き");
    expect(localStorage.length).toBe(0);
  });

  // 開いたままのパネルで別の吹き出しの「返信」を押すと、パネルは開いたままその相手に
  // 切り替わる (「返信」はパネルを開く操作で、パネルの外のクリックとして閉じない)。
  test("another bubble's 返信 switches the open panel to it, leaving this one's text, and each comes back on its own", async () => {
    const { root } = await open([...exchange(1), ...exchange(2)]);
    await openOn(root, 1);
    await write(root, "一つ目へ");
    // The panel's own listeners for a press outside it are on by now.
    await act(() => settled());
    await openOn(root, 2);
    expect(openForm(root).querySelector(".tl-comment-quote")?.textContent).toBe("answer 2");
    expect(inputOf(root).value).toBe("");
    expect(document.activeElement).toBe(inputOf(root));
    await write(root, "二つ目へ");
    await openOn(root, 1);
    expect(inputOf(root).value).toBe("一つ目へ");
    await openOn(root, 2);
    expect(inputOf(root).value).toBe("二つ目へ");
  });

  test("gone to the main tab and back by 返信, it goes on from what was written; main's text is its own", async () => {
    const { root } = await open([...exchange(1)]);
    await openOn(root, 1);
    await write(root, "コメントの書きかけ");
    await act(() => inputTab(root, "main")?.click());
    const main = instanceOf(
      inputPanel(root).querySelector("textarea"),
      HTMLTextAreaElement,
      "main's text",
    );
    expect(main.getAttribute("aria-label")).not.toBe("コメントの本文");
    expect(main.value).toBe("");
    // Nothing to comment on is chosen: the comment tab cannot be pressed.
    expect(inputTab(root, "comment")?.getAttribute("aria-disabled")).toBe("true");
    await openOn(root, 1);
    expect(inputOf(root).value).toBe("コメントの書きかけ");
  });

  test("closed empty, nothing is kept", async () => {
    const { root } = await open([...exchange(1)]);
    await openReply(root);
    await write(root, "書いて");
    await write(root, "");
    await closeBy(root, "✕");
    await openReply(root);
    expect(inputOf(root).value).toBe("");
  });

  test("a comment kept from it forgets it; one refused keeps it", async () => {
    let refuse = true;
    const { root, adds } = await open([...exchange(1)], [], null, {
      addReply: (added) =>
        refuse
          ? { ok: false, error: { code: "state_not_writable", msg: "no" } }
          : { ok: true, comment: added },
    });
    await openReply(root);
    await act(() => sideOf(openForm(root), "後で").click());
    await writeAndSubmit(root, "溜める");
    expect(adds).toHaveLength(1);
    await closeBy(root, "✕");
    await openReply(root);
    expect(inputOf(root).value).toBe("溜める");
    refuse = false;
    await act(() => sideOf(openForm(root), "後で").click());
    await writeAndSubmit(root, "溜める");
    expect(inputPanelOf(root)).toBeNull();
    await openReply(root);
    expect(inputOf(root).value).toBe("");
  });
});

// 保証内容 (DR-0062 §3、kawaz 2026-12-02): 書きかけが残っていて、comment のタブが今そこに
// 書いていない吹き出しの「返信」は、閉じた FAB の下書きと同じ表示 (tl-comment-reply-draft
// クラスと FAB の title) を付ける。そこに書いている間・空にして閉じた後・保存に成功した後は
// 表示せず、書きかけの無い別の対象の「返信」にも表示しない。
describe("返信 shows what is written on its bubble and left", () => {
  function replyOf(root: HTMLElement, n: number): HTMLButtonElement {
    return instanceOf(
      itemOf(root, uuidOf("a", n)).querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "返信",
    );
  }
  function drafted(button: HTMLButtonElement): boolean {
    return button.classList.contains("tl-comment-reply-draft");
  }
  async function write(root: HTMLElement, text: string): Promise<void> {
    const input = commentText(root);
    await act(() => {
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function close(root: HTMLElement): Promise<void> {
    const button = inputClose(root);
    await act(() => button.click());
    expect(inputPanelOf(root)).toBeNull();
  }

  test("left with text on it, its 返信 (only) shows so; written on, it does not", async () => {
    const { root } = await open([...exchange(1), ...exchange(2)]);
    expect(drafted(replyOf(root, 1))).toBe(false);
    expect(replyOf(root, 1).title).toBe("このバブルにコメントする");
    await act(() => replyOf(root, 1).click());
    await write(root, "書きかけ");
    expect(drafted(replyOf(root, 1))).toBe(false);
    await close(root);
    expect(drafted(replyOf(root, 1))).toBe(true);
    expect(replyOf(root, 1).title).toBe("書きかけの下書きがあります");
    expect(replyOf(root, 1).getAttribute("aria-label")).toBe("返信");
    expect(drafted(replyOf(root, 2))).toBe(false);
    // The tab writes on another target: this one's 返信 still shows its draft.
    await act(() => replyOf(root, 2).click());
    expect(drafted(replyOf(root, 1))).toBe(true);
    expect(drafted(replyOf(root, 2))).toBe(false);
  });

  test("emptied and closed, it shows nothing", async () => {
    const { root } = await open([...exchange(1)]);
    await act(() => replyOf(root, 1).click());
    await write(root, "書きかけ");
    await close(root);
    expect(drafted(replyOf(root, 1))).toBe(true);
    await act(() => replyOf(root, 1).click());
    await write(root, "");
    await close(root);
    expect(drafted(replyOf(root, 1))).toBe(false);
    expect(replyOf(root, 1).title).toBe("このバブルにコメントする");
  });

  test("sent from the tab opened on it again, it shows nothing", async () => {
    const { root, adds } = await open([...exchange(1)]);
    await act(() => replyOf(root, 1).click());
    await write(root, "書きかけ");
    await close(root);
    expect(drafted(replyOf(root, 1))).toBe(true);
    await act(() => replyOf(root, 1).click());
    await writeAndSubmit(root, "送る");
    expect(adds).toHaveLength(1);
    expect(inputPanelOf(root)).toBeNull();
    expect(drafted(replyOf(root, 1))).toBe(false);
  });
});

// 保証内容 (DR-0062 §3、§11、kawaz 2026-11-24): comment のタブの「送る」は、溜めた未送信
// コメントと FAB 下書き (btw のコメント・到達未確認の下書きは除く) を書いた時刻順に
// 送信し、新規コメントを末尾に置く (1 つの queue_send)。「後で」は保存のみで何も送信せず、
// btw はそのコメント 1 件のみを send_now で質問する。先行するものを届けられなければ、新規
// コメントも送信せずに未送信に戻り、パネルは理由を表示して残る。
describe("the comment tab's 送る takes along everything stocked", () => {
  const stockedComments = (): CommentRecord[] => [
    comment({ cid: "c0001", body: "溜めた", updated_at: "v1" }),
    comment({ cid: "c0002", body: "btw の残り", btw: true, updated_at: "v2" }),
    comment({
      cid: "c0003",
      body: "後で溜めた",
      written: { at: "2030-01-01T00:00:09.000Z", after_uuid: uuidOf("a", 1) },
      updated_at: "v3",
    }),
  ];
  const stockedDrafts = (): PromptDraftRecord[] => [
    {
      kind: "draft",
      id: "d1",
      session_id: SID,
      written: { at: "2030-01-01T00:00:05.000Z" },
      updated_at: "dv1",
      text: "下書き",
      attachments: [],
      status: "queued",
    },
    {
      kind: "draft",
      id: "d2",
      session_id: SID,
      written: { at: "2030-01-01T00:00:06.000Z" },
      updated_at: "dv2",
      text: "届いたか分からない",
      attachments: [],
      status: "unconfirmed",
    },
  ];

  test("送る sends the stocked ones in the order written, the new comment last", async () => {
    const { root, adds, sends } = await open([...exchange(1)], stockedComments(), null, {
      drafts: stockedDrafts(),
    });
    await replyOn(itemOf(root, uuidOf("a", 1)), "いま書いた");
    expect(adds.map((add) => [add.body, add.sendNow])).toEqual([["いま書いた", false]]);
    expect(sends).toEqual([
      [
        { kind: "comment", cid: "c0001", seen_updated_at: "v1" },
        { kind: "draft", id: "d1", seen_updated_at: "dv1" },
        { kind: "comment", cid: "c0003", seen_updated_at: "v3" },
        { kind: "comment", cid: "c9999", seen_updated_at: "2030-01-01T00:00:00.000Z" },
      ],
    ]);
    expect(inputPanelOf(root)).toBeNull();
  });

  test("後で only keeps the comment, and btw asks it alone", async () => {
    const { root, adds, sends } = await open([...exchange(1)], stockedComments(), null, {
      drafts: stockedDrafts(),
    });
    await openReply(root);
    await act(() => sideOf(openForm(root), "後で").click());
    await writeAndSubmit(root, "溜める");
    await openReply(root);
    await act(() => sideOf(openForm(root), "btw").click());
    await writeAndSubmit(root, "聞く");
    expect(adds.map((add) => [add.body, add.btw, add.sendNow])).toEqual([
      ["溜める", false, false],
      ["聞く", true, true],
    ]);
    expect(sends).toEqual([]);
  });

  // 2 つの op の 1 つ目 (保存) が通って 2 つ目 (送る) の返事が来なかった時: コメントは保存
  // されて未送信のまま溜まっている。パネルは書いた文を残して保存したことと理由を言い、
  // 同じ文ではもう一度保存しない (同じコメントを 2 つ作らない)。
  test("kept and the send lost: the panel keeps the text, says it was kept, and makes no second", async () => {
    const { root, adds, sends } = await open([...exchange(1)], [], null, {
      sendReply: () => {
        throw new Error("connection closed");
      },
    });
    await replyOn(itemOf(root, uuidOf("a", 1)), "いま書いた");
    expect(sends).toHaveLength(1);
    const float = openForm(root);
    expect(commentFailure(root)).toContain("保存した");
    const input = formInput(float);
    expect(input.value).toBe("いま書いた");
    await writeAndSubmit(root, "いま書いた");
    expect(adds).toHaveLength(1);
  });

  test("one before it not put in: the new comment is not sent either, and the panel says why", async () => {
    const { root, sends } = await open([...exchange(1)], stockedComments(), null, {
      drafts: stockedDrafts(),
      sendReply: (items) => ({
        ok: true,
        results: items.map((item) =>
          item.kind === "comment"
            ? {
                kind: "comment" as const,
                id: item.cid,
                outcome: "not_delivered" as const,
                reason: "dialog" as const,
              }
            : {
                kind: "draft" as const,
                id: item.id,
                outcome: "not_delivered" as const,
                reason: "dialog" as const,
              },
        ),
      }),
    });
    await replyOn(itemOf(root, uuidOf("a", 1)), "いま書いた");
    expect(sends).toHaveLength(1);
    const failure = commentFailure(root);
    expect(failure).toContain("保存した");
    expect(failure).toContain("届けられなかった");
  });
});

describe("the 💬 filter, outside the window and from an item's 💬 (DR-0062 §12, §13)", () => {
  test("a delivered comment whose row is not read is drawn from its record", async () => {
    const delivered = comment({
      cid: "c0001",
      status: "delivered",
      body: "前に届いた",
      sent: { at: "2029-12-31T00:00:00.000Z", after_uuid: "older-row" },
      row_uuid: "older-row",
    });
    const { root } = await open([...exchange(1)], [delivered], "comment");
    const bodies = [...root.querySelectorAll(".tl-bubble-comment")].map((bubble) =>
      commentTextOf(bubble),
    );
    expect(bodies).toEqual(["前に届いた"]);
    expect(root.querySelector(".tl-filter-empty")).toBeNull();
  });

  test("「コメントはありません」 when every comment there is of a resolved thread", async () => {
    const delivered = comment({
      cid: "c0001",
      status: "delivered",
      sent: { at: "2029-12-31T00:00:00.000Z", after_uuid: "older-row" },
      row_uuid: "older-row",
    });
    const { root } = await open([...exchange(1)], [delivered], "comment", {
      threads: [{ kind: "thread", session_id: SID, root: "c0001", resolved_at: "t" }],
    });
    expect(root.querySelector(".tl-filter-empty")?.textContent).toBe("コメントはありません");
  });

  // 保証内容 (DR-0062 §6、kawaz 2026-11-24): 解決済みスレッドに新しい記録 (ユーザ返信、
  // エージェント返信、btw の回答) が付くと daemon が解決を解除して配信する。到達するとそのスレッドは
  // 💬 フィルタの既定一覧に戻る (付いた記録と一緒に)。
  test("a resolved thread the daemon opens again for a new record comes back to the filter", async () => {
    const delivered = comment({
      cid: "c0001",
      status: "delivered",
      sent: { at: "2029-12-31T00:00:00.000Z", after_uuid: "older-row" },
      row_uuid: "older-row",
    });
    const { root, store } = await open([...exchange(1)], [delivered], "comment", {
      threads: [{ kind: "thread", session_id: SID, root: "c0001", resolved_at: "t" }],
    });
    expect(root.querySelector(".tl-filter-empty")).not.toBeNull();
    await act(() => {
      store.dispatch({
        type: "comment/changed",
        comment: comment({
          cid: "c0002",
          body: "解決の後の返信",
          anchor: { kind: "comment", cid: "c0001" },
        }),
      });
      store.dispatch({
        type: "comment-thread/changed",
        thread: { kind: "thread", session_id: SID, root: "c0001" },
      });
    });
    expect(root.querySelector(".tl-filter-empty")).toBeNull();
    expect(root.querySelector("[data-resolved]")).toBeNull();
    const bodies = [...root.querySelectorAll(".tl-bubble-comment")].map((bubble) =>
      commentTextOf(bubble),
    );
    expect(bodies).toContain("解決の後の返信");
  });

  test("an item's 💬 keeps the position and selects its comments in the filter", async () => {
    const onAnswer = comment({ cid: "c0001", body: "答えに" });
    const onQuestion = comment({
      cid: "c0002",
      body: "問いに",
      anchor: { kind: "message", uuid: uuidOf("u", 1), msg_start_with: "question 1" },
    });
    const { root, store } = await open([...exchange(1)], [onAnswer, onQuestion]);
    // The person stands at the question.
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID, position: uuidOf("u", 1) },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    const mark = instanceOf(
      itemOf(root, uuidOf("a", 1)).querySelector(".tl-item-comments"),
      HTMLAnchorElement,
      "💬",
    );
    expect(mark.getAttribute("href")).toContain("filter=comment");
    expect(mark.getAttribute("href")).toContain(uuidOf("u", 1));
    await act(() => {
      mark.dispatchEvent(new MouseEvent("click", { bubbles: false, cancelable: true }));
    });
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID, filter: "comment" },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    const selected = [...root.querySelectorAll(".tl-bubble-comment[data-comment-selected]")].map(
      (bubble) => commentTextOf(bubble),
    );
    expect(selected).toEqual(["答えに"]);
  });
});

describe("the agent's replies (comment_reply)", () => {
  const RECORDED = (replied: string, cid: string) =>
    `${replied} (「ここは?」) への返信を記録した。この返信の cid は ${cid} (人がこれに返信すると "on":"comment:${cid}" で届く)`;
  /** The rows of a `comment_reply` call `n` answering `replied` as `cid`. */
  const replyRows = (n: number, replied: string, cid: string, body: string) => [
    jsonl(
      assistantContentRow(
        [toolUseBlock(CCMSG_TOOLS.comment_reply, { cid: replied, body }, `toolu_r${String(n)}`)],
        { uuid: uuidOf("a", 700 + n), timestamp: "2030-01-01T00:00:05.000Z" },
      ),
    ),
    jsonl(
      userContentRow(
        [
          {
            type: "tool_result",
            tool_use_id: `toolu_r${String(n)}`,
            content: RECORDED(replied, cid),
          },
        ],
        { uuid: uuidOf("u", 700 + n), timestamp: "2030-01-01T00:00:05.000Z" },
      ),
    ),
  ];
  const delivered = comment({
    cid: "c0001",
    status: "delivered",
    row_uuid: uuidOf("u", 2),
    body: "ここは?",
    sent: { at: "2030-01-01T00:00:01.000Z" },
  });
  const kept = (cid: string, replied: string): CommentRecord => ({
    kind: "comment",
    author: "agent",
    cid,
    session_id: SID,
    anchor: { kind: "comment", cid: replied },
    body_start: "外の返信の先頭",
    written: { at: "2030-01-01T00:00:05.000Z" },
    updated_at: "2030-01-01T00:00:05.000Z",
    tool_use_id: "toolu_x",
  });

  /** The 💬 filter's items as they stand (by data-thread-order), each by
   * the body of its bubble, with "|" before one a line stands above. */
  const placed = (root: HTMLElement): string[] =>
    [...root.querySelectorAll(".tl-lines > .tl-item[data-thread-order]")]
      .map((item) => ({
        order: Number(item.getAttribute("data-thread-order")),
        text:
          (item.hasAttribute("data-thread-sep") ? "|" : "") +
          (commentTextOf(item) ??
            item.querySelector(".tl-bubble-comment-reply strong")?.textContent ??
            "?"),
      }))
      .sort((a, b) => a.order - b.order)
      .map((item) => item.text);

  // DR-0062 §12 (kawaz 2026-11-24): 返信で言い切った後の応答 (1 行で nothing_to_reply を
  // 返すのみ) は、同じコメントへの 2 つ目のバブルにせず、fold 内の項目にする。
  test("a one-line nothing_to_reply after the reply folds as an item; a longer body stays a bubble", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "ここは?" },
    ]);
    const done = (n: number, text: string) =>
      jsonl(
        assistantContentRow([{ type: "text", text }], {
          uuid: uuidOf("a", 800 + n),
          timestamp: "2030-01-01T00:00:06.000Z",
        }),
      );
    const lines = (text: string) => [
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
      ...replyRows(1, "c0001", "c0011", "**返信 c0011**"),
      done(1, text),
    ];
    const records = [delivered, kept("c0011", "c0001")];

    const folded = await open(lines("\n`nothing_to_reply`。\n"), records);
    expect(folded.root.querySelector(".tl-bubble-comment-reply strong")?.textContent).toBe(
      "返信 c0011",
    );
    // No bubble for it: a fold of one item stands after the reply.
    expect(
      folded.root.querySelectorAll(".tl-bubble-assistant:not(.tl-bubble-comment-reply)"),
    ).toHaveLength(1);
    const group = instanceOf(
      [...folded.root.querySelectorAll("details.tl-fold-group")].at(-1),
      HTMLDetailsElement,
      "the fold after the reply",
    );
    expect(group.querySelector(":scope > summary")?.textContent).toBe("1 items");
    await act(() => {
      group
        .querySelector(":scope > summary")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const item = instanceOf(
      group.querySelector(`[data-timeline-uuid="${uuidOf("a", 801)}"]`),
      HTMLElement,
      "the done response's row in the fold",
    );
    expect(item.querySelector(".tl-bubble")).toBeNull();
    expect(item.querySelector(".tl-fold-label")?.textContent).toBe("assistant: nothing_to_reply");

    const spoken = await open(lines("nothing_to_reply\nあと 1 点、xx も直した。"), records);
    const bubble = spoken.root.querySelector(
      `[data-timeline-uuid="${uuidOf("a", 801)}"] .tl-bubble-assistant`,
    );
    expect(bubble?.textContent).toContain("xx も直した");
    expect(spoken.root.querySelector(".tl-bubble-comment-reply strong")?.textContent).toBe(
      "返信 c0011",
    );
  });

  // DR-0062 §13、P10、kawaz 2026-11-23: 💬 フィルタはスレッドごとに並べ、スレッドの間に
  // 区切り線を引く。TL の通常表示は transcript 順のまま (並びの位置を持たない)。
  test("under the 💬 filter, 3 comments sent together and their 3 replies stand by thread, lines between", async () => {
    const prompt = commentsPromptText(
      ["c0001", "c0002", "c0003"].map((cid) => ({
        comment: cid,
        on: { kind: "msg_start_with" as const, value: "answer 1" },
        body: `コメント ${cid}`,
      })),
    );
    const records = ["c0001", "c0002", "c0003"].map((cid) =>
      comment({ cid, status: "delivered", body: `コメント ${cid}`, row_uuid: uuidOf("u", 2) }),
    );
    const lines = [
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
      ...replyRows(1, "c0001", "c0011", "**返信 c0011**"),
      ...replyRows(2, "c0002", "c0012", "**返信 c0012**"),
      ...replyRows(3, "c0003", "c0013", "**返信 c0013**"),
    ];
    const kepts = [kept("c0011", "c0001"), kept("c0012", "c0002"), kept("c0013", "c0003")];
    const { root } = await open(lines, [...records, ...kepts], "comment");
    expect(placed(root)).toEqual([
      "コメント c0001",
      "返信 c0011",
      "|コメント c0002",
      "返信 c0012",
      "|コメント c0003",
      "返信 c0013",
    ]);
    // The Timeline without a filter keeps the transcript's order: no place.
    const plain = await open(lines, [...records, ...kepts]);
    expect(plain.root.querySelector("[data-thread-order], [data-thread-sep]")).toBeNull();
  });

  // DR-0062 §13 (kawaz 2026-11-24): 💬 フィルタはユーザコメントのみを並べ、エージェント
  // 返信は選択したスレッドでのみ表示する。ユーザコメントをクリックする (キーボードでも) とそのスレッドを
  // 選択し、別のスレッドを選択すると前のスレッドの返信は非表示になる。スレッドの間に区切り線がある。
  test("only the person's comments by default; one pressed opens its thread, another closes it", async () => {
    const prompt = commentsPromptText(
      ["c0001", "c0002", "c0003"].map((cid) => ({
        comment: cid,
        on: { kind: "msg_start_with" as const, value: "answer 1" },
        body: `コメント ${cid}`,
      })),
    );
    const records = ["c0001", "c0002", "c0003"].map((cid) =>
      comment({ cid, status: "delivered", body: `コメント ${cid}`, row_uuid: uuidOf("u", 2) }),
    );
    const lines = [
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
      ...replyRows(1, "c0001", "c0011", "**返信 c0011**"),
      ...replyRows(2, "c0002", "c0012", "**返信 c0012**"),
      ...replyRows(3, "c0003", "c0013", "**返信 c0013**"),
    ];
    const kepts = [kept("c0011", "c0001"), kept("c0012", "c0002"), kept("c0013", "c0003")];
    const { root } = await open(lines, [...records, ...kepts], "comment");
    const itemOf = (text: string): HTMLElement =>
      instanceOf(
        [...root.querySelectorAll(".tl-lines > .tl-item[data-thread-order]")].find(
          (item) =>
            (commentTextOf(item) ??
              item.querySelector(".tl-bubble-comment-reply strong")?.textContent ??
              "") === text,
        ),
        HTMLElement,
        text,
      );
    const open3 = () =>
      ["返信 c0011", "返信 c0012", "返信 c0013"].filter((text) =>
        itemOf(text).hasAttribute("data-thread-open"),
      );
    // The agent's side is marked and no thread is open: the CSS hides them.
    for (const text of ["返信 c0011", "返信 c0012", "返信 c0013"]) {
      expect(itemOf(text).hasAttribute("data-comment-agent")).toBe(true);
    }
    expect(open3()).toEqual([]);
    // A line above each thread but the first, on its person's comment.
    expect(
      ["コメント c0001", "コメント c0002", "コメント c0003"].map((text) =>
        itemOf(text).hasAttribute("data-thread-sep"),
      ),
    ).toEqual([false, true, true]);
    // A press of the comment (its text, not a control) opens its thread.
    await act(() => {
      itemOf("コメント c0002")
        .querySelector(".tl-comment-body")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(open3()).toEqual(["返信 c0012"]);
    // From the keyboard and assistive technology: the head's 「💬 コメント」 is
    // the thread's disclosure button (Enter / Space press it); the item itself
    // is not a control.
    const third = itemOf("コメント c0003");
    expect(third.hasAttribute("tabindex")).toBe(false);
    expect(third.hasAttribute("role")).toBe(false);
    const toggle = instanceOf(
      third.querySelector(".tl-comment-on > button.tl-comment-label"),
      HTMLButtonElement,
      "💬 コメント",
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(() => toggle.click());
    expect(open3()).toEqual(["返信 c0013"]);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // A press on a control in the bubble (its 返信) selects nothing.
    const replyButton = instanceOf(
      itemOf("コメント c0001").querySelector(".tl-comment-reply"),
      HTMLButtonElement,
      "返信",
    );
    await act(() => {
      replyButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(open3()).toEqual(["返信 c0013"]);
  });

  // DR-0062 §13 (kawaz 2026-11-24): 項目の 💬 から遷移した場合は、その項目のコメントスレッドが
  // 展開された (返信が表示された) 状態で、他の項目のコメントスレッドは閉じている。
  test("come by an item's 💬: the threads of its comments are open, another item's not", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "答えに" },
      { comment: "c0002", on: { kind: "msg_start_with", value: "question 1" }, body: "問いに" },
    ]);
    const records = [
      comment({ cid: "c0001", status: "delivered", body: "答えに", row_uuid: uuidOf("u", 2) }),
      comment({
        cid: "c0002",
        status: "delivered",
        body: "問いに",
        row_uuid: uuidOf("u", 2),
        anchor: { kind: "message", uuid: uuidOf("u", 1), msg_start_with: "question 1" },
      }),
      kept("c0011", "c0001"),
      kept("c0012", "c0002"),
    ];
    const lines = [
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
      ...replyRows(1, "c0001", "c0011", "**返信 c0011**"),
      ...replyRows(2, "c0002", "c0012", "**返信 c0012**"),
    ];
    const { root, store } = await open(lines, records);
    const mark = instanceOf(
      itemOf(root, uuidOf("a", 1)).querySelector(".tl-item-comments"),
      HTMLAnchorElement,
      "💬",
    );
    await act(() => {
      mark.dispatchEvent(new MouseEvent("click", { bubbles: false, cancelable: true }));
    });
    await act(() =>
      store.dispatch({
        type: "locator/changed",
        locator: { view: "timeline", sid: SID, filter: "comment" },
        sidebar: EMPTY_SIDEBAR_URL,
      }),
    );
    const opened = [...root.querySelectorAll(".tl-lines > .tl-item[data-comment-agent]")].map(
      (item) => [
        item.querySelector(".tl-bubble-comment-reply strong")?.textContent,
        item.hasAttribute("data-thread-open"),
      ],
    );
    expect(opened).toEqual([
      ["返信 c0011", true],
      ["返信 c0012", false],
    ]);
  });

  // 保証内容 (DR-0062 §13、kawaz 2026-11-24): 返信への返信はスレッド内に並び、未送信の返信は
  // スレッドから分離して最下部に、手前に区切り線を引いて並ぶ。下にあってもヘッダ行で返信先と元の位置への
  // ボタンが分かる。非表示のスレッドは区切り線を残さない。
  test("a reply to a reply stands in its thread, an unsent reply at the bottom; a hidden thread leaves no line", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "一つ目" },
      { comment: "c0002", on: { kind: "msg_start_with", value: "answer 1" }, body: "二つ目" },
    ]);
    const records: CommentRecord[] = [
      comment({ cid: "c0001", status: "delivered", body: "一つ目", row_uuid: uuidOf("u", 2) }),
      comment({ cid: "c0002", status: "delivered", body: "二つ目", row_uuid: uuidOf("u", 2) }),
      kept("c0011", "c0001"),
      comment({
        cid: "c0021",
        body: "返信への返信 (未送信)",
        anchor: { kind: "comment", cid: "c0011" },
        written: { at: "2030-01-01T00:00:09.000Z" },
      }),
    ];
    const { root } = await open(
      [
        ...exchange(1),
        jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
        ...replyRows(1, "c0001", "c0011", "**返信 c0011**"),
      ],
      records,
      "comment",
    );
    expect(placed(root)).toEqual(["一つ目", "返信 c0011", "|二つ目", "|返信への返信 (未送信)"]);
    const unsent = instanceOf(
      root.querySelector(".tl-bubble-comment[data-unsent]"),
      HTMLElement,
      "the unsent reply",
    );
    expect(unsent.querySelector(".tl-comment-reply-to")?.textContent).toBe("↩ c0011 への返信");
    expect(unsent.querySelector(".tl-comment-place")?.textContent).toBe("コメントした場所へ");
    // Without sent, the unsent reply shows alone, with no line, and the
    // threads (all sent) are hidden with their lines.
    const sentBox = instanceOf(
      [...root.querySelectorAll(".tl-comments-head label")]
        .find((label) => label.textContent === "sent")
        ?.querySelector("input"),
      HTMLInputElement,
      "sent",
    );
    await act(() => sentBox.click());
    expect(placed(root)).toEqual(["一つ目", "返信 c0011", "二つ目", "返信への返信 (未送信)"]);
  });

  test("a call recorded is the reply's bubble, and its 返信 answers the reply", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "ここは?" },
    ]);
    const { root, adds } = await open(
      [
        ...exchange(1),
        jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
        ...replyRows(1, "c0001", "c0002", "そう、**undefined** を返す"),
      ],
      [delivered, kept("c0002", "c0001")],
    );
    const bubble = instanceOf(
      root.querySelector(".tl-bubble-comment-reply"),
      HTMLElement,
      "the reply's bubble",
    );
    expect(bubble.querySelector(".tl-comment-reply-head")?.textContent).toContain("c0001 への返信");
    expect(bubble.querySelector(".tl-comment-reply-head .tl-comment-quote")?.textContent).toBe(
      "ここは?",
    );
    expect(bubble.querySelector("strong")?.textContent).toBe("undefined");
    expect(bubble.closest(".tl-item")?.getAttribute("data-notif")).toBe("comment");
    const place = instanceOf(
      bubble.querySelector(".tl-comment-place"),
      HTMLButtonElement,
      "元のコメントへ",
    );
    expect(place.textContent).toBe("元のコメントへ");
    const item = instanceOf(bubble.closest(".tl-item"), HTMLElement, "the reply's item");
    await replyOn(item, "ありがとう");
    expect(adds).toEqual([
      {
        anchor: { kind: "comment", cid: "c0002" },
        body: "ありがとう",
        attachments: [],
        btw: false,
        sendNow: false,
      },
    ]);
  });

  // DR-0062 §12 (kawaz 2026-11-24): 返信の続き (それに返信したユーザコメント) と返信の間に別の
  // 項目が挟まっている場合のみ、返信バブルの下端中央に「↓続きへ↓」を表示し、クリックすると続きの
  // 行へ移動する。すぐ下に続きがある場合・続きが無い場合は表示しない。続きが 2 つあれば古い方へ移動する。
  // DR-0062 §13 (kawaz 2026-11-24): スレッドの 2 つ目のユーザコメント (返信への返信) を持つ
  // 並び。先頭をクリックすると開き、もう一度クリックすると閉じる。2 つ目をクリックしても閉じない。開いたスレッドの
  // 項目は高さを制限せず、閉じたスレッドのユーザコメントは本文テキストのみを高さ制限する。連番「1 / 2」。
  describe("a thread of two of the person's comments", () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "一つ目" },
    ]);
    const second = commentsPromptText([
      { comment: "c0021", on: { kind: "comment", value: "c0011" }, body: "二つ目" },
    ]);
    const lines = [
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
      ...replyRows(1, "c0001", "c0011", "**返信 c0011**"),
      ...exchange(3),
      jsonl(userContentRow(second, { uuid: uuidOf("u", 4) })),
    ];
    const records = [
      comment({
        cid: "c0001",
        status: "delivered",
        body: "一つ目",
        row_uuid: uuidOf("u", 2),
        sent: { at: "2030-01-01T00:00:01.000Z" },
      }),
      kept("c0011", "c0001"),
      comment({
        cid: "c0021",
        status: "delivered",
        body: "二つ目",
        anchor: { kind: "comment", cid: "c0011" },
        row_uuid: uuidOf("u", 4),
        sent: { at: "2030-01-01T00:00:09.000Z" },
      }),
    ];
    const itemWith = (root: HTMLElement, text: string): HTMLElement =>
      instanceOf(
        [...root.querySelectorAll(".tl-lines > .tl-item")].find(
          (item) =>
            (commentTextOf(item) ??
              item.querySelector(".tl-bubble-comment-reply strong")?.textContent ??
              "") === text,
        ),
        HTMLElement,
        text,
      );
    const press = (item: HTMLElement) =>
      act(() => {
        item
          .querySelector(".tl-comment-body")
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

    test("the first comment pressed opens the thread, pressed again closes it; the second does not close it", async () => {
      const { root } = await open(lines, records, "comment");
      const reply = () => itemWith(root, "返信 c0011").hasAttribute("data-thread-open");
      expect(reply()).toBe(false);
      await press(itemWith(root, "一つ目"));
      expect(reply()).toBe(true);
      await press(itemWith(root, "二つ目"));
      expect(reply()).toBe(true);
      await press(itemWith(root, "一つ目"));
      expect(reply()).toBe(false);
      // The head's disclosure button does the same, and says the state.
      const toggle = instanceOf(
        itemWith(root, "一つ目").querySelector("button.tl-comment-label"),
        HTMLButtonElement,
        "💬 コメント",
      );
      // The heads, as assistive technology reads them: a button with its
      // state, or a label.
      const heads = () =>
        ["一つ目", "二つ目"].map((text) => {
          const head = itemWith(root, text).querySelector(".tl-comment-on > .tl-comment-label");
          return head instanceof HTMLButtonElement
            ? `button ${head.getAttribute("aria-expanded") ?? ""}`
            : (head?.tagName.toLowerCase() ?? null);
        });
      // Closed: every comment's head opens it.
      expect(heads()).toEqual(["button false", "button false"]);
      await act(() => toggle.click());
      expect(reply()).toBe(true);
      // Open: the first comment's head closes it; a later one's is a label
      // (a press of it closes nothing), not a disclosure that does not close.
      expect(heads()).toEqual(["button true", "span"]);
      await act(() => toggle.click());
      expect([reply(), toggle.getAttribute("aria-expanded")]).toEqual([false, "false"]);
      // Opened from the second comment: the same.
      const secondToggle = instanceOf(
        itemWith(root, "二つ目").querySelector("button.tl-comment-label"),
        HTMLButtonElement,
        "💬 コメント (2 つ目)",
      );
      await act(() => secondToggle.click());
      expect([reply(), ...heads()]).toEqual([true, "button true", "span"]);
    });

    test("an open thread's items are not clamped; a closed thread's comment clamps its text only", async () => {
      const style = document.createElement("style");
      const css = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
      style.textContent = css.replace(/\s+/g, " ");
      document.head.append(style);
      try {
        const { root } = await open(lines, records, "comment");
        const first = itemWith(root, "一つ目");
        const maxHeight = (item: HTMLElement, selector: string) =>
          getComputedStyle(instanceOf(item.querySelector(selector), HTMLElement, selector))
            .maxHeight;
        // Closed: the text is held to its height; the bubble's head and its
        // 返信 are outside it.
        expect(maxHeight(first, ".tl-comment-body")).toBe("8lh");
        expect(maxHeight(first, ".tl-bubble-body")).not.toBe("8lh");
        await press(first);
        expect(maxHeight(first, ".tl-comment-body")).not.toBe("8lh");
        expect(maxHeight(itemWith(root, "返信 c0011"), ".tl-bubble-body")).not.toBe("8lh");
      } finally {
        style.remove();
      }
    });

    test("「1 / 2」 on the person's comments and on the reply (its comment's number), in and out of the filter; read as 2 件中 1 件目", async () => {
      for (const filter of ["comment", null] as const) {
        const { root } = await open(lines, records, filter);
        const numberOf = (text: string) => {
          const mark = itemWith(root, text).querySelector(".tl-thread-number");
          return mark === null
            ? null
            : [mark.getAttribute("data-label"), mark.getAttribute("aria-label")];
        };
        expect(numberOf("一つ目")).toEqual(["1 / 2", "2 件中 1 件目"]);
        expect(numberOf("返信 c0011")).toEqual(["1 / 2", "2 件中 1 件目"]);
        expect(numberOf("二つ目")).toEqual(["2 / 2", "2 件中 2 件目"]);
      }
    });

    // A press opens or closes the thread around the comment pressed and keeps
    // that item where it is on the screen (DR-0062 §13): the agent's reply
    // opening above the second comment does not push it down, and the
    // pressed comment is not brought to the middle. happy-dom lays nothing
    // out: the scroller shows 0 to 500, the second comment sits at 1000 in
    // the content and 200 lower while the reply above it is open, the first
    // at 600, and the scroller shows content at `top - scrollTop`.
    test("a comment pressed keeps its place on the screen as its thread opens around it", async () => {
      const { root } = await open(lines, records, "comment");
      const scroller = instanceOf(root.querySelector(".timeline-view"), HTMLElement, "scroller");
      const behaviors: Array<ScrollBehavior | undefined> = [];
      const replyOpen = () => itemWith(root, "返信 c0011").hasAttribute("data-thread-open");
      const proto = HTMLElement.prototype;
      restores.push(
        stubProperty(proto, "getBoundingClientRect", {
          configurable: true,
          value(this: HTMLElement) {
            if (this === scroller) return new DOMRect(0, 0, 100, 500);
            const item = this.closest(".tl-lines > .tl-item");
            const top =
              item === itemWith(root, "二つ目")
                ? 1000 + (replyOpen() ? 200 : 0)
                : item === itemWith(root, "一つ目")
                  ? 600
                  : 0;
            return new DOMRect(0, top - scroller.scrollTop, 100, 40);
          },
        }),
        stubProperty(proto, "scrollTo", {
          configurable: true,
          value(this: HTMLElement, options: ScrollToOptions) {
            if (this === scroller) behaviors.push(options.behavior);
            this.scrollTop = options.top ?? this.scrollTop;
          },
        }),
      );
      const onScreen = (text: string) => itemWith(root, text).getBoundingClientRect().top;
      scroller.scrollTop = 700;
      expect(onScreen("二つ目")).toBe(300);
      await press(itemWith(root, "二つ目"));
      expect([replyOpen(), onScreen("二つ目"), scroller.scrollTop]).toEqual([true, 300, 900]);
      // Closed by its first comment, and opened again by it: the first comment
      // stays where it was each time.
      await press(itemWith(root, "一つ目"));
      expect([replyOpen(), onScreen("一つ目")]).toEqual([false, -300]);
      scroller.scrollTop = 400;
      await press(itemWith(root, "一つ目"));
      expect([replyOpen(), onScreen("一つ目"), scroller.scrollTop]).toEqual([true, 200, 400]);
      expect(behaviors.every((behavior) => behavior === "instant")).toBe(true);
    });

    // The comments' records come after the transcript's rows (the daemon's
    // push follows the read): the comment's row is drawn first without them,
    // and is the same element once they are in, so a position landed on in it
    // (usePositionPin, held by useScrollHold until the element leaves the
    // page) is kept.
    test("a comment's row stays the same element when the records come after it", async () => {
      const { root, store } = await open(lines, [], "comment");
      const row = itemOf(root, uuidOf("u", 4));
      await act(() => {
        store.dispatch({
          type: "comments/loaded",
          readMarks: [],
          sid: SID,
          comments: [...records],
          threads: [],
          drafts: [],
        });
      });
      expect(itemWith(root, "二つ目").hasAttribute("data-thread-order")).toBe(true);
      expect(row.isConnected).toBe(true);
      expect(itemOf(root, uuidOf("u", 4)) === row).toBe(true);
    });

    test("a thread of one comment has no number", async () => {
      const { root } = await open(lines.slice(0, -3), records.slice(0, 2), "comment");
      expect(root.querySelector(".tl-thread-number")).toBeNull();
    });
  });

  // DR-0062 §13 (kawaz 2026-11-24): 返信先のユーザコメントが一覧に無いエージェント返信は、
  // 開く手段が無いため隠さずに自身の位置に表示する。それのみの場合も「コメントはありません」扱いに
  // しない (判定は列の表示規則と同じ)。
  test("an agent's reply whose person's comment is not listed stands shown, and the filter is not empty", async () => {
    const { root } = await open(
      [...exchange(1), ...replyRows(1, "c0099", "c0011", "**返信 c0011**")],
      [kept("c0011", "c0099")],
      "comment",
    );
    const item = instanceOf(
      root.querySelector(".tl-bubble-comment-reply")?.closest(".tl-item"),
      HTMLElement,
      "the reply's item",
    );
    expect(item.hasAttribute("data-comment-agent")).toBe(false);
    expect(root.querySelector(".tl-filter-empty")).toBeNull();
  });

  describe("「↓続きへ↓」", () => {
    const answered = (cid: string, uuid: string, sentAt: string) =>
      comment({
        cid,
        status: "delivered",
        body: `続き ${cid}`,
        anchor: { kind: "comment", cid: "c0011" },
        row_uuid: uuid,
        sent: { at: sentAt },
      });
    const continued = (cid: string, n: number) =>
      jsonl(
        userContentRow(
          commentsPromptText([
            { comment: cid, on: { kind: "comment", value: "c0011" }, body: `続き ${cid}` },
          ]),
          { uuid: uuidOf("u", n) },
        ),
      );
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "ここは?" },
    ]);
    const head = [
      ...exchange(1),
      jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
      ...replyRows(1, "c0001", "c0011", "返信 c0011"),
    ];
    const nextOf = (root: HTMLElement): HTMLButtonElement | null => {
      const bubble = instanceOf(
        root.querySelector(".tl-bubble-comment-reply"),
        HTMLElement,
        "the reply's bubble",
      );
      const next = bubble.querySelector(".tl-comment-reply-row > .tl-comment-next");
      return next === null ? null : instanceOf(next, HTMLButtonElement, "↓続きへ↓");
    };

    test("another conversation between: shown, and a press moves to the next comment's row", async () => {
      const { root } = await open(
        [...head, ...exchange(3), continued("c0021", 4)],
        [
          delivered,
          kept("c0011", "c0001"),
          answered("c0021", uuidOf("u", 4), "2030-01-01T00:00:09.000Z"),
        ],
      );
      const next = nextOf(root);
      expect(next?.getAttribute("aria-label")).toBe("続きへ");
      const urls: string[] = [];
      restores.push(
        stubGlobal("navigation", {
          currentEntry: null,
          navigate: (url: string) => {
            urls.push(url);
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }),
      );
      await act(() => next?.click());
      expect(urls.length).toBe(1);
      expect(urls[0]).toContain(uuidOf("u", 4));
    });

    test("the next comment right below (past the fold of nothing_to_reply): none", async () => {
      const done = jsonl(
        assistantContentRow([textBlock("nothing_to_reply")], { uuid: uuidOf("a", 800) }),
      );
      const { root } = await open(
        [...head, done, continued("c0021", 4)],
        [
          delivered,
          kept("c0011", "c0001"),
          answered("c0021", uuidOf("u", 4), "2030-01-01T00:00:09.000Z"),
        ],
      );
      expect(root.querySelector(".tl-fold-group")).not.toBeNull();
      expect(nextOf(root)).toBeNull();
    });

    test("under the 💬 filter (a thread stands together there): none", async () => {
      const { root } = await open(
        [...head, ...exchange(3), continued("c0021", 4)],
        [
          delivered,
          kept("c0011", "c0001"),
          answered("c0021", uuidOf("u", 4), "2030-01-01T00:00:09.000Z"),
        ],
        "comment",
      );
      expect(nextOf(root)).toBeNull();
    });

    test("no reply to it: none", async () => {
      const { root } = await open([...head, ...exchange(3)], [delivered, kept("c0011", "c0001")]);
      expect(nextOf(root)).toBeNull();
    });

    test("two replies to it: the older one's row", async () => {
      const { root } = await open(
        [...head, ...exchange(3), continued("c0021", 4), ...exchange(5), continued("c0022", 6)],
        [
          delivered,
          kept("c0011", "c0001"),
          answered("c0022", uuidOf("u", 6), "2030-01-01T00:00:20.000Z"),
          answered("c0021", uuidOf("u", 4), "2030-01-01T00:00:09.000Z"),
        ],
      );
      const urls: string[] = [];
      restores.push(
        stubGlobal("navigation", {
          currentEntry: null,
          navigate: (url: string) => {
            urls.push(url);
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }),
      );
      await act(() => nextOf(root)?.click());
      expect(urls.length).toBe(1);
      expect(urls[0]).toContain(uuidOf("u", 4));
    });
  });

  test("the 🔍 search finds the reply's body, as a response's", async () => {
    const { root, store } = await open(
      [...exchange(1), ...replyRows(1, "c0001", "c0002", "検索で見つける返信の本文")],
      [delivered, kept("c0002", "c0001")],
      "search",
    );
    await act(() => {
      store.dispatch({
        type: "timeline/search-changed",
        sid: SID,
        search: { queryText: "見つける返信", caseSensitive: false, regex: false },
      });
    });
    expect(root.querySelector(".tl-search-form-count")?.textContent).toBe(
      "一致 1 項目 (読み込み済みの範囲)",
    );
    const bubble = instanceOf(
      root.querySelector(".tl-bubble-comment-reply"),
      HTMLElement,
      "the reply's bubble",
    );
    expect(bubble.querySelector("[data-search-key]")?.textContent).toContain("見つける返信");
  });

  test("a call refused is no reply's bubble", async () => {
    const { root } = await open([
      ...exchange(1),
      jsonl(
        assistantContentRow([
          toolUseBlock(CCMSG_TOOLS.comment_reply, { cid: "c0001", body: "x" }, "toolu_r9"),
        ]),
      ),
      jsonl(
        userContentRow([
          {
            type: "tool_result",
            tool_use_id: "toolu_r9",
            content: "cid c0001 はこのセッションの本体に届いたコメントに無いので記録していない。",
          },
        ]),
      ),
    ]);
    expect(root.querySelector(".tl-bubble-comment-reply")).toBeNull();
  });

  test("under the 💬 filter, a reply in the window stays, and one outside it is drawn from its record", async () => {
    const { root } = await open(
      [...exchange(1), ...replyRows(1, "c0001", "c0002", "窓の中の返信")],
      [delivered, kept("c0002", "c0001"), kept("c0003", "c0002")],
      "comment",
    );
    const bodies = [...root.querySelectorAll(".tl-bubble-comment-reply")].map(
      (b) => b.querySelector(".tl-comment-body, .tl-text")?.textContent?.trim() ?? "",
    );
    expect(bodies).toContain("窓の中の返信");
    expect(bodies).toContain("外の返信の先頭");
  });

  // 保証内容 (DR-0062 §6、P14、kawaz 2026-11-24): スレッド解決ボタンはバブル
  // 内側の下端行の右端に配置され、「返信」を持つバブル (送信済みコメント、comment_reply の応答、
  // 記録から描画する読み込み範囲外の応答) では「返信」のすぐ左。未送信コメントには表示しない (解決する対象
  // が無い)。バブル外のフッタには無い。
  test("the thread's ✔️ stands just left of 返信 in the body's bottom row, and not on an unsent comment", async () => {
    const prompt = commentsPromptText([
      { comment: "c0001", on: { kind: "msg_start_with", value: "answer 1" }, body: "ここは?" },
    ]);
    const rowEnd = (bubble: Element | null): string[] =>
      [
        ...(bubble?.querySelectorAll(
          ".tl-bubble-body > .tl-comment-reply-row > .tl-comment-reply-end > button",
        ) ?? []),
      ].map((button) => button.className);
    const unsent = comment({ cid: "c0003", body: "まだ送らない" });
    const { root } = await open(
      [
        ...exchange(1),
        jsonl(userContentRow(prompt, { uuid: uuidOf("u", 2) })),
        ...replyRows(1, "c0001", "c0002", "そう"),
      ],
      [delivered, kept("c0002", "c0001"), unsent],
      "comment",
    );
    const sent = [...root.querySelectorAll(".tl-bubble-comment:not([data-unsent])")];
    expect(sent).toHaveLength(1);
    expect(rowEnd(sent[0] ?? null)).toEqual(["tl-comment-resolve", "tl-comment-reply"]);
    expect(rowEnd(root.querySelector(".tl-bubble-comment-reply"))).toEqual([
      "tl-comment-resolve",
      "tl-comment-reply",
    ]);
    // An unsent comment (a draft) has nothing to resolve: no ✔️, its 編集
    // alone (kawaz 2026-12-02).
    expect(rowEnd(root.querySelector(".tl-bubble-comment[data-unsent]"))).toEqual([]);
    expect(root.querySelector(".tl-bubble-comment[data-unsent] .tl-comment-resolve")).toBeNull();
    expect(
      root.querySelector(".tl-bubble-comment[data-unsent] .tl-comment-edit")?.textContent,
    ).toBe("編集");
    expect(root.querySelector(".tl-bubble-footer .tl-comment-resolve")).toBeNull();

    // The reply outside the window, drawn from its record.
    const outside = await open(
      [...exchange(1)],
      [
        comment({
          cid: "c0001",
          status: "delivered",
          sent: { at: "2029-12-31T00:00:00.000Z", after_uuid: "older-row" },
          row_uuid: "older-row",
        }),
        kept("c0002", "c0001"),
      ],
      "comment",
    );
    const recorded = outside.root.querySelector(".tl-bubble-comment-reply");
    expect(recorded?.querySelector(".tl-comment-body")?.textContent).toBe("外の返信の先頭");
    expect(rowEnd(recorded)).toEqual(["tl-comment-resolve", "tl-comment-reply"]);
    expect(outside.root.querySelector(".tl-bubble-footer .tl-comment-resolve")).toBeNull();
  });
});

/** The unsent comment's bubble in the 💬 filter (the one there is). */
function unsentBubble(root: HTMLElement): HTMLElement {
  return instanceOf(
    root.querySelector(".tl-bubble-comment[data-unsent]"),
    HTMLElement,
    "the unsent bubble",
  );
}

/** The 編集 of an unsent comment's bubble, its only button. */
function editButton(bubble: HTMLElement): HTMLButtonElement {
  const buttons = [...bubble.querySelectorAll(".tl-comment-actions button")];
  expect(buttons.map((b) => b.textContent)).toEqual(["編集"]);
  return instanceOf(buttons[0], HTMLButtonElement, "編集");
}

/** The panel's 削除. */
function deleteButton(float: HTMLElement): HTMLButtonElement {
  return instanceOf(float.querySelector(".tl-comment-delete"), HTMLButtonElement, "削除");
}

/** Whether 削除 is chosen, and its name, as assistive technology is told. */
function deleteShown(remove: HTMLButtonElement): { current: string | null; name: string | null } {
  return { current: remove.getAttribute("aria-current"), name: remove.getAttribute("aria-label") };
}

/** The text of the comment written in the panel `float`. */
function formInput(float: HTMLElement): HTMLTextAreaElement {
  return instanceOf(
    float.querySelector('textarea[aria-label="コメントの本文"]'),
    HTMLTextAreaElement,
    "the text",
  );
}

/** Types `text` as the whole of `input`. */
async function write(input: HTMLTextAreaElement, text: string): Promise<void> {
  await act(() => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Every promise the fakes answer at once has run: they resolve in
 * microtasks, and these run before the next task. */
function settled(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/** Presses `button` and lets what it asks of the fakes run to its end. */
async function pressed(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.click();
    await settled();
  });
}
