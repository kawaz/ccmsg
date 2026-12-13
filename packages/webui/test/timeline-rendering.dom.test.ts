// Timeline をマウントして、transcript の行の種類ごとに読み手に見えるものを
// 固定する。fold group の中身まで描かせるため、auto open をすべて開いた状態で
// 開く (外側の fold も thinking / agent / ccmsg / Edit も開く)。auto open が
// 開かない fold group (それらを含まない tool だけの group。1 件でも fold group
// になる) は、中身を見るテストが読み手と同じく開く (`openFoldGroups`)。
// - ファイル / Bash の tool、agent の起動と送信、thinking が fold の中に出る
// - ccmsg のメッセージは、ユーザ発はバブル、peer 発は fold の中に出る
// - system 発の行 (task-notification) と API エラーは、それと分かる形で出る
// - 項目ごとの jsonl トグルで元の JSONL 行を出し、pretty で整形できる
// - fork 地点の区切り線と、☰ のメニューから開く dump のダイアログが出る
// - 吹き出しの ☰ のメニューは、その吹き出しの ☰ を基準に開く (app.css の指定)
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { h } from "preact";
import { act } from "preact/test-utils";
import type { ForkOrigin } from "@ccmsg/protocol";
import { Timeline } from "../src/client/components/timeline/Timeline.tsx";
import { useApp } from "../src/client/context.ts";
import { timelineAutoOpenStorageKey } from "../src/client/timeline-auto-open.ts";
import { useStoreState } from "../src/client/useStore.ts";
import {
  assistantContentRow,
  assistantRow,
  line as jsonl,
  textBlock,
  toolResultBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { defined, instanceOf, stubGlobal, stubProperty } from "./helpers.ts";
import { withDom } from "./dom.ts";
import { FakeTranscriptWs, Mounted, page, SID, timelineStore, uuidOf } from "./timeline-harness.ts";

withDom();

const mounted = new Mounted();
let restores: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    timelineAutoOpenStorageKey(SID, undefined),
    JSON.stringify({ thinking: true, ccmsg: true, agent: true, edit: true, items: true }),
  );
  restores = [stubGlobal("navigation", { navigate() {} })];
});

afterEach(async () => {
  await mounted.unmount();
  for (const restore of restores.reverse()) restore();
});

function TimelineOf() {
  const { store } = useApp();
  const tree = useStoreState(store, (s) => s.sessionTrees.get(SID));
  if (tree === undefined) return null;
  return h(Timeline, {
    key: SID,
    sid: SID,
    timeline: tree.timeline,
    search: tree.timelineSearch,
    sessionStatus: undefined,
    agent: null,
    active: true,
    visible: true,
  });
}

interface OpenOptions {
  origin?: ForkOrigin;
  position?: string;
  /** byte offset of the first line (the page starts mid-file when > 0) */
  start?: number;
}

/** openWith と同じく開き、要求を記録する ws も返す。 */
async function openWithWs(
  lines: readonly string[],
  options: OpenOptions = {},
): Promise<{ root: HTMLElement; ws: FakeTranscriptWs }> {
  const store = timelineStore(options.position === undefined ? {} : { position: options.position });
  const ws = new FakeTranscriptWs(store);
  ws.origin = options.origin ?? null;
  const root = await mounted.mount(store, ws.handle, h(TimelineOf, null));
  const read = ws.reads.at(-1);
  if (read === undefined) throw new Error("expected the initial read");
  await read.answer(page(lines, options.start));
  return { root, ws };
}

async function openWith(lines: readonly string[], options: OpenOptions = {}): Promise<HTMLElement> {
  return (await openWithWs(lines, options)).root;
}

/** 閉じている fold group を全部開く (読み手が見出しを押すのと同じ)。 */
async function openFoldGroups(root: HTMLElement): Promise<void> {
  for (const group of root.querySelectorAll("details.tl-fold-group")) {
    if (!(group instanceof HTMLDetailsElement) || group.open) continue;
    await act(() => {
      group.open = true;
      group.dispatchEvent(new Event("toggle"));
    });
  }
}

function teammateMessage(from: string, mid: number, msg: string): string {
  const event = { type: "msg", mid, from, r: "r1", ts: "2026-10-09T01:02:03.456Z", msg };
  return `Another Claude session sent a message:\n<teammate-message teammate_id="${from}">\n${JSON.stringify(event)}\n</teammate-message>`;
}

/** 発話、tool / agent / thinking を挟んで最終応答、の 1 往復。 */
function busyExchange(): string[] {
  return [
    jsonl(userContentRow("please look", { uuid: uuidOf("u", 1) })),
    jsonl(
      assistantContentRow([
        { type: "thinking", thinking: "considering the files" },
        toolUseBlock("Read", { file_path: "src/a.ts" }, "tu_read"),
      ]),
    ),
    jsonl(
      userContentRow([toolResultBlock("1\talpha", { tool_use_id: "tu_read" })], {
        toolUseResult: { type: "text", file: { filePath: "src/a.ts", content: "alpha\n" } },
      }),
    ),
    jsonl(
      assistantContentRow([
        toolUseBlock("Bash", { command: "printf ok", description: "Print result" }, "tu_bash"),
      ]),
    ),
    jsonl(userContentRow([toolResultBlock("ok", { tool_use_id: "tu_bash" })])),
    jsonl(
      assistantContentRow([
        toolUseBlock(
          "Agent",
          {
            name: "audit",
            subagent_type: "Explore",
            description: "構造調査",
            prompt: "対象を読んで報告",
          },
          "tu_agent",
        ),
      ]),
    ),
    jsonl(
      assistantContentRow([
        toolUseBlock(
          "SendMessage",
          { to: "reviewer", summary: "確認依頼", message: "見てください" },
          "tu_send",
        ),
      ]),
    ),
    jsonl(userContentRow(teammateMessage("a7", 5, "peer says hello"))),
    jsonl(assistantContentRow([textBlock("all done")], { uuid: uuidOf("a", 1) })),
  ];
}

describe("Timeline renders each kind of row", () => {
  test("tools, agents and thinking show inside the opened fold group", async () => {
    const root = await openWith(busyExchange());
    const text = root.textContent ?? "";
    expect(text).toContain("please look");
    expect(text).toContain("all done");
    expect(text).toContain("considering the files");
    expect(text).toContain("src/a.ts");
    expect(text).toContain("printf ok");
    expect(text).toContain("audit");
    expect(text).toContain("構造調査");
    expect(text).toContain("reviewer");
    expect(text).toContain("見てください");
    expect(text).toContain("peer says hello");
  });

  test("a message from the user over ccmsg is a bubble of its own", async () => {
    const root = await openWith([
      jsonl(userContentRow(teammateMessage("u1", 3, "from the user via ccmsg"))),
      jsonl(assistantContentRow([textBlock("ok")])),
    ]);
    expect(root.textContent).toContain("from the user via ccmsg");
  });

  test("a task notification and a cut-short turn are shown as what they are", async () => {
    const root = await openWith([
      jsonl(userContentRow("start")),
      jsonl(
        userContentRow(
          "<task-notification>\n<task-id>b1</task-id>\n<summary>Monitor event: watch</summary>\n</task-notification>",
          { origin: { kind: "task-notification" } },
        ),
      ),
      jsonl(
        assistantRow({
          isApiErrorMessage: true,
          message: {
            id: "msg_err",
            type: "message",
            role: "assistant",
            model: "<synthetic>",
            content: [textBlock("API Error: overloaded")],
            stop_reason: "stop_sequence",
            stop_sequence: "",
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
      ),
    ]);
    await openFoldGroups(root);
    const text = root.textContent ?? "";
    expect(text).toContain("Monitor event: watch");
    expect(text).toContain("API Error: overloaded");
  });

  test("an item's jsonl toggle shows the line it came from, raw or pretty", async () => {
    const lines = [jsonl(userContentRow("show me raw", { uuid: uuidOf("u", 1) }))];
    const root = await openWith(lines);
    const toggle = instanceOf(root.querySelector(".tl-item-raw-toggle"), HTMLElement, "toggle");
    await act(() => toggle.click());
    // 保存された選択が無い時の既定は pretty。
    expect(root.textContent).toContain('"type": "user"');
    const raw = [...root.querySelectorAll("button")].find((b) => b.textContent === "raw");
    await act(() => defined(raw, "raw tab").click());
    expect(root.textContent).toContain('"type":"user"');
    // raw / pretty は全 Timeline 共通の設定なので、次のテストのために戻す。
    const pretty = [...root.querySelectorAll("button")].find((b) => b.textContent === "pretty");
    await act(() => defined(pretty, "pretty tab").click());
  });

  // jsonl のトグルと ☆ / ⭐ は、どの項目も項目の直下 (項目の右上の角に重ねる
  // 位置) に「jsonl ⭐」の順で置く (DR-0049 §8、DR-0058 §3)。吹き出しの足元の
  // 行には置かない。ユーザの発話だけは右詰めの吹き出しの右上の外側に置く印
  // (tl-item-controls-above) を持つ。jsonl を出すと吹き出しは隠れ、元の行が出る。
  test("every item has its jsonl toggle then its star right under the item, none in a bubble's footer", async () => {
    const lines = [
      jsonl(userContentRow("show me raw", { uuid: uuidOf("u", 1) })),
      jsonl(assistantContentRow([textBlock("the answer")], { uuid: uuidOf("a", 1) })),
    ];
    const root = await openWith([...lines, ...busyExchange()]);
    const items = [...root.querySelectorAll<HTMLElement>(".tl-lines > .tl-item")];
    expect(items.length).toBeGreaterThan(2);
    for (const item of items) {
      const toggle = item.querySelector(":scope > .tl-item-raw-toggle");
      expect(toggle?.textContent).toBe("jsonl");
      expect(toggle?.nextElementSibling).not.toBeNull();
      expect(item.lastElementChild?.classList.contains("tl-item-star")).toBe(true);
      expect(item.querySelector(".tl-bubble-footer .tl-item-raw-toggle")).toBeNull();
    }
    const user = instanceOf(
      root.querySelector(`[data-timeline-uuid="${uuidOf("u", 1)}"]`),
      HTMLElement,
      "the user's item",
    );
    const answer = instanceOf(
      root.querySelector(`[data-timeline-uuid="${uuidOf("a", 1)}"]`),
      HTMLElement,
      "the answer's item",
    );
    expect(user.classList.contains("tl-item-controls-above")).toBe(true);
    expect(answer.classList.contains("tl-item-controls-above")).toBe(false);
    const toggle = instanceOf(
      user.querySelector(":scope > .tl-item-raw-toggle"),
      HTMLElement,
      "the user's toggle",
    );
    await act(() => toggle.click());
    expect(user.classList.contains("tl-item-raw-on")).toBe(true);
    expect(user.querySelector(":scope > .tl-raw-view")?.textContent).toContain('"uuid":');
    await act(() => toggle.click());
    expect(user.querySelector(".tl-raw-view")).toBeNull();
  });

  // ユーザの発話の足元の md / source (DR-0010 §6): md は応答と同じ markdown の
  // 描画 (記法を読み、URL をリンクにする)、source は打たれた文字そのもの (リンク
  // を付けない)。段落の中の単独の改行は、描画済みの文字に改行のまま残る
  // (`.tl-text` の pre-wrap が行を分ける)。
  test("a user's bubble draws its text as markdown under md, and the text as typed under source", async () => {
    const text = "see https://example.com/x and *this*\n次の行";
    const root = await openWith([jsonl(userContentRow(text, { uuid: uuidOf("u", 1) }))]);
    const bubble = instanceOf(root.querySelector(".tl-bubble-right"), HTMLElement, "the bubble");
    const body = instanceOf(bubble.querySelector(".tl-bubble-body"), HTMLElement, "the body");
    const tab = (label: string) =>
      defined(
        [...bubble.querySelectorAll<HTMLButtonElement>(".tl-msg-toolbar button")].find(
          (b) => b.textContent === label,
        ),
        `the ${label} tab`,
      );
    expect(tab("md").getAttribute("aria-selected")).toBe("true");
    expect(body.querySelector(".tl-text-user .md")).not.toBeNull();
    expect(body.querySelector("a")?.getAttribute("href")).toBe("https://example.com/x");
    expect(body.querySelector("em")?.textContent).toBe("this");
    expect(body.querySelector("br")).toBeNull();
    expect(body.querySelector("p")?.textContent).toBe(
      "see https://example.com/x and this\n次の行\n",
    );
    await act(() => tab("source").click());
    expect(body.querySelector("a")).toBeNull();
    expect(body.querySelector("em")).toBeNull();
    expect(body.querySelector(".tl-bubble-source")?.textContent).toContain(text);
    await act(() => tab("md").click());
    expect(body.querySelector("a")?.getAttribute("href")).toBe("https://example.com/x");
  });

  // ユーザの発話の md が描く markdown の塊 (DR-0010 §6): 見出し・リスト・表・
  // コードブロック (中身は書かれたとおり)。添付の `[FILE<N>:name](<添付のパス>)`
  // は添付の配信経路の画像 / リンクになる。描いた markdown は、応答と同じく範囲選択の
  // コメントの対象 (DR-0062 §2)。
  test("a user's bubble draws headings, lists, tables, code and attachments, and a comment's quote is chosen in it", async () => {
    const text = [
      "## 見出し",
      "",
      "- 項目 1",
      "- 項目 2",
      "",
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```",
      "a  *b*",
      "",
      "c",
      "```",
      "",
      "[FILE1:shot.png](/tmp/claude-ccmsg-501/attachment/11111111-2222-4333-8444-555555555555.png)",
      "[FILE2:log.txt](/tmp/claude-ccmsg-501/attachment/11111111-2222-4333-8444-666666666666.txt)",
    ].join("\n");
    const root = await openWith([jsonl(userContentRow(text, { uuid: uuidOf("u", 1) }))]);
    const body = instanceOf(
      root.querySelector(".tl-bubble-right .tl-bubble-body"),
      HTMLElement,
      "the body",
    );
    expect(body.querySelector("h2")?.textContent?.trim()).toBe("見出し");
    expect([...body.querySelectorAll("li")].map((li) => li.textContent?.trim())).toEqual([
      "項目 1",
      "項目 2",
    ]);
    expect([...body.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["1", "2"]);
    expect(body.querySelector("pre")?.textContent).toBe("a  *b*\n\nc");
    expect(body.querySelector("img.md-attachment-image")?.getAttribute("src")).toBe(
      "/attachment/11111111-2222-4333-8444-555555555555.png",
    );
    const file = body.querySelector("a.md-attachment-link");
    expect(file?.getAttribute("href")).toBe("/attachment/11111111-2222-4333-8444-666666666666.txt");
    expect(file?.textContent).toBe("FILE2:log.txt");
    // The drawn markdown is what a comment's quote is chosen in, on this
    // row (DR-0062 §2).
    expect(body.querySelector(".quotable")?.getAttribute("data-quote-uuid")).toBe(uuidOf("u", 1));
  });

  // jsonl 表示は項目の中身だけを替える: fold の summary (▼ mode) は残り、
  // 戻すと開いていた fold は開いたまま (項目を作り直さない)。
  test("an item's jsonl view keeps its fold's summary, and turning it off keeps the fold open", async () => {
    const root = await openWith([
      jsonl(userContentRow("start")),
      jsonl({ type: "mode", mode: "normal", sessionId: "s" }),
    ]);
    await openFoldGroups(root);
    const summary = [...root.querySelectorAll("summary")].find(
      (s) => s.textContent?.trim() === "mode",
    );
    const details = instanceOf(summary?.parentElement, HTMLDetailsElement, "the mode fold");
    await act(() => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    const item = instanceOf(details.closest(".tl-item"), HTMLElement, "the mode item");
    const toggle = instanceOf(item.querySelector(".tl-item-raw-toggle"), HTMLElement, "toggle");
    await act(() => toggle.click());
    expect(item.classList.contains("tl-item-raw-on")).toBe(true);
    expect(item.contains(details)).toBe(true);
    expect(item.querySelector(".tl-raw-view")?.textContent).toContain('"type": "mode"');
    await act(() => toggle.click());
    expect(item.querySelector(".tl-raw-view")).toBeNull();
    expect(item.contains(details)).toBe(true);
    expect(details.open).toBe(true);
  });

  // 位置はタブの横に `L<行番号> @<byte offset>-<bytes> byte` で出す (数字は桁
  // 区切りしない)。各行の上には出さない。
  test("a one-line item's jsonl view puts the line's position beside the tabs", async () => {
    const line = jsonl(userContentRow("where am i", { uuid: uuidOf("u", 1) }));
    const root = await openWith([line]);
    const toggle = instanceOf(root.querySelector(".tl-item-raw-toggle"), HTMLElement, "toggle");
    await act(() => toggle.click());
    const positions = [...root.querySelectorAll(".tl-raw-mode > .tl-raw-position")];
    expect(positions.map((p) => p.textContent)).toEqual([
      `L1 @0-${new TextEncoder().encode(line).length} byte`,
    ]);
    expect(root.querySelector(".tl-raw-row .tl-raw-position")).toBeNull();
    await act(() => toggle.click());
  });

  // tool の呼び出しと結果を 1 枚にしたカードは 2 行を持つ: 行ごとの位置を
  // ファイル順にタブの横へ並べる。2 行目の offset は 1 行目の bytes + 改行 1 つ
  // の先。1,000 を超える数でも桁区切りしない。
  test("a two-line item's jsonl view lists both lines' positions beside the tabs, in file order", async () => {
    const lead = jsonl(userContentRow("x".repeat(1200)));
    const call = jsonl(
      assistantContentRow([
        toolUseBlock("Bash", { command: "printf ok", description: "Print ok" }, "tu_pair"),
      ]),
    );
    const result = jsonl(userContentRow([toolResultBlock("ok", { tool_use_id: "tu_pair" })]));
    const root = await openWith([lead, call, result]);
    await openFoldGroups(root);
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    const callOffset = bytes(lead) + 1;
    const resultOffset = callOffset + bytes(call) + 1;
    const item = defined(
      [...root.querySelectorAll<HTMLElement>(".tl-item")].find((el) =>
        el.textContent?.includes("Print ok"),
      ),
      "the Bash card",
    );
    const toggle = instanceOf(item.querySelector(".tl-item-raw-toggle"), HTMLElement, "toggle");
    await act(() => toggle.click());
    const positions = [...item.querySelectorAll(".tl-raw-mode > .tl-raw-position")];
    expect(positions.map((p) => p.textContent)).toEqual([
      `L2 @${callOffset}-${bytes(call)} byte`,
      `L3 @${resultOffset}-${bytes(result)} byte`,
    ]);
    expect(item.querySelectorAll(".tl-raw-row")).toHaveLength(2);
    expect(item.querySelector(".tl-raw-row .tl-raw-position")).toBeNull();
    await act(() => toggle.click());
  });

  // 読み込み範囲がファイル先頭から始まっていない (tail から読んだ) 間は
  // 行番号が分からないので `L?` と出す。
  test("a jsonl view shows L? while the loaded lines do not start at the file's start", async () => {
    const line = jsonl(userContentRow("somewhere later", { uuid: uuidOf("u", 1) }));
    const root = await openWith([line], { start: 2572835 });
    const toggle = instanceOf(root.querySelector(".tl-item-raw-toggle"), HTMLElement, "toggle");
    await act(() => toggle.click());
    const position = root.querySelector(".tl-raw-mode > .tl-raw-position");
    expect(position?.textContent).toBe(`L? @2572835-${new TextEncoder().encode(line).length} byte`);
    await act(() => toggle.click());
  });

  test("a fork shows where the copied history ends", async () => {
    const lines = [
      jsonl(userContentRow("copied", { uuid: uuidOf("u", 1) })),
      jsonl(assistantContentRow([textBlock("copied answer")], { uuid: uuidOf("a", 1) })),
      jsonl(userContentRow("mine", { uuid: uuidOf("u", 2) })),
      jsonl(assistantContentRow([textBlock("my answer")], { uuid: uuidOf("a", 2) })),
    ];
    const root = await openWith(lines, {
      origin: { sid: "ancestor", boundary_uuid: uuidOf("a", 1), copied: 2 },
    });
    await act(() => Promise.resolve());
    const divider = root.querySelector(".tl-fork-divider");
    expect(divider).not.toBeNull();
    const text = root.textContent ?? "";
    const at = text.indexOf(divider?.textContent ?? "\0");
    expect(text.indexOf("copied answer")).toBeLessThan(at);
    expect(text.indexOf("mine")).toBeGreaterThan(at);
  });

  // 何を保証するか (DR-0081 §1・§2): ☰ のメニューには「チャットを dump」の
  // 入口だけがあり、選ぶもの (除外・範囲・調整プロンプト) は押して開く
  // ダイアログにある。メニューは選択中の項目にだけ開く。URL の書き換えは
  // このテストでは store に戻らないので、その項目を選んだ状態で開く。
  async function openDumpDialog(): Promise<{
    root: HTMLElement;
    ws: FakeTranscriptWs;
    dialog: HTMLDialogElement;
  }> {
    const { root, ws } = await openWithWs(
      [
        jsonl(userContentRow("q", { uuid: uuidOf("u", 1) })),
        jsonl(assistantContentRow([textBlock("answer")], { uuid: uuidOf("a", 1) })),
      ],
      { position: uuidOf("a", 1) },
    );
    const toggle = root.querySelector(".tl-msg-menu-toggle");
    await act(() => instanceOf(toggle, HTMLElement, "bubble menu").click());
    const menu = instanceOf(root.querySelector(".tl-msg-menu"), HTMLElement, "menu");
    expect(menu.querySelectorAll("button").length).toBe(1);
    expect(menu.querySelector("input")).toBeNull();
    const entry = instanceOf(menu.querySelector("button"), HTMLButtonElement, "dump entry");
    expect(entry.textContent).toBe("チャットを dump");
    await act(() => entry.click());
    expect(root.querySelector(".tl-msg-menu")).toBeNull();
    const dialog = instanceOf(
      root.querySelector("dialog.dump-dialog"),
      HTMLDialogElement,
      "dialog",
    );
    expect(dialog.open).toBe(true);
    return { root, ws, dialog };
  }

  /** 結果の各行: 見出し、(前に置く) コピーのボタンの名前、Files のリンク先、
   * パス、大きさ。`scope` を渡すとその中の行だけ。 */
  function resultRows(scope: Element): Array<Array<string | null | undefined>> {
    return [...scope.querySelectorAll(".dump-dialog-path")].map((row) => {
      const children = [...row.children];
      // 他のコピーのボタンと同じ部品 (CopyButton): 押しても字を差し替えない。
      const copy = row.querySelector("button.status-meta-copy");
      const link = row.querySelector(".dump-dialog-open");
      // コピーのボタンはリンクの前。
      expect(
        copy !== null && link !== null && children.indexOf(copy) < children.indexOf(link),
      ).toBe(true);
      return [
        row.querySelector(".dump-dialog-path-label")?.textContent,
        copy?.getAttribute("aria-label"),
        link?.getAttribute("href"),
        row.querySelector("code")?.textContent,
        row.querySelector(".dump-dialog-bytes")?.textContent,
      ];
    });
  }

  function modelButtons(dialog: HTMLElement): HTMLButtonElement[] {
    return [...dialog.querySelectorAll(".dump-dialog-models button")].map((b) =>
      instanceOf(b, HTMLButtonElement, "model"),
    );
  }

  async function typePrompt(dialog: HTMLElement, text: string): Promise<void> {
    const textarea = instanceOf(dialog.querySelector("textarea"), HTMLTextAreaElement, "prompt");
    await act(() => {
      textarea.value = text;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function choose(dialog: HTMLElement, selector: string): HTMLInputElement {
    return instanceOf(dialog.querySelector(selector), HTMLInputElement, selector);
  }

  async function run(dialog: HTMLElement): Promise<void> {
    const submit = instanceOf(dialog.querySelector("button[type=submit]"), HTMLElement, "実行");
    expect(submit.textContent).toBe("実行");
    await act(async () => {
      submit.click();
      await Promise.resolve();
    });
  }

  test("an assistant bubble's menu opens the dump dialog with 除外, 範囲 and 調整プロンプト", async () => {
    const { dialog } = await openDumpDialog();
    expect(dialog.querySelector(".modal-dialog-title")?.textContent).toBe("チャットを dump");
    const legends = [...dialog.querySelectorAll("legend")].map((l) => l.textContent);
    expect(legends).toEqual(["除外", "範囲", "調整プロンプト"]);
    // 除外は既定で両方入っている。
    const checks = [...dialog.querySelectorAll("input[type=checkbox]")].map((c) =>
      instanceOf(c, HTMLInputElement, "exclude"),
    );
    expect(checks.map((c) => c.checked)).toEqual([true, true]);
    // 項目を選んでいるので 3 つとも選べ、既定はすべて。
    const radios = [...dialog.querySelectorAll("input[type=radio]")].map((r) =>
      instanceOf(r, HTMLInputElement, "range"),
    );
    expect(radios.map((r) => [r.value, r.checked, r.disabled])).toEqual([
      ["all", true, false],
      ["until", false, false],
      ["since", false, false],
    ]);
    expect(dialog.querySelector("textarea")).not.toBeNull();
    // 調整プロンプトが空の間、モデルの分割ボタンは押せない (既定は sonnet)。
    expect(
      modelButtons(dialog).map((b) => [b.textContent, b.getAttribute("aria-checked"), b.disabled]),
    ).toEqual([
      ["sonnet", "true", true],
      ["hydrogen", "false", true],
    ]);
  });

  test("with the 調整プロンプト empty, 実行 writes only the dump and shows its path", async () => {
    const { ws, dialog } = await openDumpDialog();
    await act(() => choose(dialog, "input[value=until]").click());
    await act(() => choose(dialog, "input[type=checkbox]").click());
    await run(dialog);
    expect(ws.dumpFiles).toEqual([{ sid: SID, until: uuidOf("a", 1), no_agent: true }]);
    expect(ws.dumpAdjusts).toEqual([]);
    expect(resultRows(dialog)).toEqual([
      [
        "dump",
        "dump のパス をコピー",
        `/s/${SID}/files?path=%2Ft%2Fdump-1.txt`,
        "/t/dump-1.txt",
        "10 B",
      ],
    ]);
    // 件数は出さない (大きさだけ)。
    expect(dialog.querySelector(".dump-dialog-result")?.textContent).not.toContain("件");
  });

  // 何を保証するか: 結果のファイルのリンクは Files タブへ移るので、押すと
  // ダイアログを閉じる。
  test("following a written file's link closes the dump dialog", async () => {
    const { root, dialog } = await openDumpDialog();
    await run(dialog);
    const link = instanceOf(dialog.querySelector(".dump-dialog-open"), HTMLAnchorElement, "link");
    await act(() => {
      link.addEventListener("click", (e) => e.preventDefault());
      link.click();
    });
    expect(root.querySelector("dialog.dump-dialog")).toBeNull();
  });

  test("with a 調整プロンプト, 実行 adjusts the written dump and shows both paths", async () => {
    const { ws, dialog } = await openDumpDialog();
    await act(() => choose(dialog, "input[value=since]").click());
    const textarea = instanceOf(dialog.querySelector("textarea"), HTMLTextAreaElement, "prompt");
    await act(() => {
      textarea.value = "要約して";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await run(dialog);
    expect(ws.dumpFiles).toEqual([
      { sid: SID, since: uuidOf("a", 1), no_thinking: true, no_agent: true },
    ]);
    expect(ws.dumpAdjusts).toEqual([
      { path: "/t/dump-1.txt", prompt: "要約して", model: "sonnet" },
    ]);
    expect(resultRows(dialog)).toEqual([
      [
        "dump",
        "dump のパス をコピー",
        `/s/${SID}/files?path=%2Ft%2Fdump-1.txt`,
        "/t/dump-1.txt",
        "10 B",
      ],
      [
        "調整後 (sonnet)",
        "調整後 (sonnet) のパス をコピー",
        `/s/${SID}/files?path=%2Ft%2Fdump-adjusted.txt`,
        "/t/dump-adjusted.txt",
        "5 B",
      ],
    ]);
  });

  // 何を保証するか: 調整プロンプトを書くとモデルの分割ボタンが押せるようになり、
  // 選んだモデルで session_dump_adjust を送る。空白だけに戻すと再び押せない。
  test("the model split button picks the model the adjustment runs on", async () => {
    const { ws, dialog } = await openDumpDialog();
    await typePrompt(dialog, "要約して");
    expect(modelButtons(dialog).map((b) => b.disabled)).toEqual([false, false]);
    const hydrogen = modelButtons(dialog)[1];
    if (hydrogen === undefined) throw new Error("no hydrogen");
    await act(() => hydrogen.click());
    expect(modelButtons(dialog).map((b) => b.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
    ]);
    await typePrompt(dialog, "  ");
    expect(modelButtons(dialog).map((b) => b.disabled)).toEqual([true, true]);
    await typePrompt(dialog, "要約して");
    await run(dialog);
    expect(ws.dumpAdjusts).toEqual([
      { path: "/t/dump-1.txt", prompt: "要約して", model: "hydrogen" },
    ]);
  });

  // 何を保証するか: × で閉じると、dialog を close() してから、その要素が
  // 走らせる閉じる transition の終わりを待って外す (消滅が見える)。transition
  // が無ければ (prefers-reduced-motion 等) すぐ外す。happy-dom は CSS の
  // transition を走らせないので、getAnimations の答えを差し替えて固定する。
  test("closing the dump dialog waits for its closing transition before it goes", async () => {
    const { root, dialog } = await openDumpDialog();
    let finish: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    Object.defineProperty(dialog, "getAnimations", { value: () => [{ finished }] });
    const close = instanceOf(dialog.querySelector(".modal-dialog-close"), HTMLElement, "×");
    await act(() => close.click());
    expect(dialog.open).toBe(false);
    expect(root.querySelector("dialog.dump-dialog")).toBe(dialog);
    await act(async () => {
      finish();
      await finished;
    });
    expect(root.querySelector("dialog.dump-dialog")).toBeNull();
  });

  test("with no closing transition the dump dialog goes at once", async () => {
    const { root, dialog } = await openDumpDialog();
    const close = instanceOf(dialog.querySelector(".modal-dialog-close"), HTMLElement, "×");
    await act(() => close.click());
    expect(root.querySelector("dialog.dump-dialog")).toBeNull();
  });

  test("a failed adjustment keeps the dump's path and says why", async () => {
    const { ws, dialog } = await openDumpDialog();
    ws.dumpAdjustReply = {
      ok: false,
      error: { code: "dump_adjust_failed", msg: "claude -p exited 1: boom" },
    };
    const textarea = instanceOf(dialog.querySelector("textarea"), HTMLTextAreaElement, "prompt");
    await act(() => {
      textarea.value = "要約して";
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await run(dialog);
    const result = instanceOf(dialog.querySelector(".dump-dialog-result"), HTMLElement, "result");
    expect(result.dataset.tone).toBe("error");
    expect(result.querySelector("code")?.textContent).toBe("/t/dump-1.txt");
    expect(result.textContent).toContain("調整に失敗しました");
    expect(result.textContent).toContain("claude -p exited 1: boom");
  });

  /** 結果の箱 (実行 1 回に 1 つ、新しいものが先頭)。 */
  function results(dialog: HTMLElement): HTMLElement[] {
    return [...dialog.querySelectorAll(".dump-dialog-result")].map((r) =>
      instanceOf(r, HTMLElement, "result"),
    );
  }

  // 何を保証するか (DR-0081 §2): 調整の実行中もダイアログを塞がない。欄も
  // モデルのボタンも実行のボタンも触れ、実行中の結果にはモデルと dump の
  // パス (Files へのリンク) が出る。
  test("while an adjustment runs, the fields, the models and 実行 stay usable", async () => {
    const { ws, dialog } = await openDumpDialog();
    ws.holdDumpAdjusts = true;
    await typePrompt(dialog, "要約して");
    await run(dialog);
    expect(ws.dumpAdjusts).toHaveLength(1);
    const [running] = results(dialog);
    expect(running?.dataset.tone).toBe("running");
    expect(running?.querySelector(".status-op-result-title")?.textContent).toBe("sonnet で調整中…");
    expect(resultRows(defined(running, "running"))).toEqual([
      [
        "dump",
        "dump のパス をコピー",
        `/s/${SID}/files?path=%2Ft%2Fdump-1.txt`,
        "/t/dump-1.txt",
        "10 B",
      ],
    ]);
    expect([...dialog.querySelectorAll("fieldset")].map((f) => f.disabled)).toEqual([
      false,
      false,
      false,
    ]);
    expect(instanceOf(dialog.querySelector("textarea"), HTMLTextAreaElement, "p").readOnly).toBe(
      false,
    );
    expect(modelButtons(dialog).map((b) => b.disabled)).toEqual([false, false]);
    const submit = instanceOf(dialog.querySelector("button[type=submit]"), HTMLButtonElement, "s");
    expect([submit.textContent, submit.disabled]).toEqual(["実行", false]);
    for (const b of dialog.querySelectorAll<HTMLButtonElement>(".modal-dialog-head button")) {
      expect(b.disabled).toBe(false);
    }
  });

  // 何を保証するか: 先の実行を待たずにモデルを変えてもう一度実行でき、結果は
  // 実行ごとに 1 つずつ新しいものを上に並ぶ。先の実行が後から終わっても、
  // 後の実行の結果を消さず、自分の箱だけが変わる。
  test("a second run with another model does not wait for, or erase, the first", async () => {
    const { ws, dialog } = await openDumpDialog();
    ws.holdDumpAdjusts = true;
    await typePrompt(dialog, "要約して");
    await run(dialog);
    const hydrogen = defined(modelButtons(dialog)[1], "hydrogen");
    await act(() => hydrogen.click());
    await run(dialog);
    expect(ws.dumpFiles).toHaveLength(2);
    expect(ws.dumpAdjusts).toEqual([
      { path: "/t/dump-1.txt", prompt: "要約して", model: "sonnet" },
      { path: "/t/dump-2.txt", prompt: "要約して", model: "hydrogen" },
    ]);
    const titles = () =>
      results(dialog).map((r) => r.querySelector(".status-op-result-title")?.textContent ?? null);
    expect(titles()).toEqual(["hydrogen で調整中…", "sonnet で調整中…"]);

    const [answerSonnet, answerHydrogen] = ws.heldAdjusts;
    await act(async () => {
      defined(answerSonnet, "sonnet")({ ok: true, path: "/t/dump-1-adjusted.txt", bytes: 7 });
      await Promise.resolve();
    });
    expect(titles()).toEqual(["hydrogen で調整中…", null]);
    expect(resultRows(defined(results(dialog)[1], "first")).map((r) => r[0])).toEqual([
      "dump",
      "調整後 (sonnet)",
    ]);
    await act(async () => {
      defined(
        answerHydrogen,
        "hydrogen",
      )({
        ok: false,
        error: { code: "dump_adjust_failed", msg: "agy -p exited 1: quota" },
      });
      await Promise.resolve();
    });
    expect(titles()).toEqual(["hydrogen での調整に失敗しました", null]);
    expect(results(dialog).map((r) => r.querySelector("code")?.textContent)).toEqual([
      "/t/dump-2.txt",
      "/t/dump-1.txt",
    ]);
  });

  // 何を保証するか: 実行中でも Escape (dialog の cancel) で閉じられる。閉じた
  // 後に調整が終わっても、答えは捨てられ、ダイアログは戻らない。
  test("Escape closes the dialog mid-run, and a late answer is dropped", async () => {
    const { root, ws, dialog } = await openDumpDialog();
    ws.holdDumpAdjusts = true;
    await typePrompt(dialog, "要約して");
    await run(dialog);
    await act(() => {
      dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    });
    expect(root.querySelector("dialog.dump-dialog")).toBeNull();
    await act(async () => {
      defined(ws.heldAdjusts[0], "held")({ ok: true, path: "/t/late.txt", bytes: 1 });
      await Promise.resolve();
    });
    expect(root.querySelector("dialog.dump-dialog")).toBeNull();
    expect(root.textContent).not.toContain("/t/late.txt");
  });

  // 何を保証するか: クリップボードへ書くのはコピーのボタンを押した時だけ。
  // 実行して結果が出ても書かない。押した後もボタンの字 (名前) を差し替えない。
  test("the clipboard is written only by pressing a copy button", async () => {
    const writes: string[] = [];
    restores.push(
      stubProperty(navigator, "clipboard", {
        value: {
          writeText: (text: string) => {
            writes.push(text);
            return Promise.resolve();
          },
        },
        configurable: true,
      }),
    );
    const { dialog } = await openDumpDialog();
    await typePrompt(dialog, "要約して");
    await run(dialog);
    expect(writes).toEqual([]);
    const copy = instanceOf(
      dialog.querySelector(".dump-dialog-path button.status-meta-copy"),
      HTMLButtonElement,
      "copy",
    );
    const before = [copy.getAttribute("aria-label"), copy.textContent];
    await act(async () => {
      copy.click();
      await Promise.resolve();
    });
    expect(writes).toEqual(["/t/dump-1.txt"]);
    expect([copy.getAttribute("aria-label"), copy.textContent]).toEqual(before);
    expect(copy.classList.contains("copied")).toBe(true);
  });

  // 何を保証するか: ☰ は吹き出しごとにあって同じ anchor の名前を持つので、
  // メニューが自分の ☰ に吊られるには、名前の届く範囲が ☰ とメニューを
  // 一緒に包む要素に閉じている必要がある。閉じていないと名前は文書の最後の ☰
  // に解決され、メニューは押した ☰ から離れた所に開く (Chromium では同じ名前の
  // anchor の数に対して layout が超線形に重くなる、
  // docs/findings/2026-11-15-timeline-base-cost.md)。happy-dom は anchor を
  // 解決しないので、ここでは app.css の指定 (包みの anchor-scope と ☰ の
  // anchor-name とメニューの position-anchor が同じ名前) を固定し、開く位置は
  // ブラウザで測る (/verify)。
  test("each bubble's menu hangs on the ☰ in its own wrapper, the anchor name scoped to that wrapper", async () => {
    const sheet = document.createElement("style");
    sheet.textContent = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
    document.head.append(sheet);
    try {
      const root = await openWith(
        [
          jsonl(userContentRow("q1", { uuid: uuidOf("u", 1) })),
          jsonl(assistantContentRow([textBlock("a1")], { uuid: uuidOf("a", 1) })),
          jsonl(userContentRow("q2", { uuid: uuidOf("u", 2) })),
          jsonl(assistantContentRow([textBlock("a2")], { uuid: uuidOf("a", 2) })),
        ],
        { position: uuidOf("a", 1) },
      );
      expect(root.querySelectorAll(".tl-msg-menu-toggle").length).toBe(2);
      const toggle = instanceOf(root.querySelector(".tl-msg-menu-toggle"), HTMLElement, "☰");
      await act(() => toggle.click());
      const menu = instanceOf(root.querySelector(".tl-msg-menu"), HTMLElement, "menu");
      const wrapper = instanceOf(toggle.parentElement, HTMLElement, "☰ wrapper");
      expect(wrapper.classList.contains("tl-msg-menu-anchor")).toBe(true);
      expect(wrapper.contains(menu)).toBe(true);
      const name = getComputedStyle(toggle).getPropertyValue("anchor-name");
      expect(name).toBe("--tl-msg-menu");
      expect(getComputedStyle(menu).getPropertyValue("position-anchor")).toBe(name);
      expect(getComputedStyle(wrapper).getPropertyValue("anchor-scope")).toBe(name);
    } finally {
      sheet.remove();
    }
  });

  // 何を保証するか: 狭い画面では ☰ の右端揃えでも左端揃えでもメニューが横に
  // 収まらないことがあり、候補がどれも溢れるとブラウザは最初の配置 (☰ の下)
  // のまま画面の中へずらすので、画面の下端では ☰ に重なる (WebKit の 390px 幅、
  // docs/issue/2026-11-16-msg-menu-overlaps-on-narrow-webkit.md)。候補の最後に
  // 横を画面の幅いっぱいにした下・上の配置があれば、縦の折り返しだけで収まる。
  // 端揃えの候補が先なので、横に収まる画面の開き方は変わらない。happy-dom は
  // @position-try を規則として残さないので定義は app.css の字で、候補の並びは
  // 算出値で固定し、開く位置はブラウザで測る (/verify)。
  test("the ☰ menu falls back to opening below or above across the whole width when neither edge alignment fits", async () => {
    const css = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
    expect(css).toMatch(
      /@position-try --tl-msg-menu-wide \{\s*position-area: bottom span-all;\s*justify-self: anchor-center;\s*\}/,
    );
    const sheet = document.createElement("style");
    sheet.textContent = css;
    document.head.append(sheet);
    try {
      const root = await openWith(
        [
          jsonl(userContentRow("q", { uuid: uuidOf("u", 1) })),
          jsonl(assistantContentRow([textBlock("a")], { uuid: uuidOf("a", 1) })),
        ],
        { position: uuidOf("a", 1) },
      );
      const toggle = instanceOf(root.querySelector(".tl-msg-menu-toggle"), HTMLElement, "☰");
      await act(() => toggle.click());
      const menu = instanceOf(root.querySelector(".tl-msg-menu"), HTMLElement, "menu");
      const style = getComputedStyle(menu);
      expect(style.getPropertyValue("position-area")).toBe("bottom span-left");
      const fallbacks = style
        .getPropertyValue("position-try-fallbacks")
        .split(",")
        .map((option) => option.trim().replace(/\s+/g, " "));
      expect(fallbacks).toEqual([
        "flip-inline",
        "flip-block",
        "flip-inline flip-block",
        "--tl-msg-menu-wide",
        "--tl-msg-menu-wide flip-block",
      ]);
    } finally {
      sheet.remove();
    }
  });

  // 何を保証するか: 開いた ☰ のメニューは右下の + ボタン (FAB) より手前に
  // 描かれる。どちらも position: fixed で、祖先に重なりの文脈を作る要素が
  // 無く root の文脈で比べられる (ブラウザで観測) ので、z-index が同じだと
  // DOM で後ろにいる FAB が勝ち、画面の下端で上へ開いたメニューの右下を隠す
  // (docs/issue/archive/2026-11-19-fab-covers-msg-menu.md)。happy-dom は描画
  // しないので、重なり順を決める算出値の大小を固定する。
  test("an open ☰ menu stacks above the + button at the bottom right", async () => {
    const sheet = document.createElement("style");
    sheet.textContent = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
    document.head.append(sheet);
    const fab = document.createElement("button");
    fab.className = "session-input-fab";
    document.body.append(fab);
    try {
      const root = await openWith(
        [
          jsonl(userContentRow("q", { uuid: uuidOf("u", 1) })),
          jsonl(assistantContentRow([textBlock("a")], { uuid: uuidOf("a", 1) })),
        ],
        { position: uuidOf("a", 1) },
      );
      const toggle = instanceOf(root.querySelector(".tl-msg-menu-toggle"), HTMLElement, "☰");
      await act(() => toggle.click());
      const menu = instanceOf(root.querySelector(".tl-msg-menu"), HTMLElement, "menu");
      const menuZ = Number(getComputedStyle(menu).zIndex);
      const fabZ = Number(getComputedStyle(fab).zIndex);
      expect(Number.isFinite(menuZ)).toBe(true);
      expect(Number.isFinite(fabZ)).toBe(true);
      expect(menuZ).toBeGreaterThan(fabZ);
    } finally {
      fab.remove();
      sheet.remove();
    }
  });

  // 何を保証するか: 吹き出しの足元の行のツールバー (翻訳のタブ・md|source・付随
  // ボタン) は折り返さない 1 行で、吹き出しの幅に収まらない分は横へ送る。足元の
  // 行は時刻とツールバーの間で折り返し、吹き出しの幅で止まる。ツールバーが折り
  // 返すと、見えない (hover の時だけ出る) ツールバーの行が増えて時刻の下に何行も
  // の空きが出る (docs/issue/2026-11-23-bubble-footer-toolbar-wraps-on-narrow-width.md)。
  // 足元の行が吹き出しの幅で止まらないと、1 行のツールバーの幅で吹き出しの右端
  // より外へはみ出す (docs/issue/archive/2026-11-19-msg-footer-overflows-bubble-narrow.md)。
  // happy-dom はレイアウトしないので算出値を固定し、高さと幅は
  // e2e/bubble-footer.e2e.ts がブラウザで測る。
  test("the bubble footer's toolbar stays one line and scrolls sideways instead of wrapping or widening the bubble", async () => {
    const sheet = document.createElement("style");
    sheet.textContent = await Bun.file(new URL("../src/public/app.css", import.meta.url)).text();
    document.head.append(sheet);
    try {
      const root = await openWith(
        [
          jsonl(userContentRow("q", { uuid: uuidOf("u", 1) })),
          jsonl(assistantContentRow([textBlock("a")], { uuid: uuidOf("a", 1) })),
        ],
        { position: uuidOf("a", 1) },
      );
      const toolbar = instanceOf(
        root.querySelector(".tl-bubble-assistant > .tl-bubble-footer > .tl-msg-toolbar"),
        HTMLElement,
        "footer toolbar",
      );
      const style = getComputedStyle(toolbar);
      expect(style.flexWrap).toBe("nowrap");
      expect(style.overflowX).toBe("auto");
      expect(style.minWidth).toBe("0");
      const footer = instanceOf(toolbar.parentElement, HTMLElement, "footer");
      expect(getComputedStyle(footer).flexWrap).toBe("wrap");
      expect(getComputedStyle(footer).maxWidth).toBe("100%");
    } finally {
      sheet.remove();
    }
  });
});
