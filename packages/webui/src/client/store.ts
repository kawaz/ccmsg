// Central store for the webui client (DR-0005 §1): typed AppState, a typed
// Action union, and a pure reducer. WS replies and pushes are folded in
// through the same actions as UI-originated ones (locator change, ...) so
// there is exactly one state-transition path.
// Effects (WS connect/reconnect, hello/subscribe handshake, localStorage, and
// DR-0008 fs_list/fs_read calls) live in ws.ts / the FileTree & FileViewer
// components and dispatch actions here; nothing in this file touches the
// network or the DOM.
import {
  type AgentInfo,
  type AutoModeSections,
  type FsEntry,
  type FsReadResponse,
  type LlmRequestInfo,
  type LlmStatusReport,
  type PeerInfo,
  type PermitItemMark,
  type PermitRuleSet,
  type SessionPermit,
  type BookmarkRow,
  type UnreadPermit,
  type ProtocolVersion,
  type RequestOverrideState,
  type RequestOverrideTarget,
  type RequestValues,
  type SessionApiError,
  type SessionErrorEntry,
  type ForkOrigin,
  type SessionSearchHit,
  type SessionStatusSnapshot,
  type TranscriptReadResponse,
  type AgentSay,
  type CommentRecord,
  type PromptDraftRecord,
  type ReadMark,
  type ThreadState,
  type SessionSay,
  type UnreadSay,
  parseWith,
} from "@ccmsg/protocol";
import {
  DEFAULT_STATS_PERIOD,
  type AgentRef,
  type FilesSection,
  type Locator,
  type SessionTab,
  type TimelineFilter,
} from "./locator.ts";
import type { ProbeRecord } from "./llm-usage-view.ts";
import { endPermitBangRuns, type PermitBangRun } from "./permit-request-view.ts";
import {
  EMPTY_SIDEBAR_URL,
  parsePeerSortKey,
  sameSidebarState,
  SORT_KEY_STORAGE,
  type SidebarUrlState,
} from "./sidebar-url.ts";
import { initialSidebarPanel, type SidebarPanelKind } from "./sidebar-panel.ts";
import type { ArrivalDialog } from "./navigation.ts";
import { readSessionStorage, readStorage } from "./storage.ts";
import { layoutNarrow } from "./layout-mode.ts";
import { initialPaneTreesOpen, type PaneTree, type PaneTreesOpen } from "./pane-trees.ts";
import type { VersionMismatch } from "./version-guard.ts";
import type { PeerSortKey } from "./utils.ts";
import * as v from "valibot";
import {
  type SessionBookmark,
  sessionBookmarksFromList,
  refreshSessionBookmarksFromAgents,
  refreshSessionBookmarksFromPeers,
} from "./session-bookmarks.ts";

export const SIDEBAR_OPEN_KEY = "ccmsg.sidebarOpen";

/** 既定は「在る」。消してある状態を覚えるのはその窓の中だけなので、
 * sessionStorage を読む (storage.ts の表)。書き戻しは App.tsx の effect が
 * 持つ — reducer は純粋なまま (DR-0005 §1)。 */
const SidebarOpenSchema = v.optional(v.boolean(), true);
/** App.tsx が `String(sidebarOpen)` で書く値。 */
const SidebarOpenTextSchema = v.pipe(
  v.picklist(["true", "false"]),
  v.transform((text): unknown => text === "true"),
  SidebarOpenSchema,
);

function initialSidebarOpen(): boolean {
  const raw = readSessionStorage(SIDEBAR_OPEN_KEY);
  const read = raw === null ? null : parseWith(SidebarOpenTextSchema, raw);
  return read?.ok ? read.value : v.getDefault(SidebarOpenSchema);
}

/** 並び順は前回のまま開く (localStorage)。既定の "prompt" は「最後にユーザが
 * 入力したセッションが上」で、次にどれを見るかを探す動きに一番近い。 */
function initialPeerSortKey(): PeerSortKey {
  return parsePeerSortKey(readStorage(SORT_KEY_STORAGE));
}
import type { StatsPeriod } from "./llm-stats-view.ts";
import type { ObservedClaudeVersion } from "./sidebar-globals.ts";
import { withCurrentLogin, type DaemonLogins } from "./login-warning.ts";

export type ConnStatus = "connecting" | "connected" | "disconnected" | "restarting";

export type View = "home" | "session" | "timeline" | "usage" | "catalog";

/** A URL that named a session which is not there. */
export type MissingTarget = { kind: "session"; id: string };

/** A dialog asked to open on arriving at the Status tab of `sid`
 * (`AppState.arrivalDialog`). */
export interface ArrivalDialogRequest {
  sid: string;
  dialog: ArrivalDialog;
}

/** Selected-file state within a SessionTreeState (DR-0008): mirrors the
 * loading/loaded/error lifecycle of a single fs_read round trip. `path` lets
 * a component tell "this is the selected path" apart from "the file of a path
 * we've since navigated away from, not yet re-requested". */
export interface FileViewState {
  path: string;
  /** The fs_read this state answers (request-generation.ts). Set by
   * `fs/file-loading`; a `fs/file-loaded` carrying any other generation is a
   * stale answer to an earlier request and is dropped. */
  generation: number;
  status: "loading" | "loaded" | "error";
  /** present when status is "loaded" */
  response?: FsReadResponse;
  /** present when status is "error" */
  error?: string;
  /** The daemon's error code, when it sent one. Only `not_found` is acted on:
   * it is the one failure that means "this address names nothing", which the
   * viewer presents as a 404 rather than as a generic error — markdown links
   * resolve without checking existence, so landing on a
   * missing file is an ordinary, expected outcome. */
  errorCode?: string;
}

/** Timeline (transcript) state for one session (DR-0009), cached alongside
 * the file tree so switching tabs/sessions never discards loaded pages. Mirrors
 * FileViewState's loading/loaded/error split; "idle" (not in FileViewState)
 * exists because the Timeline additionally has a real "never fetched yet"
 * moment distinct from "loaded 0 lines" (an empty transcript). */
export interface TimelineState {
  status: "idle" | "loading" | "loaded" | "error";
  /** raw jsonl lines currently cached, oldest first (client parses each as JSON) */
  lines: readonly string[];
  /** byte offset of the earliest loaded line — pass as `before` to page older */
  start: number;
  /** byte offset just past the last loaded line's newline: where the cache
   * stops, moved by a tail read, an `after` read or a live-tail push (a "load
   * older" page doesn't move it: it only extends backwards from `start`, see
   * applyTimelineLoaded) */
  end: number;
  /** transcript size as of the last response received (daemon-reported) */
  size: number;
  /** true once a response's `start` was 0 — no more "older" to load */
  atStart: boolean;
  /** present when status is "error" */
  error?: string;
  /** set when a `timeline/tail` push arrived non-contiguous with the cached
   * `end` (subscribe/read race, or a gap opened while disconnected) — see
   * applyTimelineTail's doc comment for why the push itself is still
   * dropped. The resync effect in components/timeline/useTranscriptLoader.ts watches this flag and issues a
   * background `after` read from `end` to catch the cache up; a later
   * `timeline/loaded` (which never carries this field) clears it. Absent
   * (not just `false`) in the common case so existing equality-style
   * assertions on a fresh TimelineState are unaffected. */
  needsResync?: boolean;
  /** The transcript_read whose answer this cache is waiting for or holds
   * (request-generation.ts). Set by `timeline/loading` / `timeline/resyncing`;
   * a `timeline/loaded` carrying any other generation answers a request that
   * has since been superseded (another agent, a later refresh) and is dropped.
   * Absent on a cache nobody has asked for yet, including one reset by an
   * agent switch or an eviction, so every answer still in flight is stale. */
  generation?: number;
}

/** Per-session file-browsing state (DR-0008), keyed by sid in AppState so
 * switching between sessions preserves each one's expanded dirs / loaded
 * listings / open file instead of refetching on every visit. Also holds the
 * session's Timeline cache (DR-0009) — same per-sid keying, same rationale. */
export const DEFAULT_TIMELINE_SEARCH = {
  queryText: "👺\\s*[A-Za-z0-9α-ωΑ-Ω\\-]{2,}",
  caseSensitive: false,
  regex: true,
} as const;

export interface SessionTreeState {
  /** loaded directory listings, keyed by relpath ("" = session root) */
  dirs: Map<string, readonly FsEntry[]>;
  /** fs_list error message for a relpath that failed to load, keyed the same as `dirs` */
  dirErrors: Map<string, string>;
  /** relpaths currently expanded in the tree UI */
  expanded: Set<string>;
  /** relpath selected via the `#s<sid>:<relpath>` locator, if any */
  selectedPath: string | null;
  /** Optional one-based line range selected by a Timeline Read link. */
  selectedLineRange: { start: number; end: number } | null;
  /** Document a markdown link was followed from (`?from=` in the locator), if
   * this selection came from one. Consulted only when the target 404s, to
   * offer alternate readings of the link. */
  selectedFrom: string | null;
  /** The Files section this selection was picked in (`?section=` in the
   * locator), or null for one to reveal in the ワークスペース tree. */
  selectedSection: FilesSection | null;
  /** Whether the selection is open in its 編集 (`?edit=true` in the locator,
   * DR-0075). */
  selectedEdit: boolean;
  file: FileViewState | null;
  timeline: TimelineState;
  /** Timeline's in-view search controls, cached per sid so Session Search can
   * hand off a query before navigating and later visits preserve edits. */
  timelineSearch: { queryText: string; caseSensitive: boolean; regex: boolean };
  /** Ephemeral metadata for a historical result that was opened without being
   * bookmarked. Persisted bookmarks keep their own copy in AppState.sessionBookmarks. */
  searchHit?: SessionSearchHit;
  /** Where this session's copied fork history ends, from the `fork_origin` op.
   * Absent = never asked (or still in flight); `null` = asked, and there is no
   * seam to draw. The seam cannot move while a session runs — appends land
   * after it — so this is resolved once per visit and never refreshed. */
  forkOrigin?: ForkOrigin | null;
}

/** Provenance of the running daemon (U1 footer), from a `ping` reply.
 * 常設の行に出すのは version だけで、どの実行ファイルが動いているかは
 * hover の title に譲る — 見えている必要があるのは「どの版か」で、パスは
 * 疑ったときに確かめられれば足りる。`null` until the first ping reply lands
 * (ws.ts's onOpen handshake fires one after hello). */
export interface DaemonInfo {
  version: string;
  /** The protocol version the daemon speaks (ping's `protocol`), which a
   * session's client's is compared with (`protocolSkewWarning`). */
  protocol?: ProtocolVersion;
  exe?: string;
  /** The daemon user's home, which `~/` link targets expand against. */
  home?: string;
  /** The origins the webui is opened at from elsewhere (ping's `webui_urls`,
   * DR-0043 §7): the endpoints GLOBALS offers to move to. Absent from a
   * daemon that does not list them. */
  webuiUrls?: readonly string[];
}

/** The person's userscript as this page knows it (DR-0057). */
export interface UserscriptView {
  /** Whether the daemon holds a saved userscript: `userscript_read` on each
   * connect, then this tab's own save. Null until the first answer. */
  saved: boolean | null;
  /** Whether this browser runs it (DR-0057 §3): the browser's own switch,
   * kept in localStorage, off unless switched on. */
  deviceEnabled: boolean;
  /** Why the userscript failed on this page load (it did not load, or it
   * threw), until the person closes the notice. */
  failure: string | null;
}

export interface AppState {
  peers: readonly PeerInfo[];
  peersLoaded: boolean;
  /** agents rows, merged with `peers` by sessionId in the
   * Sidebar Sessions list (U1, see utils.ts's toSessionRow/offlineAgentRows).
   * Populated by ws.ts's onOpen `op:"agents"` fetch and kept live via
   * `ev:"agents"` push — no manual refresh needed. */
  agents: readonly AgentInfo[];
  agentsLoaded: boolean;
  daemonInfo: DaemonInfo | null;
  /** This host's Claude Code version as the daemon last read it after a
   * claude_update (DR-0043 §8): ping's `claude_version` on each connect, then
   * `ev:"claude_version"` and the update's own reply. Null while the daemon
   * holds none. GLOBALS shows it or the version of the session started last,
   * whichever was seen later (sidebar-globals.ts). */
  hostClaudeVersion: ObservedClaudeVersion | null;
  /** The daemon's own login and the current login (DR-0074 §8・§9): the
   * hello and ping replies on each connect, then `ev:"current_login"`. What
   * the login warnings of the Status tab and the Timeline compare a
   * session's `PeerInfo.login` with (login-warning.ts). */
  daemonLogins: DaemonLogins;
  /** The person's userscript (DR-0057): GLOBALS' line and the failure
   * notice. */
  userscript: UserscriptView;
  /** Each project's autoMode as last read, written or pushed
   * (ev:"project_auto_mode", DR-0063 §7), by project key: what the Status
   * tab's danger zone shows of the session's project. */
  projectAutoModes: ReadonlyMap<string, AutoModeSections>;
  /** hello が名乗った daemon version が、この bundle より新しかったときの
   * その version と、次の画面遷移をフルリロードに差し替えてよいか
   * (navigation.ts が読む)。値がある間は topbar が「新しい版」の導線を出す。
   * 判定と待たせ方の理由は version-guard.ts が持つ。 */
  versionMismatch: VersionMismatch | null;
  /** DR-0023 host translation capability, probed once after each hello. */
  hostTranslatorAvailable: boolean;
  /** DR-0049 ja(plamo) の翻訳サーバの base URL。hello の `translate_plamo_url`
   * が来て、`<url>/health` が 200 を返した時だけ非 null (到達できない
   * サーバのタブは出さない)。接続のたびに null へ戻してから確かめ直す。 */
  plamoTranslateUrl: string | null;
  /** Web gateway (hyoui) の base URL。hello response の `terminal_gateway_url` を保持する。
   * SessionView の Terminal タブは、この値が非 null かつ agent の `hyoui_session_id` が
   * 解決済み (または端末が無い理由を daemon の `input_readiness` が返している) 場合にのみ表示する。
   * (docs/issue/archive/2026-07-21-webui-terminal-tab-embed.md)。
   * daemon の `<configDir>/config.json` で未設定なら null。 */
  terminalGatewayUrl: string | null;
  /** hello response の `llm_usage_available`。daemon が LLM gateway の usage
   * URL を設定している時だけ true になり、topbar の Usage ボタンと /usage
   * 画面はこの時のみ出す (未設定の環境には存在しない機能に倒す —
   * terminal_gateway_url と同じ姿勢)。URL 自体は daemon 側が fetch するので
   * webui には来ない。 */
  llmUsageAvailable: boolean;
  /** 直近の probe (`llm_usage` の refresh) が credential 毎に返した limits と
   * probe_error。gateway の cached 応答にはこの 2 つが乗らないので、保持して
   * いないと手動更新の直後に一瞬出て次の poll で消える。credential 名 → 記録。 */
  llmUsageProbes: Map<string, ProbeRecord>;
  /** hello response の `llm_stats_available`。llmUsageAvailable と同じ役割の
   * 使用量 endpoint 版で、/usage 画面の使用量セクションはこれが true の時
   * だけ出す。2 つの endpoint は独立に設定できるので flag も独立。 */
  llmStatsAvailable: boolean;
  /** hello response の `llm_status_available` (gateway 側 DR-0021)。daemon が
   * status endpoint を設定している時だけ true。usage / stats とは独立に設定
   * できるので flag も独立で、これが false の環境では service status strip も
   * topbar の badge も出さない。 */
  llmStatusAvailable: boolean;
  /** 直近の upstream service status report。接続時と /usage を開いた時の
   * `llm_status` 応答、および daemon が 529 を観測して push してくる
   * ev:"llm_status" で更新される。まだ 1 度も取れていなければ null (= badge
   * 無し)。表示中の画面に関わらず topbar の badge がここを読む。 */
  llmStatus: LlmStatusReport | null;
  /** hello response の `sandbox_available` (DR-0030)。daemon が
   * `sandbox_origin_template` を設定している時だけ true になり、FileViewer の
   * 「HTML として開く」/「生ダウンロード」はこの時のみ出す。未設定環境 (=
   * 前段に sandbox ドメインが無い) では押せば必ず失敗するので導線ごと隠す。 */
  sandboxAvailable: boolean;
  /** hello response の `launch_available` (DR-0018 §3.4)。daemon に
   * session_launcher が設定されている時だけ true で、起動の導線 (サイドバー
   * の「+ 新規」、Session Search の「resume」)
   * はこの時のみ出す。未設定の daemon では、押した先の起動フォームが「未設定」
   * しか返せない — sandboxAvailable と同じ姿勢。 */
  launchAvailable: boolean;
  /** 開いているフォームパネル (新規セッション / セッション検索)。2 つは排他。
   * URL にも履歴にも載せない (sidebar-panel.ts、DR-0075)。書き変わる経路は
   * `sidebar-panel/set` だけ。 */
  sidebarPanel: SidebarPanelKind | null;
  /** Whether the current history entry was newly reached (a push or a
   * replace), not by 戻る / 進む or a reload (DR-0075). Restoring and putting
   * right the URL of a place just reached are done only on a new arrival.
   * Comes with `locator/changed`, from the same navigation. */
  entryArrivedAnew: boolean;
  /** The dialog the navigation that brought the current entry asked to open
   * where it arrives (`openStatusDialog`), with the session whose Status tab
   * it is; null when none was asked, and once the dialog closed or sent what
   * it holds (`arrival-dialog/settled`). Comes with `locator/changed` from
   * the navigation's `info`, so a reload or a 戻る / 進む onto the entry does
   * not bring it again. A new object each arrival. */
  arrivalDialog: ArrivalDialogRequest | null;
  /** フォームパネルの中身 (検索の語、起動フォームの初期値)。URL の `sb.*` から
   * 導出した値で、ここが書き変わる経路は `locator/changed` だけ (= URL が正本)。
   *
   * store に置くのは、この値が URL から降ってくるため — locator を読む
   * のは App で、パネルを描くのは Sidebar。 */
  sidebar: SidebarUrlState;
  /** SESSIONS 一覧の並び順。URL には載せない — 見る順序は貼って共有する
   * 状態ではない。 */
  peerSortKey: PeerSortKey;
  /** /usage のどちらのタブを見ているか。クオータと使用量は問いが違うので
   * 画面を分けてある。 */
  usageTab: "quota" | "stats";
  /** 使用量タブの集計単位。URL の `/usage/stats/<period>` 由来で、リロード・
   * ブックマーク・戻るで同じ単位に戻すため locator に載せている。 */
  usagePeriod: StatsPeriod;
  /** 使用量タブの取得日数。null = その集計単位の既定値。単位ボタンを押すと
   * 常に null に戻る (= 既定値へのリセット) ので、明示指定はここに残る間だけ
   * 効く。 */
  usageDays: number | null;
  /** which top-level screen the locator currently selects. */
  view: View;
  /** Session tab selected by the real-path locator. */
  currentTab: SessionTab | null;
  /** Structurally invalid SPA path shown inside the content area. */
  unknownPath: string | null;
  /** Session named by the URL that does not exist, shown in the
   * content area without changing the URL (navigation.ts's lookUpSession
   * decides). Held as the pair rather than as a finished sentence so the view
   * can present it as the 404 it is, with the id in its own monospace slot. */
  missingTarget: MissingTarget | null;
  /** session selected via the `#s<sid>` locator (DR-0008), if any. */
  currentSid: string | null;
  /** DR-0025 §7: agent-transcript sub-selection under `currentSid`,
   * populated from the timeline locator's optional `agent` field. Present
   * only while the URL is `#t<sid>:<ref>`; a plain `#t<sid>` or any
   * non-timeline view leaves this null. */
  currentAgent: AgentRef | null;
  /** Position the timeline locator selects for `currentSid` (`/timeline/<uuid>`),
   * `"head"` for the tail. null whenever the URL is not a Timeline — the same
   * reading `parseUrl` gives of the location, held here so the Timeline gets
   * it from the store's one URL→state path rather than re-parsing the URL. */
  timelinePosition: string | null;
  /** The bubble kind the session's own Timeline shows alone (`?filter=`,
   * DR-0050 §4), null for none and whenever the URL is not that Timeline. */
  timelineFilter: TimelineFilter | null;
  /** `?seek=true` on the Timeline's position (DR-0058 §2): read older pages
   * until the position's row is in. False whenever the URL is not that
   * Timeline. */
  timelineSeek: boolean;
  sessionTrees: Map<string, SessionTreeState>;
  /** Folded status snapshot (DR-0020 Phase 1/2), keyed by sid. Populated by
   * ws.ts's `sessionStatusSubscribe` response (initial) and kept live via
   * `ev:"session_status"` pushes, same subscribe-while-visible lifecycle as
   * SessionTreeState.timeline. Only the sid(s) SessionView currently
   * subscribes to (Files, Status, or Timeline tab open) ever have an entry here
   * — Files needs DR-0024 touched_files; absence means "not subscribed", not
   * "known-empty" (Phase 3 §2.1
   * decision (a): sidebar mini badge only shows for the session currently
   * open, see SessionList.tsx). */
  sessionStatuses: Map<string, SessionStatusSnapshot>;
  /** Connected sessions whose latest main-context turn ended on a harness
   * API-error row (SessionApiError), keyed by sid. Populated by ws.ts's onOpen
   * `op:"session_errors"` fetch and kept live via `ev:"session_errors"` pushes
   * — the same one-shot + push pairing `agents` uses.
   *
   * Deliberately NOT the same thing as `sessionStatuses` above: that map only
   * ever holds the sid(s) SessionView is actively subscribed to (DR-0020 §2.1
   * (a)), whereas this one carries *every* connected session that is currently
   * stopped, which is exactly what the sidebar needs to colour other sessions'
   * rows without a status subscription per visible peer. Always replaced whole
   * (the daemon sends the full list, never a delta), so a recovered session
   * simply stops appearing. */
  sessionErrors: Map<string, SessionApiError>;
  /** Most recent LLM gateway request per sid **for that session's main
   * conversation series**, relayed by the daemon (ev:"llm_requests") and read
   * by the prompt-cache ring. Subagent series (same sid, different prefix)
   * are dropped by the reducer — see there for why. Replaced whole on every
   * push — the daemon always sends the full non-expired set — so a session
   * whose window closed simply drops out. Empty forever on a daemon the
   * gateway does not post to, which is what makes the ring absent rather than
   * stuck at zero. */
  llmRequests: Map<string, LlmRequestInfo>;
  /** Every say the person has not read (ev:"say_unread", DR-0045 §7), oldest
   * first: which say bubbles in each session's Timeline are 🔔 with a 既読
   * button, and the unread 🔔 marker in the Sessions list. Replaced whole on
   * every push — the daemon always sends the full set. */
  unreadSays: readonly UnreadSay[];
  /** Every say of the sessions' subagents and teammates the daemon holds (ev:"agent_says",
   * DR-0050 §10), oldest first: drawn in the session's own Timeline at their
   * time. Whether one is unread is `unreadSays`'. Replaced whole on every push. */
  agentSays: readonly AgentSay[];
  /** The comments of the sessions a tab looks at (ev:"comments" /
   * ev:"comment", DR-0062 §10), by sid, then by cid, in the order made. A
   * session's whole set is replaced as it is looked at again, and one comment
   * as it changes (a deleted one is dropped). A session not looked at yet has
   * none here. */
  comments: ReadonlyMap<string, ReadonlyMap<string, CommentRecord>>;
  /** The thread states of those sessions (ev:"comments" /
   * ev:"comment_thread"), by sid, then by the thread's first cid. */
  commentThreads: ReadonlyMap<string, ReadonlyMap<string, ThreadState>>;
  /** The responses of those sessions marked read (ev:"comments"'s read_marks
   * / ev:"read_mark", DR-0068 §4), by sid: the uuids of their messages. */
  readMarks: ReadonlyMap<string, ReadonlySet<string>>;
  /** The FAB's drafts of those sessions not sent yet or not known to be
   * (ev:"comments"'s drafts / ev:"prompt_draft" / ev:"prompt_draft_removed",
   * DR-0062 §10, §15), by sid, then by id, in the order put. A sent one is
   * dropped (it is on its way to being gone). */
  promptDrafts: ReadonlyMap<string, ReadonlyMap<string, PromptDraftRecord>>;
  /** Every say and request for permission of a session, read or not
   * (notification_list, DR-0050 §5), by sid, oldest first: what the 🔔 and
   * 🔐 filters show of the ones outside the loaded window. Asked for each
   * time a filter is entered, and replaced whole by the answer. A session not
   * asked yet has none here. */
  notificationLists: ReadonlyMap<
    string,
    { says: readonly SessionSay[]; permits: readonly SessionPermit[] }
  >;
  /** Every session's bookmarks (ev:"bookmarks", DR-0058): the uuids of the
   * rows the person bookmarked, by sid, in the order set. Replaced whole on
   * every push; a session with none is not here. */
  bookmarks: ReadonlyMap<string, readonly string[]>;
  /** The rows of a session's bookmarks as its transcript has them
   * (bookmark_rows, DR-0058), by sid, in file order: what the ⭐ filter shows
   * of the ones outside the loaded window. Asked for each time the filter is
   * entered (and when the session's bookmarks change under it), and replaced
   * whole by the answer. */
  bookmarkRows: ReadonlyMap<string, readonly BookmarkRow[]>;
  /** The rows of a session's transcript that may be the person's prompts
   * (prompt_rows, DR-0058 §11), by sid, in file order: what the 👤 filter
   * shows of the ones outside the loaded window. Asked for each time the
   * filter is entered, and replaced whole by the answer. */
  promptRows: ReadonlyMap<string, readonly BookmarkRow[]>;
  /** The requests for permission the person has not acted on
   * (ev:"permit_state", DR-0040 §5), oldest first: which permission bubbles
   * show 🔐, and the unread 🔐 marker in the Sessions list. The requests
   * themselves are the `permit` calls in the transcripts. Replaced whole on
   * every push. */
  permitUnread: readonly UnreadPermit[];
  /** The requests whose permission the person copied with まとめて許可, by
   * their tool_use id (ev:"permit_state", DR-0040 §7): which bubbles show
   * 許可済み. Replaced whole on every push. */
  permitGranted: readonly string[];
  /** What became of each item of each request (ev:"permit_state", DR-0040
   * §4): run (a command ran, a project permission was applied) or dismiss
   * (やらない), by the request, the item's kind and place. Which buttons of a
   * bubble's items show 実行済み, 適用済み or やらない. Replaced whole on
   * every push. */
  permitMarks: readonly PermitItemMark[];
  /** The rules the daemon writes for each project permission of each
   * request (ev:"permit_state", DR-0040 §12): the lines a bubble's settings
   * section shows. Replaced whole on every push. */
  permitRuleSets: readonly PermitRuleSet[];
  /** The intents and commands the person took the ✅ off, by permitItemKey:
   * every item starts picked for まとめて許可 to copy (DR-0040 §8),
   * and the rest are. The tab's own: another tab, or this one
   * reloaded, has every item picked. */
  permitUnpicked: ReadonlySet<string>;
  /** The 「! で実行」 of the permission bubbles that are running or have
   * ended (DR-0040 §11), by permitBangKey: here rather than in the button,
   * so that a bubble drawn again (the Timeline rebuilding the row after it)
   * keeps them. The tab's own: another tab, or this one reloaded, has none. */
  permitBangRuns: ReadonlyMap<string, PermitBangRun>;
  /** What the overrides put on each session's main-thread requests (DR-0041
   * §5), by session id: replaced whole by the subscribe-time set
   * (ev:"request_overrides"), and one override of one session at a time
   * (ev:"request_override") as its values change. Every tab gets the same
   * pushes, so every tab shows the same. */
  requestOverrides: ReadonlyMap<string, RequestOverrideState>;
  /** Session bookmarks (DR-0021 §2.4/§3.2, SS-Q2=a), keyed by the session's
   * cwd: one entry per bookmarked directory, holding the record frozen when it
   * was bookmarked (SessionBookmark, the webui's own stored shape). Which sessions a bookmark lists is derived at render time
   * (sessionBookmarkRows) from this and the live peers.
   * Source of truth is webui localStorage, NOT the daemon — main.tsx hydrates
   * this from `parseSessionBookmarks(localStorage...)` once at startup
   * (`session-bookmarks/hydrated`) and persists it whenever a bookmark action — or a
   * `peers/loaded` / `agents/loaded` that repairs a stale record's repo/ws /
   * title, see refreshSessionBookmarksFromPeers and refreshSessionBookmarksFromAgents — replaces the
   * Map
   * (subscribe-driven effect; the reducer itself never touches localStorage,
   * DR-0005 §1). Search-origin bookmarks carry their jsonl `file`; arbitrary SessionView
   * bookmarks may not have a transcript, so SessionView uses the stored file only
   * as transcript capability evidence rather than treating every bookmark as one. */
  sessionBookmarks: Map<string, SessionBookmark>;
  connStatus: ConnStatus;
  /** サイドバーの表示状態。既定は表示、ハンバーガーが唯一の切り替え口
   * (画面共有で特定セッションだけ見せたいとき等に隠す)。
   * ウィンドウごとの状態なので sessionStorage のみに保存し、他ウィンドウや新規タブへ波及させない (`storage.ts`)。 */
  sidebarOpen: boolean;
  /** セッションのタブの左ペイン (Timeline のエージェントのリスト、Files の
   * ツリー) が在るか。サイドバーと同じく窓ごとの状態 (pane-trees.ts)。 */
  paneTreesOpen: PaneTreesOpen;
}

export function initialState(): AppState {
  return {
    peers: [],
    peersLoaded: false,
    agents: [],
    agentsLoaded: false,
    daemonInfo: null,
    hostClaudeVersion: null,
    daemonLogins: {},
    userscript: { saved: null, deviceEnabled: false, failure: null },
    projectAutoModes: new Map(),
    versionMismatch: null,
    hostTranslatorAvailable: false,
    plamoTranslateUrl: null,
    terminalGatewayUrl: null,
    llmUsageAvailable: false,
    llmUsageProbes: new Map(),
    llmStatsAvailable: false,
    llmStatusAvailable: false,
    llmStatus: null,
    sandboxAvailable: false,
    launchAvailable: false,
    sidebarPanel: initialSidebarPanel(),
    entryArrivedAnew: true,
    arrivalDialog: null,
    sidebar: EMPTY_SIDEBAR_URL,
    peerSortKey: initialPeerSortKey(),
    usageTab: "quota",
    usagePeriod: DEFAULT_STATS_PERIOD,
    usageDays: null,
    view: "home",
    currentTab: null,
    unknownPath: null,
    missingTarget: null,
    currentSid: null,
    currentAgent: null,
    timelinePosition: null,
    timelineFilter: null,
    timelineSeek: false,
    sessionTrees: new Map(),
    sessionStatuses: new Map(),
    sessionErrors: new Map(),
    llmRequests: new Map(),
    unreadSays: [],
    agentSays: [],
    comments: new Map(),
    commentThreads: new Map(),
    readMarks: new Map(),
    promptDrafts: new Map(),
    notificationLists: new Map(),
    bookmarks: new Map(),
    bookmarkRows: new Map(),
    promptRows: new Map(),
    permitUnread: [],
    permitGranted: [],
    permitMarks: [],
    permitRuleSets: [],
    permitUnpicked: new Set(),
    permitBangRuns: new Map(),
    requestOverrides: new Map(),
    sessionBookmarks: new Map(),
    connStatus: "connecting",
    sidebarOpen: initialSidebarOpen(),
    paneTreesOpen: initialPaneTreesOpen(layoutNarrow()),
  };
}

export type Action =
  | { type: "conn/status"; status: ConnStatus }
  | { type: "peers/loaded"; peers: readonly PeerInfo[] }
  // Both the one-shot `op:"agents"` reply (initial paint) and the pushed
  // `ev:"agents"` stream event (subsequent changes) fold in here — the
  // reducer just replaces the list either way, same as peers/loaded.
  | { type: "agents/loaded"; agents: readonly AgentInfo[] }
  // Both the one-shot `op:"session_errors"` reply and the pushed
  // `ev:"session_errors"` stream event fold in here (same pairing as
  // agents/loaded). The wire shape is a flat list keyed by `sid`; the reducer
  // is the one place that turns it into the by-sid Map the sidebar looks rows
  // up in, so ws.ts stays a verbatim relay.
  | { type: "session-errors/loaded"; errors: readonly SessionErrorEntry[] }
  // Full replacement, same as session-errors/loaded: the daemon sends the
  // whole non-expired set on both the live push and the subscribe catch-up.
  | { type: "llm-requests/loaded"; requests: readonly LlmRequestInfo[] }
  // Full replacement, same as llm-requests/loaded (ev:"say_unread").
  | { type: "say-unread/loaded"; says: readonly UnreadSay[] }
  | { type: "agent-says/loaded"; says: readonly AgentSay[] }
  // A session's comments and thread states, whole (ev:"comments"), one
  // comment as it is now (ev:"comment"), and one thread's state
  // (ev:"comment_thread").
  | {
      type: "comments/loaded";
      sid: string;
      comments: readonly CommentRecord[];
      threads: readonly ThreadState[];
      drafts: readonly PromptDraftRecord[];
      readMarks: readonly ReadMark[];
    }
  | { type: "comment/changed"; comment: CommentRecord }
  // One response's read mark as it is now (ev:"read_mark", DR-0068 §4).
  | { type: "read-mark/changed"; mark: ReadMark }
  // A FAB's draft as it is now (ev:"prompt_draft"), and one whose record went
  // (ev:"prompt_draft_removed").
  | { type: "prompt-draft/changed"; draft: PromptDraftRecord }
  | { type: "prompt-draft/removed"; sid: string; id: string }
  | { type: "comment-thread/changed"; thread: ThreadState }
  | {
      type: "notification-list/loaded";
      sid: string;
      says: readonly SessionSay[];
      permits: readonly SessionPermit[];
    }
  | {
      type: "bookmarks/loaded";
      sessions: readonly { session_id: string; uuids: readonly string[] }[];
    }
  | { type: "bookmark-rows/loaded"; sid: string; rows: readonly BookmarkRow[] }
  | { type: "prompt-rows/loaded"; sid: string; rows: readonly BookmarkRow[] }
  | {
      type: "permit-state/loaded";
      unread: readonly UnreadPermit[];
      granted: readonly string[];
      marks: readonly PermitItemMark[];
      rules: readonly PermitRuleSet[];
    }
  // ✔️ of an intent or a command: picked (✅) for まとめて許可, or not.
  | { type: "permit-item/picked"; key: string; picked: boolean }
  // A 「! で実行」 was pressed (running), or the session did not take it
  // (withdrawn: back to none, unless its command has ended meanwhile).
  | { type: "permit-bang/started"; key: string; sid: string; command: string }
  | { type: "permit-bang/withdrawn"; key: string }
  // ev:"bash_command_ended": the runs of that session and command end.
  | { type: "bash-command/ended"; sid: string; command: string }
  | {
      type: "request-overrides/loaded";
      sessions: readonly ({ session_id: string } & RequestOverrideState)[];
    }
  | {
      type: "request-overrides/changed";
      sid: string;
      target: RequestOverrideTarget;
      values: RequestValues;
    }
  | {
      type: "daemon-info/loaded";
      version: string;
      protocol?: ProtocolVersion;
      exe?: string;
      home?: string;
      webuiUrls?: readonly string[];
      /** The connected daemon's `claude_version`; absent when it holds none,
       * which clears what a previous connection said. */
      claudeVersion?: ObservedClaudeVersion;
    }
  // The daemon re-read this host's Claude Code version (ev:"claude_version",
  // or the reply to this tab's own claude_update).
  | { type: "claude-version/observed"; observed: ObservedClaudeVersion }
  // The logins of a hello or ping reply (replacing what an earlier connection
  // said), or the current login of an ev:"current_login" push.
  | { type: "daemon-logins/loaded"; logins: DaemonLogins }
  | { type: "current-login/observed"; current_login?: DaemonLogins["current_login"] }
  // Whether the daemon holds a userscript (DR-0057 §2).
  | { type: "userscript/saved"; saved: boolean }
  | { type: "project-auto-mode/loaded"; key: string; project: AutoModeSections }
  // This browser's switch (DR-0057 §3), as it was written to localStorage.
  | { type: "userscript/device"; enabled: boolean }
  // The userscript did not load or threw (DR-0057 §4); `null` closes the
  // notice.
  | { type: "userscript/failure"; message: string | null }
  // 自動リロードを見送った不一致だけが届く (リロードした場合はページごと
  // 消えるので dispatch する意味がない)。`null` は解消 — 再接続先の daemon が
  // bundle と揃っていれば導線を引っ込める。
  | { type: "version-mismatch/detected"; mismatch: VersionMismatch | null }
  | { type: "translator/availability"; host: boolean }
  | { type: "translator/plamo"; url: string | null }
  | { type: "terminal-gateway/loaded"; url: string | null }
  | { type: "llm-usage/availability"; available: boolean }
  | { type: "llm-stats/availability"; available: boolean }
  | { type: "llm-status/availability"; available: boolean }
  // Whole-report replacement, whichever way it arrived (the `llm_status`
  // answer or the daemon's ev:"llm_status" push): the gateway reports the
  // state of every configured service every time, so a service that stopped
  // being reported has stopped being configured.
  | { type: "llm-status/loaded"; report: LlmStatusReport }
  | { type: "sandbox/availability"; available: boolean }
  | { type: "launch/availability"; available: boolean }
  | { type: "peers/sort-key"; key: PeerSortKey }
  | { type: "llm-usage/probed"; records: ReadonlyMap<string, ProbeRecord> }
  // path と `sb.*` は 1 つの URL の別々の名前空間で、遷移のたびに両方が
  // 届く (navigation.ts の apply)。
  | {
      type: "locator/changed";
      locator: Locator;
      sidebar: SidebarUrlState;
      /** Whether the URL's entry was newly reached (a push or a replace), not
       * by 戻る / 進む or a reload (navigation.ts `currentEntryIsNewArrival`).
       * Left out: newly reached. */
      arrivedAnew?: boolean;
      /** The dialog the navigation asked to open where it arrives
       * (navigation.ts `openStatusDialog`). Left out: none. */
      dialog?: ArrivalDialog;
    }
  // The dialog the arrival opened was closed, or sent what it holds: it is
  // not opened again for the entry.
  | { type: "arrival-dialog/settled" }
  | { type: "sidebar-panel/set"; panel: SidebarPanelKind | null }
  | { type: "navigation/missing"; target: MissingTarget | null }
  | { type: "sidebar/set"; open: boolean }
  | { type: "pane-tree/set"; pane: PaneTree; open: boolean }
  | { type: "fs/dir-toggled"; sid: string; path: string }
  // Additive-only counterpart of fs/dir-toggled: opens every listed path and
  // never closes one, so the auto-expand that reveals a selected file cannot
  // collapse a directory the user opened by hand.
  | { type: "fs/dirs-expanded"; sid: string; paths: readonly string[] }
  // entries on success, error on fs_list failure — never both (mirrors
  // fs/file-loaded's success/error split one line below).
  | {
      type: "fs/dir-loaded";
      sid: string;
      path: string;
      entries?: readonly FsEntry[];
      error?: string;
    }
  // `generation` pairs each answer with its request (request-generation.ts):
  // file-loaded applies only while the cached file still waits on the same
  // generation file-loading recorded.
  | { type: "fs/file-loading"; sid: string; path: string; generation: number }
  | {
      type: "fs/file-loaded";
      sid: string;
      path: string;
      generation: number;
      response?: FsReadResponse;
      error?: string;
      errorCode?: string;
    }
  // In-place content/lock update for a file already "loaded" — the preview
  // task-list toggle writes the flipped source straight into the cached
  // response instead of refetching, so the view updates without the
  // loading→loaded cycle that would remount the preview and lose scroll
  // position. Ignored unless the cached file is this exact path in "loaded"
  // state, so a late-arriving patch can't resurrect a navigated-away file.
  | {
      type: "fs/file-patched";
      sid: string;
      path: string;
      content: string;
      /** post-write lock tokens; omitted when the patch is a local rollback
       * (no write happened, so the tokens on file are still current). */
      mtime?: string;
      size?: number;
    }
  // Both start a transcript_read and record its generation; `timeline/loaded`
  // applies only with the generation recorded last (request-generation.ts).
  // "resyncing" is the background catch-up for `needsResync`, which keeps the
  // pane on screen instead of flipping it to "loading".
  | { type: "timeline/loading"; sid: string; generation: number }
  | { type: "timeline/resyncing"; sid: string; generation: number }
  | { type: "timeline/fork-origin"; sid: string; origin: ForkOrigin | null }
  | {
      type: "timeline/search-changed";
      sid: string;
      search: { queryText: string; caseSensitive: boolean; regex: boolean };
    }
  | {
      type: "session-search/opened";
      hit: SessionSearchHit;
      search: { queryText: string; caseSensitive: boolean; regex: boolean };
    }
  // "replace" (initial load / refresh, before omitted) discards the cache and
  // takes the response as-is; "prepend" (older-page load) splices the older
  // lines in front of what's cached; "append" (an `after` read from the
  // cache's end) adds what was written since behind it — see
  // applyTimelineLoaded for the offset bookkeeping each mode implies. error
  // XOR response, never both.
  | {
      type: "timeline/loaded";
      sid: string;
      generation: number;
      mode: "replace" | "prepend" | "append";
      response?: TranscriptReadResponse;
      error?: string;
    }
  // Live-tail push (DR-0009 addendum, transcript_subscribe): relayed
  // verbatim from ws.ts's `ev:"transcript"` handler. See applyTimelineTail
  // for the contiguity check that decides whether it's actually appended.
  | {
      type: "timeline/tail";
      sid: string;
      /** The agent whose transcript the lines are of (DR-0025 §4); absent
       * for the session's own. */
      agent?: AgentRef;
      lines: readonly string[];
      start: number;
      end: number;
      size: number;
    }
  // A subscribe's reply (transcript_subscribe): the size its events start
  // from. A cache that ends before it missed what was written between its read
  // and the subscribe, which no event will carry: see applyTimelineBehind.
  | {
      type: "timeline/subscribed";
      sid: string;
      /** The agent whose transcript was subscribed (DR-0025 §4); absent for
       * the session's own. */
      agent?: AgentRef;
      size: number;
    }
  // Drops the cached transcript of sessions whose SessionView has been
  // evicted from App's LRU (see session-view-cache.ts's
  // evictedSessionViewSids for why the transcript specifically, and why the
  // rest of the tree stays). Resets each sid's TimelineState to its initial
  // "idle" shape rather than deleting the tree, so a revisit takes the same
  // first-visit path as a session that was never opened.
  | { type: "timeline/evicted"; sids: string[] }
  // Folded status snapshot (DR-0020 Phase 1/2): dispatched both from
  // sessionStatusSubscribe's resolved response (initial paint) and from
  // ws.ts's `ev:"session_status"` push handler (every later recompute) —
  // always a full replace of the sid's entry, never a partial merge (the
  // daemon always sends the whole recomputed snapshot, see
  // SessionStatusStreamEvent's doc comment in protocol/src/index.ts).
  | { type: "session-status/loaded"; sid: string; snapshot: SessionStatusSnapshot }
  // Dispatched when SessionView stops following the sid's status (tab switched
  // away from Files/Status/Timeline, session switched, connection lost, or
  // unmount) and when a subscribe is refused — drops the cached snapshot so a
  // stale (no-longer-live) badge/mini-panel/Status tab can't linger past the
  // unsubscribe. A subscribe made again for the same sid while following it
  // keeps the snapshot until its answer replaces it. Matches sessionStatuses'
  // "absence = not subscribed" contract (see AppState's doc comment).
  | { type: "session-status/cleared"; sid: string }
  // Session bookmarks (DR-0021 §2.4/§3.2). "hydrated" is a full replace, fired
  // once at startup from main.tsx after reading localStorage — never
  // dispatched again afterward. Every action keys on the bookmark's cwd.
  // "toggled" is the bookmark buttons' action; "removed" is the sidebar Bookmarks
  // section's unbookmark, by bookmark key.
  | { type: "session-bookmarks/hydrated"; bookmarks: readonly SessionBookmark[] }
  | { type: "session-bookmarks/added"; bookmark: SessionBookmark }
  | { type: "session-bookmarks/removed"; key: string }
  | { type: "session-bookmarks/toggled"; bookmark: SessionBookmark };

/** セッションが終了したか: peers と agents の行の両方を受け取り、どちらにも
 * セッションが居ない。どちらかが未着の間は終了としない (動作中のセッションを
 * 開いた直後に、終了したセッションの表示が一瞬出ないようにする)。 */
export function sessionEnded(state: AppState, sid: string): boolean {
  return (
    state.peersLoaded &&
    state.agentsLoaded &&
    !state.peers.some((peer) => peer.sid === sid) &&
    !state.agents.some((agent) => agent.sessionId === sid)
  );
}

/** Which session the sidebar's SessionList highlights as "active".
 * `currentSid` outlives a switch to a view that names no session (the top
 * page, usage, catalog) so the session's per-view state stays cached, so the
 * highlight follows `state.view` rather than reading `currentSid` directly.
 * Active for both "session" (Files tab) and "timeline" views, since
 * SessionRowItem's href picks whichever of the two a row leads to and both
 * represent "this session is selected". */
export function selectedSid(state: AppState): string | null {
  return state.view === "session" || state.view === "timeline" ? state.currentSid : null;
}

function newTimelineState(): TimelineState {
  return {
    status: "idle",
    lines: [],
    start: 0,
    end: 0,
    size: 0,
    atStart: false,
  };
}

function newSessionTree(): SessionTreeState {
  return {
    dirs: new Map(),
    dirErrors: new Map(),
    expanded: new Set(),
    selectedPath: null,
    selectedLineRange: null,
    selectedFrom: null,
    selectedSection: null,
    selectedEdit: false,
    file: null,
    timeline: newTimelineState(),
    timelineSearch: { ...DEFAULT_TIMELINE_SEARCH },
  };
}

/** Copy-on-write session-tree lookup: returns [tree, treesMapWithThatTree]. */
function withSessionTree(
  trees: Map<string, SessionTreeState>,
  sid: string,
): [SessionTreeState, Map<string, SessionTreeState>] {
  const existing = trees.get(sid) ?? newSessionTree();
  const next = new Map(trees);
  next.set(sid, existing);
  return [existing, next];
}

/** Fold a URL-locator change into which top-level view is shown and which
 * session(+path) it points at. This only records *what's selected*; it
 * doesn't fetch anything — FileTree/FileViewer/Timeline own the
 * fs_list/fs_read/transcript_read round trips their own useEffects trigger
 * off `currentSid`/`selectedPath`/`timeline.status` (DR-0005 §1: reducer
 * stays pure, effects live in components/ws.ts). */
function agentRefKey(agent: AgentRef | null | undefined): string {
  if (!agent) return "";
  return `${agent.runId ?? ""}|${agent.agentId ?? ""}|${agent.teammate ?? ""}|${agent.agyid ?? ""}`;
}

function applyLocatorChanged(state: AppState, locator: Locator): AppState {
  if (locator.view === "unknown") {
    return {
      ...state,
      unknownPath: locator.pathname,
      timelinePosition: null,
      timelineFilter: null,
      timelineSeek: false,
    };
  }
  if (locator.view === "session-root") return state;
  if (locator.view === "catalog") {
    // Same detour posture as the usage screen: the selection is left alone so
    // the sidebar still shows where the reader came from and back returns to a
    // live view.
    return {
      ...state,
      view: "catalog",
      currentTab: null,
      unknownPath: null,
      missingTarget: null,
      currentAgent: null,
      timelinePosition: null,
      timelineFilter: null,
      timelineSeek: false,
    };
  }
  if (locator.view === "usage") {
    // Leaves currentSid alone: the usage screen is a detour, and
    // keeping the selection means the sidebar still shows where the user came
    // from and the back button returns to a live view.
    return {
      ...state,
      view: "usage",
      usageTab: locator.tab,
      // The span survives a hop to the quota tab and back, so returning to
      // spend lands on what was being read rather than resetting.
      ...(locator.tab === "stats" ? { usagePeriod: locator.period, usageDays: locator.days } : {}),
      currentTab: null,
      unknownPath: null,
      missingTarget: null,
      currentAgent: null,
      timelinePosition: null,
      timelineFilter: null,
      timelineSeek: false,
    };
  }
  if (locator.view === "home") {
    // Leaves currentSid alone, as the usage screen does.
    return {
      ...state,
      view: "home",
      currentTab: null,
      unknownPath: null,
      missingTarget: null,
      currentAgent: null,
      timelinePosition: null,
      timelineFilter: null,
      timelineSeek: false,
    };
  }
  if (locator.view === "timeline") {
    // Ensures a tree (and its nested idle TimelineState) exists so Timeline's
    // effect has something to read on first visit — same reasoning as the
    // session/path branch below, just without a selectedPath to set.
    let [, sessionTrees] = withSessionTree(state.sessionTrees, locator.sid);
    const nextAgent = locator.agent ?? null;
    // DR-0025 §6: agent ref switch invalidates the timeline byte-cache
    // (different underlying jsonl file). Reset the sid's TimelineState so
    // Timeline's initial-load effect refetches with the new agent params. The
    // fresh state carries no generation, so a read still in flight for the
    // previous agent is dropped when it answers.
    if (agentRefKey(state.currentAgent) !== agentRefKey(nextAgent)) {
      const tree = sessionTrees.get(locator.sid);
      if (tree) {
        sessionTrees = new Map(sessionTrees);
        sessionTrees.set(locator.sid, { ...tree, timeline: newTimelineState() });
      }
    }
    return {
      ...state,
      view: "timeline",
      currentTab: "timeline",
      unknownPath: null,
      missingTarget: null,
      currentSid: locator.sid,
      currentAgent: nextAgent,
      timelinePosition: locator.position ?? "head",
      timelineFilter: locator.agent ? null : (locator.filter ?? null),
      timelineSeek: !locator.agent && locator.seek === true,
      sessionTrees,
    };
  }
  let [tree, sessionTrees] = withSessionTree(state.sessionTrees, locator.sid);
  const selectedLineRange = locator.lineRange ?? null;
  const selectedFrom = locator.from ?? null;
  const selectedSection = locator.section ?? null;
  const selectedEdit = locator.edit === true;
  if (
    tree.selectedPath !== locator.path ||
    tree.selectedLineRange?.start !== selectedLineRange?.start ||
    tree.selectedLineRange?.end !== selectedLineRange?.end ||
    tree.selectedFrom !== selectedFrom ||
    tree.selectedSection !== selectedSection ||
    tree.selectedEdit !== selectedEdit
  ) {
    tree = {
      ...tree,
      selectedPath: locator.path,
      selectedLineRange,
      selectedFrom,
      selectedSection,
      selectedEdit,
    };
    sessionTrees = new Map(sessionTrees);
    sessionTrees.set(locator.sid, tree);
  }
  return {
    ...state,
    view: "session",
    currentTab: locator.tab ?? "files",
    unknownPath: null,
    missingTarget: null,
    currentSid: locator.sid,
    currentAgent: null,
    timelinePosition: null,
    timelineFilter: null,
    timelineSeek: false,
    sessionTrees,
  };
}

/** Fold `timeline/loaded` into the sid's cached TimelineState (DR-0009). Two
 * merge modes, matching the two calls components/timeline/useTranscriptLoader.ts makes:
 *  - "replace" (before omitted: initial load or the "更新" refresh button)
 *    discards whatever was cached and takes the response as the new tail.
 *  - "prepend" ("older を読み込む": before = current `start`) splices the
 *    older page in front of the cached lines. `end` deliberately keeps the
 *    *previous* value rather than the response's own `end` — this page's
 *    `end` describes where *this older batch* stops (at/around the old
 *    `start`), not how far into the file we've read overall, which is still
 *    bounded by the last tail read. `start` moves back to the response's
 *    `start`, becoming the new "how far back have we loaded" boundary for any
 *    further "older" page. */
function applyTimelineLoaded(
  state: AppState,
  action: Extract<Action, { type: "timeline/loaded" }>,
): AppState {
  // Only the answer to the request recorded last: anything else was asked for
  // a different agent, or before a refresh / eviction that superseded it.
  if (state.sessionTrees.get(action.sid)?.timeline.generation !== action.generation) return state;
  const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
  if (action.error !== undefined) {
    sessionTrees.set(action.sid, {
      ...tree,
      timeline: { ...tree.timeline, status: "error", error: action.error },
    });
    return { ...state, sessionTrees };
  }
  const res = action.response;
  if (!res) return state; // unreachable: loaded always carries error xor response
  const prev = tree.timeline;
  if (action.mode === "append") {
    // Continues the cache only from where it ends. A live-tail push that
    // moved `end` while the read was in flight leaves the read behind it:
    // flag a resync, which reads again from the new end.
    if (prev.status !== "loaded" || res.start !== prev.end) {
      sessionTrees.set(action.sid, { ...tree, timeline: { ...prev, needsResync: true } });
      return { ...state, sessionTrees };
    }
    const timeline: TimelineState = {
      status: "loaded",
      lines: [...prev.lines, ...res.lines],
      start: prev.start,
      end: res.end,
      size: res.size,
      atStart: prev.atStart,
      generation: action.generation,
    };
    sessionTrees.set(action.sid, { ...tree, timeline });
    return { ...state, sessionTrees };
  }
  const lines = action.mode === "prepend" ? [...res.lines, ...prev.lines] : res.lines;
  const timeline: TimelineState = {
    status: "loaded",
    lines,
    start: res.start,
    end: action.mode === "prepend" ? prev.end : res.end,
    size: res.size,
    atStart: res.start === 0,
    generation: action.generation,
  };
  sessionTrees.set(action.sid, { ...tree, timeline });
  return { ...state, sessionTrees };
}

/** Fold a `timeline/tail` live-tail push into the sid's cached TimelineState
 * (DR-0009 addendum). Only appended when contiguous with what's cached
 * (`action.start === tree.timeline.end`) and the cache is actually
 * "loaded" — a subscribe response can start delivering before the initial
 * transcript_read lands, or the tail's `start` can land mid-gap after a
 * "load older" page (whose `end` deliberately doesn't move, see
 * applyTimelineLoaded). Still "loaded" but non-contiguous (the gap case, not
 * the not-loaded-yet case) sets `needsResync` instead of just dropping the
 * push — without it the daemon's tail cursor and this cache's `end` diverge
 * permanently (every later push's `start` keeps tracking the daemon's
 * cursor, never this cache's stale `end` again), so live tail would go
 * silent until a manual "更新" click. The resync effect in components/timeline/useTranscriptLoader.ts reads
 * `needsResync` and issues the background re-read that clears it (via the
 * next `timeline/loaded`, which constructs a fresh TimelineState with no
 * `needsResync` field at all). While a resync is already flagged, further
 * pushes are dropped without re-flagging (`prev.needsResync` guard) so the
 * effect isn't re-triggered on every subsequent push before its own re-read
 * lands. */
function applyTimelineTail(
  state: AppState,
  action: Extract<Action, { type: "timeline/tail" }>,
): AppState {
  // The sid's cache holds one transcript: the agent's the locator names for
  // the current sid (applyLocatorChanged resets it when that changes), the
  // session's own otherwise. Lines of another (a push still in flight from
  // the Timeline shown before) are not this cache's, and their offsets say
  // nothing about it.
  const cached = action.sid === state.currentSid ? state.currentAgent : null;
  if (agentRefKey(action.agent ?? null) !== agentRefKey(cached)) return state;
  const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
  const prev = tree.timeline;
  if (prev.status !== "loaded" || prev.needsResync) return state;
  if (action.start !== prev.end) {
    const timeline: TimelineState = { ...prev, needsResync: true };
    sessionTrees.set(action.sid, { ...tree, timeline });
    return { ...state, sessionTrees };
  }
  const timeline: TimelineState = {
    ...prev,
    lines: [...prev.lines, ...action.lines],
    end: action.end,
    size: action.size,
  };
  sessionTrees.set(action.sid, { ...tree, timeline });
  return { ...state, sessionTrees };
}

/** A subscribe answered with the size its events start from: a cache of the
 * same transcript that is loaded and ends before it is behind by what was
 * written between its read and the subscribe, which no event carries, so it
 * is flagged `needsResync` (the loader reads on from its `end`, as for a
 * push that does not line up). */
function applyTimelineSubscribed(
  state: AppState,
  action: Extract<Action, { type: "timeline/subscribed" }>,
): AppState {
  const cached = action.sid === state.currentSid ? state.currentAgent : null;
  if (agentRefKey(action.agent ?? null) !== agentRefKey(cached)) return state;
  const tree = state.sessionTrees.get(action.sid);
  const prev = tree?.timeline;
  if (tree === undefined || prev === undefined) return state;
  if (prev.status !== "loaded" || prev.needsResync || action.size <= prev.end) return state;
  const sessionTrees = new Map(state.sessionTrees);
  sessionTrees.set(action.sid, { ...tree, timeline: { ...prev, needsResync: true } });
  return { ...state, sessionTrees };
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "conn/status":
      return { ...state, connStatus: action.status };
    case "peers/loaded":
      return {
        ...state,
        peers: action.peers,
        peersLoaded: true,
        // A connected session is the authority on its own repo/ws, so this is
        // where a bookmark frozen with a worse pair gets repaired — see
        // refreshSessionBookmarksFromPeers, which returns the same Map (no persist) when
        // every bookmark already agrees with its live peer.
        sessionBookmarks: refreshSessionBookmarksFromPeers(state.sessionBookmarks, action.peers),
      };
    case "agents/loaded":
      return {
        ...state,
        agents: action.agents,
        agentsLoaded: true,
        // Same repair as peers/loaded, for the field this stream is the source
        // of: a session's title (the agents row's name, what /rename
        // sets). See refreshSessionBookmarksFromAgents.
        sessionBookmarks: refreshSessionBookmarksFromAgents(state.sessionBookmarks, action.agents),
      };
    case "session-errors/loaded":
      return {
        ...state,
        sessionErrors: new Map(action.errors.map(({ sid, ...error }) => [sid, error])),
      };
    case "say-unread/loaded":
      return { ...state, unreadSays: action.says };
    case "agent-says/loaded":
      return { ...state, agentSays: action.says };
    case "comments/loaded":
      return {
        ...state,
        comments: new Map(state.comments).set(
          action.sid,
          new Map(action.comments.map((comment) => [comment.cid, comment] as const)),
        ),
        commentThreads: new Map(state.commentThreads).set(
          action.sid,
          new Map(action.threads.map((thread) => [thread.root, thread] as const)),
        ),
        readMarks: new Map(state.readMarks).set(
          action.sid,
          new Set(action.readMarks.flatMap((mark) => (mark.read ? [mark.uuid] : []))),
        ),
        promptDrafts: new Map(state.promptDrafts).set(
          action.sid,
          new Map(
            action.drafts.flatMap((draft) =>
              draft.status === "sent" ? [] : [[draft.id, draft] as const],
            ),
          ),
        ),
      };
    case "prompt-draft/changed": {
      const { draft } = action;
      const held = new Map(state.promptDrafts.get(draft.session_id));
      if (draft.status === "sent") held.delete(draft.id);
      else held.set(draft.id, draft);
      return { ...state, promptDrafts: new Map(state.promptDrafts).set(draft.session_id, held) };
    }
    case "prompt-draft/removed": {
      const held = state.promptDrafts.get(action.sid);
      if (held === undefined || !held.has(action.id)) return state;
      const next = new Map(held);
      next.delete(action.id);
      return { ...state, promptDrafts: new Map(state.promptDrafts).set(action.sid, next) };
    }
    case "comment/changed": {
      const { comment } = action;
      const sid = comment.session_id;
      const held = new Map(state.comments.get(sid));
      if (comment.author === "user" && comment.status === "deleted") held.delete(comment.cid);
      else held.set(comment.cid, comment);
      return { ...state, comments: new Map(state.comments).set(sid, held) };
    }
    case "read-mark/changed": {
      const { mark } = action;
      const held = state.readMarks.get(mark.session_id);
      if ((held?.has(mark.uuid) ?? false) === mark.read) return state;
      const next = new Set(held);
      if (mark.read) next.add(mark.uuid);
      else next.delete(mark.uuid);
      return { ...state, readMarks: new Map(state.readMarks).set(mark.session_id, next) };
    }
    case "comment-thread/changed": {
      const { thread } = action;
      const sid = thread.session_id;
      return {
        ...state,
        commentThreads: new Map(state.commentThreads).set(
          sid,
          new Map(state.commentThreads.get(sid)).set(thread.root, thread),
        ),
      };
    }
    case "notification-list/loaded":
      return {
        ...state,
        notificationLists: new Map(state.notificationLists).set(action.sid, {
          says: action.says,
          permits: action.permits,
        }),
      };
    case "bookmarks/loaded":
      return {
        ...state,
        bookmarks: new Map(action.sessions.map((session) => [session.session_id, session.uuids])),
      };
    case "bookmark-rows/loaded":
      return { ...state, bookmarkRows: new Map(state.bookmarkRows).set(action.sid, action.rows) };
    case "prompt-rows/loaded":
      return { ...state, promptRows: new Map(state.promptRows).set(action.sid, action.rows) };
    case "permit-state/loaded":
      return {
        ...state,
        permitUnread: action.unread,
        permitGranted: action.granted,
        permitMarks: action.marks,
        permitRuleSets: action.rules,
      };
    case "permit-item/picked": {
      if (state.permitUnpicked.has(action.key) !== action.picked) return state;
      const permitUnpicked = new Set(state.permitUnpicked);
      if (action.picked) permitUnpicked.delete(action.key);
      else permitUnpicked.add(action.key);
      return { ...state, permitUnpicked };
    }
    case "permit-bang/started":
      return {
        ...state,
        permitBangRuns: new Map(state.permitBangRuns).set(action.key, {
          kind: "running",
          sid: action.sid,
          command: action.command,
        }),
      };
    case "permit-bang/withdrawn": {
      // The reply can come after the command's row: a command that ended
      // has run, whatever the reply said.
      if (state.permitBangRuns.get(action.key)?.kind !== "running") return state;
      const permitBangRuns = new Map(state.permitBangRuns);
      permitBangRuns.delete(action.key);
      return { ...state, permitBangRuns };
    }
    case "bash-command/ended": {
      const permitBangRuns = endPermitBangRuns(state.permitBangRuns, action.sid, action.command);
      return permitBangRuns === state.permitBangRuns ? state : { ...state, permitBangRuns };
    }
    case "request-overrides/loaded":
      return {
        ...state,
        requestOverrides: new Map(
          action.sessions.map(({ session_id, session, once }) => [session_id, { session, once }]),
        ),
      };
    case "request-overrides/changed": {
      const none = { model: null, effort: null };
      const held = state.requestOverrides.get(action.sid) ?? { session: none, once: none };
      const requestOverrides = new Map(state.requestOverrides);
      requestOverrides.set(
        action.sid,
        action.target === "session"
          ? { ...held, session: action.values }
          : { ...held, once: action.values },
      );
      return { ...state, requestOverrides };
    }
    case "llm-requests/loaded":
      return {
        ...state,
        // Only the session's main series: a subagent runs under the same sid
        // with its own system prompt, so its cache window is a different one
        // and must not move the session's ring. Keeping just the main entry
        // also keeps this map one-per-sid, which is how every reader indexes
        // it. Nothing displays subagent series today; showing them would be a
        // reducer change, not a protocol one (the daemon sends them already).
        llmRequests: new Map(action.requests.filter((r) => r.main).map((r) => [r.session_id, r])),
      };
    case "daemon-info/loaded":
      return {
        ...state,
        daemonInfo: {
          version: action.version,
          ...(action.protocol !== undefined ? { protocol: action.protocol } : {}),
          exe: action.exe,
          home: action.home,
          webuiUrls: action.webuiUrls,
        },
        hostClaudeVersion: action.claudeVersion ?? null,
      };
    case "claude-version/observed": {
      // A push and this tab's own reply carry the same reading; an older
      // reading arriving late does not replace a newer one.
      const held = state.hostClaudeVersion;
      if (held !== null && held.at > action.observed.at) return state;
      return { ...state, hostClaudeVersion: action.observed };
    }
    case "daemon-logins/loaded":
      return { ...state, daemonLogins: action.logins };
    case "current-login/observed":
      return {
        ...state,
        daemonLogins: withCurrentLogin(state.daemonLogins, action.current_login),
      };
    case "project-auto-mode/loaded": {
      const projectAutoModes = new Map(state.projectAutoModes);
      projectAutoModes.set(action.key, action.project);
      return { ...state, projectAutoModes };
    }
    case "userscript/saved":
      if (state.userscript.saved === action.saved) return state;
      return { ...state, userscript: { ...state.userscript, saved: action.saved } };
    case "userscript/device":
      if (state.userscript.deviceEnabled === action.enabled) return state;
      return { ...state, userscript: { ...state.userscript, deviceEnabled: action.enabled } };
    case "userscript/failure":
      return { ...state, userscript: { ...state.userscript, failure: action.message } };
    case "version-mismatch/detected": {
      // 再接続のたびに同じ不一致が再検出される。中身が同じなら state を
      // 据え置いて、立っている導線をそのまま使い回す。
      const next = action.mismatch;
      const current = state.versionMismatch;
      if (
        next?.daemonVersion === current?.daemonVersion &&
        next?.protocolChanged === current?.protocolChanged
      )
        return state;
      return { ...state, versionMismatch: next };
    }
    case "translator/availability":
      return { ...state, hostTranslatorAvailable: action.host };
    case "translator/plamo":
      return { ...state, plamoTranslateUrl: action.url };
    case "terminal-gateway/loaded":
      return { ...state, terminalGatewayUrl: action.url };
    case "llm-usage/availability":
      return { ...state, llmUsageAvailable: action.available };
    case "llm-stats/availability":
      return { ...state, llmStatsAvailable: action.available };
    case "llm-status/availability":
      // Clearing the report with the capability: a daemon that no longer has
      // a status endpoint has no report either, and leaving the last one up
      // would show a badge nothing can ever clear.
      return {
        ...state,
        llmStatusAvailable: action.available,
        ...(action.available ? {} : { llmStatus: null }),
      };
    case "llm-status/loaded":
      return { ...state, llmStatus: action.report };
    case "sandbox/availability":
      return { ...state, sandboxAvailable: action.available };
    case "launch/availability":
      return { ...state, launchAvailable: action.available };
    case "peers/sort-key":
      return { ...state, peerSortKey: action.key };
    // Merged rather than replaced: a probe that failed for one credential
    // still answered for the others, and dropping the ones it did not mention
    // would lose readings the failure says nothing about.
    case "llm-usage/probed": {
      if (action.records.size === 0) return state;
      const llmUsageProbes = new Map(state.llmUsageProbes);
      for (const [name, record] of action.records) llmUsageProbes.set(name, record);
      return { ...state, llmUsageProbes };
    }
    case "locator/changed": {
      const next = applyLocatorChanged(state, action.locator);
      return {
        ...next,
        // 同値なら前の参照を残す (sameSidebarState 参照) — フォームの seed は
        // この参照が変わった時だけやり直す。
        sidebar: sameSidebarState(state.sidebar, action.sidebar) ? state.sidebar : action.sidebar,
        entryArrivedAnew: action.arrivedAnew ?? true,
        arrivalDialog:
          action.dialog !== undefined &&
          action.locator.view === "session" &&
          action.locator.tab === "status"
            ? { sid: action.locator.sid, dialog: action.dialog }
            : null,
      };
    }
    case "arrival-dialog/settled":
      return state.arrivalDialog === null ? state : { ...state, arrivalDialog: null };
    case "navigation/missing":
      return { ...state, missingTarget: action.target };
    case "sidebar-panel/set":
      return { ...state, sidebarPanel: action.panel };
    case "fs/dir-toggled": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      const expanded = new Set(tree.expanded);
      if (expanded.has(action.path)) expanded.delete(action.path);
      else expanded.add(action.path);
      sessionTrees.set(action.sid, { ...tree, expanded });
      return { ...state, sessionTrees };
    }
    case "fs/dirs-expanded": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      // Identity-stable when everything asked for is already open — the
      // caller re-runs on tree changes and a fresh Set each time would
      // re-render the whole tree for nothing.
      if (action.paths.every((path) => tree.expanded.has(path))) return state;
      const expanded = new Set(tree.expanded);
      for (const path of action.paths) expanded.add(path);
      sessionTrees.set(action.sid, { ...tree, expanded });
      return { ...state, sessionTrees };
    }
    case "fs/dir-loaded": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      const dirs = new Map(tree.dirs);
      const dirErrors = new Map(tree.dirErrors);
      if (action.error !== undefined) {
        dirErrors.set(action.path, action.error);
        dirs.delete(action.path);
      } else {
        dirs.set(action.path, action.entries ?? []);
        dirErrors.delete(action.path);
      }
      sessionTrees.set(action.sid, { ...tree, dirs, dirErrors });
      return { ...state, sessionTrees };
    }
    case "fs/file-loading": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      sessionTrees.set(action.sid, {
        ...tree,
        file: { path: action.path, generation: action.generation, status: "loading" },
      });
      return { ...state, sessionTrees };
    }
    case "fs/file-loaded": {
      // A read of another file (or an earlier read of this one) that answers
      // after a newer fs/file-loading must not replace what that one fetches.
      if (state.sessionTrees.get(action.sid)?.file?.generation !== action.generation) return state;
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      const file: FileViewState =
        action.error !== undefined
          ? {
              path: action.path,
              generation: action.generation,
              status: "error",
              error: action.error,
              ...(action.errorCode !== undefined ? { errorCode: action.errorCode } : {}),
            }
          : {
              path: action.path,
              generation: action.generation,
              status: "loaded",
              response: action.response,
            };
      sessionTrees.set(action.sid, { ...tree, file });
      return { ...state, sessionTrees };
    }
    case "fs/file-patched": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      const current = tree.file;
      if (!current || current.path !== action.path || current.status !== "loaded") return state;
      const response = current.response;
      if (!response) return state; // unreachable: "loaded" always carries a response
      sessionTrees.set(action.sid, {
        ...tree,
        file: {
          ...current,
          response: {
            ...response,
            content: action.content,
            ...(action.mtime !== undefined ? { mtime: action.mtime } : {}),
            ...(action.size !== undefined ? { size: action.size } : {}),
          },
        },
      });
      return { ...state, sessionTrees };
    }
    case "sidebar/set":
      return { ...state, sidebarOpen: action.open };
    case "pane-tree/set":
      return { ...state, paneTreesOpen: { ...state.paneTreesOpen, [action.pane]: action.open } };
    case "timeline/search-changed": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      sessionTrees.set(action.sid, { ...tree, timelineSearch: action.search });
      return { ...state, sessionTrees };
    }
    case "session-search/opened": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.hit.sid);
      sessionTrees.set(action.hit.sid, {
        ...tree,
        searchHit: action.hit,
        timelineSearch: action.search,
      });
      return { ...state, sessionTrees };
    }
    case "timeline/fork-origin": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      sessionTrees.set(action.sid, { ...tree, forkOrigin: action.origin });
      return { ...state, sessionTrees };
    }
    case "timeline/loading": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      sessionTrees.set(action.sid, {
        ...tree,
        timeline: {
          ...tree.timeline,
          status: "loading",
          error: undefined,
          generation: action.generation,
        },
      });
      return { ...state, sessionTrees };
    }
    case "timeline/resyncing": {
      const [tree, sessionTrees] = withSessionTree(state.sessionTrees, action.sid);
      sessionTrees.set(action.sid, {
        ...tree,
        timeline: { ...tree.timeline, generation: action.generation },
      });
      return { ...state, sessionTrees };
    }
    case "timeline/evicted": {
      // Only touch sids that actually hold something — an eviction for a
      // session whose Timeline was never opened must not fabricate a tree
      // entry (absence is meaningful for `sessionTrees` the same way it is
      // for `sessionStatuses`), and re-idling an already-idle timeline would
      // hand every subscriber a new state object for no change.
      const targets = action.sids.filter((sid) => {
        const timeline = state.sessionTrees.get(sid)?.timeline;
        return timeline !== undefined && timeline.status !== "idle";
      });
      if (targets.length === 0) return state;
      const sessionTrees = new Map(state.sessionTrees);
      for (const sid of targets) {
        const tree = sessionTrees.get(sid);
        if (!tree) continue; // unreachable: filtered above
        sessionTrees.set(sid, { ...tree, timeline: newTimelineState() });
      }
      return { ...state, sessionTrees };
    }
    case "timeline/loaded":
      return applyTimelineLoaded(state, action);
    case "timeline/tail":
      return applyTimelineTail(state, action);
    case "timeline/subscribed":
      return applyTimelineSubscribed(state, action);
    case "session-status/loaded": {
      const sessionStatuses = new Map(state.sessionStatuses);
      sessionStatuses.set(action.sid, action.snapshot);
      return { ...state, sessionStatuses };
    }
    case "session-status/cleared": {
      if (!state.sessionStatuses.has(action.sid)) return state;
      const sessionStatuses = new Map(state.sessionStatuses);
      sessionStatuses.delete(action.sid);
      return { ...state, sessionStatuses };
    }
    case "session-bookmarks/hydrated":
      return { ...state, sessionBookmarks: sessionBookmarksFromList(action.bookmarks) };
    case "session-bookmarks/added": {
      const sessionBookmarks = new Map(state.sessionBookmarks);
      sessionBookmarks.set(action.bookmark.cwd, action.bookmark);
      return { ...state, sessionBookmarks };
    }
    case "session-bookmarks/removed": {
      if (!state.sessionBookmarks.has(action.key)) return state;
      const sessionBookmarks = new Map(state.sessionBookmarks);
      sessionBookmarks.delete(action.key);
      return { ...state, sessionBookmarks };
    }
    case "session-bookmarks/toggled": {
      const key = action.bookmark.cwd;
      const sessionBookmarks = new Map(state.sessionBookmarks);
      if (sessionBookmarks.has(key)) sessionBookmarks.delete(key);
      else sessionBookmarks.set(key, action.bookmark);
      return { ...state, sessionBookmarks };
    }
    default:
      return state;
  }
}
