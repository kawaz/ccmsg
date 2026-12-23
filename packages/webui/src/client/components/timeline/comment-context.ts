// What a session's Timeline holds of its comments, and what an item that can
// be commented on is (DR-0062 §2, §3, §12): the contexts comments.tsx and
// comment-quotes.tsx read.
import { createContext } from "preact";
import type { CommentAddAnchor, CommentRecord, ThreadState, UserComment } from "@ccmsg/protocol";
import type { ThreadNumber } from "../../comment-threads.ts";

/** What the Timeline holds of its session's comments, and what the session's
 * input writes a comment on. Null outside a session's own Timeline (an
 * agent's Timeline has no comments, DR-0062 §2). */
export interface TimelineComments {
  sid: string;
  records: ReadonlyMap<string, CommentRecord>;
  threads: ReadonlyMap<string, ThreadState> | undefined;
  /** How many of the person's comments each item has (commentCounts). */
  counts: ReadonlyMap<string, number>;
  /** What the comment tab of the session's input writes on now (DR-0062 §3):
   * null while that tab is not the one chosen. */
  writing: CommentWriting | null;
  /** Opens the session's input on its comment tab, writing on `target` (a
   * bubble's 返信, an unsent comment's 編集), or on the quote chosen inside
   * the region `quotesIn` (a 返信's bubble) when there is one
   * (SessionComments). Null where the session has no input to write in. */
  writeOn: ((target: CommentWriting, quotesIn?: Element) => void) | null;
  /** Says the item selected in the Timeline can be commented on, as
   * `target`; what it returns takes that back (SessionComments). */
  offerSelectedItem: (target: CommentTarget) => () => void;
  /** Move to the row `uuid` in the Timeline (DR-0058 §6). */
  jumpToRow: (uuid: string) => void;
  /** The transcript row the comment, reply or btw answer `cid` is drawn at
   * or right after (comment-view.ts commentPlaceRow): where 「コメントした
   * 場所へ」 goes. */
  rowOf: (cid: string) => string | undefined;
  /** The row of the person's comment that continues the thread after the
   * agent's reply or btw answer `cid`, when another item stands between them
   * on the Timeline (comment-threads.ts continuationsApart): where
   * 「↓続きへ↓」 goes. */
  continuationOf: (cid: string) => string | undefined;
  /** The person's comments' numbers in their threads (comment-threads.ts
   * threadNumbers): 「1 / 3」 at their heads and their replies' heads. */
  numbers: ReadonlyMap<string, ThreadNumber>;
  /** The item (its target key) whose 💬 was pressed: its comments are the
   * selected ones in the 💬 filter (DR-0062 §12). */
  selected: string | null;
  /** Select `key`, or none (null: no thread open in the 💬 filter, §13). The
   * 💬 filter brings what is selected into view. */
  select: (key: string | null) => void;
  /** Select `key`, or none, by a press of a person's comment in the 💬
   * filter (§13, threadPressKey): the item `pressed` (the element pressed) is
   * in keeps its place on the screen as the thread opens or closes around
   * it. */
  press: (key: string | null, pressed: HTMLElement) => void;
  /** The comments whose quote is not found again in a bubble drawn now
   * (DR-0062 §2): the 💬 filter says so. */
  lost: ReadonlySet<string>;
  /** A region's quotes not found (null: the region is gone). */
  reportLost: (region: Element, lost: readonly string[] | null) => void;
}
export const TimelineCommentsContext = createContext<TimelineComments | null>(null);

/** What a comment made on this item is on (DR-0062 §2): its key among the
 * item's comments (comment-view.ts commentTargetKey), and the anchor: the
 * item, or (a comment's bubble) that comment. Provided by the item that can
 * be commented on. */
export interface CommentTarget {
  key: string;
  anchor:
    | { kind: "message"; uuid: string; msg_start_with: string }
    | { kind: "comment"; cid: string };
}
export const CommentTargetContext = createContext<CommentTarget | null>(null);

/** Whether the Timeline item around is the one selected (the URL's
 * position): provided by each item, read by its bubble's 返信 row, which
 * says so of what can be commented on (TimelineComments.offerSelectedItem). */
export const ItemSelectedContext = createContext(false);

/** What a comment being written is on: anything but the moment of the
 * conversation, which only the main tab's btw makes. */
export type WrittenAnchor = Exclude<CommentAddAnchor, { kind: "timing" }>;

/** A new comment being written: what it is on (a Timeline item's
 * CommentTarget, a quote in one, or a quote in a file the Files tab shows).
 * `key` tells one from another: what is written is kept by it
 * (tab-drafts.ts). */
export interface CommentOn {
  key: string;
  anchor: WrittenAnchor;
}

/** An unsent comment being changed (its bubble's 編集, DR-0062 §3, §13): the
 * record as it was when 編集 was pressed. `key` tells it from another
 * (commentEditKey). */
export interface CommentEdit {
  key: string;
  comment: UserComment;
}

/** What the comment tab of the session's input writes: a new comment on
 * something, or an unsent one changed. */
export type CommentWriting = CommentOn | CommentEdit;

/** The key of the unsent comment `cid` being changed. */
export function commentEditKey(cid: string): string {
  return `edit:${cid}`;
}

/** What the new comment being written is on: none while none is written or
 * an unsent comment is changed (its quote is the record's). */
export function writtenAnchorOf(
  writing: CommentWriting | null | undefined,
): WrittenAnchor | undefined {
  if (writing === null || writing === undefined || "comment" in writing) return undefined;
  return writing.anchor;
}

/** Whether a comment on `anchor` is on a quote (text chosen in a Timeline
 * item, in a file or in another comment), not on the whole of something. */
export function anchorsQuote(anchor: WrittenAnchor): boolean {
  return (
    anchor.kind === "selection" ||
    anchor.kind === "file" ||
    (anchor.kind === "comment" && anchor.text !== undefined)
  );
}

/** Takes the quote chosen inside the bubble whose region (comment-quotes.tsx
 * regionAround) is `region` for the input's comment tab, giving what to
 * write on (null: no quote chosen there). */
export type QuoteTaker = (region: Element) => CommentWriting | null;

/** A press that asks for something once: what, and a count that tells a
 * second press of the same from the first. */
export interface Asked<T> {
  value: T;
  seq: number;
}

/** What a session's screen holds of its comments for its Timeline, its Files
 * and its input alike (DR-0062 §3, §12, §13): what the input's comment tab
 * writes on, what a 返信 or an 編集 asks the input to write on, the Timeline
 * item selected that can be commented on, what the 💬 filter is to select (a
 * 💬 pressed in either), the quote Files is to bring into view (「コメント
 * した場所へ」 of a comment on a file), and the comments on a file whose
 * quote the file drawn now does not have (P20). */
export interface SessionComments {
  /** What the input's comment tab writes on now (null: that tab is not the
   * one chosen, or the input is closed). */
  writing: CommentWriting | null;
  /** The input's own: its comment tab took `target`, or let go of it. */
  setWriting: (target: CommentWriting | null) => void;
  /** What a 返信 or an 編集 last asked the input to write on. */
  asked: Asked<CommentWriting> | null;
  /** Asks the input to open on its comment tab and write on `target`; with
   * `quotesIn` (the region of a 返信's bubble), on the quote the input takes
   * there instead when it takes one (`lendQuoteTaker`). Null while the
   * session has no input (it has ended, a Timeline shown alone). */
  writeOn: ((target: CommentWriting, quotesIn?: Element) => void) | null;
  /** The input's own: it lends what takes the quote chosen inside a bubble,
   * as its FAB's 💬 and its comment tab take one (the page's selection then,
   * else the choice last read), and gives the quote it took to write on (null:
   * none there). What it returns takes that back. */
  lendQuoteTaker: (take: QuoteTaker) => () => void;
  /** The Timeline item selected (the URL's position) that can be commented
   * on, null when none is selected or the one selected cannot be. */
  selectedItem: CommentTarget | null;
  /** Says the item selected can be commented on, as `target`; what it
   * returns takes that back. */
  offerSelectedItem: (target: CommentTarget) => () => void;
  /** The key of the 💬 filter's selection (comment-view.ts
   * commentTargetKey / commentSelectionKey), null when none. */
  selected: Asked<string> | null;
  select: (key: string | null) => void;
  /** The comment on a file whose place Files is to show (null: none, or
   * shown). */
  reveal: Asked<string> | null;
  revealFile: (cid: string | null) => void;
  /** The session's root (`repo_root ?? cwd`, the Files tab's paths are
   * relative to it) and cwd (a comment names a file relative to it): the
   * session's, undefined until known. */
  root: string | undefined;
  cwd: string | undefined;
  lostFiles: ReadonlySet<string>;
  /** The comments on a file a viewer of it does not find again (null: the
   * viewer is gone), by the viewer. */
  reportLostFile: (viewer: object, lost: readonly string[] | null) => void;
}
export const SessionCommentsContext = createContext<SessionComments | null>(null);
