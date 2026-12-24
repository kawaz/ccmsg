/** @jsxImportSource preact */
// SessionView のセッション宛の入力欄 (DR-0035 §1, §5)。
//
// 右下の "+" FAB を押すとパネルが開き、書いた文を `user_prompt` でセッションに
// 渡す。セッションの hooks module が入力欄に入れて Enter を押すので、文は人が
// 端末で打ったのと同じ prompt としてセッションに入り、返事はセッションの通常の
// 応答として Timeline に出る。
//
// 下書きと送信の記録は session-input-store.ts が localStorage に持ち、この部品は
// それを映す。文を消すのは daemon が `accepted` を返し、保存されている下書きが
// 送った文と同じ時だけ。届かなかった・送れなかった時は理由と次の行動を、
// `unconfirmed` は送信ごとに「送信済みかもしれない」と示し、どちらも下書きを
// 残す。未確認の送信は、送った文が transcript に人の発言として現れたら消える
// (daemon に prompt_rows で聞いて照合する)。返事を待つ間 (daemon の待ちが切れるまで数秒) は本文・添付を変えさせず、
// 同じ文が二重に入るのを防ぐ。下書きは人の編集 (入力・添付の追加と削除) の
// handler で保存し、別タブでの変更は、このタブで編集していない (空か、書き換え
// 前の下書きのまま) 時だけ storage event で映す (映すだけで保存しない)。
// 送る前から届かないと分かっている時 (受け口が無い、hyoui の外で起動した等) は、
// daemon が peers の行と session_status に載せる input_readiness の理由と対処を
// 先に示す。
// 送信には effort の選択 (DR-0041 §6.3) が付く。select の群は in effect (今効いて
// いる値) / turn (⏱️ 単発: その送信で始まる、または加わる turn の終わりまで、
// `user_prompt` に乗る) / session (📌 通し、🏛️ 単発と通しを両方外してセッション
// 自身の値へ) で、選んだだけでは何も送らず、送信が適用を兼ねる。📌 / 🏛️ は
// `request_override` の返事を待ってから `user_prompt` を送る。`accepted` に
// なったら in effect (今効いている値) に戻し、届かなかった・未確認の時は文と同じく選択も残す。
// パネルの見出しは main | comment | agent のタブ (DR-0035 §1)。main はこの
// ファイルの入力欄で、セッションの会話に送る。comment はコメントを書く欄
// (SessionInputCommentBox、DR-0062 §3) で、コメントできる項目が Timeline で
// 選ばれているか、引用できる要素 (`.quotable`) の中に選択範囲がある間だけ選べる。
// agent は Timeline が subagent の TL を出している間だけあり、その subagent に
// 送る欄 (SessionInputAgentBox、DR-0039 §6)。書きかけはタブごとに別で、
// localStorage に置くのは main だけ (comment と agent はメモリ、tab-drafts.ts)。
// 引用できる選択範囲がある間、閉じた FAB の字は 💬 になり、押すと comment の
// タブで開いてその引用にコメントを書く。開いたパネルでは comment のタブに 💬 が
// 付き、押すとその引用に切り替わる。吹き出しの「返信」も、選択範囲がその吹き出しの
// 中にあれば同じ取り方でその引用を取る (lendQuoteTaker)。選択範囲の監視は document の
// `selectionchange` だけ (useQuotableSelection.ts)。
// effort の右は btw・後で・送る の 3 分割のボタン (SendSplitButton、DR-0062 §15)
// で、選ばれている区画を押すか ⌘Enter でそれを実行する。既定は送る。送るが
// 選ばれている時は、⌘+Shift を押している間だけ後でになる (useSendMode.ts)。
// btw の送信は `user_prompt` でなく、アンカーがタイミングの btw コメント
// (`comment_add`、添付を持つ) で、セッションの fork が答え、答えは TL の btw の
// 項目に出る。fork はセッションの effort で走るので、btw の間は effort を選ばせない。
// 後での送信は、エージェントに何も送らず daemon のキューに FAB の下書きとして置く
// (`prompt_queue_add`、P13)。送るのは 💬 のフィルタのプレビューのエリアから。
// キューの下書きは effort を持たない (送る時点のセッションの通しで走る、U8 の
// 仮の扱い) ので、後での間は effort を選ばせない。選択は覚えず、開き直す・
// 読み込み直すと送るに戻り、btw と後での送信が受け付けられた時も送るに戻る
// (本体への次の送信を取り違えないため)。入力欄の placeholder は選択によらず固定。
// プレビューのエリアの「直す」は下書きをこの入力欄に読み込み (書きかけの文は
// 脇に置き、直し終えるか「閉じる」で戻す)、送るの区画だけが「直す」で残り
// `prompt_queue_update` になる。閉じた FAB にはキューの下書きの数を出す。通常の
// 送るはキューの下書きを古い順に先に送ってから文を送り、開いたパネルでは同じ数を
// 送るの区画に重ねる。
import { createContext } from "preact";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";
import { useApp } from "../context.ts";
import { useEffectEvent } from "../useEffectEvent.ts";
import { sameJson, useStoreState } from "../useStore.ts";
import {
  boxAttachmentsOf,
  hasPendingUpload,
  keptAttachmentsOf,
  substitutePlaceholders,
  type ComposerAttachment,
} from "./composer-attachments.ts";
import { shouldSendOnKeyDown } from "./composer-keydown.ts";
import { AttachFileButton, ComposerAttachments } from "./ComposerAttachments.tsx";
import { ComposeViewTabs, useComposeView } from "./ComposePreview.tsx";
import {
  ComposeTabCycleContext,
  ComposeTextareaContext,
  keepComposeFocusIn,
  tabWithinCompose,
} from "./compose-focus.ts";
import { PasteButton } from "./PasteButton.tsx";
import { useAttachmentInput } from "./useAttachmentInput.ts";
import { useSendMode } from "./useSendMode.ts";
import {
  formatSentAt,
  inputReadinessNotice,
  sendExcerpt,
  sessionInputReadiness,
  sessionInputNotice,
  sessionInputPanelId,
  sessionInputSendFailure,
  type UnsentOutcome,
} from "./session-input.ts";
import {
  cleanupStaleSessionInputs,
  clearLastFailure,
  discardSend,
  draftKey,
  isSending,
  landingSince,
  lastFailure,
  loadDraft,
  loadSends,
  recordUnsentFailure,
  sameContent,
  saveDraft,
  sendSessionInput,
  sendsKey,
  settleLandedSends,
  otherTabDraft,
  storedDraftChange,
  subscribeSessionInput,
  unconfirmedSends,
  type InputContent,
} from "./session-input-store.ts";
import { useFabPopup } from "../useFabPopup.ts";
import { isPanelDragHandle, useDraggable, useFabPanelPositionLink } from "../useDraggable.ts";
import { useCacheRing } from "../useCacheRing.ts";
import { CacheRing } from "./CacheRing.tsx";
import { OverrideSelect } from "./RequestOverridePicker.tsx";
import {
  choicePatch,
  chosenOption,
  CURRENT_KEY,
  overrideGroups,
  requestOverrideNotice,
} from "../request-override-view.ts";
import { shortModel } from "../session-status-view.ts";
import { landedPromptsOf } from "../listed-bookmarks.ts";
import * as v from "valibot";
import {
  UserPromptReasonSchema,
  type PromptDraftRecord,
  type QueueSendItem,
  type ReplyOf,
} from "@ccmsg/protocol";
import {
  commentErrorText,
  listedDrafts,
  NOT_CONNECTED_TEXT,
  promptQueueErrorText,
  sendResultText,
  stockedItems,
} from "../comment-view.ts";
import { countBadgeText } from "./CountBadge.tsx";
import { SendSplitButton, type SendMode } from "./SendSplitButton.tsx";
import { quotableOnOf } from "../quotable.ts";
import { useQuotableSelection } from "../useQuotableSelection.ts";
import { fileQuoteOf } from "./FileComments.tsx";
import { SessionInputAgentBox } from "./SessionInputAgentBox.tsx";
import { SessionInputCommentBox } from "./SessionInputCommentBox.tsx";
import { InputTextareaFrame, type InputPanel } from "./SessionInputFrame.tsx";
import { StackedLabels } from "./StackedLabels.tsx";
import { Tabs, type TabItem } from "./Tabs.tsx";
import { SessionCommentsContext, type CommentWriting } from "./timeline/comment-context.ts";
import {
  quotableChoiceIn,
  regionAround,
  sameRange,
  timelineQuoteOf,
  type QuotableChoice,
} from "./timeline/comment-quotes.tsx";

/** A plain send of the FAB takes along everything stocked first (DR-0062
 * §11, §15): the unsent comments and the FAB's queued drafts, in the order
 * written, in the session's line of sends; the box's text is sent only once
 * their send has answered, so it goes in after them. It answers why the text
 * must not follow: a prompt not put in (the rest stay unsent too, P7), or a
 * send whose answer was not had. One not known to have arrived
 * (`unconfirmed`), or refused, does not stop it, as it does not stop the ones
 * after it. */
async function sendStockedAhead(
  queueSend: (items: readonly QueueSendItem[]) => Promise<ReplyOf<"queue_send">>,
  items: readonly QueueSendItem[],
): Promise<UnsentOutcome | null> {
  let reply: ReplyOf<"queue_send">;
  try {
    reply = await queueSend(items);
  } catch {
    return sessionInputSendFailure();
  }
  if (!reply.ok) return { kind: "failed", message: commentErrorText("send", reply.error) };
  for (const result of reply.results) {
    // A btw's reason (its fork not started) is none here: no btw is stocked.
    if (result.outcome === "not_delivered" && v.is(UserPromptReasonSchema, result.reason)) {
      return { kind: "not_delivered", reason: result.reason };
    }
  }
  return null;
}

/** The tabs of the panel (DR-0035 §1): what the text written goes to. */
type InputTab = "main" | "comment" | "agent";

/** The comment the choice `choice` (text chosen inside one `.quotable`
 * element) is written as (DR-0062 §3): what it is on is read off the
 * element, and the quote out of what is drawn there. `fileContent` is the
 * content of the file the Files tab shows (null: none). Null when the choice
 * makes no quote. */
function commentOnChoice(
  choice: QuotableChoice,
  fileContent: string | null,
): CommentWriting | null {
  // A choice last seen whose text has gone from the page since chooses
  // nothing.
  const { quotable, range } = choice;
  if (
    !quotable.isConnected ||
    !range.startContainer.isConnected ||
    !range.endContainer.isConnected
  ) {
    return null;
  }
  const on = quotableOnOf(quotable);
  if (on === null) return null;
  if (on.kind !== "file") return timelineQuoteOf(choice, on);
  return fileContent === null ? null : fileQuoteOf(choice, on, fileContent);
}

/** Asks the composer of the session on screen to open, putting `fill` into
 * the textarea when it is empty (DR-0040 §7: pressing まとめて許可 copies the
 * grant text, opens the box and fills an empty one with the same text).
 * SessionView supplies it to what it renders; outside a SessionView (no
 * composer to open) it is null. */
export const OpenComposerContext = createContext<((fill: string) => void) | null>(null);

/** One ask from outside for this composer to open (OpenComposerContext).
 * Each new `seq` opens it, as the FAB does; `fill` goes into the textarea
 * when it is empty. */
export type ComposerOpenRequest = {
  readonly seq: number;
  readonly fill?: string;
  /** A FAB's draft of the queue to change in the box (DR-0062 §15). */
  readonly draft?: PromptDraftRecord;
};

/** Asks the composer of the session on screen to open with a FAB's draft of
 * its queue to change (the preview area's 直す, DR-0062 §15). Null outside a
 * SessionView. */
export const EditDraftContext = createContext<((draft: PromptDraftRecord) => void) | null>(null);

/** A queued draft being changed in the box, and what the box held before
 * (put back when the change is done or given up). */
interface EditingDraft {
  readonly draft: PromptDraftRecord;
  readonly stash: { text: string; attachments: ComposerAttachment[] };
}

const NO_OPEN_REQUEST: ComposerOpenRequest = { seq: 0 };

export function SessionInputComposer({
  sid,
  openRequest = NO_OPEN_REQUEST,
  timelineAgentId = null,
  hidden = false,
  active = true,
}: {
  sid: string;
  /** The latest ask from outside to open (OpenComposerContext). */
  openRequest?: ComposerOpenRequest;
  /** The subagent whose Timeline is on screen, null for the main thread's:
   * the agent tab is there for it, and chosen. */
  timelineAgentId?: string | null;
  /** Keep the FAB and the panel off screen without unmounting: the draft,
   * attachments, open state and dragged positions stay as they were. */
  hidden?: boolean;
  /** The session's screen is the one shown (not one kept behind another):
   * the page's selection is watched only then. */
  active?: boolean;
}) {
  const { ws, store } = useApp();
  // What the session's screen holds of its comments (DR-0062 §3): what the
  // comment tab writes on is its, read by the Timeline and the Files too.
  // None outside a session's screen: no comment is written there.
  const host = useContext(SessionCommentsContext);
  const writing = host?.writing ?? null;
  const setWriting = host?.setWriting;
  // 下書きは初期化の時に同期で読む。SessionView は sid ごとの instance なので
  // sid は変わらない。
  const [initialDraft] = useState(() => loadDraft(sid));
  const [text, setText] = useState(initialDraft?.text ?? "");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(() => [
    ...(initialDraft?.attachments ?? []),
  ]);
  const [sends, setSends] = useState(() => loadSends(sid));
  const [sending, setSending] = useState(() => isSending(sid));
  const [failure, setFailure] = useState(() => lastFailure(sid));
  // effort の select で選んだ option の key。送信が受け付けられたら in effect (今効いている値)。
  const [effortKey, setEffortKey] = useState(CURRENT_KEY);
  // 📌 / 🏛️ の送信で、request_override がセッションに効いたと確かめられなかった
  // 時の注記。
  const [overrideNotice, setOverrideNotice] = useState<string | null>(null);
  // The tab the person chose between main and agent, with the Timeline's
  // agent it was chosen over: once the Timeline shows another agent (or the
  // main thread), the choice gives way to the default.
  const [picked, setPicked] = useState<{ over: string | null; tab: "main" | "agent" } | null>(null);
  // A send of the comment tab's or the agent tab's box in flight.
  const [boxBusy, setBoxBusy] = useState(false);
  // The side chosen on the split button (DR-0062 §15, P13): 送る sends now,
  // btw asks a fork, 後で puts the send in the FAB's queue. Kept nowhere: a
  // reload or the panel's close leaves 送る chosen.
  const [chosenMode, setMode] = useState<SendMode>("now");
  // A btw's comment_add in flight, and why the last was not taken.
  const [btwSending, setBtwSending] = useState(false);
  const [btwFailure, setBtwFailure] = useState<string | null>(null);
  // A prompt_queue_add / _update in flight, and why the last was refused.
  const [queueSending, setQueueSending] = useState(false);
  const [queueFailure, setQueueFailure] = useState<string | null>(null);
  // The FAB's queued drafts sent ahead of a plain send's text. The ref is
  // read at once: a ⌘+Enter pressed twice may call the send again before
  // the render.
  const [flushing, setFlushingState] = useState(false);
  const flushingRef = useRef(false);
  const setFlushing = useCallback((next: boolean) => {
    flushingRef.current = next;
    setFlushingState(next);
  }, []);
  // A queued draft changed in the box. The ref is read by the edits, which
  // do not save it as the box's own draft.
  const [editing, setEditingState] = useState<EditingDraft | null>(null);
  const editingRef = useRef<EditingDraft | null>(null);
  const setEditing = useCallback((next: EditingDraft | null) => {
    editingRef.current = next;
    setEditingState(next);
  }, []);
  // 入力欄の最新の中身。編集と復元が render を待たずに更新する: 同じ tick に
  // 続く編集 (複数ファイルの同時添付) が前の編集の結果の上に積めるように。
  const contentRef = useRef<{ text: string; attachments: ComposerAttachment[] }>({
    text,
    attachments,
  });

  // 人の編集: 入力欄を変えて下書きを保存する。
  const edit = useCallback(
    (next: { text: string; attachments: ComposerAttachment[] }) => {
      contentRef.current = next;
      setText(next.text);
      setAttachments(next.attachments);
      // A queued draft changed here is the daemon's, not the box's own draft.
      if (editingRef.current === null) saveDraft(sid, next.text, next.attachments);
    },
    [sid],
  );
  // 送信中は外側クリックでも閉じない: 返事が来た時にパネルが閉じていると、
  // 届かなかった理由を人が見ないまま終わる。
  const busy = sending || btwSending || queueSending || flushing || boxBusy;
  // A closed panel writes on nothing: the comment tab lets go of its target
  // (what was written on it stays kept for it, tab-drafts.ts).
  const letGoOfComment = useCallback(() => setWriting?.(null), [setWriting]);
  const { open, openPanel, closePanel, panelRef } = useFabPopup(busy || hidden, letGoOfComment);
  // An open asked for from outside: opened while rendering with the new seq
  // (react.dev "Adjusting some state when a prop changes"), not in an Effect
  // after it, so the open-time focus below runs in the same commit as for the
  // FAB. The handled request keeps its fill until the Effect below has put it
  // in; the request held at mount carries none, so a remount does not fill
  // again.
  const [handledOpenRequest, setHandledOpenRequest] = useState<ComposerOpenRequest>(() => ({
    seq: openRequest.seq,
  }));
  if (openRequest.seq !== handledOpenRequest.seq) {
    setHandledOpenRequest(openRequest);
    // What is asked for is the main tab's (a text to fill in, a queued draft
    // to change).
    setPicked({ over: timelineAgentId, tab: "main" });
    openPanel();
  }
  // A 返信 or an 編集 asked for a comment (the screen holds what on, and the
  // comment tab is the one chosen by it): the panel opens.
  const asked = host?.asked ?? null;
  const [handledAsk, setHandledAsk] = useState(asked?.seq ?? 0);
  if (asked !== null && asked.seq !== handledAsk) {
    setHandledAsk(asked.seq);
    openPanel();
  }
  // The fill is an edit (saved as the draft), so it runs in an Effect rather
  // than while rendering. Empty is what the FAB counts as no draft: nothing
  // but whitespace.
  useEffect(() => {
    const { seq, fill, draft } = handledOpenRequest;
    if (draft !== undefined) {
      setHandledOpenRequest({ seq });
      // What the box held waits aside (the stash of a change already open
      // stays the box's own); the draft's text and files take its place.
      const stash = editingRef.current?.stash ?? contentRef.current;
      setEditing({ draft, stash });
      const next = { text: draft.text, attachments: boxAttachmentsOf(draft.attachments) };
      contentRef.current = next;
      setText(next.text);
      setAttachments(next.attachments);
      setQueueFailure(null);
      return;
    }
    if (fill === undefined) return;
    setHandledOpenRequest({ seq });
    const current = contentRef.current;
    if (current.text.trim().length > 0) return;
    edit({ text: fill, attachments: current.attachments });
  }, [handledOpenRequest, edit, setEditing]);
  // The change of a queued draft is done or given up: the box's own draft
  // comes back as it was.
  const finishEditing = useCallback(() => {
    const held = editingRef.current;
    if (held === null) return;
    setEditing(null);
    contentRef.current = held.stash;
    setText(held.stash.text);
    setAttachments(held.stash.attachments);
    setQueueFailure(null);
  }, [setEditing]);
  // The FAB's drafts of the session's queue: their number is shown on the
  // FAB itself (DR-0062 §15; the Timeline's 💬 counts comments only).
  const queuedCount = useStoreState(store, (s) => listedDrafts(s.promptDrafts.get(sid)).length);
  // What a plain send takes along before its text: the unsent comments and
  // the queued drafts (DR-0062 §11).
  const aheadCount = useStoreState(
    store,
    (s) =>
      stockedItems(s.comments.get(sid)?.values() ?? [], s.promptDrafts.get(sid)?.values() ?? [])
        .length,
  );
  // FAB とパネルは個別に D&D 移動できる。位置は永続化しない (component state
  // のみ)。useFabPanelPositionLink が open 遷移時に相手の位置を同期する。
  const fabDrag = useDraggable();
  const panelDrag = useDraggable({ handleFilter: isPanelDragHandle });
  const { onFabRef, onPanelRef } = useFabPanelPositionLink({ open, fabDrag, panelDrag });
  // このセッションの prompt cache が生きている間だけ、FAB (閉じている時) と
  // textarea (開いている時) にリングが巻かれ、窓が閉じるまでかけて時計回りに
  // 消える。緑は会話が作った窓、黄は合図で延命している分 (llm-cache-view.ts)。
  // 宛先が sid で一意に決まる入力欄だからこそ「今送るとキャッシュに乗るか」を
  // 送信 UI そのものに出せる。
  const cacheRequest = useStoreState(store, (s) => s.llmRequests.get(sid), sameJson);
  const cacheRing = useCacheRing(cacheRequest ?? null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // 書く欄の md | source (ComposePreview.tsx)。閉じたら source に戻す (下の
  // render 中の調整) — 開き直した欄は書く側から始まる。
  const view = useComposeView();
  const resetView = view.reset;
  // 添付 (📎・貼り付け・ドロップ・チップの ×)。送信中は送る添付を変えさせない。
  const attachLocked = useCallback(() => isSending(sid), [sid]);
  const attachInput = useAttachmentInput({
    textareaRef,
    content: contentRef,
    edit,
    locked: attachLocked,
    text,
  });
  const targetPeer = useStoreState(store, (s) => s.peers.find((p) => p.sid === sid), sameJson);
  const sessionStatus = useStoreState(store, (s) => s.sessionStatuses.get(sid));
  // What the overrides put on the session's requests (DR-0041 §5): the
  // effort select's in-effect option shows it.
  const requestOverride = useStoreState(store, (s) => s.requestOverrides.get(sid), sameJson);
  const effortGroups = overrideGroups("effort", requestOverride, sessionStatus?.context, {
    turn: true,
    shorten: shortModel,
  });
  // The agent tab is there while the Timeline shows a subagent's and the
  // module says anything of the session's subagents (DR-0039 §6), and is the
  // tab chosen then unless the person chose main over that agent. The
  // comment tab is the one chosen while it writes on something.
  const agentTabOn = timelineAgentId !== null && sessionStatus?.subagents !== undefined;
  const baseTab: "main" | "agent" = !agentTabOn
    ? "main"
    : picked !== null && picked.over === timelineAgentId
      ? picked.tab
      : "agent";
  const tab: InputTab = writing !== null ? "comment" : baseTab;
  // A queued draft being changed has 送る (直す) alone.
  const { mode, modeOf } = useSendMode(chosenMode, editing === null, textareaRef);
  const later = mode === "later";
  // A btw is asked of the main thread's context, from the main tab.
  const asBtw = mode === "btw";
  const effortChoice = chosenOption(effortGroups, effortKey).choice;

  // What the page's selection chooses in the session's screen that a comment
  // can be made on (DR-0062 §3): the closed FAB shows 💬 for it, the comment
  // tab is offered it.
  const screenAnchorRef = useRef<HTMLElement | null>(null);
  const sessionScreen = useCallback(
    (): Element => screenAnchorRef.current?.closest(".session-view") ?? document.body,
    [],
  );
  const settledChoice = useQuotableSelection(active && !hidden && host !== null, sessionScreen);
  // The choice the comment being written was taken from. While the selection
  // still chooses the same, it is not offered again: taking it again would
  // start another comment on the same quote.
  const [takenFrom, setTakenFrom] = useState<{ key: string; range: Range } | null>(null);
  const beingWritten = (choice: QuotableChoice): boolean =>
    writing !== null &&
    takenFrom !== null &&
    takenFrom.key === writing.key &&
    sameRange(takenFrom.range, choice.range);
  const chosenQuote = settledChoice !== null && !beingWritten(settledChoice) ? settledChoice : null;
  /** Takes the quote chosen for the comment tab, as a press does: the page's
   * selection as it is then, else the choice last seen (a tap on a phone
   * lets go of the selection before its click comes). Only a choice `fits`
   * accepts is taken. What to write on, null when there was none to take; the caller
   * has the comment tab write on it. */
  const takeQuote = (fits: (choice: QuotableChoice) => boolean): CommentWriting | null => {
    const now = quotableChoiceIn(document, sessionScreen());
    const choice =
      now !== null && fits(now) && !beingWritten(now)
        ? now
        : chosenQuote !== null && fits(chosenQuote)
          ? chosenQuote
          : null;
    if (choice === null) return null;
    const file = store.getState().sessionTrees.get(sid)?.file;
    const target = commentOnChoice(
      choice,
      file?.status === "loaded" && file.response !== undefined && !file.response.binary
        ? file.response.content
        : null,
    );
    if (target === null) return null;
    setTakenFrom({ key: target.key, range: choice.range });
    return target;
  };
  /** Takes the quote chosen anywhere on the session's screen, and writes on
   * it. Whether there was one to take. */
  const writeOnQuote = (): boolean => {
    const target = takeQuote(() => true);
    if (target === null) return false;
    setWriting?.(target);
    return true;
  };
  // A bubble's 返信 takes the quote chosen in that bubble as the FAB's 💬 and
  // the comment tab do (DR-0062 §3): the screen asks this input for it as the
  // 返信 is pressed. Lent again each render, so what is asked is what the
  // input holds now.
  const lendQuoteTaker = host?.lendQuoteTaker;
  useLayoutEffect(() =>
    lendQuoteTaker?.((region) => takeQuote((choice) => regionAround(choice.quotable) === region)),
  );
  // The panel's height as a tab is pressed: the box that comes keeps it (its
  // textarea takes up the difference), so the tab pressed stays where it is.
  const heldPanelHeightRef = useRef<number | null>(null);
  /** A press of a tab. main and agent let go of the comment's target (what
   * was written on it stays kept for it). comment takes the quote chosen,
   * else, coming from another tab, the Timeline item selected. */
  const selectTab = (next: InputTab) => {
    if (busy) return;
    const holdHeight = () => {
      heldPanelHeightRef.current = panelRef.current?.getBoundingClientRect().height ?? null;
    };
    if (next !== "comment") {
      if (next === tab) return;
      holdHeight();
      setWriting?.(null);
      setPicked({ over: timelineAgentId, tab: next });
      return;
    }
    // The quote chosen is taken (as the press finds the selection, whether or
    // not it has settled into the tab's 💬 yet); else, coming from another
    // tab, the item selected.
    holdHeight();
    if (writeOnQuote()) return;
    const item = writing === null ? (host?.selectedItem ?? null) : null;
    if (item !== null) setWriting?.(item);
    else heldPanelHeightRef.current = null;
  };
  /** A press of the FAB: the panel opens, on the comment tab with the quote
   * chosen while the FAB shows 💬. */
  const openFromFab = () => {
    if (chosenQuote !== null) writeOnQuote();
    openPanel();
  };

  // Stale-draft sweep. Waits for the peers list to hydrate (empty on the very
  // first render before ws.ts's onOpen finishes the handshake) and sweeps again
  // whenever the number of peers changes — not on every action, and not on a
  // peers push that only replaces the array with the same set. The rest of
  // `state` is read at that moment, so it lives in an Effect Event.
  const sweepStaleInputs = useEffectEvent(() => cleanupStaleSessionInputs(store.getState()));
  const peerCount = useStoreState(store, (s) => s.peers.length);
  useEffect(() => {
    if (peerCount > 0) sweepStaleInputs();
  }, [peerCount]);

  // 保存されている下書きを入力欄に映す。保存はしない: 映した値を保存し直すと、
  // 入力しているタブへ古い文が storage event で戻る。null (映すものが無い) の
  // 時は入力中の state を作り直さない。
  const restoreDraft = useCallback(
    (draft: InputContent | null) => {
      if (draft === null) return;
      const next = { text: draft.text, attachments: [...(draft.attachments ?? [])] };
      // While a queued draft is changed in the box, the box's own draft waits
      // aside: what another tab saved goes there.
      const held = editingRef.current;
      if (held !== null) {
        setEditing({ ...held, stash: next });
        return;
      }
      contentRef.current = next;
      setText(next.text);
      setAttachments(next.attachments);
    },
    [setEditing],
  );

  // 送信の記録と直近の結果を映す (この部品が unmount 中に届いた結果、別タブの
  // 記録の変化も)。
  const refreshSends = useCallback(() => {
    setSends(loadSends(sid));
    setSending(isSending(sid));
    setFailure(lastFailure(sid));
  }, [sid]);

  useEffect(() => {
    const off = subscribeSessionInput((changed) => {
      if (changed !== sid) return;
      refreshSends();
      // このページの送信の結果で消えた下書き (accepted、「届いていたので消す」)。
      restoreDraft(storedDraftChange(sid, contentRef.current));
    });
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === sendsKey(sid)) refreshSends();
      // 添付は本文より先に書かれ、本文の書き込みが下書きの 1 回の保存を締める
      // ので、本文のキーで映す。
      if (e.key === null || e.key === draftKey(sid)) {
        restoreDraft(otherTabDraft(sid, contentRef.current, e.oldValue));
      }
    };
    window.addEventListener("storage", onStorage);
    // 初回 render から購読までの間に起きた変化を拾う。
    refreshSends();
    restoreDraft(storedDraftChange(sid, contentRef.current));
    return () => {
      off();
      window.removeEventListener("storage", onStorage);
    };
  }, [sid, refreshSends, restoreDraft]);

  // 未確認の送信が transcript に人の発言として現れたかを daemon に聞き、現れた
  // ものを消す (DR-0035 §5)。daemon と同期する Effect: 契機は peers の行の
  // last_user_input_at (TL を開いていなくても push される) が未確認の送信の
  // 時刻に届いた時、未確認の送信の顔ぶれが変わった時 (返事の期限が切れて未確認に
  // なった送信は、それより前に載っていることがある)、繋がり直した時。聞くのは
  // 最も古い未確認の送信の時刻以降の行だけ。
  const connected = useStoreState(store, (s) => s.connStatus === "connected");
  const lastInputAt = targetPeer?.last_user_input_at;
  const landingFrom = landingSince(sends, lastInputAt);
  const unconfirmedIds = unconfirmedSends(sends)
    .map((r) => r.id)
    .join(" ");
  useEffect(() => {
    if (!connected || landingFrom === null) return;
    void ws
      .promptRows(sid, landingFrom)
      .then((reply) => {
        if (reply.ok) settleLandedSends(sid, landedPromptsOf(reply.rows));
      })
      // 聞けなければ注記は残り、次の契機で聞き直す (ボタンでも消せる)。
      .catch(() => {});
  }, [connected, ws, sid, landingFrom, lastInputAt, unconfirmedIds]);

  // open 時に textarea へ自動フォーカス + 前回離脱時のカーソル位置を復元。
  // 位置の保存は textarea の onBlur (close 前に必ず発火)。draft 復元 effect の
  // 後に走らせたいので text も deps に含め、setSelectionRange は値長で clamp する。
  // 覚えているカーソル位置は main の欄のもの。comment / agent のタブで開いた
  // 欄は文の末尾に置く。
  const lastCursorRef = useRef<{ start: number; end: number } | null>(null);
  const focusedForOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      focusedForOpenRef.current = false;
      return;
    }
    if (focusedForOpenRef.current) return;
    const el = textareaRef.current;
    if (!el) return;
    focusedForOpenRef.current = true;
    el.focus();
    const pos = tab === "main" ? lastCursorRef.current : null;
    const start = pos ? Math.min(pos.start, el.value.length) : el.value.length;
    const end = pos ? Math.min(pos.end, el.value.length) : el.value.length;
    el.setSelectionRange(start, end);
  }, [open, text, tab]);

  // The box shown changed while the panel is open (a tab pressed, the
  // comment's target changed): the box that came takes the focus, as the box
  // of a panel just opened does, and after a tab's press its textarea takes
  // up what the panel's height changed by, so the panel is as tall as it was
  // and the tab pressed stays under the pointer.
  const boxKey =
    tab === "comment"
      ? `comment:${writing?.key ?? ""}`
      : tab === "agent"
        ? `agent:${timelineAgentId ?? ""}`
        : "main";
  const shownBoxRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const before = shownBoxRef.current;
    shownBoxRef.current = open ? boxKey : null;
    const held = heldPanelHeightRef.current;
    heldPanelHeightRef.current = null;
    if (!open || before === null || before === boxKey) return;
    const el = textareaRef.current;
    const panel = panelRef.current;
    if (el === null || panel === null) return;
    if (held !== null) {
      const taller = held - panel.getBoundingClientRect().height;
      if (taller !== 0) {
        // The CSS min-height still has its say (as resizeFromTop's).
        el.style.height = `${String(Math.max(0, el.getBoundingClientRect().height + taller))}px`;
      }
    }
    el.focus({ preventScroll: true });
  }, [open, boxKey, panelRef]);

  // btw (DR-0062 §14): the text is a btw comment at the moment of the
  // conversation, with the attachments, asked now (a btw is not put in the
  // queue). Once the daemon kept it the box is left as a send's: cleared,
  // closed, and unchecked. Kept and not asked (its fork not started), the box
  // is cleared (the comment waits in the 💬 filter) and stays open saying why.
  const handleBtwSubmit = useCallback(async () => {
    const body = text.trim();
    if (body === "" || hasPendingUpload(attachments)) return;
    setBtwSending(true);
    setBtwFailure(null);
    let failure: string | null = null;
    let kept = false;
    try {
      const reply = await ws.commentAdd(sid, {
        anchor: { kind: "timing" },
        body,
        btw: true,
        attachments: keptAttachmentsOf(attachments),
        sendNow: true,
      });
      if (!reply.ok) failure = commentErrorText("add", reply.error);
      else {
        kept = true;
        const notAsked = reply.outcome === undefined ? null : sendResultText(reply.outcome);
        if (notAsked !== null) failure = `保存した。送信は: ${notAsked}`;
      }
    } catch {
      failure = NOT_CONNECTED_TEXT;
    }
    setBtwSending(false);
    if (kept) {
      edit({ text: "", attachments: [] });
      setEffortKey(CURRENT_KEY);
    }
    if (failure !== null) {
      setBtwFailure(failure);
      return;
    }
    setMode("now");
    closePanel();
  }, [ws, sid, text, attachments, edit, closePanel]);

  // The FAB's queue (DR-0062 §15): a new prompt put in it, or a queued
  // draft changed. Nothing reaches the agent. The box is left as a send's:
  // cleared (or given back its own draft) and closed once the daemon kept it.
  const handleQueueSubmit = useCallback(async () => {
    const body = text.trim();
    if (body === "" || hasPendingUpload(attachments)) return;
    const changing = editingRef.current;
    setQueueSending(true);
    setQueueFailure(null);
    let failure: string | null = null;
    try {
      const reply =
        changing === null
          ? await ws.promptQueueAdd(sid, body, keptAttachmentsOf(attachments))
          : await ws.promptQueueUpdate(
              sid,
              changing.draft.id,
              changing.draft.updated_at,
              body,
              keptAttachmentsOf(attachments),
            );
      if (!reply.ok) {
        failure = promptQueueErrorText(changing === null ? "add" : "update", reply.error);
      }
    } catch {
      failure = NOT_CONNECTED_TEXT;
    }
    setQueueSending(false);
    if (failure !== null) {
      setQueueFailure(failure);
      return;
    }
    if (changing === null) {
      edit({ text: "", attachments: [] });
      setMode("now");
    } else finishEditing();
    closePanel();
  }, [ws, sid, text, attachments, edit, finishEditing, closePanel]);

  const handleSubmit = useCallback(
    async (side: SendMode) => {
      // 送ったら書く側に戻す (送れなかった時も、文を直すのは source で)。
      resetView();
      if (editingRef.current !== null || side === "later") {
        await handleQueueSubmit();
        return;
      }
      if (side === "btw") {
        await handleBtwSubmit();
        return;
      }
      // 同期で見る: ⌘+Enter の連打は再 render の前に 2 回目を呼びうる。記録は
      // sendSessionInput が最初の await より前に書く。
      if (isSending(sid) || flushingRef.current) return;
      const body = text.trim();
      if (body === "") return;
      if (hasPendingUpload(attachments)) return; // safety net (ボタン disable 済)
      // ⌘+Shift+Enter の後でが断られた理由は、選択が送るのままなので、送る時に消す。
      setQueueFailure(null);
      // 溜めたコメントと FAB の下書きを先に送る (DR-0062 §11、§15)。止まったら
      // 文は送らずに入力欄に残し、理由は送信が届かなかった時の注記で出す。
      const state = store.getState();
      const ahead = stockedItems(
        state.comments.get(sid)?.values() ?? [],
        state.promptDrafts.get(sid)?.values() ?? [],
      );
      if (ahead.length > 0) {
        setFlushing(true);
        clearLastFailure(sid);
        const stopped = await sendStockedAhead((items) => ws.queueSend(sid, items), ahead);
        setFlushing(false);
        if (stopped !== null) {
          recordUnsentFailure(sid, stopped);
          return;
        }
      }
      // [FILE<N>] を [FILE<N>:<name>](<path>) に置換してから送る。未完了
      // (upload 中 / error) の entry は substitute が skip するので、text に
      // リテラル [FILE<N>] が残る (upload 中は上で送信自体を止めている。error は
      // × で消してから送る運用)。
      const finalText = substitutePlaceholders(body, attachments);
      // 送る文を下書きとして確定させてから記録を作る。accepted の時に「下書きが
      // 送った文のままか」を比べる相手になる。
      saveDraft(sid, text, attachments);
      setOverrideNotice(null);
      const outcome = await sendSessionInput(sid, { text, attachments }, finalText, async (t) => {
        // 📌 / 🏛️ は通しを変えてから文を送る: 文の turn の最初の request から
        // 効くように、module が受け取った返事を待つ。通しは文と独立に残るので、
        // 文が届かなくても通しの変更はそのまま。
        const patch = choicePatch(effortChoice);
        if (patch !== null) {
          setOverrideNotice(requestOverrideNotice(await ws.requestOverride(sid, patch)));
        }
        return ws.userPrompt(sid, t, effortChoice.kind === "once" ? effortChoice.override : {});
      });
      // 選択はその送信のもの: 受け付けられたら次の送信に持ち越さない。
      if (outcome.kind === "accepted") setEffortKey(CURRENT_KEY);
      // 下書きが消えた (= 送った文のままだった) 時だけ閉じる。返事を待つ間に
      // 別タブで書き換わっていれば、その文を見せたまま残す。
      if (outcome.kind === "accepted" && loadDraft(sid) === null) closePanel();
    },
    [
      ws,
      store,
      sid,
      text,
      attachments,
      setFlushing,
      effortChoice,
      closePanel,
      handleBtwSubmit,
      handleQueueSubmit,
      resetView,
    ],
  );

  // 閉じた欄は次に開いた時 source から (選んだ表示は覚えない)。閉じている間の
  // render で戻すので、開いた最初の描画から書く側になる。
  if (!open && !view.source) view.reset();

  if (!open) {
    // close 中に下書きか未確認の送信が残っていれば FAB を「下書きあり」表示
    // (色 + 跳ね) にする。
    const hasDraft = text.trim().length > 0;
    const hasUnconfirmed = unconfirmedSends(sends).length > 0;
    const queuedText = countBadgeText(queuedCount);
    // 引用できる選択範囲がある間は字が 💬 になり、押すと comment のタブで開く
    // (DR-0062 §3)。字は同じ場所に重ねて置き、切り替えても FAB の大きさは同じ。
    const offersComment = chosenQuote !== null;
    return (
      <button
        type="button"
        class={
          "session-input-fab" +
          (hasDraft || hasUnconfirmed ? " composer-fab-draft" : "") +
          (cacheRing ? ` ${cacheRing.class}` : "")
        }
        title={
          offersComment
            ? "選んだ箇所にコメントする"
            : hasUnconfirmed
              ? "届いたか確認できていない送信があります"
              : hasDraft
                ? "書きかけの下書きがあります"
                : queuedCount > 0
                  ? `キューに FAB の下書きが ${String(queuedCount)} 件あります (💬 のフィルタから送る)`
                  : "このセッションに入力を送る"
        }
        aria-label={offersComment ? "選んだ箇所にコメントする" : "このセッションに入力を送る"}
        data-offers={offersComment ? "comment" : undefined}
        onClick={openFromFab}
        hidden={hidden}
        ref={(el) => {
          if (el !== null) screenAnchorRef.current = el;
          onFabRef(el);
        }}
        onPointerDown={fabDrag.onPointerDown}
        // 下書き中の跳ねアニメーションは FAB 本体の transform、リングは中に
        // 重ねた svg の線なので、併発しても互いを打ち消さない。
        style={fabDrag.style}
      >
        <StackedLabels
          class="session-input-fab-mark"
          labels={["+", "💬"]}
          shown={offersComment ? 1 : 0}
        />
        {cacheRing ? <CacheRing shape="circle" span={cacheRing} /> : null}
        {/* キューの下書きの数 (DR-0062 §15)。数の決まりは countBadgeText
         * (0 は出さない、100 以上は 99)。読み上げは title が持つ。 */}
        {queuedText !== null ? (
          <span class="session-input-fab-count" aria-hidden="true">
            {queuedText}
          </span>
        ) : null}
      </button>
    );
  }

  // 直近の送信が届かなかった・送れなかった時の注記と、未確認の送信ごとの注記を
  // 並べて出す (失敗の注記が未確認の警告を隠さない)。
  const failureNotice = failure ? sessionInputNotice(failure) : null;
  // 送る前から分かっている届かない理由 (daemon の input_readiness)。直近の送信が
  // 同じ理由で届かなかった時は、その注記が同じ文言を出すので重ねない。
  const readiness = sessionInputReadiness(targetPeer, sessionStatus);
  // A btw goes to no input of the session (DR-0060 §1), and a draft put in
  // the queue goes to none now (DR-0062 §15), so what keeps a prompt from
  // arriving is not said for them.
  const queueing = editing !== null || later;
  const readinessNotice =
    asBtw || queueing || (failure?.kind === "not_delivered" && failure.reason === readiness?.kind)
      ? null
      : inputReadinessNotice(readiness);
  const unconfirmed = unconfirmedSends(sends);
  const unconfirmedNotice = sessionInputNotice({ kind: "unconfirmed" });
  const uploading = hasPendingUpload(attachments);
  const toQueue = queueing;
  // 今の文が未確認の送信と同じ文なら、送り直すと二重に入りうることを送るの
  // 区画の名前と title で示す (区画の字と幅は変えない、DR-0062 §15)。
  const draftMaybeSent =
    editing === null &&
    !asBtw &&
    !toQueue &&
    unconfirmed.some((r) => sameContent(r, { text, attachments }));
  const runNote = uploading ? "アップロード中..." : draftMaybeSent ? "もう一度送信" : undefined;
  // 通常の送る (btw でも後ででもなく、下書きを直してもいない) は
  // 溜めたコメントとキューの FAB の下書きも先に送るので、その件数を送るの
  // 区画に重ねる (DR-0062 §15。区画の title と同じ数)。
  const plainSend = editing === null && mode === "now";
  const sendCount = plainSend ? countBadgeText(aheadCount) : null;

  // A tap on the box's buttons keeps the textarea's focus (compose-focus.ts).
  const keepTextareaFocus = keepComposeFocusIn(textareaRef);
  const inputPanel: InputPanel = { textareaRef, panelRef, drag: panelDrag };
  // The tabs (DR-0035 §1). comment can be pressed while there is something
  // to write a comment on: a quote chosen (the tab carries 💬 then), the
  // Timeline item selected, or what it writes on already.
  const offersComment = chosenQuote !== null;
  const commentable =
    host !== null && (writing !== null || offersComment || host.selectedItem !== null);
  const tabItems: TabItem<InputTab>[] = [
    { id: "main", label: "main", title: "セッションの会話に送る" },
    {
      id: "comment",
      // The 💬 keeps its room while it is not shown, so the tabs do not move.
      label: (
        <>
          <span
            class="session-input-tab-mark"
            data-on={offersComment ? "" : undefined}
            aria-hidden="true"
          >
            💬
          </span>
          comment
        </>
      ),
      disabled: !commentable,
      title: offersComment
        ? "選んだ箇所にコメントする"
        : writing !== null
          ? "コメントを書いている"
          : commentable
            ? "選んだメッセージにコメントする"
            : "コメントできるメッセージを選ぶか、引用する文字を選ぶと、コメントを書ける",
    },
    ...(agentTabOn
      ? [
          {
            id: "agent",
            label: "agent",
            title: "表示中の subagent に送る",
          } satisfies TabItem<InputTab>,
        ]
      : []),
  ];
  return (
    <ComposeTabCycleContext.Provider value>
      <ComposeTextareaContext.Provider value={textareaRef}>
        <div
          class="session-input-panel"
          id={sessionInputPanelId(sid)}
          role="dialog"
          aria-label="セッションへの入力"
          aria-busy={busy}
          hidden={hidden}
          ref={(el) => {
            // useFabPopup と useDraggable (経由: onPanelRef) の両方に同じ DOM を
            // 届ける (ref forwarding で最小限の relay)。callback ref なので
            // mount/unmount 両方で発火。onPanelRef 側で size 計測も行う。
            panelRef.current = el;
            if (el !== null) screenAnchorRef.current = el;
            onPanelRef(el);
          }}
          onPointerDown={panelDrag.onPointerDown}
          onPointerDownCapture={keepTextareaFocus}
          onMouseDownCapture={keepTextareaFocus}
          style={panelDrag.style}
          onKeyDown={(e) => {
            // Tab goes between the textarea and the split button alone (compose-focus.ts).
            tabWithinCompose(e, e.currentTarget, textareaRef.current);
            // Esc closes the panel: while a word is being converted, Esc is the
            // IME's; a select's Esc closes its choices (OverrideSelect); a send
            // under way keeps it open, as ✕; while a popover in the panel is
            // open (📋's ways, its popovertarget shown expanded), the browser
            // closes that popover on this Esc and the panel stays.
            if (e.key !== "Escape" || e.isComposing || busy) return;
            if (e.target instanceof HTMLSelectElement) return;
            if (e.currentTarget.querySelector('[popovertarget][aria-expanded="true"]')) return;
            e.preventDefault();
            closePanel();
          }}
        >
          <header class="session-input-panel-header">
            <Tabs
              class="tl-thinking-tabs joined-buttons session-input-tabs"
              tabClass="tl-thinking-tab session-input-tab"
              label="入力の種類"
              tabIndex={-1}
              selected={tab}
              onSelect={selectTab}
              items={tabItems}
            />
            {/* 明示的な閉じるボタン。外側クリックでの close は Terminal タブの
            hyoui iframe 上では成立しにくい (cross-origin iframe 内のクリックは
            親に伝播しない) ため、確実な close 動線を常設する。送信中は閉じない
            (外側クリックと同じ理由)。 */}
            <button
              type="button"
              class="composer-panel-close"
              onClick={closePanel}
              disabled={busy}
              tabIndex={-1}
              title="閉じる"
              aria-label="入力欄を閉じる"
            >
              ✕
            </button>
          </header>
          {tab === "comment" && writing !== null ? (
            <SessionInputCommentBox
              key={writing.key}
              sid={sid}
              writing={writing}
              panel={inputPanel}
              cacheRing={cacheRing}
              busy={busy}
              onBusy={setBoxBusy}
              onDone={closePanel}
            />
          ) : tab === "agent" && timelineAgentId !== null ? (
            <SessionInputAgentBox
              key={timelineAgentId}
              sid={sid}
              agentId={timelineAgentId}
              panel={inputPanel}
              busy={busy}
              onBusy={setBoxBusy}
              onDone={closePanel}
            />
          ) : (
            <>
              {editing !== null ? (
                <div class="session-input-editing" role="status">
                  <span>キューの FAB の下書きを直しています</span>
                  <button
                    type="button"
                    class="session-input-editing-cancel"
                    onClick={finishEditing}
                    disabled={busy}
                    tabIndex={-1}
                  >
                    閉じる
                  </button>
                </div>
              ) : null}
              <InputTextareaFrame
                panel={inputPanel}
                cacheRing={cacheRing}
                view={view}
                text={text}
                attachments={attachments}
              >
                <textarea
                  ref={textareaRef}
                  class="session-input-textarea"
                  placeholder="⌘+Enter で送信"
                  value={text}
                  onInput={(e) => {
                    const value = e.currentTarget.value;
                    edit({ text: value, attachments: contentRef.current.attachments });
                    // 文を全部消したら、届かなかった理由の注記も対象を失う。未確認の
                    // 送信の注記は送った文に付いているので消さない。
                    if (value.trim() === "") clearLastFailure(sid);
                  }}
                  // close 前に必ず発火する blur でカーソル位置を保存
                  onBlur={(e) => {
                    const el = e.currentTarget;
                    lastCursorRef.current = { start: el.selectionStart, end: el.selectionEnd };
                  }}
                  onKeyDown={(e) => {
                    // ⌘/Ctrl+Enter 送信: 通常 Composer と同じ shouldSendOnKeyDown 判定
                    // (素の Enter / IME 確定は改行のまま)。
                    if (!shouldSendOnKeyDown(e)) return;
                    e.preventDefault();
                    // キューに置く途中のリピートが ⌘+Enter に変わっても送らない。
                    if (busy) return;
                    void handleSubmit(modeOf(e));
                  }}
                  onPaste={attachInput.onPaste}
                  onDragOver={attachInput.onDragOver}
                  onDrop={attachInput.onDrop}
                  // 返事を待つ間は文を固定する: 送った文と入力欄の文がずれると、
                  // accepted で消す対象と届かなかった時に残す対象が曖昧になる。
                  readOnly={busy}
                  rows={4}
                />
              </InputTextareaFrame>
              <ComposerAttachments
                attachments={attachments}
                onRemove={attachInput.removeAttachment}
                disabled={busy}
              />
              {sending ? (
                <p class="session-input-status" role="status">
                  セッションに渡しています。受け取ったかの確認を待っています...
                </p>
              ) : null}
              {readinessNotice ? (
                <div class="session-input-notice session-input-notice-warn" role="status">
                  <p class="session-input-notice-detail">{readinessNotice}</p>
                </div>
              ) : null}
              {failureNotice ? (
                <div
                  class={`session-input-notice session-input-notice-${failureNotice.tone}`}
                  role="alert"
                >
                  <p class="session-input-notice-title">{failureNotice.title}</p>
                  <p class="session-input-notice-detail">{failureNotice.detail}</p>
                </div>
              ) : null}
              {unconfirmedNotice
                ? unconfirmed.map((record) => (
                    <div
                      key={record.id}
                      class={`session-input-notice session-input-notice-${unconfirmedNotice.tone}`}
                      role="alert"
                    >
                      <p class="session-input-notice-title">
                        {unconfirmedNotice.title}
                        <span class="session-input-notice-time">
                          {" "}
                          ({formatSentAt(record.sentAt)} の送信)
                        </span>
                      </p>
                      <p class="session-input-notice-excerpt">「{sendExcerpt(record.text)}」</p>
                      <p class="session-input-notice-detail">{unconfirmedNotice.detail}</p>
                      <button
                        type="button"
                        class="session-input-discard"
                        onClick={() => discardSend(sid, record.id)}
                        disabled={sending}
                        tabIndex={-1}
                        title="この注記を消します。入力欄が送った文のままなら入力欄も空にします"
                      >
                        届いていたので消す
                      </button>
                    </div>
                  ))
                : null}
              {queueFailure !== null ? (
                <div class="session-input-notice session-input-notice-danger" role="alert">
                  <p class="session-input-notice-detail">{queueFailure}</p>
                </div>
              ) : null}
              {btwFailure !== null && asBtw ? (
                <div class="session-input-notice session-input-notice-danger" role="alert">
                  <p class="session-input-notice-detail">{btwFailure}</p>
                </div>
              ) : null}
              {overrideNotice ? (
                <div
                  class="session-input-notice session-input-notice-warn session-input-override-notice"
                  role="status"
                >
                  <p class="session-input-notice-detail">{overrideNotice}</p>
                </div>
              ) : null}
              <div class="session-input-actions">
                <AttachFileButton onFiles={attachInput.attachFiles} disabled={busy} />
                <PasteButton view={view} onFiles={attachInput.attachFiles} disabled={busy} />
                <ComposeViewTabs view={view} />
                {/* The effort goes with the send that applies it (DR-0041 §6.3). */}
                {/* A queued draft changed here keeps no effort nor btw (DR-0062 U8):
                 * neither is offered. */}
                {/* btw (DR-0060 §6): the fork runs at the session's effort, so none is offered. */}
                {editing !== null ? null : (
                  <OverrideSelect
                    groups={effortGroups}
                    chosen={chosenOption(effortGroups, effortKey).key}
                    onChoose={setEffortKey}
                    disabled={busy || toQueue || asBtw}
                    label="送信の effort"
                  />
                )}
                <SendSplitButton
                  chosen={mode}
                  offered={editing === null}
                  runnable={text.trim() !== "" && !uploading}
                  busy={busy}
                  onChoose={(next) => {
                    setMode(next);
                    setBtwFailure(null);
                    setQueueFailure(null);
                  }}
                  onRun={() => {
                    void handleSubmit(mode);
                  }}
                  sendText={editing !== null ? "直す" : undefined}
                  runNote={runNote}
                  runTitle={
                    plainSend && aheadCount > 0
                      ? `溜めたコメントと FAB の下書き ${String(aheadCount)} 件を書いた順に送ってから、この文を送る`
                      : undefined
                  }
                  sendBadge={
                    sendCount !== null ? (
                      <span class="session-input-send-count" aria-hidden="true">
                        {sendCount}
                      </span>
                    ) : null
                  }
                />
              </div>
            </>
          )}
        </div>
      </ComposeTextareaContext.Provider>
    </ComposeTabCycleContext.Provider>
  );
}
