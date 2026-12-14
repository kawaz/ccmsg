// The items' ☆ / ⭐ (DR-0058 §2, §3), and the wrapper of the items the
// Timeline merges in by time (a worker's say, and under a filter the says,
// requests and bookmarked items outside the window).
import { type ComponentChildren } from "preact";
import { useContext, useRef } from "preact/hooks";
import type { TimelineFilter } from "../../locator.ts";
import { StarMark } from "../StarMark.tsx";
import { TimelineBookmarksContext, TimelineFilterContext } from "./context.ts";
import { useFilterClamp } from "./useFilterClamp.ts";
import type { ThreadPlace } from "../../comment-threads.ts";
import { threadPressKey } from "../../comment-view.ts";
import { TimelineCommentsContext } from "./comment-context.ts";
import type { FoldSubject } from "../../item-fold.ts";
import { useItemFold } from "./ItemFolded.tsx";
import { clickKind } from "../../click-kind.ts";

/** What an item carries of its place in the 💬 filter (DR-0062 §13): its
 * place in the list as `--thread-order` (the filter's CSS `order`), the line
 * above it between two threads, whether it is of the agent's side
 * (`data-comment-agent`) and whether its thread is open (`data-thread-open`:
 * the filter's CSS shows the agent's side and a btw's answer only in an open
 * thread), and whether it folds away and back as its thread is resolved or
 * not (`data-thread-motion`). The filter's own: its CSS reads them only under
 * the 💬 filter. */
export function threadPlaceAttributes(place: ThreadPlace | undefined): {
  style?: Record<string, string>;
  "data-thread-order"?: string;
  "data-thread-sep"?: string;
  "data-comment-agent"?: string;
  "data-thread-open"?: string;
  "data-thread-motion"?: string;
} {
  if (place === undefined) return {};
  return {
    style: { "--thread-order": String(place.order) },
    "data-thread-order": String(place.order),
    ...(place.sep ? { "data-thread-sep": "" } : {}),
    ...(place.agent ? { "data-comment-agent": "" } : {}),
    ...(place.open ? { "data-thread-open": "" } : {}),
    ...(place.motion ? { "data-thread-motion": "" } : {}),
  };
}

/** The ☆ / ⭐ of one item. An item with a row's uuid toggles its bookmark;
 * one without (its row is not a position of the Timeline: a worker's say, a
 * filter's say or request outside the window), and an item of an agent's
 * Timeline (it has positions but no bookmarks, DR-0073 §8), shows ☆ that does
 * nothing, disabled. Where it stands is app.css's
 * (.tl-item-star): right of the jsonl toggle at the item's top right corner,
 * or just above a user's prompt. Its click never selects the item: a
 * button's click is the button's (raw.tsx selectPositionOnClick). */
export function BookmarkStar({ uuid }: { uuid: string | undefined }) {
  const bookmarks = useContext(TimelineBookmarksContext);
  const target = uuid !== undefined && bookmarks !== null ? { uuid, bookmarks } : null;
  const on = target !== null && target.bookmarks.marked.has(target.uuid);
  return (
    <button
      type="button"
      class="tl-item-star"
      aria-pressed={target === null ? undefined : on}
      disabled={target === null}
      aria-label={
        target === null
          ? "ブックマークできない項目"
          : on
            ? "ブックマークを外す"
            : "ブックマークする"
      }
      title={
        target === null
          ? uuid === undefined
            ? "この項目は TL の位置を持たないのでブックマークできない"
            : "エージェントの TL の項目はブックマークできない"
          : on
            ? "ブックマークを外す"
            : "ブックマークする"
      }
      onClick={target === null ? undefined : () => target.bookmarks.set(target.uuid, !on)}
    >
      <StarMark on={on} />
    </button>
  );
}

/** A press of an item of the 💬 filter on a person's comment (DR-0062 §13):
 * it selects that comment (`place.selects`), which opens its thread (the agent's side shown), and on the first comment of a thread
 * open, closes it (threadPressKey). The item pressed keeps its place on the
 * screen (TimelineComments.press). Null where a press does neither: another
 * filter, the agent's side, a FAB's draft. Called for a press of the item
 * (click-kind.ts's `area`).
 *
 * Design rationale: the press on the whole item is for a pointer only, beside
 * the real control: the keyboard and assistive technology reach the same
 * through the comment's head, a disclosure button (`aria-expanded`,
 * ThreadToggleLabel in comments.tsx). The item holds other controls (返信, the
 * comment's own buttons and links), so it is not made a button itself: a
 * button's content is presentational, and controls nested in one are not
 * reached as their own (the clickable card pattern, a real control with the
 * container's click as an enhancement). */
export function useThreadPress(
  place: ThreadPlace | undefined,
): ((item: HTMLElement) => void) | null {
  const filter = useContext(TimelineFilterContext);
  const comments = useContext(TimelineCommentsContext);
  const cid = place?.selects;
  if (filter !== "comment" || comments === null || cid === undefined) return null;
  return (item) => {
    comments.press(threadPressKey(comments.records, comments.selected, cid), item);
  };
}

/** Whether the item of `uuid` is bookmarked (its wrapper's `data-bookmarked`,
 * which the ⭐ filter keeps shown). */
export function useBookmarked(uuid: string | undefined): boolean {
  const bookmarks = useContext(TimelineBookmarksContext);
  return uuid !== undefined && bookmarks !== null && bookmarks.marked.has(uuid);
}

/**
 * An item the Timeline merges in by time rather than draws from a row of the
 * window: the same wrapper as a row's (`.tl-item`), with the star, and none of
 * a row's position or jsonl. `onActivate` is what a click on it does (under a
 * filter, move to it in the Timeline, DR-0058 §6); a click on something that
 * acts on its own (a link, a button, a field) is that thing's.
 */
export function MergedItem({
  controlsAbove = false,
  notif,
  filterOnly,
  uuid,
  onActivate,
  place,
  fold,
  children,
}: {
  /** The star stands just above the item (a user's prompt), as
   * ItemRawToggle's `controlsAbove`. */
  controlsAbove?: boolean;
  /** The filter that keeps it shown (DR-0050 §5). */
  notif?: TimelineFilter;
  /** It is a filter's only, taken out when the filter comes off. */
  filterOnly?: TimelineFilter;
  /** The uuid of its row, when known (a bookmarked item outside the window). */
  uuid?: string;
  onActivate?: () => void;
  /** Where it stands in the 💬 filter, by thread (DR-0062 §13). */
  place?: ThreadPlace | undefined;
  /** What the item is, for whether it folds to a bubble of one line
   * (item-fold.ts): an item of a comment thread (DR-0062 §12). */
  fold?: FoldSubject | undefined;
  children: ComponentChildren;
}) {
  const folding = useItemFold(fold);
  const bookmarked = useBookmarked(uuid);
  const itemRef = useRef<HTMLDivElement>(null);
  const filter = useContext(TimelineFilterContext);
  const clamp = useFilterClamp(
    itemRef,
    filter,
    filter !== null &&
      (notif === filter || filterOnly === filter || (filter === "bookmark" && bookmarked)),
  );
  const pressThread = useThreadPress(place);
  return (
    <div
      ref={itemRef}
      class={`tl-item${controlsAbove ? " tl-item-controls-above" : ""}`}
      data-notif={notif}
      data-filter-only={filterOnly}
      data-bookmarked={bookmarked ? "" : undefined}
      data-activatable={
        clamp.clamped || onActivate !== undefined || pressThread !== null ? "" : undefined
      }
      data-clamped={clamp.clamped ? "" : undefined}
      data-expanded={clamp.expanded ? "" : undefined}
      {...threadPlaceAttributes(place)}
      {...folding.attrs}
      onClick={(event) => {
        const kind = clickKind(event);
        // A press of a folded item's bubble opens it, and of one opened from
        // its line folds it back (DR-0062 P37).
        if (folding.press?.(event, kind) === true) return;
        // A control's press is its own, and a click that ends a text choice
        // is the choice's.
        if (kind !== "area") return;
        // Under the 💬 filter a person's comment opens or closes its thread;
        // an open thread's items are not clamped (DR-0062 §13).
        if (pressThread !== null) {
          pressThread(event.currentTarget);
          return;
        }
        // A body the filter clamps is opened by the click instead (DR-0058 §6).
        if (clamp.clamped) {
          clamp.expand();
          return;
        }
        onActivate?.();
      }}
    >
      {folding.control}
      {children}
      <BookmarkStar uuid={uuid} />
    </div>
  );
}
