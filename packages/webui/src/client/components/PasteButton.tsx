/** @jsxImportSource preact */
// 本文を書く欄の貼り付けボタン (📋、DR-0065 §8)。押すとクリップボードを読み、
// 中身に合う貼り付け方法の候補をボタン上に重ねて広げる。選んだ方法でカーソル
// 位置 (選択があれば置換) に挿入し、文字以外 (画像・ファイル) は選ばせずに添付する。
// 読めない・空・失敗時は何もしない。
//
// ボタンも並びも、押して textarea のフォーカス・カーソル・ソフトウェアキーボードを
// 動かさない (compose-focus.ts)。読んだ中身は並びを開いている間だけ持つ。
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { insertAtSelection } from "../paste-html-as-markdown.ts";
import { attachmentSizeLabel, pastedText, type PasteWay } from "../paste-ways.ts";
import { hasMarkdownStructure, parsePastedHtml } from "../pasted-html.ts";
import { keepsFocusOf, useComposeControlTabIndex } from "./compose-focus.ts";
import type { ComposeView } from "./ComposePreview.tsx";

/** 並びを開いている間に持つ、読んだクリップボードの文字。 */
type Offer =
  | { readonly kind: "html"; readonly html: string; readonly plain: string }
  | { readonly kind: "plain"; readonly plain: string };

type ClipboardRead = Offer | { readonly kind: "files"; readonly files: readonly File[] };

type Way = PasteWay | "attachment";

const HTML_WAYS: readonly Way[] = ["plain", "markdown", "attachment"];
const PLAIN_WAYS: readonly Way[] = ["plain", "markdown", "quote", "block", "attachment"];

/** 添付にする文字のファイルの名前。 */
const PASTED_TEXT_NAME = "pasted.txt";

export function PasteButton({
  view,
  onFiles,
  disabled,
}: {
  /** 欄の md | source (md の間は押せない)。textarea はその入れ物の中のもの。 */
  view: ComposeView;
  /** 添付を持つ欄の、ファイルを添付にして `[FILE<N>]` を入れる口。無い欄は添付の
   * 入れ方を出さず、文字でない中身は入れない。 */
  onFiles?: (files: readonly File[]) => void;
  disabled: boolean;
}) {
  const [offer, setOffer] = useState<Offer | null>(null);
  const waysRef = useRef<HTMLSpanElement | null>(null);
  const waysId = useId();
  // 読んでいる間に押し直す・閉じる操作があったら、前の読みの結果は使わない。
  const readCount = useRef(0);
  const { frameRef } = view;
  const field = {
    get current(): HTMLTextAreaElement | null {
      return textareaIn(frameRef.current);
    },
  };
  const keepFocus = keepsFocusOf(field);
  const tabIndex = useComposeControlTabIndex();

  // 並びは popover="auto" (top layer)。外側を押す・Esc で閉じるのはブラウザの
  // light dismiss に任せ、閉じたこと (toggle) を状態に写す。📋 は並びの
  // popovertarget なので、📋 を押すのは並びの外側に数えない (押し直しは press が閉じる)。
  // 開く・閉じるは状態から並びの表示へ写す (中身を描いた後に出すと、📋 の大きさから
  // 広がる @starting-style がその中身に効く)。欄への入力でも閉じる。
  useLayoutEffect(() => {
    const ways = waysRef.current;
    if (ways === null) return;
    if (offer === null) {
      if (ways.matches(":popover-open")) ways.hidePopover();
      return;
    }
    if (!ways.matches(":popover-open")) ways.showPopover();
    const textarea = textareaIn(frameRef.current);
    const close = () => setOffer(null);
    textarea?.addEventListener("input", close);
    return () => textarea?.removeEventListener("input", close);
  }, [offer, frameRef]);

  const onToggle = (event: { newState: string }) => {
    if (event.newState !== "closed") return;
    readCount.current++;
    setOffer(null);
  };

  const press = () => {
    const count = ++readCount.current;
    if (offer !== null) {
      setOffer(null);
      return;
    }
    void readClipboard().then((read) => {
      if (count !== readCount.current || read === null) return;
      if (read.kind === "files") onFiles?.(read.files);
      else setOffer(read);
    });
  };

  const choose = (way: Way, chosen: Offer) => {
    readCount.current++;
    setOffer(null);
    if (way === "attachment") {
      onFiles?.([new File([chosen.plain], PASTED_TEXT_NAME, { type: "text/plain" })]);
      return;
    }
    if (way === "markdown" && chosen.kind === "html") {
      // 部品の読み込みや変換に失敗したら、何も入れず何も出さない。
      void import("../html-to-markdown.ts")
        .then(({ htmlToMarkdown }) => {
          const markdown = htmlToMarkdown(chosen.html);
          if (markdown !== null) insertInto(field.current, way, markdown);
        })
        .catch(() => undefined);
      return;
    }
    insertInto(field.current, way, chosen.plain);
  };

  const ways = offer === null ? [] : offer.kind === "html" ? HTML_WAYS : PLAIN_WAYS;
  return (
    <span class="compose-paste">
      <button
        type="button"
        class="composer-attach-btn compose-paste-btn"
        aria-label="貼り付け方を選ぶ"
        title="貼り付け方を選ぶ"
        aria-expanded={offer !== null}
        popovertarget={waysId}
        popovertargetaction="hide"
        disabled={disabled || !view.source}
        tabIndex={tabIndex}
        onPointerDown={keepFocus}
        onClick={press}
      >
        <span aria-hidden="true">📋</span>
      </button>
      <span
        id={waysId}
        ref={waysRef}
        popover="auto"
        class="compose-paste-ways joined-buttons"
        role="group"
        aria-label="貼り付け方"
        onToggle={onToggle}
      >
        {offer === null
          ? null
          : ways
              .filter((way) => way !== "attachment" || onFiles !== undefined)
              .map((way) => (
                <button
                  key={way}
                  type="button"
                  class="compose-paste-way"
                  tabIndex={tabIndex}
                  onPointerDown={keepFocus}
                  onClick={() => choose(way, offer)}
                >
                  {way === "attachment" ? `attachment (${attachmentSizeLabel(offer.plain)})` : way}
                </button>
              ))}
      </span>
    </span>
  );
}

/** 欄の入れ物 (md | source の箱) の中の textarea。 */
function textareaIn(frame: HTMLElement | null): HTMLTextAreaElement | null {
  return frame?.querySelector("textarea") ?? null;
}

/** `text` を `way` の形で `el` の今の選択の位置に入れる。書けない欄には入れない。 */
function insertInto(el: HTMLTextAreaElement | null, way: PasteWay, text: string): void {
  if (el === null || !el.isConnected || el.readOnly || el.disabled) return;
  if (el.ownerDocument.activeElement !== el) el.focus({ preventScroll: true });
  insertAtSelection(el, pastedText(way, text, el.value.slice(0, el.selectionStart)));
}

/** クリップボードの中身。markdown に直す HTML (DR-0065 §2) があれば html、無くて
 * text/plain があれば plain、文字でないものだけなら files。読めない (拒否・未対応・
 * 失敗) か空なら null。 */
async function readClipboard(): Promise<ClipboardRead | null> {
  try {
    let html = "";
    let plain = "";
    const files: File[] = [];
    for (const item of await navigator.clipboard.read()) {
      for (const type of item.types) {
        if (type === "text/html") html ||= await (await item.getType(type)).text();
        else if (type === "text/plain") plain ||= await (await item.getType(type)).text();
        else if (!type.startsWith("text/")) {
          files.push(new File([await item.getType(type)], pastedName(type), { type }));
        }
      }
    }
    if (html !== "" && hasMarkdownStructure(parsePastedHtml(html))) {
      return { kind: "html", html, plain };
    }
    if (plain !== "") return { kind: "plain", plain };
    return files.length > 0 ? { kind: "files", files } : null;
  } catch {
    return null;
  }
}

/** 文字でない中身を添付にする時のファイルの名前 (`image/png` → `pasted.png`)。
 * 添付の拡張子は名前から取られる。 */
function pastedName(type: string): string {
  const subtype = /^[^/]+\/([a-z0-9.-]+)/i.exec(type)?.[1];
  return subtype === undefined ? "pasted" : `pasted.${subtype}`;
}
