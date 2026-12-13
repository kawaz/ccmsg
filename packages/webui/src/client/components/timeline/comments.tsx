// The comments of a session's Timeline (DR-0062 §3, §12, §13): the 返信
// button of a bubble (it opens the session's input on its comment tab), the
// 💬 of an item with comments, the bubble of a comment (sent, or not and
// marked so), the ✔️ / ✅ of a thread, the ✔️既読 / ✅既読 of a response
// (DR-0068 §6), and the 💬 filter's head (what it shows, and 全部送信).
//
// What a comment is on (its anchor) is the item's: the item provides it
// (CommentTargetContext) and the bubble's 返信 reads it, so the bubbles take
// no prop for it. What the Timeline holds of the session's comments, and
// what the input's comment tab writes on, are the Timeline's
// (TimelineCommentsContext).
import type { ComponentChildren } from "preact";
import { useCallback, useContext, useLayoutEffect, useState } from "preact/hooks";
import { useSyncExternalStore } from "preact/compat";
import {
  attachmentLinkedText,
  commentBlockOf,
  commentFileOf,
  type AgentReply,
  type CommentBlock,
  type CommentRecord,
  type QueueSendItem,
  type UserComment,
} from "@ccmsg/protocol";
import { useApp } from "../../context.ts";
import { useStoreState } from "../../useStore.ts";
import { fileHref as fileHrefOf, timelineHref } from "../../locator.ts";
import { fileTreePathOf } from "../../file-comment.ts";
import {
  COMMENT_SHOW_DEFAULT,
  COMMENT_SHOW_KEYS,
  commentErrorText,
  commentSelected,
  commentSendErrorDetail,
  NOT_CONNECTED_TEXT,
  type CommentShow,
  type CommentShowKey,
  recordQuoteOf,
  sendResultsText,
  type ItemCommentOn,
  threadLastCid,
  threadOpenOf,
  threadPressKey,
  threadResolvable,
  threadRootOf,
  threadResolved,
} from "../../comment-view.ts";
import { useResettableState } from "../../useKeyedState.ts";
import { StackedLabels } from "../StackedLabels.tsx";
import { sessionInputPanelId } from "../session-input.ts";
import { hasTabDraft, subscribeTabDrafts } from "../tab-drafts.ts";
import { BodyViewTabs } from "./bubbles.tsx";
import { BubbleFooter } from "./BubbleFooter.tsx";
import { UserWrittenText } from "./segments.tsx";
import {
  CommentTargetContext,
  ItemSelectedContext,
  SessionCommentsContext,
  TimelineCommentsContext,
  commentEditKey,
  type CommentTarget,
  type WrittenAnchor,
} from "./comment-context.ts";
import { QuoteMarks, REPLY_ROW_ON } from "./comment-quotes.tsx";
import { TimelineFilterContext, TimelinePositionContext } from "./context.ts";

export {
  CommentTargetContext,
  TimelineCommentsContext,
  type CommentTarget,
  type TimelineComments,
} from "./comment-context.ts";

/** What a comment on the whole item of row `uuid` is on (DR-0062 §2). */
export function itemCommentTarget(uuid: string, on: ItemCommentOn): CommentTarget {
  return { key: `u:${uuid}`, anchor: { kind: "message", uuid, msg_start_with: on.msg_start_with } };
}

/** Why a comment cannot be written where the session has no input. */
const NO_INPUT_TITLE = "このセッションには入力欄が無いので、コメントを書けない";

/** The 返信 of an item (DR-0062 §3): opens the session's input on its
 * comment tab, writing a comment on the whole item, or, while a quote is
 * chosen in the bubble's own text, on that quote (the input takes it as its
 * FAB's 💬 and its comment tab do). Only the items a person
 * answers in a thread carry it: the main conversation's response, a person's
 * prompt, an agent's comment_reply, a ccmsg message, what is told to a
 * subagent or teammate and what it answers, and a comment of the person's
 * sent to the conversation (a reply to it adds to it). It is a row of its
 * own at the bottom of the bubble's body, the button at its right end,
 * always shown. Nothing where the item cannot be commented on. Where the
 * session has no input, the button is there and cannot be pressed.
 *
 * The row's parent is the bubble's region (comment-quotes.tsx), and the row
 * says what a comment on the bubble is by (its target's key). While the
 * item around is the one selected in the Timeline, the row says the item can
 * be commented on (the input's comment tab is offered it). While the input
 * writes a comment on the whole bubble, the row is marked so and app.css
 * marks the bubble.
 *
 * An agent's reply or a btw answer whose thread goes on further down, apart
 * from it, carries 「↓続きへ↓」 in the middle of the same row (§12).
 *
 * A bubble of a comment thread passes `resolve`, the cid its ✔️ / ✅ resolves
 * the thread by (§6, P14): the button stands just left of 返信. A response's
 * bubble passes `read`, its message's uuid, for its ✔️既読 / ✅既読 in the
 * same place (DR-0068 §6); it is not a thread's, so the two never stand
 * together.
 *
 * The labels are the CSS `content`, not text of the DOM (as 「! で実行」 is,
 * PermitRequestBubble's BangButton): it is inside the bubble's body, where
 * text would join what is selected and copied, and the body's text. The
 * name read out is its aria-label.
 *
 * While something written on the item is kept and the input is not writing
 * on it (tab-drafts.ts), 返信 shows so as the closed FAB with a draft does:
 * its colour and its bounce, and the FAB's title. */
export function CommentReplyRow({
  resolve,
  read,
}: {
  resolve?: string;
  read?: string | undefined;
}) {
  const comments = useContext(TimelineCommentsContext);
  const target = useContext(CommentTargetContext);
  const itemSelected = useContext(ItemSelectedContext);
  // The bubble's region (comment-quotes.tsx): the element this row is in.
  const [region, setRegion] = useState<Element | null>(null);
  const rowRef = useCallback((row: HTMLDivElement | null) => {
    setRegion(row?.parentElement ?? null);
  }, []);
  const sid = comments?.sid;
  const targetKey = target?.key;
  const drafted = useSyncExternalStore(
    subscribeTabDrafts,
    () => sid !== undefined && targetKey !== undefined && hasTabDraft(sid, targetKey),
  );
  // What the bubble is, as plain values: the target is a new object each
  // render of the item.
  const onCid = target?.anchor.kind === "comment" ? target.anchor.cid : undefined;
  const onUuid = target?.anchor.kind === "message" ? target.anchor.uuid : undefined;
  const onStart = target?.anchor.kind === "message" ? target.anchor.msg_start_with : undefined;
  const offer = comments?.offerSelectedItem;
  useLayoutEffect(() => {
    if (!itemSelected || offer === undefined || targetKey === undefined) return;
    if (onCid !== undefined) {
      return offer({ key: targetKey, anchor: { kind: "comment", cid: onCid } });
    }
    if (onUuid === undefined || onStart === undefined) return;
    return offer({
      key: targetKey,
      anchor: { kind: "message", uuid: onUuid, msg_start_with: onStart },
    });
  }, [itemSelected, offer, targetKey, onCid, onUuid, onStart]);
  if (comments === null) return null;
  if (target === null) return resolve !== undefined ? <ThreadResolveRow cid={resolve} /> : null;
  // An agent's reply or a btw answer whose thread goes on apart from it: the
  // way to the person's next comment (§12「↓続きへ↓」).
  const next =
    target.anchor.kind === "comment" ? comments.continuationOf(target.anchor.cid) : undefined;
  const { writeOn } = comments;
  const writingHere = comments.writing?.key === target.key;
  const waiting = drafted && !writingHere;
  return (
    <>
      <div
        class="tl-comment-reply-row"
        ref={rowRef}
        {...{ [REPLY_ROW_ON]: target.key }}
        data-comment-writing={writingHere ? "" : undefined}
      >
        {next !== undefined ? (
          <button
            type="button"
            class="tl-comment-place tl-comment-next"
            aria-label="続きへ"
            onClick={() => comments.jumpToRow(next)}
          />
        ) : null}
        <span class="tl-comment-reply-end">
          {resolve !== undefined ? <ThreadResolveToggle cid={resolve} /> : null}
          {read !== undefined ? <ReadMarkToggle sid={comments.sid} uuid={read} /> : null}
          <button
            type="button"
            class={waiting ? "tl-comment-reply tl-comment-reply-draft" : "tl-comment-reply"}
            aria-label="返信"
            title={
              writeOn === null
                ? NO_INPUT_TITLE
                : waiting
                  ? "書きかけの下書きがあります"
                  : "このバブルにコメントする"
            }
            aria-haspopup="dialog"
            aria-controls={sessionInputPanelId(comments.sid)}
            aria-expanded={writingHere}
            disabled={writeOn === null}
            onClick={() => writeOn?.(target, region ?? undefined)}
          />
        </span>
      </div>
      {region !== null ? <QuoteMarks region={region} target={target} /> : null}
    </>
  );
}

/** The ✔️ / ✅ of a bubble of a comment thread without 返信 (DR-0062 §6,
 * P14): the unsent comment, the btw question, the btw answer not ended. Where
 * 返信 stands on the others, at the right end of the bubble body's bottom
 * row. */
export function ThreadResolveRow({ cid }: { cid: string }) {
  const comments = useContext(TimelineCommentsContext);
  // A cid the daemon has no record of is in no thread: no row (it would be a
  // gap at the bottom of the body).
  if (comments === null || !comments.records.has(cid)) return null;
  return (
    <div class="tl-comment-reply-row">
      <span class="tl-comment-reply-end">
        <ThreadResolveToggle cid={cid} />
      </span>
    </div>
  );
}

/** The 💬 of an item with comments, and how many (DR-0062 §12, P8): a way
 * into the 💬 filter with the item's comments selected there. Always shown,
 * outside the bubble beside its top (app.css puts it, by the bubble). The position
 * the Timeline stands at stays (as a toolbar badge's way out of a filter).
 * Nothing on an item without. */
export function CommentMark({ targetKey }: { targetKey: string | undefined }) {
  const comments = useContext(TimelineCommentsContext);
  const position = useContext(TimelinePositionContext)?.position ?? "head";
  const count = targetKey === undefined ? 0 : (comments?.counts.get(targetKey) ?? 0);
  if (comments === null || targetKey === undefined || count === 0) return null;
  return (
    <a
      class="tl-item-comments"
      href={timelineHref(comments.sid, position, "comment")}
      aria-label={`コメント ${count} 件 — 押すとコメントだけを表示`}
      title={`コメント ${count} 件`}
      onClick={() => comments.select(targetKey)}
    >
      💬{count}
    </a>
  );
}

/** Whether the comment or reply `cid` on `anchor` is among the selected
 * ones: on the item whose 💬 was pressed, or the one whose quote's 💬 was
 * (DR-0062 §12). */
function useCommentSelected(
  anchor: CommentRecord["anchor"] | undefined,
  cid: string | undefined,
): boolean {
  const comments = useContext(TimelineCommentsContext);
  return anchor !== undefined && commentSelected(comments?.selected ?? null, anchor, cid);
}

/** What the comment being written is on, as the head of the input's comment
 * tab: the start of the message, the cid it replies to and the start of that
 * comment, or the file and its lines. The input is not next to it, so the
 * head says it. A comment at the moment of the conversation (the main tab's
 * btw, changed by its 編集) says nothing more. */
export function CommentWritingOn({
  anchor,
  records,
}: {
  anchor: WrittenAnchor | { kind: "timing" };
  records: ReadonlyMap<string, CommentRecord>;
}) {
  const quote =
    anchor.kind === "comment"
      ? recordQuoteOf(records, anchor.cid)
      : anchor.kind === "message" || anchor.kind === "selection"
        ? anchor.msg_start_with
        : undefined;
  // A quote in it (DR-0062 §3): the text chosen.
  const chosen = anchor.kind === "message" || anchor.kind === "timing" ? undefined : anchor.text;
  return (
    <div class="tl-comment-on">
      <span class="tl-comment-label">💬 コメント</span>
      {anchor.kind === "comment" ? (
        <span class="tl-comment-reply-to">↩ {anchor.cid} への返信</span>
      ) : null}
      {anchor.kind === "file" ? <span class="tl-comment-kind">{commentFileOf(anchor)}</span> : null}
      {quote !== undefined && quote !== "" ? <q class="tl-comment-quote">{quote}</q> : null}
      {chosen !== undefined ? <q class="tl-comment-chosen">{chosen}</q> : null}
    </div>
  );
}

/** What a comment is on, as one line over its text: what it replies to, the
 * start of the message or the file it is on (the block's `on`), and the way
 * to its place (DR-0062 §12). */
function CommentOn({
  comment,
  block,
}: {
  comment: UserComment | undefined;
  block: CommentBlock | undefined;
}) {
  const comments = useContext(TimelineCommentsContext);
  const anchor = comment?.anchor;
  // What the block says it is on: the transcript's, else the one its record
  // is sent as.
  const records = comments?.records;
  const on =
    block !== undefined
      ? block.on
      : comment !== undefined
        ? commentBlockOf(comment, (cid) => records?.get(cid)).on
        : undefined;
  const replyTo = on?.kind === "comment" || on?.kind === "btw" ? on.value : undefined;
  // A quote not found again in its bubble drawn now (DR-0062 §2), said in
  // the 💬 filter.
  const filter = useContext(TimelineFilterContext);
  const lost =
    filter === "comment" && comment !== undefined && comments?.lost.has(comment.cid) === true;
  // A comment on a file (DR-0062 §13): its place is the file in the Files
  // tab, its quote found again there, and said gone when the file drawn
  // there does not have it (P20).
  const host = useContext(SessionCommentsContext);
  const fileTreePath =
    anchor?.kind === "file" && host !== null
      ? fileTreePathOf(anchor.path, host.root, host.cwd)
      : null;
  const fileHref =
    fileTreePath === null || comments === null ? null : fileHrefOf(comments.sid, fileTreePath);
  const fileLost =
    filter === "comment" && comment !== undefined && host?.lostFiles.has(comment.cid) === true;
  const placeUuid =
    anchor?.kind === "message" || anchor?.kind === "selection"
      ? anchor.uuid
      : anchor?.kind === "comment"
        ? comments?.rowOf(anchor.cid)
        : undefined;
  return (
    <div class="tl-comment-on">
      {comment?.btw === true ? <BtwBadge /> : null}
      <CommentLabel cid={comment?.cid} />
      <ThreadNumberMark cid={comment?.cid} />
      {replyTo !== undefined ? <span class="tl-comment-reply-to">↩ {replyTo} への返信</span> : null}
      {on?.kind === "file" ? <span class="tl-comment-kind">{on.value}</span> : null}
      {on?.kind === "msg_start_with" && on.value !== "" ? (
        <q class="tl-comment-quote">{on.value}</q>
      ) : null}
      {placeUuid !== undefined && comments !== null ? (
        <button
          type="button"
          class="tl-comment-place"
          onClick={() => comments.jumpToRow(placeUuid)}
        >
          コメントした場所へ
        </button>
      ) : null}
      {fileHref !== null && comment !== undefined ? (
        <a class="tl-comment-place" href={fileHref} onClick={() => host?.revealFile(comment.cid)}>
          コメントした場所へ
        </a>
      ) : null}
      {lost ? <span class="tl-comment-lost">元の場所が見つからない</span> : null}
      {fileLost ? <span class="tl-comment-lost">元の場所が無くなった</span> : null}
    </div>
  );
}

/** 「1 / 3」 at a head (DR-0062 §12, §13): the number of the person's comment
 * `cid` in its thread, when the thread has two or more (threadNumbers). An
 * agent's reply or a btw answer shows the number of the comment it answers.
 * The text is the CSS `content` (as 「返信」's), read out as its label. */
export function ThreadNumberMark({ cid }: { cid: string | undefined }) {
  const comments = useContext(TimelineCommentsContext);
  const number = cid === undefined ? undefined : comments?.numbers.get(cid);
  if (number === undefined) return null;
  return (
    <span
      class="tl-thread-number"
      role="img"
      aria-label={`${String(number.of)} 件中 ${String(number.at)} 件目`}
      data-label={`${String(number.at)} / ${String(number.of)}`}
    />
  );
}

/** The 「💬 コメント」 at the head of a person's comment. In the 💬 filter it
 * is the disclosure button of the comment's thread (DR-0062 §13): while the
 * thread is closed, on each of its comments (`aria-expanded="false"`, any of
 * them opens it); while it is open, on its first comment only
 * (`aria-expanded="true"`, which closes it), the later ones a label (a press
 * of them moves the selection and closes nothing, so they are not shown as a
 * disclosure that does not close). Pressed (Enter / Space from the keyboard)
 * it does what a press of the item does (threadPressKey).
 * Design rationale: the item's own press is a pointer's only, see
 * useThreadPress in bookmark.tsx. */
function CommentLabel({ cid }: { cid: string | undefined }) {
  const comments = useContext(TimelineCommentsContext);
  const filter = useContext(TimelineFilterContext);
  const open =
    comments !== null &&
    cid !== undefined &&
    threadOpenOf(comments.records, comments.selected, cid);
  if (
    filter !== "comment" ||
    comments === null ||
    cid === undefined ||
    (open && threadRootOf(comments.records, cid) !== cid)
  ) {
    return <span class="tl-comment-label">💬 コメント</span>;
  }
  return (
    <button
      type="button"
      class="tl-comment-label"
      aria-expanded={open}
      onClick={(event) =>
        comments.press(
          threadPressKey(comments.records, comments.selected, cid),
          event.currentTarget,
        )
      }
    >
      💬 コメント
    </button>
  );
}

/** Whether a person's comment takes a reply (DR-0062 §3): one sent to the
 * session's own conversation (put in, seen there, or not known), whose cid
 * the conversation holds. Not one unsent or still waiting its turn, nor a
 * btw, which goes to a fork. */
function repliableComment(comment: UserComment): boolean {
  return (
    !comment.btw &&
    (comment.status === "sent" ||
      comment.status === "delivered" ||
      comment.status === "unconfirmed")
  );
}

/** The ✔️ / ✅ of a thread (DR-0062 §6, P14): resolves the thread the comment
 * `cid` is in, or takes the mark off. A thread that cannot be resolved now
 * (its first comment unsent, an unsent comment in it) shows ✔️ disabled. */
function ThreadResolveToggle({ cid }: { cid: string }) {
  const { ws } = useApp();
  const comments = useContext(TimelineCommentsContext);
  const [failure, setFailure] = useState<string | null>(null);
  // A cid the daemon has no record of (cleaned away) is in no thread.
  if (comments === null || !comments.records.has(cid)) return null;
  const { records, threads, sid } = comments;
  const resolved = threadResolved(records, threads, cid);
  const disabled = !resolved && !threadResolvable(records, cid);
  return (
    <>
      <button
        type="button"
        class="tl-comment-resolve"
        aria-pressed={resolved}
        disabled={disabled}
        aria-label={resolved ? "解決済みを外す" : "解決済みにする"}
        title={
          disabled
            ? "未送信のコメントがあるスレッドは解決済みにできない"
            : resolved
              ? "解決済みを外す"
              : "解決済みにする"
        }
        onClick={() => {
          setFailure(null);
          void ws
            .commentResolve(sid, cid, !resolved, threadLastCid(records, cid))
            .then((reply) => {
              if (!reply.ok) setFailure(commentErrorText("resolve", reply.error));
            })
            .catch(() => setFailure(NOT_CONNECTED_TEXT));
        }}
      >
        <StackedLabels labels={["✔️解決済み", "✅解決済み"]} shown={resolved ? 1 : 0} />
      </button>
      {failure !== null ? <span class="tl-comment-failure">{failure}</span> : null}
    </>
  );
}

/** The ✔️既読 / ✅既読 of a response's bubble (DR-0068 §6): marks the
 * response of message `uuid` read (its item folds to one line, item-fold.ts),
 * or takes the mark off. Not optimistic: it shows the mark the daemon's push
 * says, and a refusal says why below it (as ThreadResolveToggle). The
 * labels are CSS's (app.css), out of what is selected and copied. */
function ReadMarkToggle({ sid, uuid }: { sid: string; uuid: string }) {
  const { store, ws } = useApp();
  const read = useStoreState(store, (s) => s.readMarks.get(sid)?.has(uuid) ?? false);
  const [failure, setFailure] = useState<string | null>(null);
  const label = read ? "既読を外す" : "既読にする";
  return (
    <>
      <button
        type="button"
        class="tl-read-mark"
        aria-pressed={read}
        aria-label={label}
        title={label}
        onClick={() => {
          setFailure(null);
          // The same words as a say's 既読 refused (useSayRead).
          void ws
            .readMarkSet(sid, uuid, !read)
            .then((reply) => {
              if (!reply.ok) setFailure(reply.error.msg);
            })
            .catch(() => setFailure("接続エラーのため既読にできませんでした"));
        }}
      >
        <StackedLabels
          labels={[
            <span key="off" class="tl-read-mark-off" />,
            <span key="on" class="tl-read-mark-on" />,
          ]}
          shown={read ? 1 : 0}
        />
      </button>
      {failure !== null ? <span class="tl-comment-failure">{failure}</span> : null}
    </>
  );
}

/** The buttons of a person's comment drawn from its record (DR-0062 §11,
 * §13): one not sent is opened in the input's comment tab to change, send or
 * take back (編集); one not known to have arrived is made unsent again or taken as sent (下書きに戻す / 送った扱いにする). Buttons only: the
 * bubble says nothing of its state. A refusal says why and keeps the
 * comment. */
function CommentActions({ comment }: { comment: UserComment }) {
  const { ws } = useApp();
  const comments = useContext(TimelineCommentsContext);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** Runs one operation; it answers with why it was not done, or null. */
  async function run(action: () => Promise<string | null>) {
    setBusy(true);
    setFailure(null);
    try {
      setFailure(await action());
    } catch {
      setFailure(NOT_CONNECTED_TEXT);
    } finally {
      setBusy(false);
    }
  }
  const sid = comment.session_id;
  const settle = (action: "back_to_draft" | "mark_sent") =>
    run(async () => {
      const reply = await ws.unconfirmedSettle(
        sid,
        { kind: "comment", cid: comment.cid },
        action,
        comment.updated_at,
      );
      return reply.ok ? null : commentErrorText("settle", reply.error);
    });
  if (comment.status !== "draft" && comment.status !== "unconfirmed") return null;
  const editKey = commentEditKey(comment.cid);
  return (
    <>
      <div class="tl-comment-actions">
        {comment.status === "draft" ? (
          comments !== null ? (
            <button
              type="button"
              class="tl-comment-edit"
              aria-haspopup="dialog"
              aria-controls={sessionInputPanelId(comments.sid)}
              aria-expanded={comments.writing?.key === editKey}
              disabled={comments.writeOn === null}
              title={comments.writeOn === null ? NO_INPUT_TITLE : undefined}
              onClick={() => comments.writeOn?.({ key: editKey, comment })}
            >
              編集
            </button>
          ) : null
        ) : (
          <>
            <button type="button" disabled={busy} onClick={() => void settle("back_to_draft")}>
              下書きに戻す
            </button>
            <button type="button" disabled={busy} onClick={() => void settle("mark_sent")}>
              送った扱いにする
            </button>
          </>
        )}
      </div>
      {comment.status === "draft" && comment.send_error !== undefined ? (
        <p class="tl-comment-failure">
          前の送信は届けられなかった: {commentSendErrorDetail(comment.send_error)}
        </p>
      ) : null}
      {failure !== null ? <p class="tl-comment-failure">{failure}</p> : null}
    </>
  );
}

/** The bubble of a person's comment (DR-0062 §12, §13): at the person's
 * side, what it is on over its text, its 返信 (once sent, repliableComment)
 * and ✔️ / ✅ in the body's bottom row (P14), and the md | source tabs at its
 * foot (the text drawn as the person's prompt's bubble draws it, DR-0010 §6).
 * Drawn from the transcript's block once its row is there, and
 * from its record before, as it is when not sent (the 💬 filter's): the same
 * bubble, marked unsent (its green a shade off, and named so), with 編集
 * (the input's comment tab), and marked while the tab changes it. A block whose cid the daemon has no record of is drawn alone:
 * there is no comment to reply to or thread to resolve (the item gives it no
 * target). */
export function CommentBubble({
  cid,
  block,
  ts,
  now,
}: {
  cid: string;
  /** The block as the transcript has it; absent when drawn from the record. */
  block?: CommentBlock;
  ts: string | null;
  now: number;
}) {
  const comments = useContext(TimelineCommentsContext);
  const record = comments?.records.get(cid);
  const comment = record?.author === "user" ? record : undefined;
  const [source, setSource] = useState(false);
  // The body as it went (its attachments' links put in), drawn as the
  // person's prompt is (DR-0062 §12). One not sent yet is drawn as it will go.
  const body =
    block?.body ??
    (comment !== undefined ? attachmentLinkedText(comment.body, comment.attachments ?? []) : "");
  const selection =
    block !== undefined
      ? block.select
      : comment !== undefined
        ? commentBlockOf(comment, (at) => comments?.records.get(at)).select
        : undefined;
  const resolved = comments !== null && threadResolved(comments.records, comments.threads, cid);
  const selected = useCommentSelected(comment?.anchor, cid);
  // Drawn from the record while not sent; the transcript's block is sent.
  const unsent = block === undefined && comment?.status === "draft";
  // A quote is chosen in the text of a comment that takes a reply: its 返信
  // row makes the bubble a region (comment-quotes.tsx).
  const repliable = comment !== undefined && repliableComment(comment);
  const changing = comments?.writing?.key === commentEditKey(cid);
  return (
    <div
      class="tl-bubble tl-bubble-right tl-bubble-comment"
      data-comment-kind={comment?.btw === true ? "btw" : "comment"}
      data-unsent={unsent ? "" : undefined}
      data-resolved={resolved ? "" : undefined}
      data-comment-selected={selected ? "" : undefined}
      data-comment-writing={changing ? "" : undefined}
      {...(unsent ? { role: "group", "aria-label": "未送信のコメント" } : {})}
    >
      <div class="tl-bubble-body">
        <CommentOn comment={comment} block={block} />
        {selection !== undefined ? (
          <blockquote class="tl-comment-selection">{selection}</blockquote>
        ) : null}
        <div class="tl-comment-body">
          <UserWrittenText text={body} source={source} commentText={repliable} />
        </div>
        {block === undefined && comment !== undefined ? <CommentActions comment={comment} /> : null}
        {comment === undefined ? null : repliable ? (
          <CommentReplyRow resolve={cid} />
        ) : comment.status === "draft" ? null : (
          // Not sent (a draft): nothing to resolve yet.
          <ThreadResolveRow cid={cid} />
        )}
      </div>
      <BubbleFooter ts={ts} now={now} timeAtEnd>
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

/** The badge of a btw (DR-0062 §12): at the head of its question and of its
 * answer, saying they are not in the session's conversation. */
export function BtwBadge() {
  return (
    <span class="tl-btw-badge" title="btw: 本体の会話に入らない横道の質問と答え">
      btw
    </span>
  );
}

/** The head of an agent's reply (DR-0062 §12): that it is a `comment_reply`,
 * what it answers (the cid and the start of its text), and the way to it. */
export function CommentReplyHead({ replyTo }: { replyTo: string }) {
  const comments = useContext(TimelineCommentsContext);
  const quote = comments === null ? undefined : recordQuoteOf(comments.records, replyTo);
  const place = comments?.rowOf(replyTo);
  return (
    <div class="tl-comment-on tl-comment-reply-head">
      <span class="tl-comment-label">↩ comment_reply</span>
      <ThreadNumberMark cid={replyTo} />
      <span class="tl-comment-reply-to">{replyTo} への返信</span>
      {quote !== undefined && quote !== "" ? <q class="tl-comment-quote">{quote}</q> : null}
      {place !== undefined && comments !== null ? (
        <button type="button" class="tl-comment-place" onClick={() => comments.jumpToRow(place)}>
          元のコメントへ
        </button>
      ) : null}
    </div>
  );
}

/** Whether the agent's reply `cid` (to `replyTo`) is resolved and selected,
 * as its bubble marks itself. */
export function useReplyMarks(
  cid: string,
  replyTo: string,
): { resolved: boolean; selected: boolean } {
  const comments = useContext(TimelineCommentsContext);
  const resolved = comments !== null && threadResolved(comments.records, comments.threads, cid);
  const selected = useCommentSelected({ kind: "comment", cid: replyTo }, cid);
  return { resolved, selected };
}

/** An agent's reply drawn from its record (the 💬 filter's, outside the
 * window, DR-0062 §13): its head and its quote, the text being the
 * transcript's row the window does not hold. */
export function CommentReplyRecordBubble({ reply, now }: { reply: AgentReply; now: number }) {
  const replyTo = reply.anchor.kind === "comment" ? reply.anchor.cid : undefined;
  const { resolved, selected } = useReplyMarks(reply.cid, replyTo ?? "");
  return (
    <div
      class="tl-bubble tl-bubble-left tl-bubble-comment-reply"
      data-comment-kind="comment"
      data-resolved={resolved ? "" : undefined}
      data-comment-selected={selected ? "" : undefined}
    >
      <div class="tl-bubble-body">
        {replyTo !== undefined ? <CommentReplyHead replyTo={replyTo} /> : null}
        <p class="tl-comment-body">{reply.body_start ?? ""}</p>
        <CommentReplyRow resolve={reply.cid} />
      </div>
      <BubbleFooter ts={reply.written.at} now={now} />
    </div>
  );
}

/** What the 💬 filter's head shows (DR-0062 §13), and the way to change it:
 * not kept, back to COMMENT_SHOW_DEFAULT whenever `key` changes (the filter
 * entered again, another session). */
export function useCommentShow(
  key: readonly unknown[],
): [CommentShow, (which: CommentShowKey, on: boolean) => void] {
  const [sent, setSent] = useResettableState(key, () => COMMENT_SHOW_DEFAULT.sent);
  const [comment, setComment] = useResettableState(key, () => COMMENT_SHOW_DEFAULT.comment);
  const [btw, setBtw] = useResettableState(key, () => COMMENT_SHOW_DEFAULT.btw);
  const [resolved, setResolved] = useResettableState(key, () => COMMENT_SHOW_DEFAULT.resolved);
  const set = useCallback(
    (which: CommentShowKey, on: boolean) => {
      const setters = { sent: setSent, comment: setComment, btw: setBtw, resolved: setResolved };
      setters[which](on);
    },
    [setSent, setComment, setBtw, setResolved],
  );
  return [{ sent, comment, btw, resolved }, set];
}

/** The head of the 💬 filter (DR-0062 §13), in the Timeline's toolbar: the
 * check boxes of what is shown, and 全部送信, which sends everything stocked
 * (`items`, in the order written, whatever the boxes hide) and is not pressed
 * with none. */
export function CommentsFilterHead({
  hidden,
  sid,
  show,
  onShow,
  items,
}: {
  hidden: boolean;
  sid: string;
  show: CommentShow;
  onShow: (which: CommentShowKey, on: boolean) => void;
  items: readonly QueueSendItem[];
}) {
  const { ws } = useApp();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  async function sendAll() {
    if (busy || items.length === 0) return;
    setBusy(true);
    setFailure(null);
    try {
      const reply = await ws.queueSend(sid, [...items]);
      if (!reply.ok) {
        setFailure(commentErrorText("send", reply.error));
        return;
      }
      setFailure(sendResultsText(reply.results));
    } catch {
      setFailure(NOT_CONNECTED_TEXT);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div class="tl-comments-head" hidden={hidden}>
      {COMMENT_SHOW_KEYS.map((which) => (
        <label key={which}>
          <input
            type="checkbox"
            checked={show[which]}
            onChange={(event) => onShow(which, event.currentTarget.checked)}
          />
          {which}
        </label>
      ))}
      <button
        type="button"
        class="tl-comments-send-all"
        disabled={busy || items.length === 0}
        onClick={() => void sendAll()}
      >
        全部送信 ({items.length})
      </button>
      {failure !== null ? <p class="tl-comment-failure">{failure}</p> : null}
    </div>
  );
}

/** Wraps an item that can be commented on: provides what its comment is on
 * (CommentTargetContext), none while `target` is undefined. The provider is
 * there either way, so the item's elements stay the same ones when its
 * target comes or goes (the comments' records arriving after its row): a
 * position landed on and held (usePositionPin) is not let go. The item
 * itself says whether it is the one selected in the Timeline (`selected`);
 * a scope inside an item leaves that as the item said. */
export function CommentTargetScope({
  target,
  selected,
  children,
}: {
  target: CommentTarget | undefined;
  selected?: boolean;
  children: ComponentChildren;
}) {
  const scope = (
    <CommentTargetContext.Provider value={target ?? null}>{children}</CommentTargetContext.Provider>
  );
  return selected === undefined ? (
    scope
  ) : (
    <ItemSelectedContext.Provider value={selected}>{scope}</ItemSelectedContext.Provider>
  );
}
