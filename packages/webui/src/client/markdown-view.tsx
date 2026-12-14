/** @jsxImportSource preact */
// mdast -> preact JSX renderer for assistant text segments in components/timeline/segments.tsx
// (DR-0010). `mdast-util-from-markdown` (micromark) returns a standard mdast tree;
// this module walks it into JSX by hand rather than through any
// mdast-to-HTML-string stage, and never uses
// `innerHTML`/`dangerouslySetInnerHTML` — every renderable value reaches the
// DOM as a JSX text node, so Preact's own escaping is what protects against
// markdown content containing `<`/`&`/quotes.
import { cloneElement, createContext, type VNode } from "preact";
import { useContext, useEffect, useMemo, useState } from "preact/hooks";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmAutolinkLiteralFromMarkdown } from "mdast-util-gfm-autolink-literal";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfmAutolinkLiteral } from "micromark-extension-gfm-autolink-literal";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import type {
  BlockContent,
  DefinitionContent,
  Heading,
  Link,
  Nodes,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
  Text,
} from "mdast";
import { attachmentUrlFromPath } from "./attachment-path.ts";
import { CodeBlock } from "./components/CodeBlock.tsx";
import { CodeCopyFrame } from "./components/CodeCopyFrame.tsx";
import { renderCodeFence, type FenceMath } from "./components/CodeFence.tsx";
import { liftMath, mathFromMarkdown, mathSyntax } from "./math-syntax.ts";
import {
  renderMath,
  trimTex,
  useMathEngine,
  type EquationCounter,
  type MathEngine,
} from "./math-render.tsx";
import { useWebuiUrls } from "./context.ts";
import { openImageLightbox } from "./components/ImageLightbox.tsx";
import { splitTextForHighlight, type SearchWord } from "./in-view-search.ts";
import { splitTextForIssueRefs } from "./issue-ref.ts";
import {
  classifyMarkdownLinkUrl,
  codeSpanLinkTarget,
  isSafeUrl,
  literalAutolinkText,
  markdownLinkPathRef,
} from "./markdown-link.ts";
import { findProsePaths, type ParsedFilePathRef } from "./filepath-ref.ts";
import { FoldOpenStore } from "./fold-open-store.ts";
import { useKeyedValue } from "./useKeyedState.ts";
import { scrollBehaviorFor } from "./scroll-motion.ts";
import { clickKind } from "./click-kind.ts";

/** `location.origin`, or `null` where there is no `location` (unit tests
 * render `renderMarkdownAst` outside a DOM). Kept as a tiny wrapper rather
 * than inlining the guard at each of `classifyMarkdownLinkUrl`'s three call
 * sites below. */
function currentOrigin(): string | null {
  return typeof location === "undefined" ? null : location.origin;
}

// `isSafeUrl` moved to markdown-link.ts (scheme policy and path policy are two
// answers to the same question); re-exported here so existing importers and
// DR-0010's named coverage target keep resolving through this module.
export { isSafeUrl };
/** A callback that MarkdownView invokes on every inline-code token, every
 * single-text bold run and every absolute / `~/` path in prose
 * (`findProsePaths`) to decide whether it should render as a FileViewer
 * link. Returns the href when the
 * token names a real, daemon-confirmed file for the sender's session, or
 * `null` otherwise (plain `<code>`). Kept as a function rather than a
 * pre-built Map so the caller — which owns the sender-scoped `ctx`, the
 * fs_stat_batch cache, and the ability to enqueue new probes — can express
 * "we just asked, waiting for the answer" and "declined" identically from
 * the renderer's viewpoint (both produce plain code). */
export type FilePathLinker = (token: string) => string | null;

/** A callback that MarkdownView invokes on every markdown *link* whose target
 * is a filesystem path rather than an off-app URL.
 * Returns the FileViewer href naming that path.
 *
 * Whether the file exists is deliberately not consulted: the
 * viewer reports a missing file itself, and resolving synchronously is what
 * makes a link clickable the instant the document renders. `null` means no
 * absolute path could be formed at all — the link then renders **without an
 * `href`**, never as a plain `<a>`, since a path-shaped target that navigates
 * the webui origin strands a standalone PWA user with no way back. */
export type MarkdownPathLinker = (ref: ParsedFilePathRef) => string | null;

/** Synthetic node the `<details>` fold (see `foldDetailsBlocks`) inserts into
 * the mdast tree. Not an mdast type — `type` is namespaced so it can never
 * collide with a future CommonMark/GFM node, and `renderNode` is the only
 * place that knows how to render it. */
export interface MarkdownDetails {
  type: "ccmsgDetails";
  /** `<details open>`; any other attribute disqualifies the tag entirely. */
  open: boolean;
  /** Inline children of the `<summary>` line, already parsed as markdown.
   * Absent when the block had no recognizable `<summary>` line (the browser
   * then supplies its own default disclosure label). */
  summary?: PhrasingContent[];
  children: RootContent[];
}

/** Heading depths that own a foldable section. `h1` is the document's title
 * rather than one of its sections, so it never folds — a document whose only
 * heading is its title has nothing to fold, which is the intended reading. */
type SectionDepth = 2 | 3 | 4 | 5 | 6;

/** Synthetic node `foldMarkdownSections` inserts into the tree: a heading plus
 * everything under it, so the renderer has a single element to hide when the
 * section is collapsed. Namespaced `type` for the same reason
 * `MarkdownDetails` is — it can never collide with a future mdast node. */
export interface MarkdownSection {
  type: "ccmsgSection";
  depth: SectionDepth;
  /** Position among sibling sections, dot-joined with the ancestors' ("2",
   * "2.1", "2.1.3"). Structural rather than derived from the heading text, so
   * two sections with the same title still fold independently, and stable for
   * as long as the source is — which is exactly how long the open/closed state
   * keyed on it lives (a new source builds a new store). */
  key: string;
  heading: Heading;
  children: RootContent[];
}

// The two synthetic nodes join mdast's own content maps (mdast's documented
// extension point), so a tree that holds them is still an mdast tree: a
// `<details>` fold sits wherever block content does, a section only at the
// top level of the document.
declare module "mdast" {
  interface BlockContentMap {
    ccmsgDetails: MarkdownDetails;
  }
  interface RootContentMap {
    ccmsgDetails: MarkdownDetails;
    ccmsgSection: MarkdownSection;
  }
}

/** What a blockquote, a list item and a `<details>` fold hold. */
type FlowContent = BlockContent | DefinitionContent;

type AnyNode = RootContent;

/** The child nodes of `node`, or undefined for a leaf. */
function childrenOf(node: AnyNode): AnyNode[] | undefined {
  return "children" in node ? node.children : undefined;
}

/** `h<depth>` for a heading's depth (mdast's depth is 1-6). */
const HEADING_TAGS = {
  1: "h1",
  2: "h2",
  3: "h3",
  4: "h4",
  5: "h5",
  6: "h6",
} as const satisfies Record<Heading["depth"], string>;

export interface MarkdownHeading {
  depth: Heading["depth"];
  id: string;
  number: string;
  text: string;
}

/** An empty anchor an author writes to give a place in the document a name
 * of its own choosing (`<a id="v1.2"></a>`, `<a name="q1"></a>`): the one
 * piece of raw HTML this renderer takes for what it means rather than showing
 * as the text it is. Matched by shape, never parsed as HTML: exactly an `a`
 * with one `id` or `name` attribute in double or single quotes and nothing
 * between the tags, so nothing an author writes can become markup beyond a
 * named, empty element. */
const DOCUMENT_ANCHOR_RE = /<a\s+(?:id|name)=(?:"([^"<>\s]+)"|'([^'<>\s]+)')\s*>\s*<\/a>/g;

/** `text` as its runs of plain text and the document anchors between them,
 * in order. Text without an anchor is one run. */
export function splitDocumentAnchors(
  text: string,
): ({ kind: "text"; text: string } | { kind: "anchor"; id: string })[] {
  const parts: ({ kind: "text"; text: string } | { kind: "anchor"; id: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(DOCUMENT_ANCHOR_RE)) {
    const id = match[1] ?? match[2];
    if (id === undefined) continue;
    if (match.index > last) parts.push({ kind: "text", text: text.slice(last, match.index) });
    parts.push({ kind: "anchor", id });
    last = match.index + match[0].length;
  }
  if (last < text.length || parts.length === 0)
    parts.push({ kind: "text", text: text.slice(last) });
  return parts;
}

/** `text` without its document anchors: what a heading reads as in the
 * outline. */
function withoutDocumentAnchors(text: string): string {
  return splitDocumentAnchors(text)
    .map((part) => (part.kind === "text" ? part.text : ""))
    .join("");
}

function headingPlainText(node: PhrasingContent): string {
  switch (node.type) {
    case "text":
      return withoutDocumentAnchors(node.value);
    case "inlineCode":
    case "html":
      return node.value;
    case "image":
      return node.alt ?? "";
    case "break":
      return " ";
    default: {
      return "children" in node ? node.children.map(headingPlainText).join("") : "";
    }
  }
}

/** Extract the numbered document outline used by both heading anchors and the
 * file preview's TOC. The counter transition mirrors app.css exactly: entering
 * depth N increments that level and resets every deeper level. */
export function extractMarkdownHeadings(root: Root): MarkdownHeading[] {
  let counters = [0, 0, 0, 0, 0, 0];
  const headings: MarkdownHeading[] = [];

  function visit(nodes: AnyNode[] | undefined): void {
    if (!nodes) return;
    for (const node of nodes) {
      if (node.type === "heading") {
        const heading = node;
        const level = heading.depth - 1;
        counters = counters.map((count, i) => (i < level ? count : i === level ? count + 1 : 0));
        const number = counters.slice(0, heading.depth).join(".");
        headings.push({
          depth: heading.depth,
          id: `md-section-${number.replaceAll(".", "-")}`,
          number,
          text:
            heading.children.map(headingPlainText).join("").replace(/\s+/g, " ").trim() ||
            "（無題）",
        });
        continue;
      }
      visit(childrenOf(node));
    }
  }

  visit(root.children);
  return headings;
}

/** Checked state of every GFM task item in the tree, in the order the render
 * walk visits them (= the order that assigns ordinals). Paired with
 * `scanTaskStates` by `taskStatesAlign` to decide whether ordinals are a
 * trustworthy coordinate for writing back to the source. */
export function extractTaskStates(root: Root): boolean[] {
  const states: boolean[] = [];
  function visit(nodes: AnyNode[] | undefined): void {
    if (!nodes) return;
    for (const node of nodes) {
      if (node.type === "listItem" && typeof node.checked === "boolean") {
        states.push(node.checked);
      }
      visit(childrenOf(node));
    }
  }
  visit(root.children);
  return states;
}

/** In-view search context threaded through the mdast walk (DR-0022 §3: TL
 * highlighting must reach into markdown-rendered assistant text, not just
 * plain segments) — `undefined` (the common case, no active search) skips
 * every extra allocation below and reproduces the pre-DR-0022 output
 * byte-for-byte. Only `text` nodes consult it; `code`/`inlineCode` are
 * deliberately left out of scope (they render through CodeBlock's own Shiki
 * pipeline, which would need the same "bypass tokens while searching"
 * treatment FileViewer.tsx applies to its own Shiki spans — a follow-up, not
 * this pass). */
interface MarkdownSearchCtx {
  words: readonly SearchWord[];
  /** Called when any highlighted span in this markdown tree is clicked —
   * the caller (components/timeline/segments.tsx) already knows which "unit" (segment) this
   * whole render belongs to, so a single no-arg callback per MarkdownView
   * instance is enough (DR-0022 §2.2: click only updates the index, all
   * hits within one unit resolve to that unit's position). */
  onMatchClick: () => void;
}

interface MarkdownRenderCtx {
  search?: MarkdownSearchCtx;
  headings?: readonly MarkdownHeading[];
  headingIndex: number;
  /** Per-token linker that renders inline code as a
   * FileViewer link when the sender's session has a real file matching that
   * token (daemon-confirmed via fs_stat_batch, cached by
   * filepath-existence-cache). `undefined` = plain rendering. */
  filePathLinker?: FilePathLinker;
  /** Resolver for markdown links whose target is a
   * filesystem path (`[x](fixtures/a.json)`, `[x](/docs/spec.md)`). When
   * absent, such links render as inert text — never as an `<a href>` to the
   * webui origin, which is the dead end this whole path exists to prevent. */
  pathLinker?: MarkdownPathLinker;
  /** Interactive GFM task lists. When set, every task item renders as a real
   * `<input type="checkbox">` whose click reports the item's document-order
   * ordinal back to the caller, which owns the file write. Absent (every
   * viewer that isn't showing a writable file) the items render exactly as
   * they always have. */
  taskList?: MarkdownTaskListCtx;
  /** Running count of task items visited so far — the ordinal assigned to the
   * next one. Mutated during the walk, mirroring `headingIndex`. */
  taskIndex: number;
  /** `owner/name` of the repository the text belongs to, when
   * known. Set = `#NNN` runs in plain text become links to that repo's
   * issues; absent = they render as the text they always were. */
  issueRepo?: string;
  /** True while rendering the label of an `<a>` (a `link` node, or a bold run
   * the file linker turned into one). `#NNN` and prose paths inside it keep
   * their plain text — an `<a>` inside an `<a>` is invalid HTML, and the
   * author's own link target wins over a derived one. Mutated during the
   * walk, mirroring `headingIndex`. */
  inLink: boolean;
  /** The other names this webui is opened at (ping's `webui_urls`, DR-0043
   * §7): an absolute link naming one opens here under the current origin
   * (`rewriteAliasHref`). Absent until the daemon has answered. */
  webuiUrls?: readonly string[];
  /** Take the document's own anchors (`<a id="…"></a>`) as named places: an
   * empty element carrying the id, where the tag was written. Only where one
   * document is on the page (the file preview): rendered into every bubble of
   * a Timeline, the same id could land in the page twice. Off, the tag stays
   * the text it is. */
  documentAnchors: boolean;
  /** TeX の数式を描く部品 (DR-0010 §14) と、この文書の式番号の数え。無い時
   * (部品を渡さない呼び手) は数式を描かず、TeX の文字のまま出す。 */
  math?: { engine: MathEngine; counter: EquationCounter };
  /** Each block carries its lines in the source (`data-md-line` /
   * `data-md-end-line`): a choice in the file preview is told by the block
   * it is in (DR-0062 P26). Off, the DOM is as it was. */
  sourceLines: boolean;
}

/** A failed write, reported against the item it happened to.
 *
 * `seq` increments on every fresh occurrence, including a repeat failure of an
 * item that is already showing this same message. It is the element key of the
 * rendered message, so a repeat remounts it and its one-shot flash animation
 * plays again — otherwise a second click on an already-errored item would
 * change nothing on screen and read as "the click did nothing". */
export interface MarkdownTaskError {
  message: string;
  seq: number;
}

/** Wiring for interactive task lists (see `MarkdownRenderCtx.taskList`). */
export interface MarkdownTaskListCtx {
  /** Invoked with the clicked item's document-order ordinal, the state it was
   * displaying, and the state the click asks for. The caller applies the
   * click to the rendered source immediately and writes behind it, so the
   * checkboxes stay live rather than disabling during a write. */
  onToggle: (ordinal: number, from: boolean, to: boolean) => void;
  /** Failures to show *at* the items they belong to, keyed by the ordinal the
   * item occupies now. A write that fails only becomes visible when the user
   * is looking at the checkbox that just sprang back, and that checkbox is
   * wherever the user last clicked — not the top of a document they have
   * scrolled away from. Several items can fail independently (writes are
   * queued, each resolved against its own fresh read), so this is a map rather
   * than one message. */
  errors?: ReadonlyMap<number, MarkdownTaskError>;
  /** Dismiss the message on one item. Absent = no dismiss affordance. */
  onDismissError?: (ordinal: number) => void;
}

/** The open/closed state of one document's sections. `null` (the default) is
 * how every caller that did not ask for folding gets the flat rendering it
 * always had — the shell then draws nothing but its children. */
const MarkdownSectionFoldContext = createContext<FoldOpenStore | null>(null);

/** One section's frame: the caret, the heading, and the collapsible body
 * behind the guide line.
 *
 * The heading and the body arrive **already rendered**. The mdast walk assigns
 * heading anchors by a counter it mutates as it goes (`ctx.headingIndex`), so
 * it has to stay one synchronous document-order pass; deferring any part of it
 * into a component that re-renders on its own (which is exactly what a fold
 * toggle does) would renumber anchors on every click. This component therefore
 * owns only the state, never the walk.
 *
 * A press anywhere on the heading's row turns the section as the caret does.
 * The caret stays the control a keyboard and a screen reader reach (a button
 * with `aria-expanded`); the heading keeps its heading role, with no button
 * around its text, because its text can hold links, and a link inside a button
 * is neither valid nor pressable on its own.
 *
 * A closed body stays mounted and is hidden in CSS rather than unmounted. Two
 * things depend on it being in the DOM: the preview's in-view search walks the
 * rendered text, and an anchor jump into a collapsed section has to find its
 * target element before anything can open the sections around it. */
function MarkdownSectionShell({
  sectionKey,
  depth,
  heading,
  body,
}: {
  sectionKey: string;
  /** The heading's level. Carried into the class name because the numbering
   * counters have to be reset per level from the section element (app.css:
   * a heading's own `counter-reset` no longer reaches the headings below it
   * once they sit in a sibling subtree rather than after it). */
  depth: SectionDepth;
  heading: VNode | string;
  body: (VNode | string)[];
}) {
  const store = useContext(MarkdownSectionFoldContext);
  const [, bump] = useState(0);
  useEffect(() => store?.subscribe(sectionKey, () => bump((n) => n + 1)), [store, sectionKey]);
  const open = store ? store.isOpen(sectionKey, true) : true;
  const toggle = () => store?.set(sectionKey, !open);

  return (
    <section
      class={`md-sec md-sec-d${depth}${open ? "" : " md-sec-closed"}`}
      data-md-section={sectionKey}
      data-open={open ? "true" : "false"}
    >
      <div
        class="md-sec-head"
        onClick={(event) => {
          // What has a press of its own keeps it: the caret (which has just
          // turned the section), a link, a button (an inline code's copy). A
          // click that ends a drag choosing the heading's text is the choice,
          // not a press.
          if (clickKind(event) === "area") toggle();
        }}
      >
        <span class="md-sec-caret-wrap">
          <button
            type="button"
            class="md-sec-caret"
            aria-expanded={open}
            aria-label={open ? "セクションを閉じる" : "セクションを開く"}
            title={open ? "セクションを閉じる" : "セクションを開く"}
            onClick={toggle}
          />
        </span>
        {heading}
      </div>
      <div class="md-sec-body">
        {/* Mirrors the Timeline's fold guide (`.tl-fold-guide`): the line down
         * the left of an expanded section is also the control that closes it,
         * so a reader who has scrolled past the heading does not have to
         * scroll back up to the caret. */}
        <button
          type="button"
          class="md-sec-guide"
          aria-label="セクションを閉じる"
          title="セクションを閉じる"
          onClick={() => store?.set(sectionKey, false)}
        />
        <div class="md-sec-content">{body}</div>
      </div>
    </section>
  );
}

/** Open every section between the document root and `id`, then bring it into
 * view. Called for outline links: the target may be inside sections that are
 * collapsed, and scrolling to a hidden element does nothing.
 *
 * Ancestors are read off the DOM rather than the tree because the anchor id is
 * all the caller has — the outline entry knows the heading it points at, not
 * which sections enclose it. The bodies are already mounted (see
 * `MarkdownSectionShell`), so the element is findable even while hidden; only
 * the scroll waits for the frame that reveals it. Following an outline link is
 * the reader's own move, so it is a short smooth one (DR-0056). */
function revealMarkdownAnchor(id: string, store: FoldOpenStore | null): void {
  const target = document.getElementById(id);
  if (!target) return;
  if (!store) {
    target.scrollIntoView({ behavior: scrollBehaviorFor("user"), block: "start" });
    return;
  }
  for (
    let el: Element | null = target.closest("[data-md-section]");
    el;
    el = el.parentElement?.closest("[data-md-section]") ?? null
  ) {
    const key = el.getAttribute("data-md-section");
    if (key) store.set(key, true);
  }
  requestAnimationFrame(() => {
    document
      .getElementById(id)
      ?.scrollIntoView({ behavior: scrollBehaviorFor("user"), block: "start" });
  });
}

/** One plain text run, with in-view search highlighting applied when a search
 * is active. Returns the bare string on the common no-search path (what Preact
 * expects for a text child); the <span> wrapper exists only so the <mark>
 * spans have a parent. */
function renderTextRun(
  value: string,
  key: string,
  search: MarkdownSearchCtx | undefined,
): VNode | string {
  if (!search || search.words.length === 0) return value;
  const pieces = splitTextForHighlight(value, search.words);
  if (pieces.length === 1 && pieces[0]?.colorIndex === null) return value;
  return (
    <span key={key}>
      {pieces.map((p, i) =>
        p.colorIndex !== null ? (
          <mark
            key={`${key}.${i}`}
            class="search-hl"
            style={{ "--hl-color": `var(--search-color-${p.colorIndex + 1})` }}
            onClick={search.onMatchClick}
          >
            {p.text}
          </mark>
        ) : (
          p.text
        ),
      )}
    </span>
  );
}

/** An inline code span, linked when it holds a URL (`codeSpanLinkTarget`).
 * The `<code>` sits inside the `<a>`, so the span keeps its code look; where
 * it opens follows a markdown link to the same URL: off-app in a new tab, this
 * webui's own origin in place. */
function renderCodeSpan(
  value: string,
  key: string,
  inLink: boolean,
  webuiUrls: readonly string[] | undefined,
): VNode {
  const target = codeSpanLinkTarget(value, currentOrigin(), webuiUrls);
  const code = <code class="md-inline-code">{value}</code>;
  if (!target) {
    return withInlineCopy(
      <code class="md-inline-code" key={key}>
        {value}
      </code>,
      value,
      key,
      inLink,
    );
  }
  if (target.kind === "internal") {
    return withInlineCopy(
      <a key={key} class="md-inline-code-url-link" href={target.url}>
        {code}
      </a>,
      value,
      key,
      inLink,
    );
  }
  return withInlineCopy(
    <a
      key={key}
      class="md-inline-code-url-link"
      href={target.url}
      target="_blank"
      rel="noopener noreferrer"
    >
      {code}
    </a>,
    value,
    key,
    inLink,
  );
}

/** Puts the copy button (`CodeCopyFrame`) beside an inline code span — or the
 * link wrapping it, so the button stays outside the `<a>`. Inside the label of
 * an `<a>` the span goes bare: a button inside a link is invalid HTML and its
 * press would also be the link's. `span` carries `key` itself for that bare
 * case. */
function withInlineCopy(span: VNode, value: string, key: string, inLink: boolean): VNode {
  if (inLink) return span;
  return (
    <CodeCopyFrame key={key} text={value} inline>
      {span}
    </CodeCopyFrame>
  );
}

/** A run of prose holding no file link: plain text, with `#NNN` issue links
 * when the repo is known and we are not already inside an `<a>`. */
function renderProseRun(value: string, key: string, ctx: MarkdownRenderCtx): VNode | string {
  const search = ctx.search;
  const issuePieces = ctx.inLink ? null : splitTextForIssueRefs(value, ctx.issueRepo);
  if (!issuePieces || !issuePieces.some((p) => p.href)) {
    return renderTextRun(value, key, search);
  }
  return (
    <span key={key}>
      {issuePieces.map((p, i) => {
        const pieceKey = `${key}.i${i}`;
        const body = renderTextRun(p.text, pieceKey, search);
        return p.href ? (
          <a
            key={pieceKey}
            class="md-issue-link"
            href={p.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {body}
          </a>
        ) : (
          body
        );
      })}
    </span>
  );
}

/** The prose paths in `value` the linker turns into a FileViewer href. */
function linkedProsePaths(
  value: string,
  linker: FilePathLinker,
): { start: number; end: number; token: string; href: string }[] {
  return findProsePaths(value).flatMap((path) => {
    const href = linker(path.token);
    return href ? [{ ...path, href }] : [];
  });
}

/** `renderChildren` for the children of a `link` node — see `ctx.inLink`. */
function renderLinkLabel(
  nodes: AnyNode[] | undefined,
  keyPrefix: string,
  ctx: MarkdownRenderCtx,
): (VNode | string)[] {
  const outer = ctx.inLink;
  ctx.inLink = true;
  try {
    return renderChildren(nodes, keyPrefix, ctx);
  } finally {
    ctx.inLink = outer;
  }
}

function renderChildren(
  nodes: AnyNode[] | undefined,
  keyPrefix: string,
  ctx: MarkdownRenderCtx,
): (VNode | string)[] {
  if (!nodes) return [];
  return nodes.map((n, i) => renderNode(n, `${keyPrefix}.${i}`, ctx));
}

/**
 * A newline text node at the end of a block's own text (a paragraph, a
 * heading). Text nodes of neighbouring blocks otherwise sit next to each other
 * with nothing between them, so the Timeline's search, which reads the
 * rendered text nodes joined as they are, finds a word running from one line
 * on screen into the next (`👺XXXX` + `Q1` of a nested item, one paragraph's
 * last word + the next one's first). It goes inside the block, after its
 * inline content, because there it is not drawn: the Timeline's bubbles are
 * `white-space: pre-wrap`, where a line feed at the end of a block adds no
 * line, whereas one placed between blocks (after the `<p>`, or as the `<li>`'s
 * last child behind a nested list) is drawn as an empty line. Copying a
 * selection gives the same text as without it. A list item's text is a
 * paragraph (the parser gives a tight item one too), so it ends here as well.
 */
const LINE_END = "\n";

/** TeX の数式 1 つ (DR-0010 §14)。文中の `$…$` は文の中に、`$$…$$` は文の
 * 間の別の行に、段落全体の `$$…$$` (`block`) は段落の代わりのブロックに描く。
 * 描けない数式は TeX をコードの見た目で出し、理由を添える。部品を読み込む
 * 間は TeX をそのまま出す。 */
function renderMathNode(
  value: string,
  display: boolean,
  block: boolean,
  key: string,
  ctx: MarkdownRenderCtx,
): VNode {
  const tex = trimTex(value);
  const Tag = block ? "div" : "span";
  const cls = display ? "md-math md-math-display" : "md-math";
  const outcome = ctx.math ? renderMath(tex, display, ctx.math.engine, ctx.math.counter) : null;
  if (outcome?.kind === "math") {
    return (
      <Tag key={key} class={cls}>
        {outcome.node}
        {block ? LINE_END : null}
      </Tag>
    );
  }
  if (outcome?.kind === "error") {
    return (
      <Tag key={key} class={display ? "md-math-error md-math-display" : "md-math-error"}>
        <code>{tex}</code>
        <span class="md-math-error-msg">数式を描画できない: {outcome.message}</span>
        {block ? LINE_END : null}
      </Tag>
    );
  }
  return (
    <Tag key={key} class={`${cls} md-math-pending`}>
      <code>{tex}</code>
      {block ? LINE_END : null}
    </Tag>
  );
}

/** ```math のコードブロックの図の箱に入れるもの (DR-0010 §14)。 */
function mathFigureOf(value: string, ctx: MarkdownRenderCtx): FenceMath {
  const tex = trimTex(value);
  const outcome = ctx.math ? renderMath(tex, true, ctx.math.engine, ctx.math.counter) : null;
  if (outcome?.kind === "math") {
    return { view: <div class="md-math md-math-display">{outcome.node}</div>, note: null };
  }
  if (outcome?.kind === "error") {
    return { view: null, note: { tone: "error", text: `数式を描画できない: ${outcome.message}` } };
  }
  return { view: null, note: { tone: "info", text: "数式を描画中…" } };
}

// Every mdast node type this renderer has an opinion on is listed in
// DR-0010's required-coverage set (heading/paragraph/list/listItem/code/
// inlineCode/blockquote/table family/link/image/strong/emphasis/del/break/
// thematicBreak/html/text). Anything else — a future CommonMark/GFM addition,
// or an mdast extension this app never opted into (e.g. wikiLink, which needs
// its own micromark/mdast extension pair this app never registers) — falls
// through to the `default` case below,
// which recurses into `children` if present so text content isn't silently
// dropped, or renders nothing if the node has none.
/** The blocks whose lines in the source a choice in the file preview is told
 * by (DR-0062 P26): the smallest that hold text. A table's rows carry their
 * own (the table case), and a code block's lines are told by its first line
 * of code (md-source-lines.ts). */
const SOURCE_LINE_NODES: ReadonlySet<string> = new Set([
  "paragraph",
  "heading",
  "listItem",
  "code",
  "math",
  "blockquote",
  "table",
  "html",
  "thematicBreak",
]);

/** The attributes that tell a block's lines in the source (DR-0062 P26). */
function sourceLinesOf(position: NonNullable<Paragraph["position"]>): {
  "data-md-line": number;
  "data-md-end-line": number;
} {
  return { "data-md-line": position.start.line, "data-md-end-line": position.end.line };
}

function renderNode(node: AnyNode, key: string, ctx: MarkdownRenderCtx): VNode | string {
  const drawn = renderNodeOf(node, key, ctx);
  const position = "position" in node ? node.position : undefined;
  if (
    !ctx.sourceLines ||
    typeof drawn === "string" ||
    position === undefined ||
    !SOURCE_LINE_NODES.has(node.type)
  ) {
    return drawn;
  }
  const lines = {
    ...sourceLinesOf(position),
    // A fenced block's first line is its fence; an indented one's is code.
    ...(node.type === "code"
      ? {
          "data-md-code-line":
            position.start.line +
            (position.end.line - position.start.line + 1 > node.value.split("\n").length ? 1 : 0),
        }
      : {}),
  };
  // A component (a fenced block's figure) takes no DOM attribute of its own:
  // a box that draws nothing of its own carries them.
  return typeof drawn.type === "string" ? (
    cloneElement(drawn, lines)
  ) : (
    <div key={key} class="md-source-lines" {...lines}>
      {drawn}
    </div>
  );
}

function renderNodeOf(node: AnyNode, key: string, ctx: MarkdownRenderCtx): VNode | string {
  const search = ctx.search;
  switch (node.type) {
    case "text": {
      if (ctx.documentAnchors) {
        const parts = splitDocumentAnchors(node.value);
        if (parts.some((part) => part.kind === "anchor")) {
          return (
            <span key={key}>
              {parts.map((part, i) =>
                part.kind === "anchor" ? (
                  <span key={`${key}.a${i}`} id={part.id} class="md-anchor" />
                ) : (
                  renderNode({ type: "text", value: part.text }, `${key}.p${i}`, ctx)
                ),
              )}
            </span>
          );
        }
      }
      const value = node.value;
      // An absolute / `~/` path written in prose links to the file when the
      // daemon confirmed it — the same linker inline code and bold go
      // through, so a path that names nothing (or is still being asked about)
      // stays the text it was. Code spans and fenced blocks never reach here
      // (separate node types), so they are left to their own cases.
      const linker = ctx.inLink ? undefined : ctx.filePathLinker;
      const paths = linker ? linkedProsePaths(value, linker) : [];
      if (paths.length === 0) return renderProseRun(value, key, ctx);
      const pieces: (VNode | string)[] = [];
      let last = 0;
      paths.forEach((path, i) => {
        if (path.start > last) {
          pieces.push(renderProseRun(value.slice(last, path.start), `${key}.t${i}`, ctx));
        }
        // Prose stays prose: no code chip, only the underline that says it
        // opens (app.css `.md-prose-file-link`).
        pieces.push(
          <a key={`${key}.f${i}`} class="md-prose-file-link" href={path.href}>
            {renderTextRun(path.token, `${key}.f${i}`, search)}
          </a>,
        );
        last = path.end;
      });
      if (last < value.length) {
        pieces.push(renderProseRun(value.slice(last), `${key}.t${paths.length}`, ctx));
      }
      return <span key={key}>{pieces}</span>;
    }

    case "paragraph":
      return (
        <p key={key}>
          {renderChildren(node.children, key, ctx)}
          {LINE_END}
        </p>
      );

    case "heading": {
      const heading = node;
      const Tag = HEADING_TAGS[heading.depth];
      const outlineHeading = ctx.headings?.[ctx.headingIndex];
      ctx.headingIndex += 1;
      return (
        <Tag key={key} id={outlineHeading?.id}>
          {renderChildren(heading.children, key, ctx)}
          {LINE_END}
        </Tag>
      );
    }

    case "strong": {
      const strong = node;
      // A bold path gets the same FileViewer link an inline-code path gets —
      // agents write `**docs/x.md**` and `` `docs/x.md` `` interchangeably.
      // Same linker, so the same guards apply: path shape + a daemon-confirmed
      // file, which keeps ordinary emphasis (`**重要**`, `**Note**`) from
      // turning into links. The extra condition here is structural — exactly
      // one `text` child — so a bold span carrying further inline markup keeps
      // its existing rendering (any inline code inside still linkifies through
      // its own case).
      const only = strong.children.length === 1 ? strong.children[0] : undefined;
      const href =
        only?.type === "text" && ctx.filePathLinker ? ctx.filePathLinker(only.value) : null;
      if (!href) return <strong key={key}>{renderChildren(strong.children, key, ctx)}</strong>;
      return (
        <a key={key} class="md-strong-file-link" href={href}>
          <strong>{renderLinkLabel(strong.children, key, ctx)}</strong>
        </a>
      );
    }

    case "emphasis":
      return <em key={key}>{renderChildren(node.children, key, ctx)}</em>;

    case "delete":
      return <del key={key}>{renderChildren(node.children, key, ctx)}</del>;

    case "inlineCode": {
      const value = node.value;
      // Linkify inline-code tokens shaped like `packages/foo.ts:L10-12` /
      // `foo.ts:42` when the sender's session has a real file matching that
      // token. The link's *text* keeps the exact inline `<code>` rendering so
      // a false-positive (or a click-averse reader) still sees the original
      // token visually. Any token the linker declines — non-path shape, unknown
      // to the daemon, still pending its batch answer — falls through to plain
      // `<code>`.
      const href = ctx.filePathLinker ? ctx.filePathLinker(value) : null;
      if (!href) return renderCodeSpan(value, key, ctx.inLink, ctx.webuiUrls);
      return withInlineCopy(
        <a key={key} class="md-inline-code-file-link" href={href}>
          <code class="md-inline-code">{value}</code>
        </a>,
        value,
        key,
        ctx.inLink,
      );
    }

    case "inlineMath":
      return renderMathNode(node.value, node.form === "display", false, key, ctx);

    case "math":
      return renderMathNode(node.value, true, true, key, ctx);

    case "code": {
      const code = node;
      return renderCodeFence(code.value, code.lang ?? null, key, {
        mathFigure: (tex) => mathFigureOf(tex, ctx),
      });
    }

    case "link": {
      const link = node;
      // DR-0015 §2.6: attachment paths (`.../claude-ccmsg-<uid>/attachment/…`)
      // are rewritten to the daemon's HTTP endpoint (`/attachment/<basename>`)
      // and image mimes are rendered inline as <img>. Same-origin (the webui
      // backend), so the auto-fetch privacy concern in the `image` case
      // below does not apply — the target is this daemon's own file, served
      // by this same origin.
      const attachment = attachmentUrlFromPath(link.url);
      if (attachment) {
        const label = renderLinkLabel(link.children, key, ctx);
        // Extract text-only alt for the <img>; falls back to link text as-is
        // when children include non-text (rare for `[FILE1:name](path)` shape
        // which is a single text run, but be defensive).
        const alt = link.children.map((c) => (c.type === "text" ? c.value : "")).join("");
        if (attachment.isImage) {
          // target="_blank" は standalone PWA で戻る UI が無く脱出不能になるため、
          // アプリ内 lightbox で開く。
          return (
            <a
              key={key}
              class="md-attachment-image-link"
              href={attachment.url}
              onClick={(e) => {
                e.preventDefault();
                openImageLightbox(attachment.url, alt || attachment.url);
              }}
            >
              <img class="md-attachment-image" src={attachment.url} alt={alt || attachment.url} />
            </a>
          );
        }
        return (
          <a
            key={key}
            class="md-attachment-link"
            href={attachment.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {label}
          </a>
        );
      }
      // Four outcomes; see `classifyMarkdownLinkUrl`.
      const target = classifyMarkdownLinkUrl(link.url, currentOrigin(), ctx.webuiUrls);
      const label = renderLinkLabel(link.children, key, ctx);
      if (target.kind === "disarm") {
        // Render the link's own text with no <a>/href at all, so neither a
        // hostile URL scheme nor an unopenable path target can reach the DOM,
        // while the human-visible content is still shown rather than dropped.
        return <span key={key}>{label}</span>;
      }
      if (target.kind === "path") {
        // A repo-relative / absolute path the author meant as a file. The
        // resolver does not check that the file exists — a target that names nothing opens the viewer's not-found view, which
        // is recoverable and legible, whereas gating on a probe left every
        // link inert until it answered. `null` here means no absolute path
        // could be formed at all, so there is nothing to link to.
        const href = ctx.pathLinker ? ctx.pathLinker(target.ref) : null;
        if (!href) {
          return (
            <span key={key} title={link.url}>
              {label}
            </span>
          );
        }
        // No `target="_blank"`: FileViewer is a view of *this* app, and in a
        // standalone PWA `_blank` is not a new tab anyway — it replaces the
        // current view with no way back.
        return (
          <a key={key} class="md-path-link" href={href} title={link.url}>
            {label}
          </a>
        );
      }
      if (target.kind === "anchor" || target.kind === "internal") {
        // `internal`: an absolute URL that resolves back to this webui's own
        // origin — e.g. a session link pasted from the address bar. No
        // `target="_blank"`, same reasoning as the `path` case above: it
        // names a place inside this same app, not an off-app destination.
        return (
          <a key={key} href={target.url} title={link.title ?? undefined}>
            {label}
          </a>
        );
      }
      return (
        <a
          key={key}
          href={target.url}
          title={link.title ?? undefined}
          target="_blank"
          rel="noopener noreferrer"
        >
          {label}
        </a>
      );
    }

    case "image": {
      // Design rationale: never auto-fetch the image URL (no <img src=...>).
      // A remote image load is an information-leak vector outside this app's
      // CSP-controlled surface (viewer IP/UA reaches an arbitrary third
      // party the moment the markdown renders, no click required) — shown
      // instead as alt text plus a clickable link the user opts into.
      const image = node;
      const label = image.alt || image.url;
      const target = classifyMarkdownLinkUrl(image.url, currentOrigin(), ctx.webuiUrls);
      if (target.kind === "disarm") {
        return <span key={key}>🖼 {label}</span>;
      }
      if (target.kind === "path") {
        // `![alt](docs/diagram.png)` names a file in the tree. Same rule as
        // the link case — open it in FileViewer (which renders images) rather
        // than as an origin-relative <a> that leads nowhere.
        const href = ctx.pathLinker ? ctx.pathLinker(target.ref) : null;
        if (!href) {
          return (
            <span key={key} title={image.url}>
              🖼 {label}
            </span>
          );
        }
        return (
          <a key={key} class="md-image-link md-path-link" href={href} title={image.url}>
            🖼 {label}
          </a>
        );
      }
      if (target.kind === "anchor" || target.kind === "internal") {
        return (
          <a key={key} class="md-image-link" href={target.url}>
            🖼 {label}
          </a>
        );
      }
      return (
        <a
          key={key}
          class="md-image-link"
          href={target.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          🖼 {label}
        </a>
      );
    }

    case "list": {
      const list = node;
      const Tag = list.ordered ? "ol" : "ul";
      return (
        <Tag key={key} start={list.start ?? undefined}>
          {renderChildren(list.children, key, ctx)}
        </Tag>
      );
    }

    case "listItem": {
      const item = node;
      // `checked` is non-null exactly for GFM task items (confirmed against
      // the real parser). Every task item consumes an ordinal whether or not
      // interaction is enabled, so the numbering the click reports is the
      // same numbering `findTaskLines` reconstructs from the source. The
      // ordinal is taken *before* recursing so a parent item numbers ahead of
      // the nested items inside it, matching document order.
      if (typeof item.checked !== "boolean") {
        return <li key={key}>{renderChildren(item.children, key, ctx)}</li>;
      }
      const checked = item.checked;
      const ordinal = ctx.taskIndex;
      ctx.taskIndex += 1;
      const children = renderChildren(item.children, key, ctx);
      const taskList = ctx.taskList;
      const error = taskList?.errors?.get(ordinal);
      const onDismissError = taskList?.onDismissError;
      return (
        <li
          // `seq` is part of the key so a *repeat* failure remounts the row and
          // replays its one-shot flash. Without it the class is already set,
          // the animation never restarts, and a second failing click looks
          // like nothing happened.
          key={error ? `${key}!${error.seq}` : key}
          class={
            "md-task-item" +
            (checked ? " md-task-checked" : "") +
            (error ? " md-task-item-error" : "")
          }
        >
          <input
            type="checkbox"
            class="md-task-checkbox"
            checked={checked}
            // Read-only contexts (message bodies, and any preview whose
            // source can't be written back) keep the checkbox as a visual
            // marker only — the parser eats the `[ ]` characters, so
            // rendering nothing would silently drop them from the display.
            disabled={!taskList}
            onClick={taskList ? () => taskList.onToggle(ordinal, checked, !checked) : undefined}
          />
          <span class="md-task-body">
            {children}
            {error ? (
              <span class="md-task-error" role="alert">
                <span class="md-task-error-text">{error.message}</span>
                {onDismissError ? (
                  <button
                    type="button"
                    class="md-task-error-dismiss"
                    aria-label="このエラーを閉じる"
                    onClick={() => onDismissError(ordinal)}
                  >
                    {"×"}
                  </button>
                ) : null}
              </span>
            ) : null}
          </span>
        </li>
      );
    }

    case "blockquote":
      return <blockquote key={key}>{renderChildren(node.children, key, ctx)}</blockquote>;

    case "thematicBreak":
      return <hr key={key} />;

    case "break":
      return <br key={key} />;

    case "ccmsgDetails": {
      // The sole structural HTML mapping (see `foldDetailsBlocks`).
      // Only `open` crosses from source into the DOM, and only as a boolean —
      // the tag's own text never becomes markup, so this stays inside the
      // "no raw HTML" guarantee the module doc comment describes.
      const details = node;
      return (
        <details key={key} class="md-details" open={details.open}>
          {details.summary && details.summary.length > 0 ? (
            <summary>{renderChildren(details.summary, `${key}.s`, ctx)}</summary>
          ) : (
            <summary>Details</summary>
          )}
          {renderChildren(details.children, key, ctx)}
        </details>
      );
    }

    case "ccmsgSection": {
      const section = node;
      // Heading first, then body: `renderNode` is a single document-order
      // pass and `ctx.headingIndex` counts on it staying that way.
      const heading = renderNode(section.heading, `${key}.h`, ctx);
      const body = renderChildren(section.children, key, ctx);
      return (
        <MarkdownSectionShell
          key={key}
          sectionKey={section.key}
          depth={section.depth}
          heading={heading}
          body={body}
        />
      );
    }

    case "html":
      // Never executed: the raw source text of an HTML block/inline node is
      // shown as a plain JSX text child (Preact-escaped), not parsed or
      // injected via innerHTML — see module doc comment.
      return (
        <span class="md-raw-html" key={key}>
          {node.value}
        </span>
      );

    case "table": {
      const table = node;
      const align = table.align ?? [];
      return (
        // Wrapper scrolls horizontally so a wide table (many columns) doesn't
        // get squeezed into the container's width and wrap every cell onto
        // several lines — the table itself keeps its natural (unwrapped)
        // width via `.md table { width: max-content }` in app.css, and this
        // div is what actually clips/scrolls. See app.css's `.md-table-scroll`
        // doc comment for why the scroll container has to be a separate
        // element rather than `overflow-x` on the table itself.
        <div class="md-table-scroll" key={key}>
          <table>
            <tbody>
              {table.children.map((row, ri) => (
                <tr
                  key={`${key}.${ri}`}
                  {...(ctx.sourceLines && row.position !== undefined
                    ? sourceLinesOf(row.position)
                    : {})}
                >
                  {row.children.map((cell, ci) => {
                    const CellTag = ri === 0 ? "th" : "td";
                    const cellAlign = align[ci];
                    return (
                      <CellTag
                        key={`${key}.${ri}.${ci}`}
                        style={cellAlign ? { textAlign: cellAlign } : undefined}
                      >
                        {renderChildren(cell.children, `${key}.${ri}.${ci}`, ctx)}
                      </CellTag>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    default: {
      // Safe fallback for both "known-but-unhandled" and "never-seen-before"
      // node shapes: recurse into `children` (duck-typed — see module doc
      // comment) so text content still surfaces, otherwise render nothing.
      const children = childrenOf(node);
      if (Array.isArray(children)) {
        return <span key={key}>{renderChildren(children, key, ctx)}</span>;
      }
      return "";
    }
  }
}

function unusedPrivateUseMarker(source: string): string {
  const used = new Set(source);
  const ranges: readonly [number, number][] = [
    [0xe000, 0xf8ff],
    [0xf0000, 0xffffd],
    [0x100000, 0x10fffd],
  ];
  for (const [start, end] of ranges) {
    for (let codePoint = start; codePoint <= end; codePoint += 1) {
      const candidate = String.fromCodePoint(codePoint);
      if (!used.has(candidate)) return candidate;
    }
  }
  let fallback = "\uE000\uE000";
  while (source.includes(fallback)) fallback += "\uE000";
  return fallback;
}

// Every `<…>` that is NOT a valid CommonMark autolink is stashed behind
// private-use markers and restored as plain text after parsing. Autolinks —
// `<scheme:rest>` (scheme = letter + [A-Za-z0-9+.-]{1,31}) and `<user@host>` —
// stay available to the parser.
//
// Design rationale: this keeps the renderer's "no raw HTML" policy (DR-0010) a
// property of the *source* rather than of node handling, which matters because
// CommonMark's HTML-block rule is greedy: a line starting with a tag-shaped
// token swallows every following line until a blank one into a single `html`
// node, so `<確認項目> の **意味**` would lose its emphasis and render as raw
// text. Protecting pre-parse also lets the `<details>` fold below match on
// `text` nodes, where inline and fenced code are already claimed by their own
// node kinds.
//
// A line break tag (`<br>`, `<br/>`, `<br />`, any case, no attributes) gets
// its own marker pair instead, so that after parsing `splitLineBreakTags` can
// tell a `<br>` the author wrote in prose (a marker pair inside a `text` node)
// from one that only looks like it — inside inline / fenced code, where the
// markers are restored to the characters written, or a `&lt;br&gt;` the parser
// decoded, which carries no marker. A backslash in front (`\<br>`) keeps it
// as characters, the way CommonMark's escape would.
function protectTagLikeAngleBrackets(source: string): {
  source: string;
  openMarker?: string;
  closeMarker?: string;
  breakOpenMarker?: string;
  breakCloseMarker?: string;
} {
  const AUTOLINK_URI = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/;
  // CommonMark's email autolink production, trimmed to what it actually needs.
  const AUTOLINK_EMAIL =
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
  const LINE_BREAK_TAG = /^br\s*\/?$/i;
  const tagLike = /<([^<>\n]*)>/g;
  const isAutolink = (content: string): boolean =>
    AUTOLINK_URI.test(content) || AUTOLINK_EMAIL.test(content);
  if (!tagLike.test(source)) return { source };
  tagLike.lastIndex = 0;
  const openMarker = unusedPrivateUseMarker(source);
  const closeMarker = unusedPrivateUseMarker(source + openMarker);
  const breakOpenMarker = unusedPrivateUseMarker(source + openMarker + closeMarker);
  const breakCloseMarker = unusedPrivateUseMarker(
    source + openMarker + closeMarker + breakOpenMarker,
  );
  return {
    source: source.replace(tagLike, (match, content: string, offset: number) => {
      if (isAutolink(content)) return match;
      if (LINE_BREAK_TAG.test(content) && source[offset - 1] !== "\\") {
        return `${breakOpenMarker}${content}${breakCloseMarker}`;
      }
      return `${openMarker}${content}${closeMarker}`;
    }),
    openMarker,
    closeMarker,
    breakOpenMarker,
    breakCloseMarker,
  };
}

/** Every `<br>` marker pair inside a `text` node becomes an mdast `break` —
 * the node a CommonMark hard line break produces — so it renders as the same
 * `<br>` element through the walker, never as markup built from the source.
 * Code is not touched: `inlineCode` and `code` are not `text` nodes, and their
 * markers are restored to the written characters afterwards. */
function splitLineBreakTags(node: Nodes, openMarker: string, closeMarker: string): void {
  // The markers are private-use characters, never regex syntax.
  const pair = `${openMarker}.*?${closeMarker}`;
  const splitText = (text: Text): PhrasingContent[] =>
    !text.value.includes(openMarker)
      ? [text]
      : text.value.split(new RegExp(pair, "u")).flatMap((part, i): PhrasingContent[] => {
          const out: PhrasingContent[] = i === 0 ? [] : [{ type: "break" }];
          if (part !== "") out.push({ type: "text", value: part });
          return out;
        });
  const splitIn = (children: PhrasingContent[]): PhrasingContent[] =>
    children.flatMap((child) => (child.type === "text" ? splitText(child) : [child]));
  switch (node.type) {
    case "paragraph":
    case "heading":
    case "tableCell":
    case "emphasis":
    case "strong":
    case "delete":
    case "link":
    case "linkReference":
      node.children = splitIn(node.children);
      break;
    default:
      break;
  }
  if ("children" in node) {
    for (const child of node.children) splitLineBreakTags(child, openMarker, closeMarker);
  }
}

/** Undo one `protect*` substitution everywhere in the tree: every field that
 * carries source text, so protected text inside `code.value` is restored too. */
function restoreProtectedText(node: Nodes, marker: string, replacement: string): void {
  const restore = (text: string): string => text.replaceAll(marker, replacement);
  const restoreOptional = (text: string | null | undefined): string | null | undefined =>
    text == null ? text : restore(text);
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "html":
    case "inlineMath":
    case "math":
      node.value = restore(node.value);
      break;
    case "code":
      node.value = restore(node.value);
      node.lang = restoreOptional(node.lang);
      node.meta = restoreOptional(node.meta);
      break;
    case "link":
      node.url = restore(node.url);
      node.title = restoreOptional(node.title);
      break;
    case "image":
      node.url = restore(node.url);
      node.title = restoreOptional(node.title);
      node.alt = restoreOptional(node.alt);
      break;
    case "definition":
      node.url = restore(node.url);
      node.title = restoreOptional(node.title);
      node.identifier = restore(node.identifier);
      node.label = restoreOptional(node.label);
      break;
    case "linkReference":
      node.identifier = restore(node.identifier);
      node.label = restoreOptional(node.label);
      break;
    case "imageReference":
      node.identifier = restore(node.identifier);
      node.label = restoreOptional(node.label);
      node.alt = restoreOptional(node.alt);
      break;
    default:
      break;
  }
  if ("children" in node) {
    for (const child of node.children) restoreProtectedText(child, marker, replacement);
  }
}

// ---------------------------------------------------------------------------
// `<details>` folding
//
// One of the few HTML constructs this renderer recognizes by shape (DR-0010
// §3 lists them; `<br>` is handled by `splitLineBreakTags`). Everything
// else stays literal text — see the module doc comment; enabling arbitrary
// HTML would reintroduce the injection surface DR-0010 closed. The tags below
// are recognized by *shape* and mapped onto Preact's own `<details>`/
// `<summary>` elements, so no attacker-controlled string ever becomes markup:
// the only thing a matched tag can influence is the boolean `open`.
//
// The matching runs on the mdast tree rather than the raw source because
// `protectTagLikeAngleBrackets` (above) rewrites every tag-shaped token before
// the parser sees it, so `<details>` never arrives as an mdast `html` node —
// it lands as literal `text`. Working post-parse also means fenced code and
// inline code are already claimed by their own nodes, so a `<details>` inside
// a ```html fence is a `code` node and can't be mistaken for a real tag.
//
// After parsing, a `<details>` block appears as text lines split across
// `paragraph` children: the opening tag and the `<summary>` line are separate
// `text` children of one paragraph (joined by a `"\n"` text node or a `break`
// when the line ended in two spaces), the body is whatever sibling nodes
// follow, and `</details>` is a paragraph of its own. The fold below
// reassembles that.

/** `<details>` / `<details open>` — nothing else. The name is anchored on both
 * sides so `<detailsfoo>` cannot match, and the only accepted attribute is a
 * bare `open`; anything else (`onclick=…`, `class=…`, `open="x"`) fails to
 * match and the tag stays literal text. */
const DETAILS_OPEN_TAG_RE = /^<details(\s+open)?\s*>$/i;
const DETAILS_CLOSE_TAG_RE = /^<\/details\s*>$/i;
const SUMMARY_OPEN_RE = /^<summary\s*>([\s\S]*)$/i;
const SUMMARY_CLOSE_RE = /^([\s\S]*)<\/summary\s*>$/i;

/** One source line's worth of inline nodes, tagged with the paragraph it came
 * from so the rebuild can tell "two lines of one paragraph" from "two
 * paragraphs", and with whether a `break` (a hard break, or a `<br>` the
 * author wrote) ended it rather than a soft `"\n"`, so the rebuild puts the
 * same separator back. `block` items are every other node kind, passed
 * through whole. */
type FoldItem<N> =
  | {
      kind: "line";
      line: PhrasingContent[];
      group: number;
      endsWithBreak: boolean;
      /** Where the paragraph it came from is in the source: the rebuilt
       * paragraph keeps it (the file preview tells a choice by it, DR-0062
       * P26). */
      position: Paragraph["position"];
    }
  | { kind: "block"; node: N };

/** Flatten a sibling list into the line stream the fold scans. Paragraphs
 * explode into their source lines — mdast encodes a soft break inside a
 * paragraph as a `"\n"` text child and a hard break as a `break` node — so a
 * `<details>` block written without blank lines (which the parser keeps as a
 * *single* paragraph) is matched by exactly the same code path as the
 * blank-line-separated form. */
function toFoldItems<N extends RootContent>(nodes: N[]): FoldItem<N>[] {
  const items: FoldItem<N>[] = [];
  nodes.forEach((node, group) => {
    if (node.type !== "paragraph") {
      items.push({ kind: "block", node });
      return;
    }
    let line: PhrasingContent[] = [];
    const { position } = node;
    const endLine = (endsWithBreak = false) => {
      items.push({ kind: "line", line, group, endsWithBreak, position });
      line = [];
    };
    for (const child of node.children) {
      if (child.type === "break") {
        endLine(true);
        continue;
      }
      if (child.type === "text" && child.value.includes("\n")) {
        const parts = child.value.split("\n");
        parts.forEach((part, i) => {
          if (i > 0) endLine();
          if (part !== "") line.push({ type: "text", value: part });
        });
        continue;
      }
      line.push(child);
    }
    endLine();
  });
  return items;
}

/** Turn a run of line items back into paragraphs, one per source paragraph
 * (`group`), restoring the separators `toFoldItems` consumed (a `break` after
 * a line that ended in one, else `"\n"`). Blocks pass through untouched, and
 * all-whitespace remnants are dropped rather than emitted as empty
 * paragraphs. */
function fromFoldItems<N>(items: FoldItem<N>[]): (N | Paragraph)[] {
  const out: (N | Paragraph)[] = [];
  let pending: {
    line: PhrasingContent[];
    endsWithBreak: boolean;
    position: Paragraph["position"];
  }[] = [];
  let pendingGroup = -1;
  const flush = () => {
    if (pending.length === 0) return;
    const children: PhrasingContent[] = [];
    pending.forEach(({ line }, i) => {
      const previous = pending[i - 1];
      if (previous) {
        children.push(previous.endsWithBreak ? { type: "break" } : { type: "text", value: "\n" });
      }
      children.push(...line);
    });
    const position = pending[0]?.position;
    pending = [];
    if (children.some((c) => c.type !== "text" || c.value.trim() !== "")) {
      out.push({
        type: "paragraph",
        children,
        ...(position === undefined ? {} : { position }),
      } satisfies Paragraph);
    }
  };
  for (const item of items) {
    if (item.kind === "block") {
      flush();
      out.push(item.node);
      continue;
    }
    if (item.group !== pendingGroup) {
      flush();
      pendingGroup = item.group;
    }
    pending.push(item);
  }
  flush();
  return out;
}

/** The line's text when it is pure text, else `null`. A tag line is by
 * definition pure text, so a line holding emphasis or a link is not one. */
function lineAsPlainText(line: PhrasingContent[]): string | null {
  let out = "";
  for (const node of line) {
    if (node.type !== "text") return null;
    out += node.value;
  }
  return out.trim();
}

/** `<summary>…</summary>` occupying a whole line, returning the label's inline
 * nodes. Matching on the parsed children (rather than re-parsing a flattened
 * string) is what lets `<summary>**bold** t</summary>` keep its `strong` node:
 * the parser already turned the label into inline markdown, and only the
 * literal tag text at the two ends needs stripping. */
function matchSummaryLine(line: PhrasingContent[]): PhrasingContent[] | null {
  const first = line[0];
  const last = line[line.length - 1];
  if (!first || !last || first.type !== "text" || last.type !== "text") return null;
  if (line.length === 1) {
    const inner = /^<summary\s*>([\s\S]*)<\/summary\s*>$/i.exec(first.value.trim())?.[1]?.trim();
    if (inner === undefined) return null;
    return inner === "" ? [] : [{ type: "text", value: inner }];
  }
  const head = SUMMARY_OPEN_RE.exec(first.value.trimStart())?.[1];
  const tail = SUMMARY_CLOSE_RE.exec(last.value.trimEnd())?.[1];
  if (head === undefined || tail === undefined) return null;
  const middle = line.slice(1, -1);
  const label: PhrasingContent[] = [];
  if (head !== "") label.push({ type: "text", value: head });
  label.push(...middle);
  if (tail !== "") label.push({ type: "text", value: tail });
  return label;
}

/** Collapse balanced `<details>`…`</details>` runs into `ccmsgDetails` nodes,
 * recursing into the folded body and into every other container so a block
 * inside a blockquote or list item folds the same way.
 *
 * An opener with no matching closer is left exactly as parsed (literal tag
 * text) — a half-written block should look unfinished rather than silently
 * swallow the rest of the document. Nesting is handled by depth counting: the
 * closer that ends a block is the one bringing depth back to zero.
 *
 * Termination: the outer scan advances past the closer it consumed each time,
 * and the recursive call receives the strictly shorter body slice (both tag
 * lines excluded), so depth is bounded by the input length. */
function foldDetailsBlocks<N extends RootContent>(
  nodes: Folded<N>[],
  foldInside: (node: Folded<N>) => Folded<N>,
): Folded<N>[] {
  const items = toFoldItems(nodes);
  const out: FoldItem<Folded<N>>[] = [];
  let i = 0;
  for (let item = items[i]; item !== undefined; item = items[i]) {
    const tag = item.kind === "line" ? lineAsPlainText(item.line) : null;
    const openMatch = tag === null ? null : DETAILS_OPEN_TAG_RE.exec(tag);
    if (!openMatch) {
      out.push(item.kind === "block" ? { kind: "block", node: foldInside(item.node) } : item);
      i += 1;
      continue;
    }
    let depth = 1;
    let closeAt = -1;
    for (const [j, candidate] of items.entries()) {
      if (j <= i || candidate.kind !== "line") continue;
      const text = lineAsPlainText(candidate.line);
      if (text === null) continue;
      if (DETAILS_CLOSE_TAG_RE.test(text)) {
        depth -= 1;
        if (depth === 0) {
          closeAt = j;
          break;
        }
        continue;
      }
      if (DETAILS_OPEN_TAG_RE.test(text)) depth += 1;
    }
    if (closeAt < 0) {
      out.push(item);
      i += 1;
      continue;
    }
    // A `<summary>` counts only as the block's very first line.
    const next = items[i + 1];
    const summary = next && next.kind === "line" ? matchSummaryLine(next.line) : null;
    const bodyStart = summary ? i + 2 : i + 1;
    out.push({
      kind: "block",
      node: {
        type: "ccmsgDetails",
        open: openMatch[1] !== undefined,
        ...(summary ? { summary } : {}),
        children: foldDetailsBlocks(fromFoldItems(items.slice(bodyStart, closeAt)), foldInside),
      },
    });
    i = closeAt + 1;
  }
  return fromFoldItems(out);
}

/** A sibling list the fold produced from nodes of type `N`: the fold adds the
 * paragraphs it rebuilds and the `<details>` nodes it makes. */
type Folded<N> = N | Paragraph | MarkdownDetails;

/** Recurse the fold into a non-`<details>` container's children. Only flow
 * containers (blockquote, list items) can hold the paragraphs a `<details>`
 * tag line lives in, so every other node passes through untouched. */
function foldInsideFlow(node: FlowContent): FlowContent {
  switch (node.type) {
    case "blockquote":
      return { ...node, children: foldDetailsBlocks(node.children, foldInsideFlow) };
    case "list":
      return {
        ...node,
        children: node.children.map((item) => ({
          ...item,
          children: foldDetailsBlocks(item.children, foldInsideFlow),
        })),
      };
    default:
      return node;
  }
}

/** `foldInsideFlow` for a node at the document's top level. */
function foldInsideRoot(node: RootContent): RootContent {
  switch (node.type) {
    case "blockquote":
    case "list":
      return foldInsideFlow(node);
    default:
      return node;
  }
}

/** Group a flat block sequence into nested sections.
 *
 * mdast is flat: `## A`, its paragraphs, and `### A.1` are siblings, which is
 * fine to *render* but leaves nothing to collapse — "close section A" has no
 * element that means "A and everything under it". This walk rebuilds the
 * implied outline: each heading of depth >= 2 opens a section that swallows
 * the following blocks until a heading of the same or shallower depth, and a
 * `#` (document title) closes everything and stays a plain heading.
 *
 * Depth skips (`##` -> `####`) nest by relative depth rather than by absolute
 * level — the `####` becomes a child of the `##` because that is what the
 * author's indentation says, even though a `###` level is missing. Only the
 * top level of the block sequence is grouped: a heading inside a blockquote,
 * a list item, or a `<details>` fold keeps rendering exactly as it did, since
 * folding it would mean hiding part of a container that owns its own layout.
 *
 * Pure and total — every input node reaches the output exactly once, so a
 * document with no headings at all round-trips unchanged. */
export function foldMarkdownSections(nodes: AnyNode[]): AnyNode[] {
  const out: AnyNode[] = [];
  const stack: { section: MarkdownSection; childCount: number }[] = [];
  let rootCount = 0;

  for (const node of nodes) {
    if (node.type === "heading") {
      const depth = node.depth;
      if (depth === 1) {
        stack.length = 0;
        out.push(node);
        continue;
      }
      while ((stack.at(-1)?.section.depth ?? 0) >= depth) stack.pop();
      const parent = stack.at(-1);
      const ordinal = parent ? (parent.childCount += 1) : (rootCount += 1);
      const section: MarkdownSection = {
        type: "ccmsgSection",
        depth,
        key: parent ? `${parent.section.key}.${ordinal}` : String(ordinal),
        heading: node,
        children: [],
      };
      (parent ? parent.section.children : out).push(section);
      stack.push({ section, childCount: 0 });
      continue;
    }

    (stack.at(-1)?.section.children ?? out).push(node);
  }

  return out;
}

/** Parse the markdown source used by MarkdownView. Kept as a pure seam so
 * parser-level compatibility fixes are exercised without a DOM. */
export function parseMarkdownSource(source: string): Root {
  const protectedAngles = protectTagLikeAngleBrackets(source);
  const root = fromMarkdown(protectedAngles.source, {
    extensions: [
      gfmTable(),
      gfmStrikethrough(),
      gfmTaskListItem(),
      gfmAutolinkLiteral(),
      mathSyntax(),
    ],
    mdastExtensions: [
      gfmTableFromMarkdown(),
      gfmStrikethroughFromMarkdown(),
      gfmTaskListItemFromMarkdown(),
      gfmAutolinkLiteralFromMarkdown(),
      mathFromMarkdown(),
    ],
  });
  // Before the restore: a protected `<…>` is a private-use marker here, which
  // the trim cuts at like any other non-ASCII character.
  trimLiteralAutolinks(root, protectedAngles.source);
  const { breakOpenMarker, breakCloseMarker } = protectedAngles;
  if (breakOpenMarker && breakCloseMarker) {
    splitLineBreakTags(root, breakOpenMarker, breakCloseMarker);
    restoreProtectedText(root, breakOpenMarker, "<");
    restoreProtectedText(root, breakCloseMarker, ">");
  }
  if (protectedAngles.openMarker) restoreProtectedText(root, protectedAngles.openMarker, "<");
  if (protectedAngles.closeMarker) restoreProtectedText(root, protectedAngles.closeMarker, ">");
  liftMath(root);
  return root;
}

/** True for a link the GFM autolink-literal extension made out of a bare URL,
 * as opposed to one the author wrote (`[x](url)` or `<url>`). The extension's
 * tokenizer gives its links a position starting at the URL itself; its
 * text-node pass gives them none. `source` is what the parser read. */
function isLiteralAutolink(link: Link, source: string): boolean {
  const start = link.position?.start.offset;
  if (start === undefined) return true;
  const first = source[start];
  return first !== "[" && first !== "<";
}

/** `children` with every bare-URL link cut back to the URL itself
 * (`literalAutolinkText`). What the cut removes is text again — searched for
 * further URLs, since the literal swallowed any that followed without a space
 * (`https://a.example/x。次はhttps://b.example/y`) — and a link with nothing left
 * becomes text whole. */
function trimLiteralAutolinksIn(children: PhrasingContent[], source: string): PhrasingContent[] {
  return children.flatMap((child): PhrasingContent[] => {
    if (child.type !== "link" || !isLiteralAutolink(child, source)) return [child];
    const label = child.children.length === 1 ? child.children[0] : undefined;
    if (label?.type !== "text" || !child.url.endsWith(label.value)) return [child];
    const kept = literalAutolinkText(label.value);
    if (kept === label.value) return [child];
    if (kept === "") return [{ type: "text", value: label.value }];
    // `www.x` links to `http://www.x`: the scheme the extension added is
    // whatever the URL has in front of the visible text.
    const scheme = child.url.slice(0, child.url.length - label.value.length);
    return [
      {
        type: "link",
        url: scheme + kept,
        title: child.title,
        children: [{ type: "text", value: kept }],
      },
      ...literalAutolinkNodes(label.value.slice(kept.length)),
    ];
  });
}

/** `text` as text and links, its bare URLs found by the GFM autolink-literal
 * rule without parsing it as markdown — no character is consumed as syntax.
 *
 * The extension's tokenizer accepts a URL right after any character other
 * than an ASCII letter (`詳細はhttps://…`), while its text pass needs a space
 * or punctuation there. Splitting the text in front of every such `http(s)://`
 * first gives the text pass the tokenizer's reading. */
function literalAutolinkNodes(text: string): PhrasingContent[] {
  const pieces = text.split(/(?<![A-Za-z])(?=https?:\/\/)/i).filter((piece) => piece !== "");
  let root: Root = {
    type: "root",
    children: [
      { type: "paragraph", children: pieces.map((value): Text => ({ type: "text", value })) },
    ],
  };
  for (const transform of gfmAutolinkLiteralFromMarkdown().transforms ?? []) {
    root = transform(root) ?? root;
  }
  const paragraph = root.children[0];
  if (paragraph?.type !== "paragraph") return [{ type: "text", value: text }];
  return trimLiteralAutolinksIn(paragraph.children, "");
}

/** `trimLiteralAutolinksIn` over every run of inline content in the tree. */
function trimLiteralAutolinks(node: Nodes, source: string): void {
  switch (node.type) {
    case "paragraph":
    case "heading":
    case "emphasis":
    case "strong":
    case "delete":
    case "tableCell":
      node.children = trimLiteralAutolinksIn(node.children, source);
      break;
    default:
      break;
  }
  if ("children" in node) {
    for (const child of node.children) trimLiteralAutolinks(child, source);
  }
}

/** Plain text — a user's own words, shown verbatim — with its bare URLs,
 * daemon-confirmed absolute / `~/` paths and `[label](target)` links turned
 * into links and nothing else reinterpreted. The URLs are found by the same
 * GFM rule a markdown body's are (`literalAutolinkNodes`).
 *
 * `[label](target)` is the one markdown form read here, because the app puts
 * it into the user's words itself: an attachment reaches the prompt as
 * `[FILE1:name](<attachment path>)`. It shows as its label only when the
 * target is somewhere to go — an http(s) URL, an attachment, or a file the
 * daemon confirmed — and stays the characters typed otherwise. */
export function renderPlainTextWithLinks(
  text: string,
  filePathLinker?: FilePathLinker,
  webuiUrls?: readonly string[],
): (VNode | string)[] {
  const ctx: MarkdownRenderCtx = {
    webuiUrls,
    headingIndex: 0,
    filePathLinker,
    // Reached only for a target `plainLinkTargetOpens` already confirmed. The
    // token the file linker reads has no spelling for a place inside the file
    // (`#fragment`), so that goes onto the href it answers with.
    pathLinker: filePathLinker
      ? (ref) => {
          const href = filePathLinker(filePathToken(ref));
          return href !== null && ref.fragment ? `${href}#${ref.fragment}` : href;
        }
      : undefined,
    taskIndex: 0,
    inLink: false,
    documentAnchors: false,
    sourceLines: false,
  };
  return renderChildren(plainTextNodes(text, filePathLinker), "pt", ctx);
}

/** `[label](target)` with no brackets in the label and nothing a link
 * destination cannot hold in the target. Not after `!`: the app never writes
 * an image this way, so `![alt](url)` is a user's own characters. */
const PLAIN_LINK_RE = /(?<!!)\[([^[\]\n]+)\]\(([^()\s]+)\)/g;

/** `text` as text and links: `[label](target)` where `plainLinkTargetOpens`,
 * and bare URLs in the rest. */
function plainTextNodes(text: string, filePathLinker?: FilePathLinker): PhrasingContent[] {
  const nodes: PhrasingContent[] = [];
  let last = 0;
  PLAIN_LINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PLAIN_LINK_RE.exec(text)) !== null) {
    const label = m[1] ?? "";
    const target = m[2] ?? "";
    if (!plainLinkTargetOpens(target, filePathLinker)) continue;
    nodes.push(...literalAutolinkNodes(text.slice(last, m.index)));
    nodes.push({
      type: "link",
      url: target,
      title: null,
      children: [{ type: "text", value: label }],
    });
    last = m.index + m[0].length;
  }
  nodes.push(...literalAutolinkNodes(text.slice(last)));
  return nodes;
}

/** Whether a `[label](target)` in plain text links: an http(s) URL, an
 * attachment (served by the daemon's attachment route, no file access
 * involved), or an absolute / `~/` path the file linker confirmed. A relative
 * target (`docs/x.md`) has no directory to be relative to in a user's words. */
function plainLinkTargetOpens(target: string, filePathLinker?: FilePathLinker): boolean {
  if (/^https?:\/\//i.test(target)) return true;
  if (!/^(?:~?\/)(?!\/)/.test(target)) return false;
  if (attachmentUrlFromPath(target)) return true;
  const ref = markdownLinkPathRef(target);
  return (
    ref !== null && filePathLinker !== undefined && filePathLinker(filePathToken(ref)) !== null
  );
}

/** A link target's ref spelled as the token the file linker reads
 * (`path`, `path:12`, `path:L12-20`). */
function filePathToken(ref: ParsedFilePathRef): string {
  if (ref.line === undefined) return ref.path;
  return ref.end === undefined ? `${ref.path}:${ref.line}` : `${ref.path}:L${ref.line}-${ref.end}`;
}

/** `parseMarkdownSource` plus the `<details>` fold. Separate from the parse
 * seam so the fold can be unit-tested against hand-built trees, and so the
 * `<summary>` re-parse above can call the unfolded parse without recursing
 * into itself. */
export function parseMarkdownDocument(source: string): Root {
  const root = parseMarkdownSource(source);
  return { ...root, children: foldDetailsBlocks(root.children, foldInsideRoot) };
}

/** Restricted-mode renderer for user-authored messages.
 *
 * When a human types a message into the composer, they almost never intend
 * `#foo` to be an H1 heading, `**word**` to be bold, or `<R G B>` to be an
 * HTML tag / autolink — the CommonMark syntax collides with everyday prose
 * and looks broken (heading swallowing the rest of the message, autolink
 * dropping the angle brackets and linkifying `R G B`). What users *do* use
 * on purpose is: inline code (`` `foo` ``), fenced code blocks (```` ``` ````),
 * and blockquote lines (`> ...`). This renderer keeps exactly those three
 * markdown constructs live and shows everything else verbatim as plain text.
 *
 * Deliberately tokenizes source directly (no `parse()` involvement) instead
 * of walking the mdast tree and flattening disallowed nodes back to text —
 * the mdast round trip loses positional details (`#NNNN` where the parser
 * ate the `#`, exact whitespace inside `_foo_` etc.), so reconstructing the
 * user's original characters from the tree is fragile. A three-token lexer
 * is small enough to test exhaustively and can't accidentally drop input.
 *
 * The output is wrapped in `<div class="md md-restricted">`; `.md-restricted`
 * applies `white-space: pre-wrap` so bare newlines in the user's message
 * render as line breaks (matching how the composer showed them). */
export function renderRestrictedMarkdown(
  source: string,
  issueRepo?: string,
  webuiUrls?: readonly string[],
): VNode {
  const lines = source.split("\n");
  const blocks: (VNode | string)[] = [];
  let key = 0;
  let i = 0;
  let pending: string[] = [];
  const flushText = () => {
    if (pending.length === 0) return;
    const text = pending.join("\n");
    pending = [];
    blocks.push(
      <span class="md-restricted-text" key={`b${key++}`}>
        {renderRestrictedInline(text, `b${key}`, issueRepo, webuiUrls)}
      </span>,
    );
  };
  for (let line = lines[i]; line !== undefined; line = lines[i]) {
    const fence = /^(`{3,})(\S*)\s*$/.exec(line);
    const marker = fence?.[1];
    if (marker !== undefined) {
      flushText();
      const lang = fence?.[2] || null;
      const body: string[] = [];
      i += 1;
      const closer = new RegExp(`^${marker}\\s*$`);
      for (let inner = lines[i]; inner !== undefined && !closer.test(inner); inner = lines[++i]) {
        body.push(inner);
      }
      if (i < lines.length) i += 1; // consume closing fence
      blocks.push(<CodeBlock key={`b${key++}`} code={body.join("\n")} lang={lang} />);
      continue;
    }
    if (/^>\s?/.test(line)) {
      flushText();
      const quoted: string[] = [];
      for (let inner = lines[i]; inner !== undefined && /^>\s?/.test(inner); inner = lines[++i]) {
        quoted.push(inner.replace(/^>\s?/, ""));
      }
      const text = quoted.join("\n");
      blocks.push(
        <blockquote key={`b${key++}`}>
          <span class="md-restricted-text">
            {renderRestrictedInline(text, `b${key}`, issueRepo, webuiUrls)}
          </span>
        </blockquote>,
      );
      continue;
    }
    pending.push(line);
    i += 1;
  }
  flushText();
  return <div class="md md-restricted">{blocks}</div>;
}

/** Inline pass for restricted rendering: only these two constructs are
 * markdown-styled — everything else is untouched text.
 *
 *   1. Inline code `` `foo` `` → `<code>`
 *   2. Inline link `[text](url)` → `<a>` (with DR-0015 §2.6 attachment
 *      rewrite: the composer emits `[FILE<N>:name](/…/claude-ccmsg-<uid>/
 *      attachment/<uuid.ext>)` and both image + non-image mimes need to
 *      round-trip identically to how the full MarkdownView renders them
 *      today, otherwise sent-message attachments vanish from the person's
 *      bubbles).
 *      URL scheme is filtered by `isSafeUrl` — a hostile `javascript:` is
 *      disarmed to the link's own text with no `<a>`, matching the full
 *      renderer's link handling.
 *
 * Image markdown `![alt](url)` is NOT tokenized here — the composer does
 * not emit it (attachments always ship as `[FILE<N>:...](...)` links, and
 * an image mime is detected from the target path, not the `!` prefix), so
 * a literal `![alt](url)` a user typed stays verbatim as prose the same
 * way heading/list markers do.
 *
 * A backtick or `[` with no matching pair on the same string is left
 * verbatim (no swallowing). Scanning is left-to-right with `lastIndex`
 * tracked manually so each character is claimed by at most one token. */
/** Plain text under restricted rendering: verbatim, except that `#N` issue
 * references become links when the repo is known. The
 * characters are untouched — only an href is attached — so this stays within
 * restricted mode's promise of not reinterpreting what the user typed. */
function renderRestrictedText(
  text: string,
  keyPrefix: string,
  issueRepo: string | undefined,
): (VNode | string)[] {
  const pieces = splitTextForIssueRefs(text, issueRepo);
  if (!pieces.some((p) => p.href)) return [text];
  return pieces.map((p, i) =>
    p.href ? (
      <a
        key={`${keyPrefix}i${i}`}
        class="md-issue-link"
        href={p.href}
        target="_blank"
        rel="noopener noreferrer"
      >
        {p.text}
      </a>
    ) : (
      p.text
    ),
  );
}

function renderRestrictedInline(
  text: string,
  keyPrefix: string,
  issueRepo: string | undefined,
  webuiUrls: readonly string[] | undefined,
): (VNode | string)[] {
  // Match either `code` OR [text](url). Alternation is left-to-right so a
  // literal `[foo](bar)` inside `code` stays inside the code span (the
  // backtick match wins first at that position).
  // The negative lookbehind `(?<!!)` guards image markdown `![alt](url)`:
  // the composer never emits it, so it should stay verbatim as prose, but a
  // bare `[alt](url)` at the same position would otherwise tokenize and
  // swallow the trailing `alt`/`url` (see test).
  const re = /`([^`\n]+)`|(?<!!)\[([^\]\n]*)\]\(([^)\n\s]+)\)/g;
  const out: (VNode | string)[] = [];
  let last = 0;
  let n = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last)
      out.push(
        ...renderRestrictedText(text.slice(last, m.index), `${keyPrefix}t${n++}`, issueRepo),
      );
    if (m[1] !== undefined) {
      out.push(renderCodeSpan(m[1], `${keyPrefix}c${n++}`, false, webuiUrls));
    } else {
      const label = m[2] ?? "";
      const url = m[3] ?? "";
      out.push(renderRestrictedLink(label, url, `${keyPrefix}l${n++}`, webuiUrls));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length)
    out.push(...renderRestrictedText(text.slice(last), `${keyPrefix}t${n++}`, issueRepo));
  return out.length > 0 ? out : [text];
}

/** Render one `[label](url)` link under restricted mode. Mirrors the safe
 * subset of MarkdownView's `link` case (DR-0015 §2.6 attachment rewrite +
 * DR-0010 URL scheme allowlist), minus the mdast child recursion (a
 * restricted link's label is always plain text as tokenized above). */
function renderRestrictedLink(
  label: string,
  url: string,
  key: string,
  webuiUrls: readonly string[] | undefined,
): VNode {
  const attachment = attachmentUrlFromPath(url);
  if (attachment) {
    if (attachment.isImage) {
      const alt = label || attachment.url;
      return (
        <a
          key={key}
          class="md-attachment-image-link"
          href={attachment.url}
          onClick={(e) => {
            e.preventDefault();
            openImageLightbox(attachment.url, alt);
          }}
        >
          <img class="md-attachment-image" src={attachment.url} alt={alt} />
        </a>
      );
    }
    return (
      <a
        key={key}
        class="md-attachment-link"
        href={attachment.url}
        target="_blank"
        rel="noopener noreferrer"
      >
        {label || attachment.url}
      </a>
    );
  }
  const target = classifyMarkdownLinkUrl(url, currentOrigin(), webuiUrls);
  // Restricted mode has no `pathLinker` (a user-typed path isn't a
  // session-scoped reference — same reasoning that keeps `filePathLinker` off
  // this path), so a path target renders inert rather than navigating the
  // webui origin. Disarm and path collapse to the same output here.
  if (target.kind === "path") {
    return <span key={key}>{label || url}</span>;
  }
  if (target.kind === "disarm") {
    // Drop the `<a>` entirely but keep the label visible so the reader isn't
    // silently robbed of the text. The URL itself is deliberately not shown
    // as a fallback the way a path target's is — a rejected scheme is exactly
    // the string we don't want to surface.
    return <span key={key}>{label}</span>;
  }
  if (target.kind === "anchor" || target.kind === "internal") {
    return (
      <a key={key} href={target.url}>
        {label || url}
      </a>
    );
  }
  return (
    <a key={key} href={target.url} target="_blank" rel="noopener noreferrer">
      {label || url}
    </a>
  );
}

/** Pure mdast-AST -> VNode transform, split out from `MarkdownView` so tests
 * can hand-construct mdast fragments (DR-0010) without going through
 * `parse()`. */
export function renderMarkdownAst(
  root: Root,
  search?: MarkdownSearchCtx,
  headings?: readonly MarkdownHeading[],
  /** Everything past `headings` is named rather than positional: the tail had
   * grown to four independent optionals, so call sites needing only the last
   * one were writing `undefined, undefined, undefined` and a mis-ordered
   * argument would have type-checked between the two linkers. */
  opts?: {
    filePathLinker?: FilePathLinker;
    pathLinker?: MarkdownPathLinker;
    taskList?: MarkdownTaskListCtx;
    issueRepo?: string;
    /** Marks the root for the section-fold layout (the caret gutter). The
     * tree itself is folded by `foldMarkdownSections` before it gets here —
     * this only tells CSS which layout the children were built for. */
    sections?: boolean;
    /** See `MarkdownRenderCtx.webuiUrls`. */
    webuiUrls?: readonly string[];
    /** See `MarkdownRenderCtx.documentAnchors`. */
    documentAnchors?: boolean;
    /** TeX の数式を描く部品。See `MarkdownRenderCtx.math`. */
    math?: MathEngine;
    /** See `MarkdownRenderCtx.sourceLines`. */
    sourceLines?: boolean;
  },
): VNode {
  const ctx: MarkdownRenderCtx = {
    search,
    headings,
    headingIndex: 0,
    filePathLinker: opts?.filePathLinker,
    pathLinker: opts?.pathLinker,
    taskList: opts?.taskList,
    taskIndex: 0,
    issueRepo: opts?.issueRepo,
    inLink: false,
    webuiUrls: opts?.webuiUrls,
    documentAnchors: opts?.documentAnchors ?? false,
    math: opts?.math ? { engine: opts.math, counter: { count: 0 } } : undefined,
    sourceLines: opts?.sourceLines ?? false,
  };
  return (
    <div class={opts?.sections ? "md md-sections" : "md"}>
      {renderChildren(root.children, "md", ctx)}
    </div>
  );
}

/** 文書に TeX の数式 (文中・別行立て・```math) があるか。あれば描く部品を読む。 */
function containsMath(root: Root): boolean {
  const visit = (nodes: readonly AnyNode[]): boolean =>
    nodes.some(
      (node) =>
        node.type === "inlineMath" ||
        node.type === "math" ||
        (node.type === "code" && node.lang?.toLowerCase() === "math") ||
        ("children" in node && visit(node.children)),
    );
  return visit(root.children);
}

// `useMemo` keyed on `source`: parse+render は Timeline のような親が高頻度
// (接続状態変化等) で re-render される文脈で使われるため、source が変わって
// いなければ再パースしない。`<details>` (thinking の折り畳み等) は collapsed
// でも Preact が中身を描画し続けるので、折り畳み自体はコスト削減にならない
// — この memo がそれを補う。
//
// `highlightWords`/`onMatchClick` (DR-0022 §3) additionally key the memo: a
// new words array (query edited, or a color-order shuffle — neither actually
// happens today, but identity is the correctness-relevant signal) forces a
// re-render with fresh <mark> spans. When omitted (no active search, the
// common case) the memo key is unchanged from before this DR and the cached
// render is reused exactly as previously.
export function MarkdownView({
  source,
  highlightWords,
  onMatchClick,
  tableOfContents = false,
  filePathLinker,
  pathLinker,
  restricted = false,
  taskList,
  foldSections = false,
  issueRepo,
  fragment,
  sourceLines = false,
}: {
  source: string;
  highlightWords?: readonly SearchWord[];
  onMatchClick?: () => void;
  tableOfContents?: boolean;
  /** Per-token linker used to turn inline-code file
   * references into FileViewer links (see `FilePathLinker` doc). Omit for
   * viewers that don't have a sender to attribute paths to (e.g.
   * InlineFileViewer reads a file rendered inline — the file being viewed
   * *is* the target, there's no separate author to link out from). */
  filePathLinker?: FilePathLinker;
  /** Resolver for markdown links/images whose target is a
   * filesystem path. Omit and such links render inert — which is the safe
   * default, not a degraded one (see `MarkdownPathLinker`). */
  pathLinker?: MarkdownPathLinker;
  /** User-authored message rendering. In restricted mode,
   * only inline code / fenced code blocks / blockquotes render as markdown;
   * everything else (headings, lists, tables, emphasis, links, HTML) is
   * shown verbatim so a user typing `#123 の件` doesn't lose the line to an
   * H1 heading and `<R G B>` isn't consumed as an HTML tag / autolink.
   * `tableOfContents`, `filePathLinker`, and `highlightWords` do not apply
   * in this mode (user messages don't need TOC or session-scoped file
   * linkification; in-view search on user text is handled by the caller's
   * plain-text path already). */
  restricted?: boolean;
  /** Interactive task lists. Only the file preview passes this — a message
   * body has no file behind it to write a toggle back to. Ignored in
   * `restricted` mode (user-typed `- [ ]` is prose, not a task list). */
  taskList?: MarkdownTaskListCtx;
  /** Collapsible `##`-and-deeper sections. Only the file
   * preview asks for them: a Timeline bubble is a message, not a document —
   * its headings are a few lines apart and a caret per heading would be
   * noise. Ignored in `restricted` mode for the same reason the rest of the
   * markdown pipeline is. */
  foldSections?: boolean;
  /** `owner/name` of the repository this text belongs to.
   * Given, `#NNN` in prose links to that repo's GitHub issue; omitted (no
   * attributable session, or a session outside the repos path convention),
   * `#NNN` stays plain text. Applies in `restricted` mode too: the user's
   * characters are still rendered verbatim, an href is merely attached. */
  issueRepo?: string;
  /** The id of the place in the document to bring into view (the URL's
   * `#fragment`: a heading's outline id, or an anchor the author wrote). Gone
   * to once the document is drawn and again when it changes; a fragment that
   * names nothing in the document does nothing. */
  fragment?: string;
  /** Each block carries its lines in the source (the file preview, where a
   * comment is on the lines a choice is in, DR-0062 P26). */
  sourceLines?: boolean;
}) {
  const search = useMemo(
    () => (highlightWords && onMatchClick ? { words: highlightWords, onMatchClick } : undefined),
    [highlightWords, onMatchClick],
  );
  // One store per document: section keys are positions in *this* source, so a
  // different source has to start from the default (everything open) rather
  // than inherit a previous document's collapsed positions.
  const sectionFold = foldSections && !restricted;
  const sectionStore = useKeyedValue([source, sectionFold], () => new FoldOpenStore());
  const webuiUrls = useWebuiUrls();
  // After the document is in the DOM: the browser's own jump to a fragment
  // runs when the URL is entered, which is before a file's preview is loaded
  // and drawn, and does not open a folded section the place is in.
  useEffect(() => {
    if (fragment === undefined || fragment === "") return;
    revealMarkdownAnchor(fragment, sectionFold ? sectionStore : null);
  }, [fragment, source, sectionFold, sectionStore]);
  const parsed = useMemo(
    () => (restricted ? null : parseMarkdownDocument(source)),
    [source, restricted],
  );
  const math = useMathEngine(parsed !== null && containsMath(parsed));
  return useMemo(() => {
    if (parsed === null) return renderRestrictedMarkdown(source, issueRepo, webuiUrls);
    const headings = tableOfContents ? extractMarkdownHeadings(parsed) : [];
    const root = sectionFold
      ? { ...parsed, children: foldMarkdownSections(parsed.children) }
      : parsed;
    const markdown = renderMarkdownAst(root, search, tableOfContents ? headings : undefined, {
      filePathLinker,
      pathLinker,
      taskList,
      sections: sectionFold,
      issueRepo,
      webuiUrls,
      documentAnchors: tableOfContents,
      math,
      sourceLines,
    });
    const withFold = sectionFold ? (
      <MarkdownSectionFoldContext.Provider value={sectionStore}>
        {markdown}
      </MarkdownSectionFoldContext.Provider>
    ) : (
      markdown
    );
    if (headings.length <= 1) return withFold;

    return (
      <div class="md-document">
        <details class="md-toc" open={headings.length <= 6} data-comment-skip>
          <summary>目次</summary>
          <nav aria-label="目次">
            <ol>
              {headings.map((heading) => (
                <li
                  key={heading.id}
                  class={`md-toc-depth-${heading.depth}`}
                  style={{ "--md-toc-depth": heading.depth - 1 }}
                >
                  <a
                    href={`#${heading.id}`}
                    onClick={(event) => {
                      // The app hash owns session/file routing, so keep the anchor
                      // URL for semantics but scroll without replacing that hash.
                      event.preventDefault();
                      revealMarkdownAnchor(heading.id, sectionFold ? sectionStore : null);
                    }}
                  >
                    <span class="md-toc-number">{heading.number}</span>
                    <span>{heading.text}</span>
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        </details>
        {withFold}
      </div>
    );
  }, [
    source,
    parsed,
    math,
    search,
    tableOfContents,
    filePathLinker,
    pathLinker,
    taskList,
    sectionFold,
    sectionStore,
    issueRepo,
    webuiUrls,
    sourceLines,
  ]);
}
