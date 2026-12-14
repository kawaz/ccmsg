// 境界の行のバブル (ユーザの発話、assistant の最終応答、API エラー)。
import { memo } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import { formatClockTime } from "../../utils.ts";
import { useDismissOnOutsidePointer } from "../../useDismissOnOutsidePointer.ts";
import { type TurnLine } from "../../transcript-model.ts";
import { Tabs } from "../Tabs.tsx";
import { type TLSearchCtx } from "./useInViewSearch.ts";
import { type TranslationAvailability, useBubbleTranslationTab } from "./translation.ts";
import { BubbleFooter } from "./BubbleFooter.tsx";
import { SegmentView } from "./segments.tsx";
import { systemMessageRawText } from "./system-messages.tsx";
import { DumpDialog } from "./actions.tsx";
import { CommentReplyRow, CommentReplyHead, useReplyMarks } from "./comments.tsx";

/** 本文の表示形式のタブ (md / source)。assistant・ユーザ・`comment_reply` の
 * 返信・btw の答えの吹き出しの足元に並べる。 */
export function BodyViewTabs({
  source,
  onSelect,
  mdTitle,
  sourceTitle,
  tabIndex,
}: {
  source: boolean;
  onSelect: (source: boolean) => void;
  mdTitle: string;
  sourceTitle: string;
  tabIndex?: number;
}) {
  return (
    <Tabs
      class="tl-thinking-tabs joined-buttons"
      tabClass="tl-thinking-tab"
      label="本文の表示形式"
      tabIndex={tabIndex}
      selected={source ? "source" : "md"}
      onSelect={(id) => onSelect(id === "source")}
      items={[
        { id: "md", label: "md", title: mdTitle },
        { id: "source", label: "source", title: sourceTitle },
      ]}
    />
  );
}

export function UserPromptBubble({
  line,
  offsetKey,
  translationAvailability,
  now,
  searchCtx,
}: {
  line: TurnLine;
  offsetKey: number;
  translationAvailability: TranslationAvailability;
  now: number;
  searchCtx: TLSearchCtx | undefined;
}) {
  // 既定のタブは応答のバブルと同じ判定 (DR-0049 §8)。訳すのは text segment
  // だけで、添付などそれ以外の表示は原文のまま。
  const bubbleRef = useRef<HTMLDivElement>(null);
  const bodyText = line.segments
    .flatMap((seg) => (seg.kind === "text" ? [seg.text] : []))
    .join("\n\n");
  const { tab, selectTab } = useBubbleTranslationTab({
    text: bodyText,
    availability: translationAvailability,
    elementRef: bubbleRef,
    defaultByText: false,
  });
  // md は応答と同じ markdown の描画 (DR-0010 §6)、source は打たれた文字そのもの。
  const [source, setSource] = useState(false);
  return (
    <div ref={bubbleRef} class="tl-bubble tl-bubble-right">
      <div class="tl-bubble-body">
        {line.segments.length === 0 ? (
          <span class="tl-empty-turn">(空)</span>
        ) : (
          line.segments.map((seg, i) => (
            <SegmentView
              key={i}
              segment={seg}
              translationAvailability={translationAvailability}
              ts={line.ts}
              foldGroupOpen={false}
              searchKey={`${offsetKey}-${i}`}
              searchCtx={searchCtx}
              userView={{ tab, source }}
            />
          ))
        )}
        <CommentReplyRow />
      </div>
      {/* 右寄せの吹き出しに合わせて時刻を右端に揃える。 */}
      <BubbleFooter
        translation={{ availability: translationAvailability, tab, onSelect: selectTab }}
        ts={line.ts}
        now={now}
        timeAtEnd
      >
        <BodyViewTabs
          source={source}
          onSelect={setSource}
          mdTitle="markdown として表示"
          sourceTitle="打たれた文字をそのまま表示 (コピペ用)"
        />
      </BubbleFooter>
    </div>
  );
}

/** assistant バブルのハンバーガーから開く「重い操作」一式に必要なもの。
 *
 * dump は URL の選択位置 (`position`) を範囲の基準にする操作で、バブルの
 * ツールバーはその導線を増やすだけ (不可逆・重い操作は明示選択に留め、
 * hover だけで発火させない)。ハンバーガーを開く操作自体がその明示選択に
 * 当たるため、開いた項目をその場で選択位置にする。 */
export interface BubbleActions {
  sid: string;
  /** 現在の選択位置 (URL の position、無選択なら "head")。 */
  position: string;
  /** この項目を選択位置にする (選択済みなら呼ばない — toggle なので外れる)。 */
  onSelect: (uuid: string) => void;
}

/** ハンバーガーのメニュー。項目は操作の入口だけを並べ、選ぶものは開いた
 * ダイアログに置く (DR-0081 §1)。 */
function BubbleActionsMenu({ onDump }: { onDump: () => void }) {
  return (
    // 本文クリックは項目選択のトグルなので、メニュー内の余白へのクリックが
    // そこへ伝播すると、開いたばかりのメニューの足元 (選択位置) が外れる。
    // メニューの中はメニューの中で完結させる。
    <div class="tl-msg-menu" onClick={(e) => e.stopPropagation()}>
      <button type="button" class="tl-float-action" onClick={onDump}>
        チャットを dump
      </button>
    </div>
  );
}

export function AssistantBubble({
  line,
  offset,
  translationAvailability,
  now,
  searchCtx,
  actions,
}: {
  line: TurnLine;
  offset: number;
  translationAvailability: TranslationAvailability;
  now: number;
  searchCtx: TLSearchCtx | undefined;
  /** 重い操作 (dump) の材料。エージェントの TL (DR-0073 §8) のように dump の
   * メニューを表示しない文脈では undefined で、ハンバーガー自体を表示しない。 */
  actions: BubbleActions | undefined;
}) {
  // 既定のタブは thinking と同じ判定 (DR-0049 §8): ja(plamo) が使えて本文に
  // 英語の段落があれば ja(plamo)、それ以外は original。本文はバブルの中の
  // text segment をつないだもの (ツールバー 1 つがその全部に効く)。
  const bubbleRef = useRef<HTMLDivElement>(null);
  const bodyText = line.segments
    .flatMap((seg) => (seg.kind === "text" ? [seg.text] : []))
    .join("\n\n");
  const { tab, selectTab } = useBubbleTranslationTab({
    text: bodyText,
    availability: translationAvailability,
    elementRef: bubbleRef,
    defaultByText: true,
  });
  const [source, setSource] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [dumpOpen, setDumpOpen] = useState(false);

  // メニューは選択位置に紐づいて意味を持つので、選択が他の項目へ移ったら
  // 畳む (残すと、開いた項目でなく選択中の別の項目への操作になる)。
  const selectedHere = actions !== undefined && actions.position === line.uuid;
  useEffect(() => {
    if (menuOpen && !selectedHere) setMenuOpen(false);
  }, [menuOpen, selectedHere]);

  // メニューは本文の上に重なるオーバーレイなので、外側を触ったら畳む
  // (置きっぱなしだと下の項目が押せない)。足元の行ごと囲うことで、翻訳
  // タブ等の隣接操作では閉じない。
  const footerRef = useRef<HTMLDivElement>(null);
  useDismissOnOutsidePointer(footerRef, menuOpen, () => setMenuOpen(false));
  useEffect(() => {
    if (!menuOpen) return;
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);

  return (
    <div class="tl-bubble tl-bubble-left tl-bubble-assistant" ref={bubbleRef}>
      <div class="tl-bubble-body">
        {line.segments.map((seg, i) => (
          <SegmentView
            key={i}
            segment={seg}
            translationAvailability={translationAvailability}
            ts={line.ts}
            foldGroupOpen={false}
            searchKey={`${offset}-${i}`}
            searchCtx={searchCtx}
            assistantView={{ tab, source }}
          />
        ))}
        <CommentReplyRow read={line.uuid} />
      </div>
      <BubbleFooter
        translation={{ availability: translationAvailability, tab, onSelect: selectTab }}
        ts={line.ts}
        now={now}
        open={menuOpen}
        footerRef={footerRef}
      >
        <BodyViewTabs
          source={source}
          onSelect={setSource}
          mdTitle="markdown として表示"
          sourceTitle="markdown の原文を表示 (コピペ用)"
        />
        {actions === undefined ? null : (
          // ☰ とメニューを同じ包みに入れる: メニューはこの包みを基準に
          // 絶対配置され、TL のレイアウトを一切動かさない。
          <div class="tl-msg-menu-anchor">
            <button
              type="button"
              class="tl-thinking-tab tl-msg-menu-toggle"
              aria-expanded={menuOpen}
              aria-label="この項目の操作"
              title="dump"
              onClick={() => {
                const next = !menuOpen;
                // 開く操作 = この項目を dump の対象に決める明示選択。
                if (next && !selectedHere && line.uuid) actions.onSelect(line.uuid);
                setMenuOpen(next);
              }}
            >
              ☰
            </button>
            {menuOpen ? (
              <BubbleActionsMenu
                onDump={() => {
                  setMenuOpen(false);
                  setDumpOpen(true);
                }}
              />
            ) : null}
            {dumpOpen ? (
              // ダイアログは top layer に出るが DOM では吹き出しの中にあるので、
              // 中のクリックが本文の選択トグルへ伝播しないよう包みで止める。
              <div class="tl-dump-dialog-host" onClick={(e) => e.stopPropagation()}>
                <DumpDialog
                  sid={actions.sid}
                  position={actions.position}
                  onClose={() => setDumpOpen(false)}
                />
              </div>
            ) : null}
          </div>
        )}
      </BubbleFooter>
    </div>
  );
}

/** The agent's reply to a comment (DR-0062 §12): drawn from its
 * `comment_reply` call's row, much as a response is (the body as the same
 * markdown, the translation and md | source tabs), with a head that says it
 * answers a comment and which, its 返信 and the thread's ✔️ / ✅. */
export function CommentReplyBubble({
  cid,
  replyTo,
  body,
  ts,
  now,
  translationAvailability,
  searchKey,
  searchCtx,
}: {
  cid: string;
  replyTo: string;
  body: string;
  ts: string | null;
  now: number;
  translationAvailability: TranslationAvailability;
  /** The search unit's key: the call's segment's (`${offset}-${index}`). */
  searchKey: string;
  searchCtx: TLSearchCtx | undefined;
}) {
  const bubbleRef = useRef<HTMLDivElement>(null);
  const { tab, selectTab } = useBubbleTranslationTab({
    text: body,
    availability: translationAvailability,
    elementRef: bubbleRef,
    defaultByText: true,
  });
  const [source, setSource] = useState(false);
  const { resolved, selected } = useReplyMarks(cid, replyTo);
  return (
    <div
      class="tl-bubble tl-bubble-left tl-bubble-assistant tl-bubble-comment-reply"
      ref={bubbleRef}
      data-comment-kind="comment"
      data-resolved={resolved ? "" : undefined}
      data-comment-selected={selected ? "" : undefined}
    >
      <div class="tl-bubble-body">
        <CommentReplyHead replyTo={replyTo} />
        <SegmentView
          segment={{ kind: "text", role: "assistant", text: body }}
          translationAvailability={translationAvailability}
          ts={ts}
          foldGroupOpen={false}
          searchKey={searchKey}
          searchCtx={searchCtx}
          assistantView={{ tab, source }}
        />
        <CommentReplyRow resolve={cid} />
      </div>
      <BubbleFooter
        translation={{ availability: translationAvailability, tab, onSelect: selectTab }}
        ts={ts}
        now={now}
      >
        <BodyViewTabs
          source={source}
          onSelect={setSource}
          mdTitle="markdown として表示"
          sourceTitle="markdown の原文を表示 (コピペ用)"
        />
      </BubbleFooter>
    </div>
  );
}

// The bubbles of the Timeline's list. A live-tail append re-renders Timeline(),
// which hands every bubble in the transcript a new element; without memo each
// of them re-rendered (a thousand bubbles on a window read back to the start:
// most of what a push cost once the markdown stopped being parsed again,
// docs/findings/2026-11-19-timeline-push-script-cost.md). Their props hold
// still for an unchanged row: incremental-cross-line.ts hands back the same
// `line`, and Timeline() memoizes `translationAvailability`, `searchCtx` and
// `actions` (FoldGroup's memo relies on the same).
export const MemoUserPromptBubble = memo(UserPromptBubble);
export const MemoAssistantBubble = memo(AssistantBubble);

/** Claude Code's synthesized "the turn was cut short" line
 * (`assistantMessageKind === "api-error"`, transcript-model.ts) — main-context
 * overflow, API failure, usage limit, ... It wears the wire "assistant" role,
 * so AssistantBubble would render it as the agent's own final response
 * (purple bubble, markdown), which reads as "the agent said this".
 *
 * Rendered as a danger-colored notice row rather than a chat bubble: the
 * bubble shape *is* the "someone spoke" signal in this Timeline (user green /
 * assistant purple / peer blue), so anything that isn't speech must leave it.
 * It stays a standalone boundary entry (not folded into the surrounding tools
 * group like system-origin user lines are) because it marks where a turn
 * ended — the same structural role `assistant-response` plays — and because a
 * failure that cost a whole turn shouldn't need a click to notice.
 *
 * Body text is rendered verbatim (no markdown): the wording is the upstream
 * CLI's — sometimes a raw JSON error payload — not authored prose. */
export function ApiErrorNotice({ line }: { line: TurnLine }) {
  const text = systemMessageRawText(line.segments);
  return (
    <div
      class="tl-line tl-api-error"
      title="Claude Code が報告した turn の中断 (エージェントの発話ではない)"
    >
      {line.ts ? <span class="tl-time">{formatClockTime(line.ts)}</span> : null}
      <span class="tl-api-error-label">turn interrupted</span>
      {text === "" ? (
        <span class="tl-empty-turn">(空)</span>
      ) : (
        <span class="tl-api-error-text">{text}</span>
      )}
    </div>
  );
}

/** The end of the session's Timeline while the session is Waiting (a dialog
 * waits for the person, DR-0059). Waiting is said by the agents rows alone and
 * never written to the transcript, so this is the one place the Timeline
 * shows it: where the eye goes when nothing seems to come back, the same row
 * shape as the API error's notice in warn. */
export function WaitingNotice() {
  return (
    <div class="tl-line tl-waiting-notice" role="status">
      <span class="tl-waiting-notice-label">Waiting...</span>
    </div>
  );
}

/** The end of the session's Timeline while every Claude Code process of the
 * session has ended (DR-0080 §2): a Timeline left open does not otherwise
 * tell a stopped session from one that only says nothing. The same row shape
 * as Waiting... in danger. With `onRestart` (the daemon can launch), 再起動
 * beside the words: the Status tab's 再起動, opened there (DR-0080 §3). */
export function ProcessEndedNotice({ onRestart }: { onRestart?: (() => void) | undefined }) {
  return (
    <div class="tl-line tl-process-ended-notice" role="status">
      <span class="tl-process-ended-notice-label">プロセスは停止済み</span>
      {onRestart !== undefined ? (
        <button
          type="button"
          class="tl-process-ended-restart"
          title="Status タブで再起動を開く"
          onClick={onRestart}
        >
          再起動
        </button>
      ) : null}
    </div>
  );
}
