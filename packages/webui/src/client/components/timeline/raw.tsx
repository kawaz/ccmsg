// 項目ごとの jsonl トグルと、元の JSONL 行の表示 (raw / pretty)。
import { type ComponentChildren, type TargetedMouseEvent } from "preact";
import { useCallback, useContext, useMemo, useRef, useState } from "preact/hooks";
import { type RawTranscriptRow } from "../../transcript-model.ts";
import {
  canPrettyRawLine,
  prettyRawLine,
  setRawViewPretty,
  useRawViewPretty,
  RAW_PRETTY_MAX_CHARS,
} from "../../raw-view-mode.ts";
import { CodeBlock } from "../CodeBlock.tsx";
import { CopyablePreText } from "../CodeCopyFrame.tsx";
import { ItemRawContext, TimelineFilterContext, TimelinePositionContext } from "./context.ts";
import { useFilterClamp } from "./useFilterClamp.ts";
import type { TimelineFilter } from "../../locator.ts";
import { BookmarkStar, threadPlaceAttributes, useBookmarked, useThreadPress } from "./bookmark.tsx";
import type { ThreadPlace } from "../../comment-threads.ts";
import { PromptSteps, type PromptStepTargets } from "./PromptSteps.tsx";
import { CommentMark, CommentTargetScope, type CommentTarget } from "./comments.tsx";
import type { FoldSubject } from "../../item-fold.ts";
import { useItemFold } from "./ItemFolded.tsx";
import { clickKind } from "../../click-kind.ts";

/** raw / pretty の切替タブ。raw 展開のすぐ上に出す (全体 raw ビューの先頭、
 * 項目トグルなら展開した行の直前)。設定は raw-view-mode.ts のグローバル store
 * で共有し、全体ビュー・項目トグル・複数ペインの Timeline で同じ値を見る。
 * `disabled` は整形できる行が 1 つも無い場合にボタンを無効化する。 */
function RawModeTabs({
  disabled = false,
  disabledReason,
  children,
}: {
  disabled?: boolean;
  disabledReason?: string;
  /** Put after the tabs on their row (where the item's lines sit in the file). */
  children?: ComponentChildren;
}) {
  const pretty = useRawViewPretty();
  const setPretty = setRawViewPretty;
  return (
    <div class="tl-raw-mode">
      <button
        type="button"
        class={"tl-thinking-tab" + (pretty ? "" : " active")}
        aria-pressed={!pretty}
        onClick={() => setPretty(false)}
        title="JSONL の行をそのまま表示"
      >
        raw
      </button>
      <button
        type="button"
        class={"tl-thinking-tab" + (pretty ? " active" : "")}
        aria-pressed={pretty}
        disabled={disabled}
        onClick={() => setPretty(true)}
        title={disabled ? disabledReason : "JSON として整形して表示"}
      >
        pretty
      </button>
      {children}
    </div>
  );
}

/** The `jsonl` toggle of one item. The label is "jsonl" rather than "raw"
 * because a ccmsg bubble and a system message carry a msg|raw tab of their
 * own: theirs is the body text without the rich parse, this is the JSONL line
 * the item was made from. */
function ItemRawToggleButton({ raw, onToggle }: { raw: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      class="tl-item-raw-toggle"
      aria-pressed={raw}
      title={raw ? "この項目をリッチ表示に戻す" : "この項目の元 JSONL 行を表示"}
      onClick={onToggle}
    >
      jsonl
    </button>
  );
}

/** The jsonl lines of the item at `offset`, as the toggle shows them. */
function ItemRawView({ offset }: { offset: number }) {
  return (
    <div class="tl-raw-view">
      <ItemRawRows offset={offset} />
    </div>
  );
}

/**
 * Wraps one rendered timeline item with a `jsonl` toggle that swaps its body
 * for the verbatim jsonl line(s) it came from. The item stays mounted while
 * the toggle is on: its fold's summary (`▼ mode`) keeps its place and only
 * what is under it changes (app.css hides the rest), and turning the toggle
 * off brings back the item as it was, open folds included. An item with no
 * summary (a tool card, a say) is hidden whole. Layout-neutral by
 * construction: the wrapper is a column flex box that spans the width of the
 * container the item lives in (`.tl-lines`, a one-column grid, or
 * `.tl-guided-content`, a column flex box), so a bubble's own `align-self`
 * decides which side it sits on.
 *
 * Every item carries the `jsonl` toggle and, right of it, the ☆ / ⭐ of its
 * bookmark (DR-0058, BookmarkStar) at its top right corner, laid over the
 * item (absolute: the item's height and the gaps between items do not
 * change). A user's prompt (`controlsAbove`) is a bubble at the right whose
 * top right corner is its text, so the pair stands just above the bubble
 * instead. An item with a uuid (a row of the transcript) is a position of the
 * Timeline (`data-timeline-uuid`): a click on it selects it, or under a filter
 * moves to it (TimelinePositionContext), and it can be bookmarked; one
 * without (a line that does not read) shows the star disabled.
 */
export function ItemRawToggle({
  offset,
  uuid,
  notifs = [],
  searchHit = false,
  controlsAbove = false,
  promptSteps,
  commentTarget,
  place,
  fold,
  children,
}: {
  offset: number;
  /** The uuid of the item's row: its position in the Timeline. */
  uuid?: string;
  /** The badge kinds this item answers to (DR-0050 §5): it stays shown while
   * the Timeline is filtered to one of them. A comment sent is both a
   * person's prompt and a comment (DR-0062 §12). */
  notifs?: readonly TimelineFilter[];
  /** The in-view search matched the item's row: the 🔍 filter keeps it
   * shown (DR-0022 §3). */
  searchHit?: boolean;
  /** The jsonl toggle and the star stand just above the item (a user's
   * prompt, a bubble at the right) rather than over its top right corner. */
  controlsAbove?: boolean;
  /** A user's prompt in the session's Timeline: the 「↑前 | 次↓」 left of the
   * jsonl toggle (DR-0058 §3). */
  promptSteps?: PromptStepTargets;
  /** What a comment on this item is on (DR-0062 §2): an item that can be
   * commented on carries its 💬, its bubble's 返信 and the form it opens. */
  commentTarget?: CommentTarget;
  /** Where it stands in the 💬 filter, by thread (DR-0062 §13). */
  place?: ThreadPlace | undefined;
  /** What the item is, for whether it folds to a bubble of one line
   * (item-fold.ts): an item of a comment thread (DR-0062 §12). */
  fold?: FoldSubject | undefined;
  children: ComponentChildren;
}) {
  const folding = useItemFold(fold);
  const [raw, setRaw] = useState(false);
  const bookmarked = useBookmarked(uuid);
  const toggle = useCallback(() => setRaw((v) => !v), []);
  const itemRef = useRef<HTMLDivElement>(null);
  const filter = useContext(TimelineFilterContext);
  const position = useContext(TimelinePositionContext);
  const selectedPosition = uuid !== undefined && position?.position === uuid;
  const onSelectPosition = position?.select;
  const clamp = useFilterClamp(
    itemRef,
    filter,
    filter !== null &&
      (notifs.includes(filter) ||
        (filter === "bookmark" && bookmarked) ||
        (filter === "search" && searchHit)),
  );
  // A press of the item (not on a control in it, not the end of a text
  // choice) selects its position, or
  // under a filter moves to it (Timeline's onSelectPosition). An item whose
  // body the filter clamps is opened by it instead (DR-0058 §6).
  // Under the 💬 filter a person's comment opens or closes its thread
  // instead, before the clamp: an open thread's items are not clamped
  // (DR-0062 §13).
  const pressThread = useThreadPress(place);
  const onClick = (event: TargetedMouseEvent<HTMLDivElement>) => {
    const kind = clickKind(event);
    // A press of a folded item's bubble opens it, and of one opened from its
    // line folds it back: neither is a press for its position (DR-0062 P37).
    if (folding.press?.(event, kind) === true) return;
    // A control's press is its own, and a click that ends a text choice is
    // the choice's (a comment on a range starts from it): neither selects.
    if (kind !== "area") return;
    if (pressThread !== null) {
      pressThread(event.currentTarget);
      return;
    }
    if (clamp.clamped) {
      clamp.expand();
      return;
    }
    if (uuid !== undefined && onSelectPosition !== undefined) onSelectPosition(uuid);
  };
  return (
    <CommentTargetScope target={commentTarget} selected={selectedPosition}>
      <div
        ref={itemRef}
        class={`tl-item${controlsAbove ? " tl-item-controls-above" : ""}${raw ? " tl-item-raw-on" : ""}${selectedPosition ? " tl-position-selected" : ""}`}
        data-timeline-uuid={uuid}
        data-notif={notifs.length > 0 ? notifs.join(" ") : undefined}
        data-search-hit={searchHit ? "" : undefined}
        data-bookmarked={bookmarked ? "" : undefined}
        data-activatable={
          clamp.clamped ||
          pressThread !== null ||
          (uuid !== undefined && onSelectPosition !== undefined)
            ? ""
            : undefined
        }
        data-clamped={clamp.clamped ? "" : undefined}
        data-expanded={clamp.expanded ? "" : undefined}
        {...threadPlaceAttributes(place)}
        {...folding.attrs}
        onClick={onClick}
      >
        {promptSteps === undefined ? null : <PromptSteps {...promptSteps} />}
        <ItemRawToggleButton raw={raw} onToggle={toggle} />
        {folding.control}
        {children}
        {raw ? <ItemRawView offset={offset} /> : null}
        <CommentMark targetKey={commentTarget?.key} />
        <BookmarkStar uuid={uuid} />
      </div>
    </CommentTargetScope>
  );
}

/** The jsonl lines one item was built from, shown in place of the item's body
 * while its `jsonl` toggle is on. */
function ItemRawRows({ offset }: { offset: number }) {
  const lookup = useContext(ItemRawContext);
  const rows = (lookup?.sources.get(offset) ?? [])
    .map((o) => lookup?.rows.get(o))
    .filter((row): row is RawTranscriptRow => row !== undefined);
  // 対応する行が引けない = 表示の元になった行がキャッシュ外 (load older 前)
  // — rich 表示に戻す以外にできることがないのでその旨だけ出す。
  if (rows.length === 0) return <p class="tl-empty">(この項目の元 JSONL 行は読み込み範囲外)</p>;
  // この項目の行が 1 つも整形できないなら pretty を選ばせない (押しても
  // 全行が raw に落ちるだけ)。項目あたり数行なので毎 render の判定で足りる。
  const anyPretty = rows.some((row) => canPrettyRawLine(row.text));
  return (
    <>
      {/* 行の位置 (`L123 @2572835-3540 byte`) はタブの横にファイル順で並べる
       * (呼び出しと結果を 1 枚にしたカードなら 2 つ)。 */}
      <RawModeTabs
        disabled={!anyPretty}
        disabledReason="この項目の JSONL 行は JSON として整形できません"
      >
        {rows.map((row) => (
          <RawRowPosition key={row.offset} row={row} />
        ))}
      </RawModeTabs>
      {rows.map((row) => (
        <RawLineRow key={row.offset} row={row} />
      ))}
    </>
  );
}

/** Where a jsonl line sits in the transcript file, as
 * `L<line> @<byte offset>-<bytes> byte`: its 1-based line number (`L?` while
 * it is not known, RawTranscriptRow.line), the byte offset of its first byte
 * — the same number the rich view keys the item by — and its size in bytes.
 * Digits are not grouped, so a number can be pasted as-is into `dd skip=` or
 * `tail -c +`. */
function rawRowPositionText(row: RawTranscriptRow): string {
  return `L${row.line ?? "?"} @${row.offset}-${row.bytes} byte`;
}

function RawRowPosition({ row }: { row: RawTranscriptRow }) {
  return (
    <span
      class="tl-raw-position"
      title={`${row.line !== null ? `${row.line} 行目` : "行番号は不明 (読み込み範囲がファイル先頭から始まっていない)"}、byte offset ${row.offset}、${row.bytes} bytes`}
    >
      {rawRowPositionText(row)}
    </span>
  );
}

/** One line of the raw view: the jsonl text, always in full. */
function RawLineRow({ row }: { row: RawTranscriptRow }) {
  const pretty = useRawViewPretty();
  // 整形は選択中のときだけ (巨大行の JSON.parse を raw 表示のたびに走らせ
  // ない)。失敗しても表示を止めず raw に落として理由だけ添える — 壊れた行を
  // そのまま読めることが raw ビューの存在理由なので、整形不能は例外ではなく
  // 通常の分岐。
  const prettied = useMemo(() => (pretty ? prettyRawLine(row.text) : null), [pretty, row.text]);
  const text = prettied?.ok ? prettied.text : row.text;
  return (
    <div class="tl-raw-row">
      <div class="tl-raw-line">
        {prettied && !prettied.ok ? (
          <p class="tl-raw-note">
            {prettied.reason === "too-large"
              ? `(${row.text.length.toLocaleString()} 文字 — 整形の上限 ${RAW_PRETTY_MAX_CHARS.toLocaleString()} 文字を超えるため raw 表示)`
              : "(JSON として解釈できない行 — raw 表示)"}
          </p>
        ) : null}
        {prettied?.ok ? (
          // 装飾は FileViewer / markdown の fence と同じ Shiki パイプライン
          // (CodeBlock -> highlight.ts) をそのまま使う。json 文法は既に
          // バンドル済みで、トークナイズ失敗時の plain fallback も込み。
          <CodeBlock code={text} lang="json" />
        ) : (
          <CopyablePreText class="tl-fold-body tl-raw-text" text={text} />
        )}
      </div>
    </div>
  );
}
