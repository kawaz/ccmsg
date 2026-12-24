/** @jsxImportSource preact */
// The comment tab of a session's input (DR-0062 §3): a comment written on
// what the tab was chosen for (a Timeline message or a quote in it, a
// comment, a quote in a file), or an unsent comment changed (its 編集).
//
// Its head says what the comment is on (the input is not next to it). Under
// the text are its attachments (📎, a paste or a drop, as the main tab's)
// and the split button of btw, 後で and 送る: 送る keeps the comment and sends
// it after everything stocked, 後で keeps it unsent (it waits in the 💬
// filter), btw asks it of a fork now. A new comment starts with 送る chosen,
// whatever it is on. ⌘+Enter (Ctrl+Enter) runs the chosen side, and with 送る
// chosen ⌘+Shift+Enter runs 後で (useSendMode.ts); with no text either closes
// the panel. The panel closes once the comment is kept (and, unless 後で, put
// in the session or asked of a fork). Otherwise the box stays with the text and
// says why: a refusal (nothing kept), a comment kept and not sent (it waits
// in the 💬 filter), or no answer (it may be kept). The last two hold the
// text they were asked with, so the same comment is not made twice.
//
// What is written is kept in memory by what it is on (tab-drafts.ts): the
// tab chosen again on the same target goes on from it; a comment kept from
// it forgets it.
//
// On an unsent comment (DR-0062 §3, §13) the box starts from the comment's
// text and attachments with 後で chosen, and changes the kept one
// (`comment_update`, its cid kept): 後で keeps it unsent (a btw stays a btw),
// 送る sends it last after everything stocked as a new one's 送る does, btw
// asks it of a fork now. 削除, left of the split button, goes as its sides do:
// the first press only chooses it, a press while it is chosen takes the
// comment back. It stays chosen for DELETE_CHOSEN_MS. ⌘+Enter with no text
// presses it. It takes no focus (no Tab stop, a press leaves the focus where
// it is). What the box holds is not kept: opened again, it starts from the
// comment.
import { useCallback, useEffect, useState } from "preact/hooks";
import type { CommentRecord, QueueSendItem, ReplyOf, UserComment } from "@ccmsg/protocol";
import { useApp } from "../context.ts";
import { useStoreState } from "../useStore.ts";
import type { useCacheRing } from "../useCacheRing.ts";
import {
  commentErrorText,
  NOT_CONNECTED_TEXT,
  replyLost,
  sendResultText,
  stockedItems,
} from "../comment-view.ts";
import { boxAttachmentsOf, hasPendingUpload, keptAttachmentsOf } from "./composer-attachments.ts";
import { shouldSendOnKeyDown } from "./composer-keydown.ts";
import { AttachFileButton, ComposerAttachments } from "./ComposerAttachments.tsx";
import { ComposeViewTabs, useComposeView } from "./ComposePreview.tsx";
import { PasteButton } from "./PasteButton.tsx";
import { chooseName, SendSplitButton, type SendMode } from "./SendSplitButton.tsx";
import { InputTextareaFrame, type InputBoxProps } from "./SessionInputFrame.tsx";
import { clearTabDraft } from "./tab-drafts.ts";
import { CommentWritingOn } from "./timeline/comments.tsx";
import type { CommentWriting } from "./timeline/comment-context.ts";
import { useAttachmentInput } from "./useAttachmentInput.ts";
import { useSendMode } from "./useSendMode.ts";
import { useTabDraftBox } from "./useTabDraftBox.ts";

const NO_RECORDS: ReadonlyMap<string, CommentRecord> = new Map();

/** How long 削除 stays chosen after its first press: a press within it takes
 * the comment back, one after it is a first press again. */
const DELETE_CHOSEN_MS = 1000;

export function SessionInputCommentBox({
  sid,
  writing,
  panel,
  cacheRing,
  busy,
  onBusy,
  onDone,
}: InputBoxProps & {
  /** What the comment is written on, or the unsent comment changed. */
  writing: CommentWriting;
  cacheRing: ReturnType<typeof useCacheRing>;
}) {
  const { ws, store } = useApp();
  const records = useStoreState(store, (s) => s.comments.get(sid)) ?? NO_RECORDS;
  // The unsent comment being changed (its 編集), as it was when asked for;
  // undefined for a new comment.
  const changed = "comment" in writing ? writing.comment : undefined;
  const anchor = "comment" in writing ? writing.comment.anchor : writing.anchor;
  // What was written on this target before goes on (DR-0062 §3); a comment
  // being changed starts from what it holds, and keeps no draft.
  const box = useTabDraftBox(
    sid,
    writing.key,
    changed === undefined,
    changed === undefined
      ? undefined
      : { text: changed.body, attachments: boxAttachmentsOf(changed.attachments ?? []) },
  );
  const { text: body, attachments, edit } = box;
  // btw (DR-0062 §14) asks a fork now, not the session; 後で keeps the
  // comment unsent (it waits in the 💬 filter). A new btw is never kept
  // unsent. A comment being changed starts with 後で, a new one with 送る.
  const [chosen, setChosen] = useState<SendMode>(() => (changed === undefined ? "now" : "later"));
  const { mode, modeOf } = useSendMode(chosen, true, panel.textareaRef);
  // 削除 has been pressed once, and goes back by itself.
  const [deleteChosen, setDeleteChosen] = useState(false);
  useEffect(() => {
    if (!deleteChosen) return;
    const timer = setTimeout(() => setDeleteChosen(false), DELETE_CHOSEN_MS);
    return () => clearTimeout(timer);
  }, [deleteChosen]);
  const [failure, setFailure] = useState<string | null>(null);
  // The text and files a comment was made with (or may have been, no answer
  // coming): not asked for again as they stand.
  const [madeWith, setMadeWith] = useState<string | null>(null);
  const kept = keptAttachmentsOf(attachments);
  const contentKey = JSON.stringify([body, kept]);
  const held = madeWith !== null && contentKey === madeWith;
  const uploading = hasPendingUpload(attachments);
  const empty = body.trim() === "";
  // The version of the comment being changed the person has in front of
  // them: the record as it stands (a send of it that did not go puts it back
  // at a new version).
  const shown = changed === undefined ? undefined : records.get(changed.cid);
  const seenUpdatedAt = shown?.author === "user" ? shown.updated_at : (changed?.updated_at ?? "");
  // 本文の md | source (ComposePreview.tsx)。対象が変わると箱ごと作り直される
  // ので、新しい対象は source から。
  const view = useComposeView();
  const attachLocked = useCallback(() => busy, [busy]);
  const attach = useAttachmentInput({
    textareaRef: panel.textareaRef,
    content: box.content,
    edit,
    locked: attachLocked,
    text: body,
  });
  /** Send everything stocked with `comment` last (DR-0062 §11): the unsent
   * comments and the main tab's queued drafts in the order written, then it.
   * What came of `comment` in words, null when the session took it in. */
  async function sendWithStocked(comment: UserComment): Promise<string | null> {
    const state = store.getState();
    const items: QueueSendItem[] = [
      ...stockedItems(
        state.comments.get(sid)?.values() ?? [],
        state.promptDrafts.get(sid)?.values() ?? [],
      ).filter((item) => item.kind !== "comment" || item.cid !== comment.cid),
      { kind: "comment", cid: comment.cid, seen_updated_at: comment.updated_at },
    ];
    let reply: ReplyOf<"queue_send">;
    try {
      reply = await ws.queueSend(sid, items);
    } catch {
      return NOT_CONNECTED_TEXT;
    }
    if (!reply.ok) return commentErrorText("send", reply.error);
    const own = reply.results.find(
      (result) => result.kind === "comment" && result.id === comment.cid,
    );
    return own === undefined ? null : sendResultText(own);
  }
  /** Ask the btw `comment` of a fork now (DR-0062 §14): what came of it in
   * words, null when it was asked. */
  async function askBtw(comment: UserComment): Promise<string | null> {
    let reply: ReplyOf<"queue_send">;
    try {
      reply = await ws.queueSend(sid, [
        { kind: "comment", cid: comment.cid, seen_updated_at: comment.updated_at },
      ]);
    } catch {
      return NOT_CONNECTED_TEXT;
    }
    if (!reply.ok) return commentErrorText("send", reply.error);
    const [result] = reply.results;
    return result === undefined ? null : sendResultText(result);
  }
  /** Run `side` on what the box holds. Keep it: a new comment (`comment_add`,
   * asked of a fork now when btw), or the change of the one being changed (`comment_update`;
   * 後で leaves whether it is a btw as it is, btw asks it now). Then, for 送る,
   * send it after everything stocked. The panel closes once nothing is left
   * to say; otherwise the box says why and stays. */
  async function submit(side: SendMode) {
    if (busy || held || uploading || empty) return;
    // 送ったら書く側に戻す (送れずに箱が残る時も、直すのは source で)。
    view.reset();
    onBusy(true);
    setFailure(null);
    try {
      let comment: UserComment;
      // What came of asking a btw, null when asked (or not a btw).
      let asked: string | null = null;
      if (!("comment" in writing)) {
        const reply = await ws.commentAdd(sid, {
          anchor: writing.anchor,
          body,
          btw: side === "btw",
          attachments: kept,
          sendNow: side === "btw",
        });
        if (!reply.ok) {
          if (replyLost(reply.error)) setMadeWith(contentKey);
          setFailure(commentErrorText("add", reply.error));
          return;
        }
        // Kept: what was written is a comment now, not this target's draft.
        clearTabDraft(sid, writing.key);
        comment = reply.comment;
        asked = reply.outcome === undefined ? null : sendResultText(reply.outcome);
      } else {
        const reply = await ws.commentUpdate(
          sid,
          writing.comment.cid,
          seenUpdatedAt,
          body,
          kept,
          side === "later" ? undefined : side === "btw",
        );
        if (!reply.ok) {
          if (replyLost(reply.error)) setMadeWith(contentKey);
          setFailure(commentErrorText("update", reply.error));
          return;
        }
        comment = reply.comment;
        if (side === "btw") asked = await askBtw(comment);
      }
      // A plain 送る sends the comment after everything stocked (DR-0062 §3,
      // §11); a btw is asked alone, now (§14).
      const notSent = side === "now" ? await sendWithStocked(comment) : asked;
      if (notSent === null) {
        onDone();
        return;
      }
      setMadeWith(contentKey);
      setFailure(`保存した。送信は: ${notSent}`);
    } catch {
      setFailure(NOT_CONNECTED_TEXT);
    } finally {
      onBusy(false);
    }
  }
  /** A press of 削除: the first chooses it, one while it is chosen takes the
   * comment being changed back. */
  function pressDelete() {
    if (busy) return;
    setDeleteChosen(!deleteChosen);
    if (deleteChosen) void remove();
  }
  /** Take the comment being changed back (`comment_delete`). */
  async function remove() {
    if (changed === undefined) return;
    onBusy(true);
    setFailure(null);
    try {
      const reply = await ws.commentDelete(sid, changed.cid, seenUpdatedAt);
      if (reply.ok) {
        onDone();
        return;
      }
      setFailure(commentErrorText("delete", reply.error));
    } catch {
      setFailure(NOT_CONNECTED_TEXT);
    } finally {
      onBusy(false);
    }
  }
  /** ⌘+Enter (Ctrl+Enter, either with Shift) in the text: with a text `side`
   * runs; with none, it presses 削除 on a comment being changed, and closes the
   * panel on a new one, with nothing to take back. The keys held down are one
   * press of 削除: their repeats (`repeat`) do not count as the second. */
  function run(side: SendMode, repeat: boolean) {
    if (busy) return;
    if (!empty) void submit(side);
    else if (changed === undefined) onDone();
    else if (!repeat) pressDelete();
  }
  const split = (
    <SendSplitButton
      chosen={mode}
      offered
      runnable={!held && !uploading && !empty}
      busy={busy}
      onChoose={setChosen}
      onRun={() => void submit(mode)}
      runNote={uploading ? "アップロード中..." : undefined}
      runTitle={held ? "この本文のコメントは保存済み (または保存されたか分からない)" : undefined}
    />
  );
  return (
    <>
      <div class="session-input-comment-on">
        <CommentWritingOn anchor={anchor} records={records} />
      </div>
      <InputTextareaFrame
        panel={panel}
        cacheRing={cacheRing}
        view={view}
        text={body}
        attachments={attachments}
      >
        <textarea
          ref={panel.textareaRef}
          class="session-input-textarea"
          aria-label="コメントの本文"
          placeholder="コメント… (⌘+Enter で保存)"
          value={body}
          onInput={(event) =>
            edit({
              text: event.currentTarget.value,
              attachments: box.content.current.attachments,
            })
          }
          onKeyDown={(event) => {
            if (!shouldSendOnKeyDown(event)) return;
            event.preventDefault();
            run(modeOf(event), event.repeat);
          }}
          onPaste={attach.onPaste}
          onDragOver={attach.onDragOver}
          onDrop={attach.onDrop}
          readOnly={busy}
          rows={4}
        />
      </InputTextareaFrame>
      <ComposerAttachments
        attachments={attachments}
        onRemove={attach.removeAttachment}
        disabled={busy}
      />
      {failure !== null ? (
        <div class="session-input-notice session-input-notice-danger" role="alert">
          <p class="session-input-notice-detail">{failure}</p>
        </div>
      ) : null}
      <div class="session-input-actions">
        <AttachFileButton onFiles={attach.attachFiles} disabled={busy} />
        <PasteButton view={view} onFiles={attach.attachFiles} disabled={busy} />
        <ComposeViewTabs view={view} />
        {changed === undefined ? (
          split
        ) : (
          // 削除 goes with the split button, just left of it, onto the next
          // line with it when the row is too narrow.
          <span class="tl-comment-run">
            <button
              type="button"
              class="tl-comment-delete"
              aria-current={deleteChosen ? "true" : undefined}
              aria-label={deleteChosen ? "削除" : chooseName("削除")}
              tabIndex={-1}
              disabled={busy}
              // No focus from a press, wherever the focus is (the panel's
              // capture keeps the text's only while it has it).
              onMouseDown={(event) => event.preventDefault()}
              onClick={pressDelete}
            >
              削除
            </button>
            {split}
          </span>
        )}
      </div>
    </>
  );
}
