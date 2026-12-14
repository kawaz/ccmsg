import { jsonText, type Output, parseWith, TranscriptRowUuidLineSchema } from "@ccmsg/protocol";
import * as v from "valibot";
import type { Store } from "./useStore.ts";
import type { AppState } from "./store.ts";
import type { createWsClient } from "./ws.ts";
import { parseUrl, positionHref, statusHref, timelineHref, type Locator } from "./locator.ts";
import {
  EMPTY_SIDEBAR_URL,
  hasSidebarState,
  LAUNCH_FORM_FIELDS,
  parseSidebarUrl,
  sameSidebarState,
  withSidebarState,
  type SidebarUrlState,
} from "./sidebar-url.ts";
import { readStorage, sweepStaleBySid, writeStorage } from "./storage.ts";
import { setSidebarPanel, type SidebarPanelKind } from "./sidebar-panel.ts";
import { sessionBookmarkForSid } from "./session-bookmarks.ts";
import { isHomePath } from "./filepath-ref.ts";
import { lookUpSession } from "./session-lookup.ts";

const RECENT_PREFIX = "ccmsg.recent.";
const timelinePositions = new Map<string, string>();
const RECENT_STALE_MS = 10 * 24 * 60 * 60 * 1000;
export const BEFORE_NAVIGATION_EVENT = "ccmsg:before-navigation";

/** The view of a session last open in it (`localStorage` at
 * `ccmsg.recent.<sid>`), and when. */
const RecentRecordSchema = v.object({
  url: v.string(),
  updatedAt: v.string(),
});
export type RecentRecord = Output<typeof RecentRecordSchema>;
const RecentRecordTextSchema = jsonText(RecentRecordSchema);

/** The dialogs a move can open where it arrives (`openStatusDialog`): the
 * Status tab's 再起動. */
const ARRIVAL_DIALOGS = ["restart"] as const;
export type ArrivalDialog = (typeof ARRIVAL_DIALOGS)[number];

/** The `info` a navigation this module re-issued carries: `sidebar:
 * "composed"` once the open panel has been carried over, `session:
 * "looked-up"` once the daemon was asked whether the session it names exists
 * (`unlocatedSession`); and the one a move opening a dialog where it arrives
 * carries, `dialog` (`openStatusDialog`). */
const NavigationInfoSchema = v.looseObject({
  sidebar: v.optional(v.string()),
  session: v.optional(v.string()),
  dialog: v.optional(v.picklist(ARRIVAL_DIALOGS)),
});

export type WsClient = ReturnType<typeof createWsClient>;

/** The two reads restoring a recent place makes: whether the timeline row it
 * named is still in the transcript, whether the file it named still opens. */
export type RecentProbe = Pick<WsClient, "transcriptRead" | "fsStatBatch">;

export function rememberTimelinePosition(sid: string, position: string): void {
  if (position === "head") timelinePositions.delete(sid);
  else timelinePositions.set(sid, position);
}

/** The position the session's Timeline last stood at ("head" when none is
 * remembered). */
export function rememberedTimelinePosition(sid: string): string {
  return timelinePositions.get(sid) ?? "head";
}

export function urlWithRememberedTimelinePosition(url: string, sid: string): string {
  const position = timelinePositions.get(sid);
  return position ? timelineHref(sid, position) : url;
}

/** Whether a row of `lines` (transcript lines) has `uuid`. A line that does
 * not read as a row is none of them. */
export function transcriptContainsUuid(lines: readonly string[], uuid: string): boolean {
  return lines.some((line) => {
    const read = parseWith(TranscriptRowUuidLineSchema, line);
    return read.ok && read.value.uuid === uuid;
  });
}

function recentKey(sid: string): string {
  return `${RECENT_PREFIX}${sid}`;
}

/** The session's recent view, or null when none is stored, the stored value
 * does not read as one, or it is stale or names another place. */
function readRecent(sid: string): RecentRecord | null {
  const raw = readStorage(recentKey(sid));
  if (raw === null) return null;
  const read = parseWith(RecentRecordTextSchema, raw);
  if (!read.ok) return null;
  const record = read.value;
  if (Date.now() - Date.parse(record.updatedAt) > RECENT_STALE_MS) return null;
  let url: URL;
  try {
    url = new URL(record.url, location.origin);
  } catch {
    return null;
  }
  const locator = parseUrl(url.pathname, url.search);
  if ((locator.view !== "session" && locator.view !== "timeline") || locator.sid !== sid) {
    return null;
  }
  return { url: `${url.pathname}${url.search}`, updatedAt: record.updatedAt };
}

/** An agent TL is a drill-down into one subagent's transcript, not a place the
 * session itself was — so it is neither recorded as nor accepted as the
 * session's recent view. Restoring one for `/s/<sid>` (the sidebar's session
 * link) made every return to the session land back on that subagent, with no
 * way to reach the session's own timeline from the sidebar.
 * The agent may also be gone by the time the record is read, while the
 * session's own timeline always exists. */
export function isAgentTimelineUrl(url: string, origin: string = location.origin): boolean {
  const parsed = new URL(url, origin);
  const locator = parseUrl(parsed.pathname, parsed.search);
  return locator.view === "timeline" && !!locator.agent;
}

/** Records where the user was working in `sid`, for `/s/<sid>` to restore.
 * Skipping agent TLs here keeps the last non-agent view, so drilling into a
 * subagent and leaving doesn't throw away the file or timeline position the
 * session was actually parked on. recentIsValid re-checks on the read side
 * because a record written before this gate existed outlives it by up to
 * RECENT_STALE_MS. */
/** `url` without the Timeline's `filter` (DR-0050 §4). The filter is a way
 * of looking at the place for clearing its unread bubbles, not the place, so
 * returning to the session restores where it was without hiding most of it. */
export function withoutTimelineFilter(url: string, origin: string = location.origin): string {
  const parsed = new URL(url, origin);
  if (!parsed.searchParams.has("filter")) return url;
  parsed.searchParams.delete("filter");
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** `url` without a file's 編集 (`?edit=true`, DR-0075): returning to the
 * session shows the file, and its 編集 is taken up again from there. */
export function withoutFileEdit(url: string, origin: string = location.origin): string {
  const parsed = new URL(url, origin);
  if (!parsed.searchParams.has("edit")) return url;
  parsed.searchParams.delete("edit");
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function saveRecent(sid: string, url: string): void {
  if (isAgentTimelineUrl(url)) return;
  // A `/s/<sid>` entry (landed on by 戻る / 進む) names no place of its own:
  // the place recorded before stays.
  const parsed = new URL(url, location.origin);
  if (parseUrl(parsed.pathname, parsed.search).view === "session-root") return;
  // Strip `sb.*`: what the session was parked on is a place, and a form panel
  // that happened to be open while the user was there is not part of it.
  // Restoring one would reopen a launcher nobody asked for, seeded from
  // whatever session was being looked at then.
  const place = withoutFileEdit(withoutTimelineFilter(withSidebarState(url, EMPTY_SIDEBAR_URL)));
  writeStorage(recentKey(sid), JSON.stringify({ url: place, updatedAt: new Date().toISOString() }));
}

export async function recentIsValid(
  record: RecentRecord,
  sid: string,
  state: AppState,
  ws: RecentProbe,
  origin: string = location.origin,
): Promise<boolean> {
  if (!sessionLocated(state, sid)) return false;
  const url = new URL(record.url, origin);
  const locator = parseUrl(url.pathname, url.search);
  if (isAgentTimelineUrl(record.url, origin)) return false;
  if (locator.view === "timeline" && locator.position && locator.position !== "head") {
    try {
      const result = await ws.transcriptRead(sid);
      return result.ok && transcriptContainsUuid(result.lines, locator.position);
    } catch {
      return false;
    }
  }
  if (locator.view !== "session" || locator.tab !== "files" || !locator.path) return true;
  const peer = state.peers.find((item) => item.sid === sid);
  const stored =
    sessionBookmarkForSid(state.sessionBookmarks, sid) ?? state.sessionTrees.get(sid)?.searchHit;
  const cwd = peer?.cwd ?? stored?.cwd;
  if (!cwd) return false;
  // `~/` paths go as written: fs_stat_batch expands them with the daemon's home.
  const absolutePath =
    locator.path.startsWith("/") || isHomePath(locator.path)
      ? locator.path
      : `${cwd}/${locator.path}`;
  try {
    const result = await ws.fsStatBatch(sid, [absolutePath]);
    return result.ok && result.results[0] !== null;
  } catch {
    return false;
  }
}

function sweepRecent(state: AppState): void {
  sweepStaleBySid(RECENT_PREFIX, state, RECENT_STALE_MS, (sid) => readRecent(sid)?.updatedAt);
}

function locatorSid(locator: Locator): string | null {
  return locator.view === "session" ||
    locator.view === "timeline" ||
    locator.view === "session-root"
    ? locator.sid
    : null;
}

/** Whether something loaded here locates `sid`'s session: a peer, an agents
 * row, a bookmark, or the search hit it was opened from. A session tree alone
 * does not: opening a session's URL makes one, whatever the sid. */
function sessionLocated(state: AppState, sid: string): boolean {
  return (
    state.peers.some((peer) => peer.sid === sid) ||
    state.agents.some((agent) => agent.sessionId === sid) ||
    sessionBookmarkForSid(state.sessionBookmarks, sid) !== undefined ||
    state.sessionTrees.get(sid)?.searchHit !== undefined
  );
}

/** The session `locator` names when nothing loaded here locates it — no peer,
 * no agents row, no bookmark, no opened search hit — so only the daemon can
 * say whether it exists (lookUpSession). Null when it names no session, names
 * a located one, or the peers and agents rows have not arrived yet (a session
 * that is live but has no transcript yet would read as missing). */
export function unlocatedSession(state: AppState, locator: Locator): string | null {
  const sid = locatorSid(locator);
  if (sid === null || !state.peersLoaded || !state.agentsLoaded) return null;
  return sessionLocated(state, sid) ? null : sid;
}

function currentUrl(): string {
  const url = `${location.pathname}${location.search}`;
  const locator = parseUrl(location.pathname, location.search);
  return locator.view === "timeline" && !locator.agent
    ? urlWithRememberedTimelinePosition(url, locator.sid)
    : url;
}

export function sessionRootHistory(current: Locator, targetSid: string): "push" | "replace" {
  return locatorSid(current) === targetSid ? "replace" : "push";
}

/** Whether a move stays on the same Timeline — the same session and the same
 * agent's Timeline (the session's own one, or one agent's) — so that only the
 * position, `filter` and `seek` can differ. Such a move changes how the place
 * is shown, not the place, so it replaces the entry whatever started it
 * (DR-0075). */
export function isSameTimeline(current: Locator, target: Locator): boolean {
  return (
    current.view === "timeline" &&
    target.view === "timeline" &&
    current.sid === target.sid &&
    positionHref(current.sid, current.agent ?? null, "head") ===
      positionHref(target.sid, target.agent ?? null, "head")
  );
}

export function initialLocatorReady(state: AppState, locator: Locator): boolean {
  // Readiness here means "the registry that could prove this URL names
  // nothing has arrived". The top page, /usage and /catalog name no session,
  // so there is nothing to wait for.
  if (locator.view === "home" || locator.view === "usage" || locator.view === "catalog")
    return true;
  return state.peersLoaded && state.agentsLoaded;
}

export async function resolveSessionRootTarget(
  recent: RecentRecord | null,
  sid: string,
  state: AppState,
  ws: RecentProbe,
  origin: string = location.origin,
): Promise<string> {
  return recent && (await recentIsValid(recent, sid, state, ws, origin))
    ? recent.url
    : timelineHref(sid);
}

/** The URL to actually navigate to, given a caller that named a path. With no
 * `sidebar` argument the open panel travels along unchanged — a session link,
 * a file link, a search hit's Timeline all mean "show me this", not "and close
 * what I have open", and DR-0021 relies on the search panel surviving the
 * navigation it triggers. Callers that do mean to change the panel pass the
 * state they want, `EMPTY_SIDEBAR_URL` included; nothing is inferred from whether
 * the url they built happens to carry `sb.*`, because "close it" and "leave it
 * alone" would then be the same argument. */
export function navigationTarget(
  url: string,
  currentSearch: string,
  sidebar?: SidebarUrlState,
): string {
  return withSidebarState(url, sidebar ?? parseSidebarUrl(currentSearch));
}

/** `navigate()` info marking a URL whose `sb.*` was composed on purpose — by
 * `navigationTarget`, which either carried the current panel over or applied
 * an explicit state (including "closed"). A navigation without it (a plain
 * `<a href>` such as a session tab, a typed URL) says nothing about the panel,
 * so the intercept keeps the one that is open. */
const SIDEBAR_COMPOSED = { sidebar: "composed" } as const;

/** `navigate()` info of a navigation that only carries or takes off a panel's
 * `sb.*` (the listener carrying the open panel's over, a panel closed): its
 * `sb.*` is composed, and arriving at it does not open or swap a panel. */
const SIDEBAR_KEPT = { sidebar: "kept" } as const;

/** `navigate()` info re-issuing a navigation the daemon was asked about (the
 * session it names was found, or no answer came): let in without asking
 * again. */
const SESSION_LOOKED_UP = { ...SIDEBAR_COMPOSED, session: "looked-up" } as const;

// How a navigation is stacked (DR-0075): a move to a place pushes (a plain
// `<a href>` does so as it is), and an operation that only changes how the
// place is shown, or puts right the URL of the place just reached, replaces
// the entry by calling replaceNavigation. One rule is applied to every
// navigation in the `navigate` listener, as it is defined by the places
// before and after alone: a move that stays on the same Timeline
// (isSameTimeline) replaces, and a move to the URL already shown does
// nothing.

function navigateTo(history: "push" | "replace", url: string, sidebar?: SidebarUrlState): void {
  window.navigation.navigate(navigationTarget(url, location.search, sidebar), {
    history,
    info: SIDEBAR_COMPOSED,
  });
}

export function pushNavigation(url: string, sidebar?: SidebarUrlState): void {
  navigateTo("push", url, sidebar);
}

export function replaceNavigation(url: string, sidebar?: SidebarUrlState): void {
  navigateTo("replace", url, sidebar);
}

/** Moves to the Status tab of `sid` (a push, as a tab change is) with
 * `dialog` open there, as a press of its button there opens it. The dialog
 * rides the navigation's `info`, not the URL: it reaches the store with this
 * arrival only (`locator/changed`'s `dialog`), so a reload or a 戻る / 進む
 * onto the entry does not open it again. */
export function openStatusDialog(sid: string, dialog: ArrivalDialog): void {
  window.navigation.navigate(navigationTarget(statusHref(sid), location.search), {
    history: "push",
    info: { ...SIDEBAR_COMPOSED, dialog },
  });
}

/** The `sb.*` of `state` that belong to `panel`: the launch form's fields to
 * the launch panel, the search words to the Session Search panel. */
function panelSidebarState(state: SidebarUrlState, panel: SidebarPanelKind): SidebarUrlState {
  return panel === "session-creator"
    ? { launch: state.launch, search: null }
    : { launch: {}, search: state.search };
}

/** The panels `state` holds values of, the launch panel first. */
function panelsOfSidebarState(state: SidebarUrlState): SidebarPanelKind[] {
  const kinds: SidebarPanelKind[] = [];
  if (LAUNCH_FORM_FIELDS.some((field) => state.launch[field] !== undefined)) {
    kinds.push("session-creator");
  }
  if (state.search !== null) kinds.push("session-search");
  return kinds;
}

/** Opens, closes or swaps a sidebar panel (a press of its toggle or ×): the
 * open panel is the store's (setSidebarPanel). The current entry's URL is
 * put right by a replace (DR-0075), with no panel opened or swapped by
 * arriving at it:
 * - the `sb.*` of the panel that closes are taken off, so the values of a
 *   closed panel neither travel along the next navigation nor seed the panel
 *   opened again
 * - the launch panel opened by its toggle (「+ 新規」) opens empty: launch
 *   form values left in the URL are taken off, so it does not take up the
 *   last fork's session. The Session Search panel opens on `sb.search` when
 *   the URL has it. */
export function switchSidebarPanel(store: Store, next: SidebarPanelKind | null): void {
  const closing = store.getState().sidebarPanel;
  setSidebarPanel(store, next);
  if (closing === next) return;
  const current = parseSidebarUrl(location.search);
  let kept = current;
  if (closing === "session-search") kept = { ...kept, search: null };
  if (closing === "session-creator" || next === "session-creator") kept = { ...kept, launch: {} };
  if (sameSidebarState(current, kept)) return;
  window.navigation.navigate(
    withSidebarState(`${location.pathname}${location.search}${location.hash}`, kept),
    { history: "replace", info: SIDEBAR_KEPT },
  );
}

/** Leaves a screen pushed on top of the place it was opened from (a file's
 * 編集): back to the entry before the current one when it is that place
 * (`isPrevious`), else (the screen was opened directly, a reload of it)
 * replaces the current entry with `url`. */
export function backOrReplace(isPrevious: (locator: Locator) => boolean, url: string): void {
  const current = window.navigation.currentEntry;
  const previousUrl =
    current === null ? null : (window.navigation.entries()[current.index - 1]?.url ?? null);
  if (previousUrl !== null) {
    const previous = new URL(previousUrl);
    if (
      previous.origin === location.origin &&
      isPrevious(parseUrl(previous.pathname, previous.search))
    ) {
      void window.navigation.back();
      return;
    }
  }
  replaceNavigation(url);
}

/** How the current history entry was reached: the `navigationType` of the
 * `currententrychange` that brought it in (of the document's activation for
 * the first one), with the key of that entry. A replace keeps the entry's key
 * and how it was reached: an entry the user went back to stays one reached
 * by 戻る / 進む when its URL is rewritten (a panel closed, a position
 * chosen). */
let arrival: { key: string; type: NavigationType } | null = null;

function recordArrival(type: NavigationType): void {
  const key = window.navigation.currentEntry?.key;
  if (key === undefined) return;
  if (type === "replace" && arrival !== null && arrival.key === key) return;
  arrival = { key, type };
}

/** The id of the current history entry, or null where there is none. */
export function currentEntryId(): string | null {
  return window.navigation.currentEntry?.id ?? null;
}

/** Whether the current history entry was newly reached (a push or a replace),
 * not by 戻る / 進む or a reload. Putting right the URL of a place just
 * reached (restoring the file Files last showed, spelling a path the canonical
 * way, sending a position the Timeline does not have back to head) rewrites
 * the entry, so it is done only on a new arrival: an entry the user went back
 * to, or reloaded (it was put right when it was reached), stays as it is.
 * With no record for the current entry (no Navigation API entry, or
 * setupNavigation not run) it counts as a new arrival. */
export function currentEntryIsNewArrival(): boolean {
  const key = window.navigation.currentEntry?.key;
  if (arrival === null || key === undefined || arrival.key !== key) return true;
  return arrival.type === "push" || arrival.type === "replace";
}

export function setupNavigation(store: Store, ws: WsClient): void {
  recordArrival(window.navigation.activation?.navigationType ?? "push");
  window.navigation.addEventListener("currententrychange", (event) => {
    if (event.navigationType !== null) recordArrival(event.navigationType);
  });
  // The screen shown: the locator last applied. Usually the URL's, but an
  // entry of `/s/<sid>` landed on by 戻る / 進む shows the session's Timeline
  // under that URL, and where the user is is judged by what is shown.
  let shown: Locator | null = null;
  // path と `sb.*` は同じ URL の別々の名前空間なので、1 回の遷移で両方を
  // 届ける。パネルの中身 (`sb.*`) はこの経路でしか変わらない = URL が正本。
  // 到達の種類 (新規か、戻る / 進む・リロードか) も同じ経路で store に届く。
  // `sb.*` の付いた URL に新規に到達した時 (文書の最初の読み込みと push /
  // replace) は、その値のパネルを開く (直接開いた URL、resume): 閉じていれば
  // 開き、開いているパネルと異なるパネルの値のみを持つ時はそのパネルに切り
  // 替える。戻る / 進む・リロードと、パネルの値を持ち越す・外すだけの遷移
  // (`openPanels` が false) では開閉を変えない。
  // `dialog`: the one the navigation's `info` asked to open where it arrives.
  const apply = (
    url: URL,
    locator: Locator = parseUrl(url.pathname, url.search),
    openPanels = true,
    dialog: ArrivalDialog | null = null,
  ): void => {
    shown = locator;
    const sidebar = parseSidebarUrl(url.search);
    const arrivedAnew = currentEntryIsNewArrival();
    store.dispatch({
      type: "locator/changed",
      locator,
      sidebar,
      arrivedAnew,
      ...(dialog !== null ? { dialog } : {}),
    });
    if (!openPanels || !arrivedAnew) return;
    const kinds = panelsOfSidebarState(sidebar);
    const open = store.getState().sidebarPanel;
    const next = kinds[0];
    if (next !== undefined && (open === null || !kinds.includes(open))) {
      setSidebarPanel(store, next);
    }
  };

  // Counts the navigations the handler below took on (and the initial load as
  // the 0th), so an answer arriving after the user went on is dropped rather
  // than acted on.
  let navigations = 0;

  const redirectSessionRoot = async (
    sid: string,
    history: "push" | "replace",
    seq: number,
  ): Promise<void> => {
    const target = await resolveSessionRootTarget(readRecent(sid), sid, store.getState(), ws);
    if (seq !== navigations) return;
    if (history === "push") pushNavigation(target);
    else replaceNavigation(target);
  };

  // A URL already in (the initial load, a back/forward) naming a session the
  // daemon then says has no transcript: the 404 over it, unless the user went
  // on meanwhile.
  const reportIfMissing = (sid: string, seq: number): void => {
    void lookUpSession(ws, store, sid).then((lookup) => {
      if (lookup !== "missing" || seq !== navigations) return;
      store.dispatch({ type: "navigation/missing", target: { kind: "session", id: sid } });
    });
  };

  window.navigation.addEventListener("navigate", (event) => {
    if (!event.canIntercept || event.downloadRequest !== null || event.hashChange) return;
    // A reload (location.reload(), the header reload button, Cmd+R) also fires
    // `navigate` with canIntercept=true. Intercepting it would turn "restart
    // the whole bundle" into a soft SPA re-route — the header button exists
    // precisely to throw broken state away, so let the browser handle it.
    if (event.navigationType === "reload") return;
    const targetUrl = new URL(event.destination.url);
    if (targetUrl.origin !== location.origin) return;
    const info = parseWith(NavigationInfoSchema, event.info);
    const target = parseUrl(targetUrl.pathname, targetUrl.search);
    const current = shown ?? parseUrl(location.pathname, location.search);
    const type = event.navigationType;
    // Only carrying or taking off a panel's `sb.*`: arriving opens no panel.
    const panelsKept = info.ok && info.value.sidebar === "kept";
    if (type === "push" || type === "replace") {
      // A link that says nothing about the sidebar keeps the contents of the
      // open panel: the session tabs are plain anchors, and hopping Files →
      // Timeline must not drop the words of a Session Search the user is
      // reading results from. Only the open panel's `sb.*` are carried over,
      // and nothing while no panel is open.
      const composed = info.ok && info.value.sidebar !== undefined;
      const open = store.getState().sidebarPanel;
      const carried =
        open === null
          ? EMPTY_SIDEBAR_URL
          : panelSidebarState(parseSidebarUrl(location.search), open);
      const carry =
        !composed &&
        hasSidebarState(carried) &&
        !hasSidebarState(parseSidebarUrl(targetUrl.search));
      const destination = carry
        ? withSidebarState(`${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`, carried)
        : `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`;
      // The URL already shown: nothing to go to, and nothing to stack or
      // load again. What the press did besides (selecting a comment) stays.
      // A 404 shown over the screen is taken off, as arriving at it would.
      if (destination === `${location.pathname}${location.search}${location.hash}`) {
        event.preventDefault();
        if (store.getState().missingTarget !== null) {
          store.dispatch({ type: "navigation/missing", target: null });
        }
        return;
      }
      const history = type === "push" && isSameTimeline(current, target) ? "replace" : type;
      if (carry || history !== type) {
        event.preventDefault();
        window.navigation.navigate(destination, {
          history,
          info: { ...(info.ok ? info.value : {}), ...(carry ? SIDEBAR_KEPT : SIDEBAR_COMPOSED) },
        });
        return;
      }
    }
    window.dispatchEvent(new Event(BEFORE_NAVIGATION_EVENT));

    const seq = ++navigations;

    // A session nothing here locates (one that ended) is asked of the daemon
    // before the URL is let in, so one that names nothing gets the 404 with
    // the screen it was left from still there to return to. One found is let in as the past session it is (lookUpSession put
    // its transcript in the store). No answer lets it in as well: the session
    // view asks again once connected. A back/forward can't be re-issued as it
    // came, so it goes in at once and the 404 follows if the daemon says so.
    const unlocated = unlocatedSession(store.getState(), target);
    if (unlocated !== null && !(info.ok && info.value.session === "looked-up")) {
      if (event.cancelable && event.navigationType !== "traverse") {
        event.preventDefault();
        const history = event.navigationType === "replace" ? "replace" : "push";
        void lookUpSession(ws, store, unlocated).then((lookup) => {
          if (seq !== navigations) return;
          if (lookup === "missing") {
            store.dispatch({
              type: "navigation/missing",
              target: { kind: "session", id: unlocated },
            });
            return;
          }
          window.navigation.navigate(`${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`, {
            history,
            info: { ...(info.ok ? info.value : {}), ...SESSION_LOOKED_UP },
          });
        });
        return;
      }
      reportIfMissing(unlocated, seq);
    }

    if (target.view === "session-root") {
      const currentSid = locatorSid(current);
      if (currentSid && currentSid !== target.sid) saveRecent(currentSid, currentUrl());
      // A back / forward lands on the entry as it was stacked: the session's
      // Timeline is shown under the URL, which is not rewritten.
      if (type === "traverse") {
        event.intercept({
          handler: () => apply(targetUrl, parseUrl(timelineHref(target.sid), "")),
        });
        return;
      }
      event.preventDefault();
      void redirectSessionRoot(target.sid, sessionRootHistory(current, target.sid), seq);
      return;
    }

    const currentSid = locatorSid(current);
    const targetSid = locatorSid(target);
    if (currentSid && currentSid !== targetSid) saveRecent(currentSid, currentUrl());

    const dialog = info.ok ? (info.value.dialog ?? null) : null;
    event.intercept({
      handler: () => apply(targetUrl, target, !panelsKept, dialog),
    });
  });

  const unsubscribeRecentSweep = store.subscribe(() => {
    if (store.getState().peers.length === 0) return;
    sweepRecent(store.getState());
    unsubscribeRecentSweep();
  });

  const initial = parseUrl(location.pathname, location.search);
  if (initial.view === "session-root" && !currentEntryIsNewArrival()) {
    // A reload of a `/s/<sid>` entry, or 戻る into it from another document:
    // the entry stays as it is, showing the session's Timeline under it.
    apply(new URL(location.href), parseUrl(timelineHref(initial.sid), ""));
    const unsubscribe = store.subscribe(() => {
      const state = store.getState();
      if (!initialLocatorReady(state, initial)) return;
      unsubscribe();
      const unlocated = unlocatedSession(state, initial);
      if (unlocated !== null) reportIfMissing(unlocated, navigations);
    });
  } else if (initial.view === "session-root") {
    const unsubscribe = store.subscribe(() => {
      const state = store.getState();
      if (!initialLocatorReady(state, initial)) return;
      unsubscribe();
      const unlocated = unlocatedSession(state, initial);
      const seq = navigations;
      if (unlocated === null) {
        void redirectSessionRoot(initial.sid, "replace", seq);
        return;
      }
      void lookUpSession(ws, store, unlocated).then((lookup) => {
        if (seq !== navigations) return;
        if (lookup === "missing") {
          store.dispatch({
            type: "navigation/missing",
            target: { kind: "session", id: unlocated },
          });
        } else void redirectSessionRoot(initial.sid, "replace", seq);
      });
    });
  } else {
    apply(new URL(location.href));
    const unsubscribe = store.subscribe(() => {
      const state = store.getState();
      if (!initialLocatorReady(state, initial)) return;
      unsubscribe();
      const unlocated = unlocatedSession(state, initial);
      if (unlocated !== null) reportIfMissing(unlocated, navigations);
    });
  }
}
