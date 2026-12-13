// Comments on a quote inside a Timeline bubble (DR-0062 §2, §3, §12, P31):
// what the page's selection chooses in an element a quote can be chosen in
// (quotableChoiceIn), the comment a choice in a bubble is written as
// (timelineQuoteOf), and, on a bubble, the quotes its comments are on found
// again in what it draws now, highlighted, with a 💬 after each (QuoteMarks).
//
// A bubble that can be commented on is a region: the element its 返信 row
// (CommentReplyRow) is in. What a region draws for a quote is the text of
// its elements marked `.quotable` (quotable.ts: the markdown of a response
// or of a person's prompt, a ccmsg message's msg tab, an agent's card, a
// task-notification's fields, a comment's text), each of which says what a
// comment on a quote in it is on. The source tab, a ccmsg message's raw tab,
// the jsonl and a bubble's head are not marked: a choice there is no quote.
import { useContext, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { timelineHref } from "../../locator.ts";
import { choiceIn, findQuote } from "../../comment-quote.ts";
import {
  commentSelectionKey,
  commentTargetKey,
  quoteOnBubble,
  quotesOn,
  quoteTargetOf,
} from "../../comment-view.ts";
import {
  QUOTABLE_CLASS,
  QUOTABLE_SELECTOR,
  quotableAttributes,
  type QuotableOn,
} from "../../quotable.ts";
import { TimelinePositionContext } from "./context.ts";
import {
  CommentTargetContext,
  TimelineCommentsContext,
  writtenAnchorOf,
  type CommentOn,
  type CommentTarget,
} from "./comment-context.ts";

/** What marks an element of a bubble as one a quote is chosen in: the class
 * to add to its own (with the space before it) and its attributes. None of
 * either while `on` is false, the item around cannot be commented on, or it
 * is not in a session's own Timeline. */
export function useQuotableMark(on: boolean): {
  mark: string;
  attributes: Record<string, string>;
} {
  const comments = useContext(TimelineCommentsContext);
  const target = useContext(CommentTargetContext);
  if (!on || comments === null || target === null) return { mark: "", attributes: {} };
  const { anchor } = target;
  return {
    mark: ` ${QUOTABLE_CLASS}`,
    attributes: quotableAttributes(
      anchor.kind === "comment"
        ? { kind: "comment", cid: anchor.cid }
        : { kind: "message", uuid: anchor.uuid, msg_start_with: anchor.msg_start_with },
    ),
  };
}

/** A region's drawn text: its marked elements' text nodes joined, a line
 * break between blocks, and where each node starts in it. */
export interface DrawnText {
  text: string;
  pieces: Array<{ node: Text; start: number }>;
}

/** Elements whose text starts a new line in what a region draws. */
const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HR",
  "LI",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TD",
  "TH",
  "TR",
  "UL",
]);
/** Elements whose text is not what is read (a copy button's label, the
 * source a formula is drawn from). */
const SKIPPED_TAGS = new Set(["BUTTON", "SCRIPT", "STYLE", "TEMPLATE", "ANNOTATION"]);

/** The block `node` is in, under `container`. */
function blockOf(node: Node, container: Element): Element {
  for (let at = node.parentElement; at !== null && at !== container; at = at.parentElement) {
    if (BLOCK_TAGS.has(at.tagName)) return at;
  }
  return container;
}

/** Whether `node` is in what is not read: a skipped tag, or what is marked
 * `data-comment-skip` (a file preview's table of contents, a file's line
 * numbers). */
function skipped(node: Node, container: Element): boolean {
  for (let at = node.parentElement; at !== null && at !== container; at = at.parentElement) {
    if (SKIPPED_TAGS.has(at.tagName.toUpperCase()) || at.hasAttribute("data-comment-skip")) {
      return true;
    }
  }
  return false;
}

/** What `containers` draw for quotes, one after another, a line break
 * between blocks. */
function drawnTextIn(containers: Iterable<Element>): DrawnText {
  let text = "";
  const pieces: DrawnText["pieces"] = [];
  const breakLine = () => {
    if (text !== "" && !text.endsWith("\n")) text += "\n";
  };
  for (const container of containers) {
    breakLine();
    const walker = container.ownerDocument.createTreeWalker(
      container,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    );
    let block: Element | null = null;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node instanceof Element) {
        if (node.tagName === "BR") text += "\n";
        continue;
      }
      if (!(node instanceof Text) || skipped(node, container)) continue;
      const at = blockOf(node, container);
      if (block !== null && at !== block) breakLine();
      block = at;
      pieces.push({ node, start: text.length });
      text += node.data;
    }
  }
  return { text, pieces };
}

/** What `region` draws for quotes (see the head of this file). */
export function drawnTextOf(region: Element): DrawnText {
  // A marked element inside another is read with it.
  return drawnTextIn(
    Array.from(region.querySelectorAll(QUOTABLE_SELECTOR)).filter((container) => {
      const outer = container.parentElement?.closest(QUOTABLE_SELECTOR);
      return outer === undefined || outer === null || !region.contains(outer);
    }),
  );
}

/** What `container` draws for quotes, the whole of it (a file preview's
 * document). */
export function drawnTextOfAll(container: Element): DrawnText {
  return drawnTextIn([container]);
}

/** Where the point (`container`, `offset`) is in `drawn`: inside a node of it,
 * or before the first of its nodes after the point. */
export function offsetAt(drawn: DrawnText, container: Node, offset: number): number {
  const own = drawn.pieces.find((piece) => piece.node === container);
  if (own !== undefined) return own.start + Math.min(offset, own.node.data.length);
  const point = container.ownerDocument?.createRange();
  if (point === undefined) return drawn.text.length;
  point.setStart(container, offset);
  point.collapse(true);
  const next = drawn.pieces.find((piece) => point.comparePoint(piece.node, 0) >= 0);
  return next === undefined ? drawn.text.length : next.start;
}

/** The DOM range of `start`..`end` in `drawn`. Null when no node holds it. */
export function rangeIn(drawn: DrawnText, start: number, end: number): Range | null {
  const first = drawn.pieces.find((piece) => start < piece.start + piece.node.data.length);
  const last = drawn.pieces.findLast((piece) => end > piece.start);
  if (first === undefined || last === undefined) return null;
  const range = first.node.ownerDocument.createRange();
  range.setStart(first.node, Math.max(0, start - first.start));
  range.setEnd(last.node, Math.min(last.node.data.length, end - last.start));
  return range;
}

export function boxesOf(range: Range): DOMRect[] {
  return Array.from(range.getClientRects()).filter((box) => box.width > 0 || box.height > 0);
}

// --- the highlight of the quotes (P31) ---

/** The highlight the quotes of the comments kept are painted under. */
export const QUOTE_HIGHLIGHT = "ccmsg-comment";
/** The highlight the quote being written on is painted under (DR-0062 §3):
 * its own, drawn over the kept quotes' where the two meet. */
export const WRITING_HIGHLIGHT = "ccmsg-comment-writing";

const quoteRanges = new Map<Element, Range[]>();
const writingRanges = new Map<Element, Range>();
let syncScheduled = false;

/** Paints every region's kept quotes under one highlight name and the quote
 * being written on under another, once per turn of the event loop (as
 * rendered-text-search.ts does the search's). */
function scheduleSync(doc: Document): void {
  if (syncScheduled) return;
  syncScheduled = true;
  queueMicrotask(() => {
    syncScheduled = false;
    const win = doc.defaultView;
    // lib.dom declares both, but a browser without the CSS Custom Highlight
    // API has neither, so they are read as possibly absent.
    const registry: HighlightRegistry | undefined = win?.CSS?.highlights;
    const HighlightCtor: (new (...ranges: AbstractRange[]) => Highlight) | undefined =
      win?.Highlight;
    if (registry === undefined || HighlightCtor === undefined) return;
    const kept = [...quoteRanges.values()].flat();
    if (kept.length > 0) registry.set(QUOTE_HIGHLIGHT, new HighlightCtor(...kept));
    else registry.delete(QUOTE_HIGHLIGHT);
    const writing = [...writingRanges.values()];
    if (writing.length > 0) {
      const highlight = new HighlightCtor(...writing);
      highlight.priority = 1;
      registry.set(WRITING_HIGHLIGHT, highlight);
    } else registry.delete(WRITING_HIGHLIGHT);
  });
}

/** Paints `ranges` as `region`'s kept quotes (none: takes its quotes off). */
export function setQuoteRanges(region: Element, ranges: Range[]): void {
  if (ranges.length === 0 && !quoteRanges.has(region)) return;
  if (ranges.length === 0) quoteRanges.delete(region);
  else quoteRanges.set(region, ranges);
  scheduleSync(region.ownerDocument);
}

/** Paints `range` as the quote in `region` being written on (null: takes it
 * off). */
export function setWritingRange(region: Element, range: Range | null): void {
  if (range === null && !writingRanges.has(region)) return;
  if (range === null) writingRanges.delete(region);
  else writingRanges.set(region, range);
  scheduleSync(region.ownerDocument);
}

// --- a region's quotes ---

/** A quote's 💬, where it goes in its region (its padding box): the top
 * right corner of the quote's last line. */
export interface QuoteMark {
  cid: string;
  left: number;
  top: number;
}

export function sameMarks(a: readonly QuoteMark[], b: readonly QuoteMark[]): boolean {
  return (
    a.length === b.length &&
    a.every((mark, i) => {
      const other = b[i];
      return (
        other !== undefined &&
        mark.cid === other.cid &&
        mark.left === other.left &&
        mark.top === other.top
      );
    })
  );
}

/** The quotes the comments on `region`'s bubble are on (DR-0062 §12, P31):
 * found again in what the bubble draws now (§2), highlighted, and a 💬 at the
 * top right corner of the last line of each (small as a superscript, in the
 * gap between the lines, so it hides no character after the quote), in a
 * layer of its own over the region. The layer
 * holds no text (each 💬 is a CSS label with an aria-label), so what the
 * bubble draws, the search and a choice are as they were. Found again when
 * the region changes size or what it draws changes (a translation tab, a
 * drawing that comes late). A quote not found has no mark, and its comment is
 * reported lost (the 💬 filter says so). Pressing a 💬 goes to the 💬 filter
 * with that comment selected.
 *
 * While the input's comment tab writes on a quote in the bubble (DR-0062 §3:
 * the choice is gone once the input takes the focus), that quote is found
 * again the same way and painted under a highlight of its own
 * (WRITING_HIGHLIGHT), with no 💬 (it is no comment yet) and never reported
 * lost. It goes when the tab lets go of it or takes another
 * target. */
export function QuoteMarks({ region, target }: { region: Element; target: CommentTarget }) {
  const comments = useContext(TimelineCommentsContext);
  const position = useContext(TimelinePositionContext)?.position ?? "head";
  const records = comments?.records;
  const report = comments?.reportLost;
  // What the bubble is, as plain values: the target is a new object each
  // render of the item.
  const { anchor } = target;
  const onCid = anchor.kind === "comment" ? anchor.cid : undefined;
  const onUuid = anchor.kind === "message" ? anchor.uuid : undefined;
  const onStart = anchor.kind === "message" ? anchor.msg_start_with : undefined;
  const threads = comments?.threads;
  const quotes = useMemo(
    () =>
      records === undefined
        ? []
        : quotesOn(records, quoteTargetOf(onCid, onUuid, onStart), threads),
    [records, threads, onCid, onUuid, onStart],
  );
  const writtenAnchor = writtenAnchorOf(comments?.writing);
  const composing = useMemo(
    () =>
      writtenAnchor === undefined
        ? null
        : quoteOnBubble(writtenAnchor, quoteTargetOf(onCid, onUuid, onStart)),
    [writtenAnchor, onCid, onUuid, onStart],
  );
  const watched = quotes.length > 0 || composing !== null;
  const [marks, setMarks] = useState<QuoteMark[]>([]);
  const layerRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const doc = region.ownerDocument;
    let scheduled = false;
    let gone = false;
    const place = () => {
      scheduled = false;
      if (gone) return;
      const drawn = drawnTextOf(region);
      const box = region.getBoundingClientRect();
      const found: QuoteMark[] = [];
      const ranges: Range[] = [];
      const lost: string[] = [];
      for (const { cid, quote } of quotes) {
        const at = findQuote(drawn.text, quote);
        const range = at === null ? null : rangeIn(drawn, at.start, at.end);
        if (range === null) {
          lost.push(cid);
          continue;
        }
        ranges.push(range);
        const last = boxesOf(range).at(-1);
        found.push({
          cid,
          left: last === undefined ? 0 : Math.round(last.right - box.left - region.clientLeft),
          top: last === undefined ? 0 : Math.round(last.top - box.top - region.clientTop),
        });
      }
      const composingAt = composing === null ? null : findQuote(drawn.text, composing);
      const composingRange =
        composingAt === null ? null : rangeIn(drawn, composingAt.start, composingAt.end);
      setQuoteRanges(region, ranges);
      setWritingRange(region, composingRange);
      setMarks((before) => (sameMarks(before, found) ? before : found));
      report?.(region, lost);
    };
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(place);
    };
    place();
    const win = doc.defaultView;
    const resized =
      !watched || win?.ResizeObserver === undefined
        ? null
        : new win.ResizeObserver(() => schedule());
    resized?.observe(region);
    // The marks' own layer changes with them: not a change of what is drawn.
    const changed =
      !watched || win?.MutationObserver === undefined
        ? null
        : new win.MutationObserver((changes) => {
            const layer = layerRef.current;
            if (changes.some((change) => layer === null || !layer.contains(change.target))) {
              schedule();
            }
          });
    changed?.observe(region, { subtree: true, childList: true, characterData: true });
    return () => {
      gone = true;
      resized?.disconnect();
      changed?.disconnect();
      setQuoteRanges(region, []);
      setWritingRange(region, null);
      report?.(region, null);
    };
  }, [region, quotes, composing, watched, report]);
  if (comments === null || quotes.length === 0) return null;
  return (
    <div class="tl-comment-quote-marks" ref={layerRef}>
      {marks.map((mark) => (
        <a
          key={mark.cid}
          class="tl-comment-quote-mark"
          href={timelineHref(comments.sid, position, "comment")}
          aria-label={`コメント ${mark.cid} — 押すとこのコメントを 💬 のフィルタで表示`}
          title={`コメント ${mark.cid}`}
          style={{ left: `${String(mark.left)}px`, top: `${String(mark.top)}px` }}
          onClick={() => comments.select(commentSelectionKey(mark.cid))}
        />
      ))}
    </div>
  );
}

// --- a choice of text a comment can be made on (DR-0062 §3) ---

/** A choice of text inside one `.quotable` element: the element, and the
 * selection's range, copied (the selection itself is left as it is). */
export interface QuotableChoice {
  quotable: Element;
  range: Range;
}

/** The text nodes under `root`, itself when it is one. */
function textNodesUnder(root: Node): Text[] {
  if (root instanceof Text) return [root];
  const nodes: Text[] = [];
  const walker = root.ownerDocument?.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker?.nextNode() ?? null; node !== null; node = walker?.nextNode() ?? null) {
    if (node instanceof Text) nodes.push(node);
  }
  return nodes;
}

/** Whether `range` holds a character `quotable` draws for a quote: not
 * spaces alone, not what is not read (skipped). */
function choosesDrawnText(quotable: Element, range: Range): boolean {
  return textNodesUnder(range.commonAncestorContainer).some((node) => {
    // Not a node the range ends before or starts after.
    if (range.comparePoint(node, node.data.length) < 0 || range.comparePoint(node, 0) > 0) {
      return false;
    }
    if (skipped(node, quotable)) return false;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : node.data.length;
    return /\S/.test(node.data.slice(from, to));
  });
}

/** What the selection of `doc` chooses that a comment can be made on
 * (DR-0062 §3): text inside one `.quotable` element under `within` (the
 * nearest around the range's common ancestor, so a selection that goes out
 * of the element chooses nothing). Null when it chooses none. The selection
 * is only read. */
export function quotableChoiceIn(doc: Document, within: Element): QuotableChoice | null {
  const selection = doc.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const around = range.commonAncestorContainer;
  const element = around instanceof Element ? around : around.parentElement;
  const quotable = element?.closest(QUOTABLE_SELECTOR) ?? null;
  if (quotable === null || !within.contains(quotable)) return null;
  if (!choosesDrawnText(quotable, range)) return null;
  return { quotable, range: range.cloneRange() };
}

/** Whether `a` and `b` choose the same: the same points at their two ends. */
export function sameRange(a: Range, b: Range): boolean {
  return (
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset
  );
}

/** The attribute a bubble's 返信 row says what a comment on its bubble is by
 * (its target's key): the row's parent is the bubble's region. */
export const REPLY_ROW_ON = "data-comment-on";

/** The region `quotable` is in: the nearest element around it that holds a
 * 返信 row (CommentReplyRow) as a child of its own (the bubble whose 返信
 * that is). Null outside a bubble with 返信 (Files). */
export function regionAround(quotable: Element): Element | null {
  for (let at: Element | null = quotable; at !== null; at = at.parentElement) {
    if (Array.from(at.children).some((child) => child.hasAttribute(REPLY_ROW_ON))) return at;
  }
  return null;
}

let quoteSeq = 0;

/** A key of its own for a quote chosen in what `base` names (an item's
 * target key, a file): each choice is written on its own. */
export function quoteKeyOf(base: string): string {
  quoteSeq += 1;
  return `${base}#${String(quoteSeq)}`;
}

/** The comment the choice `choice`, made in a Timeline bubble's `.quotable`
 * element that says `on`, is written as (DR-0062 §2): on a quote in a
 * message, or in a comment (a cid's). The quote is the text chosen in what
 * the bubble's region draws, the characters around it and where it is there.
 * Null when the choice is in no region or chooses nothing it draws. */
export function timelineQuoteOf(
  choice: QuotableChoice,
  on: Exclude<QuotableOn, { kind: "file" }>,
): CommentOn | null {
  const region = regionAround(choice.quotable);
  if (region === null) return null;
  const drawn = drawnTextOf(region);
  const { range } = choice;
  const chosen = choiceIn(
    drawn.text,
    offsetAt(drawn, range.startContainer, range.startOffset),
    offsetAt(drawn, range.endContainer, range.endOffset),
  );
  if (chosen === null) return null;
  const anchor: CommentOn["anchor"] =
    on.kind === "message"
      ? { kind: "selection", uuid: on.uuid, msg_start_with: on.msg_start_with, ...chosen }
      : { kind: "comment", cid: on.cid, ...chosen };
  const base = commentTargetKey(anchor);
  return base === null ? null : { key: quoteKeyOf(base), anchor };
}
