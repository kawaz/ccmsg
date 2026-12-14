// Effect layer for the wire protocol over `/ws` (DR-0003, DR-0004 §2/§4,
// DR-0005 §1: "副作用...は store の外 (effect 層) に隔離"). Owns the
// WebSocket lifecycle (connect/reconnect/hello/subscribe handshake) and
// translates everything it observes into store actions; the reducer never
// touches the network. HTTP/WS connections are pinned to role "user"
// server-side regardless of what we send, so we always hello as user.
//
// Responses vs. pushed events share one socket. Every request carries a
// `request_id` this client generates and the daemon echoes on the reply, so
// replies pair by id and may arrive in any order — the daemon runs our
// requests concurrently, and a slow one no longer delays the rest. Slow ops
// (translate / session_launch / session_search) are ordinary requests whose
// reply simply takes seconds to come back.
// Every frame is read once, by the wire's frame schema (readDaemonFrame): a
// push, a reply (read as the answer to the op of the request it names), or a
// line no schema reads, which is dropped.
import type {
  AgentTranscriptRef,
  AutoModeSectionName,
  CommentAddAnchor,
  DaemonFrame,
  ErrorResponse,
  LoginIdentity,
  ParseFailure,
  PermitGrantedItem,
  PermitItemKind,
  ProjectAutoModeChange,
  PromptSendMode,
  PromptDraftAttachment,
  QueueSendItem,
  UnconfirmedSettleRequest,
  ReplyOf,
  RequestInput,
  RequestOverride,
  RequestOverridePatch,
  DumpAdjustModel,
  SessionDumpFileRequest,
  SessionLaunchRequest,
  SessionRestartRequest,
  SessionSearchRequest,
  StreamEvent,
} from "@ccmsg/protocol";
import { ErrorCode, PROTOCOL_VERSION, readDaemonFrame, VERSION } from "@ccmsg/protocol";
import type { AgentRef } from "./locator.ts";
import type { Action } from "./store.ts";
import { mismatchOf, reactToHandshakeVersion } from "./version-guard.ts";
import { summarizeUserAgent } from "./utils.ts";
import { activeTraceCollector, createTraceCollector, setActiveTraceCollector } from "./trace.ts";
import { orderSubscriptions } from "./subscription-order.ts";
import { probePlamoHealth } from "./plamo-translate.ts";
import { daemonLoginsOf } from "./login-warning.ts";

/** How long after an unexpected close each reconnect attempt waits, by
 * attempt; attempts past the end keep the last. */
export const RECONNECT_DELAYS_MS: readonly number[] = [
  250, 500, 1000, 2000, 4000, 8000, 15000, 30000,
];
/** How long an open socket may go without a frame before it is pinged. */
export const KEEPALIVE_IDLE_MS = 30_000;
/** How long that ping may go unanswered before the socket is replaced. */
export const KEEPALIVE_TIMEOUT_MS = 10_000;
/** How often an open socket is checked for having gone idle. */
export const KEEPALIVE_CHECK_MS = 5_000;

/** How long userPrompt waits for its reply. The daemon always answers a
 * user_prompt within its own 12 s deadline (`unconfirmed` at worst,
 * USER_PROMPT_DEADLINE_MS in the daemon), so this only fires when that
 * answer is lost on a socket that still looks alive. The 3 s on top covers
 * the daemon's event loop running late and the transport (a phone over the
 * tailnet) without making a lost answer hold the input panel much longer. */
export const USER_PROMPT_REPLY_TIMEOUT_MS = 15_000;
/** How long userMessage waits for its reply: the daemon's USER_MESSAGE_DEADLINE_MS
 * (5 s) and the same margin as USER_PROMPT_REPLY_TIMEOUT_MS. */
export const USER_MESSAGE_REPLY_TIMEOUT_MS = 8_000;

/** How long a send of comments (queue_send, comment_add with send_now) is
 * waited for: it waits for the session's sends before it (DR-0062 §11), each
 * up to user_prompt's deadline. Past it the comments' states still come as
 * ev:"comment". */
export const COMMENT_SEND_REPLY_TIMEOUT_MS = 60_000;
/** How long requestOverride waits for its reply: the daemon's
 * REQUEST_OVERRIDE_DEADLINE_MS (5 s) and the same margin. */
export const REQUEST_OVERRIDE_REPLY_TIMEOUT_MS = 8_000;
/** How long turnAbort waits for its reply: the daemon's
 * TURN_ABORT_DEADLINE_MS (5 s) and the same margin. */
export const TURN_ABORT_REPLY_TIMEOUT_MS = 8_000;
/** How long sessionRename waits for its reply: the daemon's
 * SESSION_RENAME_DEADLINE_MS (5 s) and the same margin. */
export const SESSION_RENAME_REPLY_TIMEOUT_MS = 8_000;
/** How long sandboxGrant / sandboxGrantSvg wait for their reply, while the
 * empty tab opened for the grant stands (DR-0030 §7.2). The daemon mints a
 * grant in memory after one path resolve, with no deadline of its own to wait
 * out, so the bound is the other ops' 5 s and the same margin; past it the
 * opener closes the tab and says why. */
export const SANDBOX_GRANT_REPLY_TIMEOUT_MS = 8_000;

/** The time the client reads and the waits it sets: how long a socket has
 * been idle, when to reconnect, when a reply is overdue. The same seam as the
 * hooks module's `Engine.clock`, read synchronously here because the client
 * sits directly on the page's own timers. */
export interface WsClock {
  now(): number;
  after(ms: number, fn: () => void): WsWait;
}

/** A wait set with `WsClock.after`; `cancel` keeps it from running. */
export interface WsWait {
  cancel(): void;
}

/** The page's own clock and timers. */
export const realClock: WsClock = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(timer) };
  },
};

export interface WsClientOptions {
  /** Where time comes from; the page's own clock unless given. */
  clock?: WsClock;
}

/** How this page was arrived at, for the daemon log's hello line: `navigate` /
 * `reload` / `back_forward` / `prerender`, or undefined where the browser
 * keeps no navigation entry (and under the test runner, which has none). */
function navigationType(): string | undefined {
  const entry = performance.getEntriesByType?.("navigation")?.[0];
  if (entry === undefined || !("type" in entry)) return undefined;
  return typeof entry.type === "string" && entry.type !== "" ? entry.type : undefined;
}

type ReplyFrame = Extract<DaemonFrame, { kind: "reply" }>;

/** A request waiting for its reply: `reply` reads the reply's frame as the
 * answer to the request's op, `fail` settles it with an error the client made
 * up instead. */
interface PendingReply {
  reply(frame: ReplyFrame): void;
  fail(error: ErrorResponse): void;
}

/** What a request is answered with when its reply is not its op's answer: the
 * reply cannot be used, and the caller handles it like any error. */
function invalidReply(op: string, failure: ParseFailure): ErrorResponse {
  return {
    ok: false,
    error: {
      code: "invalid_reply",
      msg: `the reply to ${op} is not its answer: ${failure.summary}`,
    },
  };
}

/** What a restart asks the daemon for: session_restart's fields besides the
 * session (DR-0028 「restart」). */
export type SessionRestartAsk = Pick<SessionRestartRequest, "prompt" | "model" | "effort">;

export interface WsHandle {
  connect(): void;
  close(): void;
  /** Mark says read (DR-0045 §7): the 既読 button on a 🔔 bubble. `ids` are
   * the ids of the says' tool_use. Non-optimistic — the daemon pushes the
   * updated `ev:"say_unread"` set to every tab and the store takes it from
   * there, so every open tab converges on the same bell and badge. */
  sayRead(ids: readonly string[]): Promise<ReplyOf<"say_read">>;
  /** Every say and request for permission of the session `sid`, read or
   * not (DR-0050 §5): what the 🔔 and 🔐 filters show of the ones outside
   * the loaded window. */
  notificationList(sid: string): Promise<ReplyOf<"notification_list">>;
  /** Bookmark the row `uuid` of session `sid` (`on`) or take it off
   * (DR-0058). Non-optimistic, like sayRead — the daemon pushes the new
   * ev:"bookmarks" to every tab. */
  bookmarkSet(sid: string, uuid: string, on: boolean): Promise<ReplyOf<"bookmark_set">>;
  /** The rows of session `sid`'s bookmarks as its transcript has them
   * (DR-0058): what the ⭐ filter shows of the ones outside the loaded
   * window. */
  bookmarkRows(sid: string): Promise<ReplyOf<"bookmark_rows">>;
  /** The rows of session `sid`'s transcript that may be the person's
   * prompts (DR-0058 §11): what the 👤 filter shows of the ones outside the
   * loaded window. With `since` (ISO-8601), only the ones written at or
   * after it: what the composer looks through for what it sent (DR-0035 §5). */
  promptRows(sid: string, since?: string): Promise<ReplyOf<"prompt_rows">>;
  /** Mark requests for permission read by their `permit` calls' tool_use
   * ids (DR-0040 §5): the bubble's 既読 and the 🔐 filter's 全て既読.
   * Non-optimistic, like sayRead — the daemon pushes the new
   * ev:"permit_state". */
  permitRead(ids: readonly string[]): Promise<ReplyOf<"permit_read">>;
  /** まとめて許可 of session `sid`'s request `toolUseId` (DR-0040 §8): it
   * copied the permission of `items`, the intents and commands the person
   * picked. Non-optimistic — the daemon pushes the new ev:"permit_state",
   * the request granted and the items run. */
  permitGrant(
    sid: string,
    toolUseId: string,
    items: readonly PermitGrantedItem[],
  ): Promise<ReplyOf<"permit_grant">>;
  /** Read one attachment of session `sid`'s request `toolUseId` as it is now
   * (DR-0040 §3): the bubble's opening it. */
  permitAttachmentRead(
    sid: string,
    toolUseId: string,
    path: string,
  ): Promise<ReplyOf<"permit_attachment_read">>;
  /** Read the settings file session `sid`'s request `toolUseId`'s project
   * permissions go into, as it is now (DR-0040 §12): the bubble's opening
   * it. */
  permitSettingsRead(sid: string, toolUseId: string): Promise<ReplyOf<"permit_settings_read">>;
  /** Write the rules of the project permission at `index` of session
   * `sid`'s request `toolUseId` into its settings file (`change: "add"`, an
   * add item's 適用) or take them out (`"remove"`, a 削除) (DR-0040 §12).
   * Non-optimistic — the daemon pushes the new ev:"permit_state". */
  permitPermissionApply(
    sid: string,
    toolUseId: string,
    index: number,
    change: "add" | "remove",
  ): Promise<ReplyOf<"permit_permission_apply">>;
  /** Mark the item of `kind` at `index` of session `sid`'s request
   * `toolUseId` as not to be done (❌, DR-0040 §4), or take that back.
   * Non-optimistic — the daemon pushes the new ev:"permit_state". */
  permitDismiss(
    sid: string,
    toolUseId: string,
    kind: PermitItemKind,
    index: number,
    dismissed: boolean,
  ): Promise<ReplyOf<"permit_dismiss">>;
  peers(): Promise<ReplyOf<"peers">>;
  /** The sessions of the previous macOS login that are not here now
   * (DR-0082): what the sidebar's Show gones lists, asked each time it opens. */
  goneSessions(): Promise<ReplyOf<"gone_sessions">>;
  /** Take one session off a saved login's sessions (DR-0082 §7); the reply is
   * the list as it is then. */
  goneSessionRemove(login: LoginIdentity, sid: string): Promise<ReplyOf<"gone_session_remove">>;
  /** List a directory under a connected session's cwd (DR-0008 fs_list, "" / absent = root). */
  fsList(sid: string, path?: string): Promise<ReplyOf<"fs_list">>;
  /** Read a file under a connected session's cwd (DR-0008 fs_read). */
  fsRead(sid: string, path: string): Promise<ReplyOf<"fs_read">>;
  /** Read one exact absolute path from the session's transcript-derived
   * allowlist (the absolute touched_files, DR-0024 fs_read_external). */
  fsReadExternal(sid: string, path: string): Promise<ReplyOf<"fs_read_external">>;
  /** DR-0026: list a directory under one of the session's workspace_folders
   * (from session_status). Path is absolute; the daemon requires realpath to
   * be inside an allowlisted folder root or a descendant. */
  fsListWorkspace(sid: string, path: string): Promise<ReplyOf<"fs_list_workspace">>;
  /** DR-0026: read a file under one of the session's workspace_folders. Same
   * directory-prefix allowlist as fsListWorkspace. */
  fsReadWorkspace(sid: string, path: string): Promise<ReplyOf<"fs_read_workspace">>;
  /** Batch existence probe for the message-body path linkifier.
   * `paths` must be absolute; the daemon returns a parallel array
   * of `FsStatEntry | null` — non-null when a real regular file is reachable
   * under one of the three read-op authorization surfaces. See
   * `FsStatBatchRequest` in @ccmsg/protocol for the full contract. */
  fsStatBatch(sid: string, paths: string[]): Promise<ReplyOf<"fs_stat_batch">>;
  /** Recursive file-name search under one browsable root (Files pane's search
   * box). `query` is whitespace-separated groups ANDed against each path,
   * each an OR of `|`-separated words, with `-group` excluding,
   * case-insensitively (parseFileSearchQuery's grammar);
   * `respectGitignore` skips and prunes paths a `.gitignore` hides. Hits come
   * back in breadth-first order with the same path shape the tree uses
   * (root-relative for "contained", absolute for "workspace"). See
   * `FsFindRequest` in @ccmsg/protocol. */
  fsFind(
    sid: string,
    kind: "contained" | "workspace",
    root: string | undefined,
    query: string,
    respectGitignore: boolean,
  ): Promise<ReplyOf<"fs_find">>;
  /** Create a new empty (or short-content) text file at `path` under fs_edit's
   * authorization surfaces (kind ∈ {contained, workspace}). Symmetric partner
   * of fsEdit — used by the FileTree "+" affordance to create a file in the
   * currently-shown directory. Existing paths reply `file_exists`. */
  fsCreate(
    sid: string,
    path: string,
    kind: "contained" | "workspace",
    content: string,
  ): Promise<ReplyOf<"fs_create">>;
  /** Delete a regular file (viewer trash action). File-only,
   * never recursive; refuses directories/symlinks. The caller is expected to
   * confirm() before invoking — the daemon has no confirmation surface. */
  fsDelete(
    sid: string,
    path: string,
    kind: "contained" | "workspace",
  ): Promise<ReplyOf<"fs_delete">>;
  /** Overwrite an existing text file (viewer edit action). `kind` picks the
   * authorization surface — the same three the read ops use. `expectedMtime`
   * and `expectedSize` come from the FsReadResponse the viewer opened with;
   * a mismatch replies `file_conflict` so a concurrent external edit isn't
   * silently clobbered. */
  fsEdit(
    sid: string,
    path: string,
    kind: "contained" | "external" | "workspace",
    content: string,
    expectedMtime: string,
    expectedSize: number,
  ): Promise<ReplyOf<"fs_edit">>;
  /** Mint a capability URL on the sandbox origin (DR-0030) for one file, so it
   * can be opened with its real MIME type — `text/html` renders, binaries
   * download — which the same-origin `/fs-serve` refuses to serve. The reply's
   * `url` is preview mode; append `?dl=1` for the download mode. Only worth
   * calling when hello reported `sandbox_available`; otherwise the daemon
   * answers `sandbox_not_configured`. Settles with `request_timeout` after
   * SANDBOX_GRANT_REPLY_TIMEOUT_MS with no reply. */
  sandboxGrant(
    sid: string,
    path: string,
    kind: "contained" | "external" | "workspace",
  ): Promise<ReplyOf<"sandbox_grant">>;
  /** Mint a sandbox-origin URL for an svg held as text (a ```svg code block,
   * DR-0067 §2): the daemon serves it as `image/svg+xml` with a preview's
   * headers. The reply is `sandbox_grant`'s. Text over FS_READ_MAX_BYTES (as
   * UTF-8 bytes) is refused with `invalid_args`. Bounded as sandboxGrant. */
  sandboxGrantSvg(content: string): Promise<ReplyOf<"sandbox_grant_svg">>;
  /** Drop a grant early. Best-effort — the grant's 30-minute expiry is what
   * actually bounds its life, so a failure here needs no handling. */
  sandboxRevoke(gid: string): Promise<ReplyOf<"sandbox_revoke">>;
  /** Read a slice of a connected session's transcript jsonl (DR-0009
   * transcript_read). `before` omitted = tail of the file; pass the previous
   * reply's `start` to page older, or its `end` as `after` to read what was
   * appended since. */
  transcriptRead(
    sid: string,
    opts?: {
      before?: number;
      after?: number;
      max_bytes?: number;
      /** DR-0025 §4: read a subagent / workflow-agent / teammate
       * transcript, named as transcriptSubscribe names it to follow it. */
      agent_id?: string;
      run_id?: string;
      teammate?: string;
      /** DR-0073 §11: read the transcript agy keeps of a conversation of
       * the session's Timeline, named as transcriptSubscribe names it. */
      agyid?: string;
    },
  ): Promise<ReplyOf<"transcript_read">>;
  /** Follow a connected session's transcript live (DR-0009 live-tail
   * addendum), or the agent transcript beside it that `agent` names with
   * transcript_read's fields (DR-0025 §4): appended complete lines arrive as
   * `ev:"transcript"` pushes (handled in onMessage below, folded into store
   * as `timeline/tail`) until transcriptUnsubscribe of the same `sid` and
   * `agent`, or disconnect. Ordered per sid and agent like
   * sessionStatusSubscribe below. */
  transcriptSubscribe(
    sid: string,
    agent?: AgentTranscriptRef,
  ): Promise<ReplyOf<"transcript_subscribe">>;
  transcriptUnsubscribe(
    sid: string,
    agent?: AgentTranscriptRef,
  ): Promise<ReplyOf<"transcript_unsubscribe">>;
  /** One-shot fetch of a connected session's folded status snapshot (DR-0020
   * Phase 1 session_status) — todos/workflows/background as currently folded
   * by the daemon from its transcript jsonl. Not called by any component
   * today (subscribe's own response already carries the initial snapshot,
   * see below); kept for parity with the protocol's non-live op and any
   * future one-shot refresh need. */
  sessionStatus(sid: string): Promise<ReplyOf<"session_status">>;
  /** Follow a connected session's folded status live (DR-0020 Phase 1
   * session_status_subscribe): the response itself carries the current
   * snapshot (unlike transcriptSubscribe, which only returns a size) —
   * callers dispatch `session-status/loaded` from the resolved response,
   * then again for every subsequent `ev:"session_status"` push (handled in
   * onMessage below) until sessionStatusUnsubscribe or disconnect.
   *
   * The two are written in the order they are called for the same sid, each
   * after the previous one's reply, and an unsubscribe not yet written when
   * a subscribe of the sid is called is dropped (subscription-order.ts) — so a
   * caller undoes its subscribe with a plain unsubscribe, and a re-subscribe
   * of the same sid keeps the connection following it. */
  sessionStatusSubscribe(sid: string): Promise<ReplyOf<"session_status_subscribe">>;
  sessionStatusUnsubscribe(sid: string): Promise<ReplyOf<"session_status_unsubscribe">>;
  /** One-shot fetch of the latest agents rows (U1).
   * Called once in onOpen's handshake for the initial paint; subsequent
   * changes arrive unprompted as `ev:"agents"` pushes (see onMessage below). */
  agents(): Promise<ReplyOf<"agents">>;
  /** One-shot fetch of every connected session currently stopped on a harness
   * API error. Called once in onOpen's handshake for the initial paint;
   * subsequent changes arrive unprompted as `ev:"session_errors"` pushes (see
   * onMessage below) — same one-shot + push pairing as `agents` above. Not
   * per-sid: the sidebar has to colour *other* sessions' rows, which a status
   * subscription per visible peer would cost far more to answer. */
  sessionErrors(): Promise<ReplyOf<"session_errors">>;
  /** Search historical Claude Code session transcripts under daemon-detected
   * config dirs (DR-0021 Phase 1 op, Phase 2 client wiring; user role only).
   * `params` excludes `op` and `request_id` — the wire shape (including the
   * correlation id) is assembled here, same convention as
   * fsList/transcriptRead's option-object callers. */
  sessionSearch(
    params: Omit<SessionSearchRequest, "op" | "request_id">,
  ): Promise<ReplyOf<"session_search">>;
  /** Ask where `sid`'s copied fork history ends (user role only). Slow for
   * the same reason as sessionSearch: the first ask for a session reads whole
   * sibling transcripts. `origin: null` means there is no seam to draw. */
  forkOrigin(sid: string): Promise<ReplyOf<"fork_origin">>;
  /** Read the whole text of an agy response the delivered note names by its
   * file (`output is <N> bytes, file: <path>`, user role only). */
  agyResponseRead(agyid: string, seq: number): Promise<ReplyOf<"agy_response_read">>;
  /** The whole output of a tool call agy cut short in conversation `agyid`'s
   * transcript, by the step it is kept under (DR-0066 §12), for the Timeline
   * of session `sid` (the same conversations as transcriptRead with `agyid`
   * reads, DR-0073 §11). */
  agyStepOutputRead(
    sid: string,
    agyid: string,
    step: number,
  ): Promise<ReplyOf<"agy_step_output_read">>;
  /** Write `sid`'s dump to a file on the daemon host and answer where it
   * landed (user role only). Slow for the same reason as sessionSearch:
   * dumping reads the whole transcript plus its agent transcripts. `params`
   * excludes `op`/`request_id`, same convention as sessionSearch. */
  sessionDumpFile(
    params: Omit<SessionDumpFileRequest, "op" | "request_id">,
  ): Promise<ReplyOf<"session_dump_file">>;
  /** Adjust the dump at `path` (what sessionDumpFile answered) by running
   * `model` once over it with `prompt`, and answer where the adjusted file
   * landed (user role only, DR-0081 §4). Waits for the whole model run:
   * minutes. */
  sessionDumpAdjust(
    path: string,
    prompt: string,
    model: DumpAdjustModel,
  ): Promise<ReplyOf<"session_dump_adjust">>;
  /** Round trip to the daemon, carrying provenance (exe/script/version, U1
   * footer) alongside the existing liveness fields. Called once in onOpen's
   * handshake, not polled — provenance only changes across a daemon restart,
   * which already re-runs the whole handshake. */
  ping(): Promise<ReplyOf<"ping">>;
  /** Translate complete texts through the daemon host. Unlike browser
   * translation, callers must not split or skip Japanese-containing segments.
   * The reply takes seconds; concurrent daemon dispatch means it never blocks
   * other ops' replies. */
  translate(texts: string[]): Promise<ReplyOf<"translate">>;
  /** Session-launcher directory-only cwd tree (DR-0018 §3.2, user role only).
   * `depth` omitted uses the daemon's configured `dir_tree_depth`; CwdTree's
   * lazy-expansion re-fetch of a boundary node passes 1. */
  dirTree(
    roots: readonly string[],
    opts?: { depth?: number; filter?: string },
  ): Promise<ReplyOf<"dir_tree">>;
  /** Launch a session through the configured launch command (DR-0018 §3.4).
   * The daemon awaits the whole run (bounded by `launch_timeout_seconds`, the kill
   * grace and the wait for its output, §3.5) before replying, so this call is
   * naturally slow — SessionCreator shows its own loading state while it's in
   * flight rather than relying on a generic pending indicator. */
  sessionLaunch(
    req: Omit<SessionLaunchRequest, "op" | "request_id">,
  ): Promise<ReplyOf<"session_launch">>;
  /** Session-launcher config projection (DR-0018 §3.4, user role only):
   * `root_dirs`, CwdTree's initial fetch roots. `error.code === "launcher_not_configured"`
   * is the signal SessionCreator uses to show setup guidance instead of the
   * form (§2.1 "launcher 未設定時"). */
  sessionLauncherConfig(): Promise<ReplyOf<"session_launcher_config">>;
  /** What a session runs as now, as the daemon fills a restart's left-out
   * fields with it (DR-0018 §3.9, user role only — the Status tab's
   * 新セッションを起動 and 再起動 forms open on it). */
  sessionRunsAs(sessionId: string): Promise<ReplyOf<"session_runs_as">>;
  /** Terminate the OS process behind a session (DR-0028, user role only —
   * StatusPanel's danger-zone button). The daemon resolves the pid fresh and
   * runs the two-shot SIGTERM sequence, so this is naturally slow (up to
   * ~4s), like sessionLaunch. `terminated: false` in a successful response
   * means "signals sent, termination unconfirmed". */
  sessionKill(sessionId: string, opts?: { force?: boolean }): Promise<ReplyOf<"session_kill">>;
  /** Stop a session's process and resume the same id through the launch
   * command, as `ask` says: the first prompt, and the model / effort, each
   * absent for what the session runs as (DR-0028 「restart」, user role only —
   * StatusPanel's 再起動). Slow: the kill grace and the launch command's
   * wait. */
  sessionRestart(sessionId: string, ask: SessionRestartAsk): Promise<ReplyOf<"session_restart">>;
  /** Stop a registration of the tool watch the session's Status lists
   * (DR-0077 §21, user role only — the Status tab's watch list): stopped as
   * the tool's `abort` stops it, the session that ran it told with
   * `reason: "user_abort"`. */
  watchUserAbort(sessionId: string, id: string): Promise<ReplyOf<"watch_user_abort">>;
  /** Rename a session (DR-0047, user role only — the Sessions list's
   * title editor): the session's hooks module runs `/rename <title>`. The
   * reply's `outcome` is `renamed`, or `queued` when the session was
   * answering a turn and is renamed once it ends; the name itself arrives
   * with the agents rows. Errors: `no_module` (the session has no hooks
   * module), `session_not_found`, `rename_failed`. */
  sessionRename(sessionId: string, title: string): Promise<ReplyOf<"session_rename">>;
  /** Put what the person wrote into a session as their own prompt (DR-0035
   * §1, user role only — SessionView's input panel). The daemon has the
   * session's hooks module fill its composer and press Enter, then replies
   * with the module's answer, or `unconfirmed` once its own wait runs out, so
   * this call can take several seconds. An `error.code` of `connection_closed`
   * or `request_timeout` (no answer within USER_PROMPT_REPLY_TIMEOUT_MS)
   * means the request was written but its answer was lost: the text may be in
   * the session. `override` is the one-shot override of the turn the prompt
   * starts or joins (DR-0041 §4); `{}` or absent for none. `mode` `bash` runs
   * the text as the person's bash mode command (`! <text>`, DR-0040 §7),
   * absent for a prompt. */
  userPrompt(
    sessionId: string,
    text: string,
    override?: RequestOverride,
    mode?: PromptSendMode,
  ): Promise<ReplyOf<"user_prompt">>;
  /** Change the session override of a session's main-thread requests
   * (DR-0041 §3, user role only): a field of `patch` absent keeps it, `null`
   * clears it, a value sets it. The daemon answers whether a hooks module
   * took it, after waiting for the modules, so this can take seconds; what
   * the requests are sent with afterwards comes as ev:"request_override". */
  requestOverride(
    sessionId: string,
    patch: RequestOverridePatch,
  ): Promise<ReplyOf<"request_override">>;
  userMessage(sessionId: string, agentId: string, text: string): Promise<ReplyOf<"user_message">>;
  /** Stop the turn the session's main loop is running now (DR-0044, user
   * role only — the Timeline's 応答中 row). The daemon waits for the
   * session's hooks modules, so this can take seconds. An error says why it
   * was not stopped: `no_turn` (it had ended), `no_module`,
   * `session_not_found`, `abort_failed`. */
  turnAbort(sessionId: string): Promise<ReplyOf<"turn_abort">>;
  /** Keep a comment for the session, and with `sendNow` send it (DR-0062
   * §9, user role only). The comment itself comes back as ev:"comment" to
   * every tab that looks at the session. */
  commentAdd(
    sessionId: string,
    comment: {
      anchor: CommentAddAnchor;
      body: string;
      /** Asked of a fork of the session rather than put into it (DR-0062
       * §14), which runs at the session's model and effort. */
      btw: boolean;
      /** The uploaded files its body's `[FILE<N>]` name (DR-0062 §15). */
      attachments: readonly PromptDraftAttachment[];
      sendNow: boolean;
    },
  ): Promise<ReplyOf<"comment_add">>;
  /** Stop the fork of a btw's answer (DR-0062 §9). */
  commentBtwCancel(sessionId: string, cid: string): Promise<ReplyOf<"comment_btw_cancel">>;
  /** Ask a btw again whose last answer failed or was canceled (DR-0062
   * §14). */
  commentBtwRetry(sessionId: string, cid: string): Promise<ReplyOf<"comment_btw_retry">>;
  /** Change an unsent comment's body and attachments, at the version the
   * person saw, and whether it is a btw (`btw`; none keeps it). */
  commentUpdate(
    sessionId: string,
    cid: string,
    seenUpdatedAt: string,
    body: string,
    attachments: readonly PromptDraftAttachment[],
    btw?: boolean,
  ): Promise<ReplyOf<"comment_update">>;
  /** Take an unsent comment back, at the version the person saw. */
  commentDelete(
    sessionId: string,
    cid: string,
    seenUpdatedAt: string,
  ): Promise<ReplyOf<"comment_delete">>;
  /** Resolve the thread `cid` is in, or take the mark off; `seenCid` is the
   * last record of the thread the person saw. */
  commentResolve(
    sessionId: string,
    cid: string,
    resolved: boolean,
    seenCid: string,
  ): Promise<ReplyOf<"comment_resolve">>;
  /** Mark the response of message `uuid` read, or take the mark off
   * (DR-0068 §4). What it looks like changes only by the daemon's push. */
  readMarkSet(sessionId: string, uuid: string, read: boolean): Promise<ReplyOf<"read_mark_set">>;
  /** Send unsent comments and the FAB's queued drafts (DR-0062 §11) in the
   * order given: comments next to each other as one prompt, each draft as a
   * prompt of its own.
   * The daemon answers once they are put in, after the session's sends
   * before them. */
  queueSend(sessionId: string, items: readonly QueueSendItem[]): Promise<ReplyOf<"queue_send">>;
  /** Make an unconfirmed comment (or FAB's draft) unsent again, or take it as
   * sent (a draft's record goes). */
  unconfirmedSettle(
    sessionId: string,
    item: UnconfirmedSettleRequest["item"],
    action: "back_to_draft" | "mark_sent",
    seenUpdatedAt: string,
  ): Promise<ReplyOf<"unconfirmed_settle">>;
  /** Put a prompt in the FAB's queue to send later (DR-0062 §15). Its
   * attachments are the ones uploaded, numbered as its text names them: the
   * daemon gives them the session's numbers and the draft comes back with
   * them. */
  promptQueueAdd(
    sessionId: string,
    text: string,
    attachments: readonly PromptDraftAttachment[],
  ): Promise<ReplyOf<"prompt_queue_add">>;
  /** Change a queued draft, at the version the person saw. */
  promptQueueUpdate(
    sessionId: string,
    id: string,
    seenUpdatedAt: string,
    text: string,
    attachments: readonly PromptDraftAttachment[],
  ): Promise<ReplyOf<"prompt_queue_update">>;
  /** Take a queued draft away, at the version the person saw. */
  promptQueueDelete(
    sessionId: string,
    id: string,
    seenUpdatedAt: string,
  ): Promise<ReplyOf<"prompt_queue_delete">>;
  /** Hand `value` to the daemon for session `sessionId` (DR-0052 §3, user
   * role only — the Status tab's paste). The daemon holds it and tells the
   * session how to take it, and the reply says what came of that notice
   * (`notice.outcome`); on `not_delivered` the daemon holds nothing. `value`
   * goes into this request and nowhere else of the client. */
  secretPut(sessionId: string, value: string): Promise<ReplyOf<"secret_put">>;
  /** Drop the secret the daemon holds for session `sessionId` (DR-0052 §3,
   * the 削除 button). `not_found` when none was held by then. */
  secretDiscard(sessionId: string): Promise<ReplyOf<"secret_discard">>;
  /** Whether a secret is held for session `sessionId` and its milliseconds
   * left (DR-0052 §7): asked when the Status tab comes to the front. */
  secretStatus(sessionId: string): Promise<ReplyOf<"secret_status">>;
  /** Read a session process's environment variables (user role only). The
   * daemon resolves sid→pid fresh and runs the same ps verification as
   * sessionKill, so this is slow. */
  sessionEnv(sessionId: string): Promise<ReplyOf<"session_env">>;
  /** Per-credential LLM quota, proxied by the daemon from its configured
   * gateway (user role only). Slow, because the upstream fetch is.
   * `error.code === "llm_usage_not_configured"`
   * means the daemon has no gateway URL — the same signal hello's
   * `llm_usage_available` carries, seen here when the config changed under a
   * live connection. `refresh` makes the gateway probe upstream instead of
   * answering from its cache — the only response that carries `limits` and
   * `probe_error`, and the only one that can spend upstream rate limit, so it
   * belongs to an explicit user action and never to polling. */
  llmUsage(opts?: { refresh?: boolean }): Promise<ReplyOf<"llm_usage">>;
  /** Per-day LLM spend over the last `days` days, proxied by the daemon from
   * its configured stats gateway (user role only). Slow like llmUsage; `days`
   * omitted leaves the gateway's own default window. `error.code === "llm_stats_not_configured"` is the
   * hello capability seen after a config change under a live connection. */
  llmStats(days?: number): Promise<ReplyOf<"llm_stats">>;
  /** Upstream service health as the gateway sees it, proxied by the daemon
   * (user role only). Slow like llmUsage.
   * `refresh` makes the gateway re-read the providers' status pages
   * first, which is the screen's own button and never an automatic read.
   * `error.code === "llm_status_not_configured"` is the hello capability seen
   * after a config change under a live connection. The daemon also pushes the
   * same report unsolicited (ev:"llm_status") after a 529, so a client that
   * has asked once stays current without asking again. */
  llmStatus(opts?: { refresh?: boolean }): Promise<ReplyOf<"llm_status">>;
  /** Have the daemon run `claude update` with its PATH and read the version
   * back from `claude --version` (DR-0043 §6, user role only). Slow: the reply
   * waits for the download, up to the daemon's own bound, so no
   * client-side timeout is set (like sessionKill). Every tab, this one
   * included, also gets the new version as ev:"claude_version". */
  claudeUpdate(): Promise<ReplyOf<"claude_update">>;
  /** The saved userscript's source as written (DR-0057 §2): the edit dialog
   * starts from it. Every connect also reads it for GLOBALS' line. */
  userscriptRead(): Promise<ReplyOf<"userscript_read">>;
  /** Save `source` as the userscript (DR-0057 §1). `userscript_invalid`, with
   * the check's output as its msg, when the daemon refused it. The page
   * running now is not changed: a reload runs what was saved. */
  userscriptWrite(source: string): Promise<ReplyOf<"userscript_write">>;
  /** The JavaScript built from the saved userscript (DR-0057 §4): asked once
   * as the page starts, when this browser runs it. */
  userscriptLoad(): Promise<ReplyOf<"userscript_load">>;
  /** Delete the saved userscript (DR-0057 §3, the edit dialog's 削除, which
   * asks first). `not_found` when none was saved. */
  userscriptDelete(): Promise<ReplyOf<"userscript_delete">>;
  /** Session `sessionId`'s project's autoMode, the lists its user settings
   * write and the version of the built-in defaults (DR-0063 §7). The
   * project's sections also go into the store under the project's key. */
  projectAutoModeRead(sessionId: string): Promise<ReplyOf<"project_auto_mode_read">>;
  /** Change a section of session `sessionId`'s project (DR-0063 §7): its
   * check, or an entry (`text` appended, or the entry at `index` that is
   * still `before` replaced; an empty text removes it). Every tab, this one
   * included, gets the project as ev:"project_auto_mode". */
  projectAutoModeWrite(
    sessionId: string,
    section: AutoModeSectionName,
    change: ProjectAutoModeChange,
  ): Promise<ReplyOf<"project_auto_mode_write">>;
  /** The built-in defaults of the daemon's claude of version `version`
   * (DR-0063 §7). */
  autoModeDefaultsRead(version: string): Promise<ReplyOf<"auto_mode_defaults_read">>;
}

/** What one transcript subscription follows: the session's own transcript
 * (`agent` absent), one of its agents' (DR-0025 §4) or one of its agy
 * conversations' (DR-0073 §11). */
interface TranscriptTarget {
  sid: string;
  agent: AgentTranscriptRef | undefined;
}

/** The key the daemon keeps one transcript subscription under: the sid, and
 * the agent fields that are there. */
function transcriptTargetKey(sid: string, agent: AgentTranscriptRef | undefined): string {
  if (agent === undefined) return sid;
  return [
    sid,
    agent.agent_id ?? "",
    agent.run_id ?? "",
    agent.teammate ?? "",
    agent.agyid ?? "",
  ].join("\u0000");
}

/** The fields transcript_read and transcript_subscribe name `agent` with
 * (DR-0025 §4, and `agyid` for an agy conversation, DR-0073 §11); undefined
 * for the session's own transcript (no agent, or a ref naming nothing). */
export function agentTranscriptFields(
  agent: AgentRef | null | undefined,
): AgentTranscriptRef | undefined {
  if (!agent) return undefined;
  const fields: AgentTranscriptRef = {
    ...(agent.agentId ? { agent_id: agent.agentId } : {}),
    ...(agent.runId ? { run_id: agent.runId } : {}),
    ...(agent.teammate ? { teammate: agent.teammate } : {}),
    ...(agent.agyid ? { agyid: agent.agyid } : {}),
  };
  return Object.keys(fields).length > 0 ? fields : undefined;
}

/** The agent an `ev:"transcript"` push names with transcript_read's fields,
 * as the store names agents; null for the session's own lines. */
function agentRefOfWire(fields: AgentTranscriptRef): AgentRef | null {
  const ref: AgentRef = {
    ...(fields.agent_id !== undefined ? { agentId: fields.agent_id } : {}),
    ...(fields.run_id !== undefined ? { runId: fields.run_id } : {}),
    ...(fields.teammate !== undefined ? { teammate: fields.teammate } : {}),
    ...(fields.agyid !== undefined ? { agyid: fields.agyid } : {}),
  };
  return Object.keys(ref).length > 0 ? ref : null;
}

export function createWsClient(
  dispatch: (action: Action) => void,
  options: WsClientOptions = {},
): WsHandle {
  const clock = options.clock ?? realClock;
  let ws: WebSocket | null = null;
  /** Outstanding replies, keyed by the request_id we stamped on the way out.
   * An entry lives from the request being written until its reply arrives or
   * a disconnect flush settles it. */
  /** In-flight requests by request_id: each reads its reply's frame as the
   * answer to its own op, or settles with an error the client made up (the
   * connection closed, the reply did not come in time). */
  let pending = new Map<string, PendingReply>();
  /** Requests made while the current socket is still connecting. They have no
   * request_id until they are written, so replies enter `pending` only when
   * the opened socket sends them. */
  let connecting: Array<{
    write(socket: WebSocket): void;
    reject(reason: Error): void;
  }> = [];
  /** request_ids only need to be unique among this client's in-flight
   * requests (protocol doc), so a monotonic counter suffices — no UUID. */
  let nextRequestId = 0;
  let reconnectAttempt = 0;
  /** Cleared by the first hello of this page. The navigation type describes the
   * page load, not the socket, so repeating it on every reconnect would report
   * a reload that happened minutes ago — and its absence is what lets the
   * daemon log tell a reconnect apart from a genuine re-load. */
  let firstHello = true;
  /** Counts the ja(plamo) health probes (DR-0049), so a probe that outlives
   * its connection — a reconnect started a newer one — cannot publish a URL
   * the newer hello may no longer carry. */
  let plamoProbeGeneration = 0;
  let closedByUs = false;
  /** The socket whose hello the daemon refused as shutting down (DR-0002 §4):
   * nothing more is sent on it, and its close (the daemon's exit) reconnects
   * as any close does. */
  let refusedSocket: WebSocket | null = null;
  let reconnectTimer: WsWait | null = null;
  let keepaliveTimer: WsWait | null = null;
  let keepaliveTimeout: WsWait | null = null;
  let lastReceivedAt = clock.now();

  function write(socket: WebSocket, req: RequestInput, settle: PendingReply): string {
    const rid = `q${++nextRequestId}`;
    pending.set(rid, settle);
    socket.send(JSON.stringify({ ...req, request_id: rid }));
    return rid;
  }

  /** Send one request and resolve with its reply, read as the answer to its
   * op: the op's success reply or an error.
   *
   * `timeoutMs` bounds the wait for this one request. A request already
   * written then settles with `request_timeout` (it may have been acted on,
   * and a late reply is dropped like any unknown request_id); one still queued
   * behind a connecting socket was never sent and is rejected instead. */
  function send<B extends RequestInput>(
    req: B,
    opts: { timeoutMs?: number } = {},
  ): Promise<ReplyOf<B["op"]>> {
    return new Promise((resolve, reject) => {
      let rid: string | null = null;
      let timer: WsWait | null = null;
      const finish = (value: ReplyOf<B["op"]>) => {
        timer?.cancel();
        resolve(value);
      };
      const settle: PendingReply = {
        reply: (frame) => {
          const read = frame.reply<B["op"]>(req.op);
          finish(read.ok ? read.value : invalidReply(req.op, read.failure));
        },
        fail: finish,
      };
      const writeNow = (socket: WebSocket) => {
        rid = write(socket, req, settle);
      };
      const socket = ws;
      if (!socket) {
        reject(new Error("ws not open"));
        return;
      }
      // A request made while the socket waits for the shutting-down daemon to
      // exit is rejected as on a socket that is not open, unsent: the daemon
      // serves nothing more, and no request is written again after a
      // reconnect. Those written before the refusal are settled by their
      // replies or, at the close, by flushPending, as any request is.
      if (socket === refusedSocket) {
        reject(new Error("ws not open"));
        return;
      }
      const queued = {
        write: writeNow,
        reject: (reason: Error) => {
          timer?.cancel();
          reject(reason);
        },
      };
      const expireAfter = (timeoutMs: number) => {
        timer = clock.after(timeoutMs, () => {
          timer = null;
          if (rid === null) {
            connecting = connecting.filter((q) => q !== queued);
            reject(new Error("ws not open"));
            return;
          }
          expire(rid, timeoutMs);
        });
      };
      if (socket.readyState === WebSocket.CONNECTING) {
        connecting.push(queued);
        if (opts.timeoutMs !== undefined) expireAfter(opts.timeoutMs);
        return;
      }
      if (socket.readyState !== WebSocket.OPEN) {
        reject(new Error("ws not open"));
        return;
      }
      writeNow(socket);
      if (opts.timeoutMs !== undefined) expireAfter(opts.timeoutMs);
    });
  }

  function expire(rid: string, timeoutMs: number): void {
    const settle = pending.get(rid);
    if (!settle) return;
    pending.delete(rid);
    settle.fail({
      ok: false,
      error: { code: "request_timeout", msg: `no reply within ${timeoutMs} ms` },
    });
  }

  function flushConnecting(socket: WebSocket): void {
    const queued = connecting;
    connecting = [];
    for (const request of queued) request.write(socket);
  }

  function rejectConnecting(): void {
    const queued = connecting;
    connecting = [];
    for (const request of queued) request.reject(new Error("ws connection closed"));
  }

  // The Timeline supplies the DOM-commit end of the trace and has no handle on
  // this client, so the collector is published for it here. A trace report is
  // fire-and-forget: a rejected post (socket closing) drops that one sample.
  setActiveTraceCollector(
    createTraceCollector({
      post: (req) => {
        void send(req).catch(() => {});
      },
    }),
  );

  async function onOpen(socket: WebSocket): Promise<void> {
    reconnectAttempt = 0;
    dispatch({ type: "conn/status", status: "connected" });
    // Capability belongs to the current daemon process. Clear a previous
    // connection's answer before probing this hello so stale host tabs cannot
    // survive a reconnect to a different/non-macOS daemon.
    dispatch({ type: "translator/availability", host: false });
    dispatch({ type: "translator/plamo", url: null });
    const probeGeneration = ++plamoProbeGeneration;
    const navType = firstHello ? navigationType() : undefined;
    const ua = globalThis.navigator?.userAgent;
    firstHello = false;
    try {
      const hello = await send({
        op: "hello",
        role: "user",
        ccmsg_version: VERSION,
        protocol: PROTOCOL_VERSION,
        ...(navType !== undefined ? { nav_type: navType } : {}),
        ...(ua ? { ua: summarizeUserAgent(ua, globalThis.navigator?.maxTouchPoints ?? 0) } : {}),
      });
      // 終了の処理中の daemon は hello を断り (DR-0002 §4)、以降の要求も受けない。
      // この接続では何も送らず (send が拒否し、keepalive の ping も止める)、daemon の
      // 終了による切断を待ち、既存の再接続で後継の daemon に繋ぐ。版の照合も後継との
      // hello で行う。
      if (!hello.ok && hello.error.code === ErrorCode.daemon_shutting_down) {
        if (socket !== ws) return;
        refusedSocket = socket;
        stopKeepalive();
        dispatch({ type: "conn/status", status: "restarting" });
        return;
      }
      // bundle と daemon の version 照合は handshake の他の何よりも先。
      // 不一致のまま先へ進むと、wire protocol が動いた upgrade
      // (v0.136.0 の request_id 必須化) では以降の全 op が失敗して沈黙する。
      // 一致していれば dispatch は null で、前の接続で立った導線を畳む。
      //
      // hello が拒否された時ほどこの照合が要る (その拒否自体が protocol 変更の
      // 症状) ので、その場合は hello 不要の ping から version を取りに行く。
      // どちらも取れなければ判定材料が無いので、再接続の backoff に委ねる。
      const guard = await reactToHandshakeVersion(
        hello,
        async () => {
          const probe = await send({ op: "ping" }).catch(() => null);
          if (!probe?.ok) return null;
          return {
            version: probe.version,
            ...(probe.protocol !== undefined ? { protocol: probe.protocol } : {}),
          };
        },
        { version: VERSION, protocol: PROTOCOL_VERSION },
      );
      if (guard) {
        dispatch({
          type: "version-mismatch/detected",
          mismatch: mismatchOf(guard.outcome, guard.daemonVersion),
        });
      }
      if (hello.ok) {
        // daemon 自身のログインと現在のログイン (DR-0074 §12)。daemon は現在の
        // ログインを読み直してから hello に応答するので、購読の前の変化もここで
        // 揃う。項目が無ければ前の接続の値を引き継がない。
        dispatch({ type: "daemon-logins/loaded", logins: daemonLoginsOf(hello) });
        // Terminal タブの gateway URL
        // (docs/issue/archive/2026-07-21-webui-terminal-tab-embed.md)。
        // daemon の config.json 未設定時は省略されるため null に落とす。SessionView は `hyoui_session_id` 解決済みかつこの URL が
        // ある場合のみ Terminal タブを表示する。
        dispatch({
          type: "terminal-gateway/loaded",
          url: hello.terminal_gateway_url ?? null,
        });
        // 同じく hello 由来の capability (llm_usage_url 設定済みか)。前の接続の
        // 答えを引き継がないよう、省略時は明示的に false へ落とす — daemon の
        // 設定が変わった後に再接続した時、古い capability のまま Usage ボタンが
        // 残ると押した先で必ずエラーになる。
        dispatch({
          type: "llm-usage/availability",
          available: hello.llm_usage_available === true,
        });
        // 使用量 endpoint の capability。usage とは独立に設定できるので別
        // dispatch — 片方だけ設定した daemon で、もう片方のセクションを
        // 出さないための判断材料になる。
        dispatch({
          type: "llm-stats/availability",
          available: hello.llm_stats_available === true,
        });
        // upstream service status も同じ扱い。加えて、capability が立って
        // いれば接続直後に 1 回だけ report を取りに行く: topbar の badge は
        // 表示中の画面に関係なく出るので、/usage を開くまで空という状態を
        // 作らない。以降は 529 を観測した daemon の push (ev:"llm_status")
        // と /usage 側の再取得が更新する — 定期 poll は張らない。
        dispatch({
          type: "llm-status/availability",
          available: hello.llm_status_available === true,
        });
        if (hello.llm_status_available === true) {
          void send({
            op: "llm_status",
          }).then((res) => {
            // 取れなければ badge が出ないだけ。ここで画面にエラーを出すと、
            // gateway が落ちている間ずっと全画面に無関係な警告が出る。
            if (!res.ok) return;
            const { ok: _ok, ...report } = res;
            dispatch({ type: "llm-status/loaded", report });
          });
        }
        // sandbox origin (DR-0030) の capability。同じ理由で省略時は false へ
        // 明示的に落とす — daemon の設定が消えた後に古い capability が残ると、
        // FileViewer の「HTML として開く」が必ず失敗するボタンになる。
        dispatch({
          type: "sandbox/availability",
          available: hello.sandbox_available === true,
        });
        // 起動の capability も同じ扱い。daemon に launcher が無ければ起動の
        // 導線は押した先で行き止まりになるので、そこでは出さない。
        dispatch({
          type: "launch/availability",
          available: hello.launch_available === true,
        });
        // userscript が保存されているか (DR-0057 §2)。GLOBALS の行と、ページの
        // 起動時に読み込むかどうか (userscript.ts) がこれを見る。接続のたびに
        // 読み直すので、別の端末で保存したものも再接続で揃う。待たずに先へ進む。
        void send({ op: "userscript_read" }).then(
          (res) => {
            if (res.ok) dispatch({ type: "userscript/saved", saved: res.source !== undefined });
          },
          () => {},
        );
        // ja(plamo) の翻訳サーバ (DR-0049): URL が来たらブラウザから
        // `/health` を確かめ、通った時だけタブを出す。待たずに先へ進む —
        // 翻訳サーバの到達性で handshake を遅らせない。
        const plamoUrl = hello.translate_plamo_url;
        if (plamoUrl !== undefined) {
          void probePlamoHealth(plamoUrl).then((healthy) => {
            if (healthy && probeGeneration === plamoProbeGeneration) {
              dispatch({ type: "translator/plamo", url: plamoUrl });
            }
          });
        }
      }
      await send({ op: "subscribe" });
      const peers = await send({ op: "peers" });
      if (peers.ok) {
        dispatch({ type: "peers/loaded", peers: peers.peers });
      }
      // U1: initial the agents rows paint + daemon provenance for the
      // footer. Neither failure here should abort the handshake above (both
      // already landed) — a rejection just falls through to the catch below
      // and skips these two dispatches, same as any other mid-handshake drop.
      const agentsRes = await send({ op: "agents" });
      if (agentsRes.ok) dispatch({ type: "agents/loaded", agents: agentsRes.agents });
      // Initial paint of the "stopped on an API error" set for the sidebar;
      // later changes arrive as `ev:"session_errors"` pushes. Same
      // failure-tolerance as the agents fetch above.
      const errorsRes = await send({
        op: "session_errors",
      });
      if (errorsRes.ok) dispatch({ type: "session-errors/loaded", errors: errorsRes.errors });
      const ping = await send({ op: "ping" });
      if (ping.ok) dispatch({ type: "daemon-logins/loaded", logins: daemonLoginsOf(ping) });
      if (ping.ok)
        dispatch({
          type: "daemon-info/loaded",
          version: ping.version,
          ...(ping.protocol !== undefined ? { protocol: ping.protocol } : {}),
          exe: ping.exe,
          home: ping.home,
          webuiUrls: ping.webui_urls,
          ...(ping.claude_version !== undefined
            ? {
                claudeVersion: {
                  version: ping.claude_version.version,
                  at: ping.claude_version.observed_at,
                },
              }
            : {}),
        });
      // DR-0023 host capability probe. An empty batch verifies the daemon can
      // find/build its helper without starting TranslationSession or translating
      // dummy content; a later per-item model error hides the tab at first use.
      const translate = await send({
        op: "translate",
        texts: [],
      });
      dispatch({ type: "translator/availability", host: translate.ok });
    } catch {
      // socket dropped mid-handshake; onClose already schedules the reconnect.
    }
  }

  function onMessage(data: string): void {
    const frame = readDaemonFrame(data);
    if (frame.kind === "invalid") {
      console.warn(`ccmsg: dropped a frame outside the wire's schema: ${frame.failure.summary}`);
      return;
    }
    if (frame.kind === "event") {
      onStreamEvent(frame.event);
      return;
    }
    // A reply with no request_id answers no request we can name (the daemon
    // sends one only for a line it could not read as a request). Nothing to
    // settle, and guessing a caller would settle the wrong one — drop it.
    if (frame.requestId === undefined) return;
    const settle = pending.get(frame.requestId);
    pending.delete(frame.requestId);
    settle?.reply(frame);
  }

  function onStreamEvent(streamEv: StreamEvent): void {
    if (streamEv.ev === "restarting") {
      dispatch({ type: "conn/status", status: "restarting" });
      return;
    }
    // U1: live push whenever the daemon's merged agents rows
    // result changes (only emitted while >=1 user-role subscriber is
    // connected) — folds straight into the same agents/loaded action the
    // one-shot op:"agents" reply in onOpen uses, so the reducer has exactly
    // one code path for "replace the agents list".
    if (streamEv.ev === "agents") {
      dispatch({
        type: "agents/loaded",
        agents: streamEv.agents,
      });
      return;
    }
    // Live push whenever the set of sessions stopped on a harness API error
    // changes (a session hitting one, recovering, or disconnecting while
    // flagged). Always the full list, never a delta, so this folds into the
    // same session-errors/loaded action the one-shot op:"session_errors" reply
    // in onOpen uses — one reducer path for "replace the error set", same
    // pattern as ev:"agents" above.
    if (streamEv.ev === "session_errors") {
      dispatch({
        type: "session-errors/loaded",
        errors: streamEv.errors,
      });
      return;
    }
    // U1: live push whenever the connected-session list changes (registers,
    // fully disconnects, or updates hello metadata) — folds straight into the
    // same peers/loaded action the one-shot op:"peers" reply in onOpen uses,
    // so the reducer has exactly one code path for "replace the peers list"
    // (same pattern as ev:"agents" above; issue
    // 2026-07-12-peers-live-update-protocol).
    if (streamEv.ev === "peers") {
      dispatch({ type: "peers/loaded", peers: streamEv.peers });
      return;
    }
    // Every say the person has not read (DR-0045 §7) — the full set, both on
    // connect and whenever it changes. Replacing rather than merging is what
    // turns a say read in another tab to 🔕 here. Same "replace the set" shape
    // as ev:"peers" above.
    if (streamEv.ev === "say_unread") {
      dispatch({ type: "say-unread/loaded", says: streamEv.says });
      return;
    }
    // The says of the sessions' subagents and teammates (DR-0050 §10), read or
    // not — the full set, replaced the same way. They are drawn in the main
    // Timeline from this, their rows being in the agents' own transcripts.
    if (streamEv.ev === "agent_says") {
      dispatch({ type: "agent-says/loaded", says: streamEv.says });
      return;
    }
    // The comments of a session this tab looks at (DR-0062 §10): the whole
    // set as the tab begins to look, then each comment and thread as it
    // changes.
    if (streamEv.ev === "comments") {
      dispatch({
        type: "comments/loaded",
        sid: streamEv.session_id,
        comments: streamEv.comments,
        threads: streamEv.threads,
        drafts: streamEv.drafts,
        readMarks: streamEv.read_marks,
      });
      return;
    }
    // The FAB's drafts (DR-0062 §15): one as it changes, one whose record
    // went.
    if (streamEv.ev === "prompt_draft") {
      dispatch({ type: "prompt-draft/changed", draft: streamEv.draft });
      return;
    }
    if (streamEv.ev === "prompt_draft_removed") {
      dispatch({ type: "prompt-draft/removed", sid: streamEv.session_id, id: streamEv.id });
      return;
    }
    if (streamEv.ev === "comment") {
      dispatch({ type: "comment/changed", comment: streamEv.comment });
      return;
    }
    if (streamEv.ev === "comment_thread") {
      dispatch({ type: "comment-thread/changed", thread: streamEv.thread });
      return;
    }
    // A response's read mark (DR-0068 §4), from this tab or another device.
    if (streamEv.ev === "read_mark") {
      dispatch({ type: "read-mark/changed", mark: streamEv.mark });
      return;
    }
    // The person's state of the requests for permission (DR-0040 §5): the
    // ones not acted on and the project permissions applied, the full state on
    // connect and whenever it changes, replaced the same way. The requests
    // themselves are drawn from the transcripts' `permit` calls.
    // Every session's bookmarks (DR-0058) — the full set, replaced the same
    // way, so a bookmark set in another tab shows here.
    // A project's autoMode as just written (DR-0063 §7), from any tab: the
    // Status tab showing a session of that project draws it.
    if (streamEv.ev === "project_auto_mode") {
      dispatch({ type: "project-auto-mode/loaded", key: streamEv.key, project: streamEv.project });
      return;
    }
    if (streamEv.ev === "bookmarks") {
      dispatch({ type: "bookmarks/loaded", sessions: streamEv.sessions });
      return;
    }
    if (streamEv.ev === "permit_state") {
      dispatch({
        type: "permit-state/loaded",
        unread: streamEv.unread,
        granted: streamEv.granted,
        marks: streamEv.marks,
        rules: streamEv.rules,
      });
      return;
    }
    if (streamEv.ev === "request_overrides") {
      dispatch({ type: "request-overrides/loaded", sessions: streamEv.sessions });
      return;
    }
    if (streamEv.ev === "request_override") {
      const { session_id, target, model, effort } = streamEv;
      dispatch({
        type: "request-overrides/changed",
        sid: session_id,
        target,
        values: { model, effort },
      });
      return;
    }
    // A bash mode command ended in a session (DR-0040 §11): the
    // 「! で実行」 that sent it shows it done.
    if (streamEv.ev === "bash_command_ended") {
      dispatch({ type: "bash-command/ended", sid: streamEv.sid, command: streamEv.command });
      return;
    }
    // Prompt-cache windows the daemon is tracking from the LLM gateway's
    // event stream — the full non-expired set, both on connect (catch-up for
    // windows that opened before this tab existed) and on every new request.
    // One reducer path for "replace the set", same shape as ev:"peers" above.
    if (streamEv.ev === "llm_requests") {
      dispatch({
        type: "llm-requests/loaded",
        requests: streamEv.requests,
      });
      return;
    }
    // Freshly re-read upstream service status, pushed after the gateway told
    // the daemon an upstream returned 529 (gateway DR-0021 §6). Same "replace
    // the whole thing" shape as ev:"llm_requests" above — the report always
    // covers every configured service.
    if (streamEv.ev === "llm_status") {
      dispatch({
        type: "llm-status/loaded",
        report: streamEv.report,
      });
      return;
    }
    // This host's Claude Code version, re-read by the daemon after a
    // claude_update from any tab (DR-0043 §8): every tab shows it at once.
    if (streamEv.ev === "claude_version") {
      dispatch({
        type: "claude-version/observed",
        observed: { version: streamEv.version, at: streamEv.observed_at },
      });
      return;
    }
    // The current login, re-read by the daemon and changed (DR-0074 §9).
    if (streamEv.ev === "current_login") {
      dispatch({ type: "current-login/observed", current_login: streamEv.current_login });
      return;
    }
    // Live-tail push for a session's transcript (DR-0009 addendum,
    // transcript_subscribe): folded into the sid's TimelineState by the
    // reducer's applyTimelineTail, which is the one place that decides
    // whether this batch is contiguous with what's cached (see its doc
    // comment) — this layer just relays the wire shape verbatim.
    if (streamEv.ev === "transcript") {
      // trace: arrival, then the reducer's return — the pair isolates "the tab
      // got it late" from "the tab got it on time and the store was slow".
      const trace = activeTraceCollector();
      trace?.noteWsReceive(streamEv.sid, streamEv.start, streamEv.end, streamEv.size);
      const agent = agentRefOfWire(streamEv);
      dispatch({
        type: "timeline/tail",
        sid: streamEv.sid,
        ...(agent !== null ? { agent } : {}),
        lines: streamEv.lines,
        start: streamEv.start,
        end: streamEv.end,
        size: streamEv.size,
      });
      trace?.noteStoreDispatch(streamEv.sid, streamEv.end);
      return;
    }
    // Live-tail push for a session's folded status (DR-0020 Phase 1/2
    // session_status_subscribe): folds straight into `session-status/loaded`,
    // the same action sessionStatusSubscribe's own resolved response
    // dispatches for the initial snapshot — the reducer has exactly one
    // "replace this sid's snapshot" code path (same pattern as
    // ev:"transcript" above, minus contiguity bookkeeping since this is
    // always a full recomputed snapshot, not an append).
    if (streamEv.ev === "session_status") {
      // The push is the snapshot plus `ev` / `sid`: everything else goes to
      // the store as the schema read it, so a field added to the snapshot
      // reaches the store without a change here.
      const { ev: _ev, sid, ...snapshot } = streamEv;
      dispatch({ type: "session-status/loaded", sid, snapshot });
      return;
    }
  }

  // Settles every in-flight send() with a synthetic error response instead of
  // leaving its Promise pending forever, and empties the registry so a stale
  // resolver can never be mis-matched (a request_id reused after reconnect) to
  // a reply that arrives on a later, reconnected socket.
  function flushPending(): void {
    const closed: ErrorResponse = {
      ok: false,
      error: { code: "connection_closed", msg: "ws connection closed" },
    };
    const stale = [...pending.values()];
    pending = new Map();
    for (const settle of stale) settle.fail(closed);
  }

  function stopKeepalive(): void {
    keepaliveTimer?.cancel();
    keepaliveTimer = null;
    keepaliveTimeout?.cancel();
    keepaliveTimeout = null;
  }

  function startKeepalive(socket: WebSocket): void {
    stopKeepalive();
    lastReceivedAt = clock.now();
    const check = () => {
      // The next check is set before this one acts, so a check that replaces
      // the socket (connect() stops the keepalive) cancels it too.
      keepaliveTimer = clock.after(KEEPALIVE_CHECK_MS, check);
      if (socket !== ws || socket.readyState !== WebSocket.OPEN) return;
      if (keepaliveTimeout !== null || clock.now() - lastReceivedAt < KEEPALIVE_IDLE_MS) return;

      void send({ op: "ping" }).then(() => {
        if (socket !== ws || keepaliveTimeout === null) return;
        keepaliveTimeout.cancel();
        keepaliveTimeout = null;
      });
      keepaliveTimeout = clock.after(KEEPALIVE_TIMEOUT_MS, () => {
        if (socket !== ws) return;
        keepaliveTimeout = null;
        connect();
      });
    };
    keepaliveTimer = clock.after(KEEPALIVE_CHECK_MS, check);
  }

  function onClose(): void {
    stopKeepalive();
    dispatch({ type: "conn/status", status: "disconnected" });
    rejectConnecting();
    flushPending();
    if (closedByUs) return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 30000;
    reconnectAttempt++;
    reconnectTimer = clock.after(delay, connect);
  }

  function connect(): void {
    closedByUs = false;
    stopKeepalive();
    // A manual connect() supersedes any scheduled auto-reconnect; without this,
    // the pending timer would fire later and knock down the fresh socket.
    reconnectTimer?.cancel();
    reconnectTimer = null;
    // Belt-and-suspenders: also flush on connect() itself, in case it's ever
    // invoked (e.g. a manual reconnect) without onClose having run first.
    rejectConnecting();
    flushPending();
    const previous = ws;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${location.host}/ws`);
    ws = socket;
    // Every listener below is guarded with `socket !== ws`: once `connect()`
    // runs again, `ws` points at the newer socket but this `socket` const
    // still names the one this closure was created for. A stale socket's
    // events (a delayed reply, or its own close firing after we've already
    // moved on) must never touch `pending`/dispatch on behalf of the current
    // connection — that's the mis-delivery this whole file exists to avoid.
    socket.addEventListener("open", () => {
      if (socket !== ws) return;
      startKeepalive(socket);
      void onOpen(socket);
      flushConnecting(socket);
    });
    socket.addEventListener("message", (e) => {
      if (socket !== ws) return;
      lastReceivedAt = clock.now();
      // The daemon writes text frames only.
      if (typeof e.data === "string") onMessage(e.data);
    });
    socket.addEventListener("close", () => {
      if (socket !== ws) return;
      onClose();
    });
    // Close the outgoing socket now that `ws` no longer references it, so it
    // stops holding a live connection open in the background. Its close
    // event (real or synthetic) is a no-op thanks to the guard above.
    if (previous) {
      try {
        previous.close();
      } catch {
        // best-effort; the socket is being discarded either way.
      }
    }
  }

  // The session's own Timeline and each of its agents' are subscriptions of
  // their own on the daemon (DR-0025 §4), so each is ordered on its own.
  const transcriptSubscriptions = orderSubscriptions<
    ReplyOf<"transcript_subscribe">,
    ReplyOf<"transcript_unsubscribe">,
    TranscriptTarget
  >(
    {
      subscribe: ({ sid, agent }) => send({ op: "transcript_subscribe", sid, ...agent }),
      unsubscribe: ({ sid, agent }) => send({ op: "transcript_unsubscribe", sid, ...agent }),
      superseded: ({ sid }) => ({ ok: true, sid }),
    },
    ({ sid, agent }) => transcriptTargetKey(sid, agent),
  );
  const sessionStatusSubscriptions = orderSubscriptions<
    ReplyOf<"session_status_subscribe">,
    ReplyOf<"session_status_unsubscribe">
  >(
    {
      subscribe: (sid) => send({ op: "session_status_subscribe", sid }),
      unsubscribe: (sid) => send({ op: "session_status_unsubscribe", sid }),
      superseded: (sid) => ({ ok: true, sid }),
    },
    (sid) => sid,
  );

  return {
    connect,
    close() {
      closedByUs = true;
      stopKeepalive();
      // Cancel a scheduled auto-reconnect too: close() means "stop", including
      // the reconnect already queued by a close event that preceded this call.
      reconnectTimer?.cancel();
      reconnectTimer = null;
      ws?.close();
    },
    sayRead: (ids) => send({ op: "say_read", ids: [...ids] }),
    notificationList: (sid) => send({ op: "notification_list", sid }),
    bookmarkSet: (sid, uuid, on) => send({ op: "bookmark_set", sid, uuid, on }),
    bookmarkRows: (sid) => send({ op: "bookmark_rows", sid }),
    goneSessions: () => send({ op: "gone_sessions" }),
    goneSessionRemove: (login, sid) => send({ op: "gone_session_remove", login, sid }),
    promptRows: (sid, since) =>
      send({ op: "prompt_rows", sid, ...(since !== undefined ? { since } : {}) }),
    permitRead: (ids) => send({ op: "permit_read", ids: [...ids] }),
    permitAttachmentRead: (sid, tool_use_id, path) =>
      send({ op: "permit_attachment_read", sid, tool_use_id, path }),
    permitSettingsRead: (sid, tool_use_id) =>
      send({ op: "permit_settings_read", sid, tool_use_id }),
    permitPermissionApply: (sid, tool_use_id, index, change) =>
      send({ op: "permit_permission_apply", sid, tool_use_id, index, change }),
    permitDismiss: (sid, tool_use_id, kind, index, dismissed) =>
      send({ op: "permit_dismiss", sid, tool_use_id, kind, index, dismissed }),
    permitGrant: (sid, tool_use_id, items) => send({ op: "permit_grant", sid, tool_use_id, items }),
    peers: () => send({ op: "peers" }),
    fsList: (sid, path) => send({ op: "fs_list", sid, ...(path !== undefined ? { path } : {}) }),
    fsRead: (sid, path) => send({ op: "fs_read", sid, path }),
    fsReadExternal: (sid, path) => send({ op: "fs_read_external", sid, path }),
    fsListWorkspace: (sid, path) => send({ op: "fs_list_workspace", sid, path }),
    fsReadWorkspace: (sid, path) => send({ op: "fs_read_workspace", sid, path }),
    fsStatBatch: (sid, paths) => send({ op: "fs_stat_batch", sid, paths }),
    fsFind: (sid, kind, root, query, respectGitignore) =>
      send({
        op: "fs_find",
        sid,
        kind,
        ...(root !== undefined ? { root } : {}),
        query,
        respect_gitignore: respectGitignore,
      }),
    fsCreate: (sid, path, kind, content) => send({ op: "fs_create", sid, path, kind, content }),
    fsDelete: (sid, path, kind) => send({ op: "fs_delete", sid, path, kind }),
    fsEdit: (sid, path, kind, content, expected_mtime, expected_size) =>
      send({
        op: "fs_edit",
        sid,
        path,
        kind,
        content,
        expected_mtime,
        expected_size,
      }),
    sandboxGrant: (sid, path, kind) =>
      send({ op: "sandbox_grant", sid, path, kind }, { timeoutMs: SANDBOX_GRANT_REPLY_TIMEOUT_MS }),
    sandboxGrantSvg: (content) =>
      send({ op: "sandbox_grant_svg", content }, { timeoutMs: SANDBOX_GRANT_REPLY_TIMEOUT_MS }),
    sandboxRevoke: (gid) => send({ op: "sandbox_revoke", gid }),
    transcriptRead: (sid, opts) =>
      send({
        op: "transcript_read",
        sid,
        ...(opts?.before !== undefined ? { before: opts.before } : {}),
        ...(opts?.after !== undefined ? { after: opts.after } : {}),
        ...(opts?.max_bytes !== undefined ? { max_bytes: opts.max_bytes } : {}),
        ...(opts?.agent_id !== undefined ? { agent_id: opts.agent_id } : {}),
        ...(opts?.run_id !== undefined ? { run_id: opts.run_id } : {}),
        ...(opts?.teammate !== undefined ? { teammate: opts.teammate } : {}),
        ...(opts?.agyid !== undefined ? { agyid: opts.agyid } : {}),
      }),
    transcriptSubscribe: (sid, agent) => transcriptSubscriptions.subscribe({ sid, agent }),
    transcriptUnsubscribe: (sid, agent) => transcriptSubscriptions.unsubscribe({ sid, agent }),
    sessionStatus: (sid) => send({ op: "session_status", sid }),
    sessionStatusSubscribe: (sid) => sessionStatusSubscriptions.subscribe(sid),
    sessionStatusUnsubscribe: (sid) => sessionStatusSubscriptions.unsubscribe(sid),
    agents: () => send({ op: "agents" }),
    sessionErrors: () => send({ op: "session_errors" }),
    sessionSearch: (params) => send({ op: "session_search", ...params }),
    forkOrigin: (sid) => send({ op: "fork_origin", sid }),
    agyResponseRead: (agyid, seq) => send({ op: "agy_response_read", agyid, seq }),
    agyStepOutputRead: (sid, agyid, step) => send({ op: "agy_step_output_read", sid, agyid, step }),
    sessionDumpFile: (params) => send({ op: "session_dump_file", ...params }),
    sessionDumpAdjust: (path, prompt, model) =>
      send({ op: "session_dump_adjust", path, prompt, model }),
    ping: () => send({ op: "ping" }),
    translate: (texts) => send({ op: "translate", texts }),
    dirTree: (roots, opts) =>
      send({
        op: "dir_tree",
        roots,
        ...(opts?.depth !== undefined ? { depth: opts.depth } : {}),
        ...(opts?.filter !== undefined ? { filter: opts.filter } : {}),
      }),
    sessionLaunch: (req) => send({ op: "session_launch", ...req }),
    sessionLauncherConfig: () => send({ op: "session_launcher_config" }),
    sessionRunsAs: (sessionId) => send({ op: "session_runs_as", session_id: sessionId }),
    sessionKill: (sessionId, opts) =>
      send({
        op: "session_kill",
        session_id: sessionId,
        ...(opts?.force ? { force: true } : {}),
      }),
    sessionRestart: (sessionId, ask) =>
      send({ op: "session_restart", session_id: sessionId, ...ask }),
    watchUserAbort: (sessionId, id) => send({ op: "watch_user_abort", session_id: sessionId, id }),
    sessionRename: (sessionId, title) =>
      send(
        { op: "session_rename", session_id: sessionId, title },
        { timeoutMs: SESSION_RENAME_REPLY_TIMEOUT_MS },
      ),
    userPrompt: (sessionId, text, override, mode) =>
      send(
        {
          op: "user_prompt",
          session_id: sessionId,
          text,
          ...(override?.model !== undefined ? { model: override.model } : {}),
          ...(override?.effort !== undefined ? { effort: override.effort } : {}),
          ...(mode !== undefined ? { mode } : {}),
        },
        { timeoutMs: USER_PROMPT_REPLY_TIMEOUT_MS },
      ),
    requestOverride: (sessionId, patch) =>
      send(
        {
          op: "request_override",
          session_id: sessionId,
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        },
        { timeoutMs: REQUEST_OVERRIDE_REPLY_TIMEOUT_MS },
      ),
    userMessage: (sessionId, agentId, text) =>
      send(
        { op: "user_message", session_id: sessionId, agent_id: agentId, text },
        { timeoutMs: USER_MESSAGE_REPLY_TIMEOUT_MS },
      ),
    turnAbort: (sessionId) =>
      send({ op: "turn_abort", session_id: sessionId }, { timeoutMs: TURN_ABORT_REPLY_TIMEOUT_MS }),
    commentAdd: (sessionId, comment) =>
      send(
        {
          op: "comment_add",
          session_id: sessionId,
          anchor: comment.anchor,
          body: comment.body,
          btw: comment.btw,
          attachments: [...comment.attachments],
          send_now: comment.sendNow,
        },
        { timeoutMs: COMMENT_SEND_REPLY_TIMEOUT_MS },
      ),
    commentBtwCancel: (sessionId, cid) =>
      send({ op: "comment_btw_cancel", session_id: sessionId, cid }),
    commentBtwRetry: (sessionId, cid) =>
      send({ op: "comment_btw_retry", session_id: sessionId, cid }),
    commentUpdate: (sessionId, cid, seenUpdatedAt, body, attachments, btw) =>
      send({
        op: "comment_update",
        session_id: sessionId,
        cid,
        seen_updated_at: seenUpdatedAt,
        body,
        attachments: [...attachments],
        ...(btw !== undefined ? { btw } : {}),
      }),
    commentDelete: (sessionId, cid, seenUpdatedAt) =>
      send({ op: "comment_delete", session_id: sessionId, cid, seen_updated_at: seenUpdatedAt }),
    commentResolve: (sessionId, cid, resolved, seenCid) =>
      send({ op: "comment_resolve", session_id: sessionId, cid, resolved, seen_cid: seenCid }),
    readMarkSet: (sessionId, uuid, read) =>
      send({ op: "read_mark_set", session_id: sessionId, uuid, read }),
    queueSend: (sessionId, items) =>
      send(
        { op: "queue_send", session_id: sessionId, items: [...items] },
        { timeoutMs: COMMENT_SEND_REPLY_TIMEOUT_MS },
      ),
    unconfirmedSettle: (sessionId, item, action, seenUpdatedAt) =>
      send({
        op: "unconfirmed_settle",
        session_id: sessionId,
        item,
        action,
        seen_updated_at: seenUpdatedAt,
      }),
    promptQueueAdd: (sessionId, text, attachments) =>
      send({ op: "prompt_queue_add", session_id: sessionId, text, attachments: [...attachments] }),
    promptQueueUpdate: (sessionId, id, seenUpdatedAt, text, attachments) =>
      send({
        op: "prompt_queue_update",
        session_id: sessionId,
        id,
        seen_updated_at: seenUpdatedAt,
        text,
        attachments: [...attachments],
      }),
    promptQueueDelete: (sessionId, id, seenUpdatedAt) =>
      send({
        op: "prompt_queue_delete",
        session_id: sessionId,
        id,
        seen_updated_at: seenUpdatedAt,
      }),
    secretPut: (sessionId, value) => send({ op: "secret_put", session_id: sessionId, value }),
    secretDiscard: (sessionId) => send({ op: "secret_discard", session_id: sessionId }),
    secretStatus: (sessionId) => send({ op: "secret_status", session_id: sessionId }),
    sessionEnv: (sessionId) =>
      send({
        op: "session_env",
        session_id: sessionId,
      }),
    llmUsage: (opts) =>
      send({
        op: "llm_usage",
        ...(opts?.refresh ? { refresh: true } : {}),
      }),
    llmStats: (days) =>
      send({
        op: "llm_stats",
        ...(days !== undefined ? { days } : {}),
      }),
    llmStatus: (opts) =>
      send({
        op: "llm_status",
        ...(opts?.refresh ? { refresh: true } : {}),
      }),
    claudeUpdate: () => send({ op: "claude_update" }),
    projectAutoModeRead: async (sessionId) => {
      const reply = await send({ op: "project_auto_mode_read", session_id: sessionId });
      if (reply.ok) {
        dispatch({ type: "project-auto-mode/loaded", key: reply.key, project: reply.project });
      }
      return reply;
    },
    projectAutoModeWrite: (sessionId, section, change) =>
      send({ op: "project_auto_mode_write", session_id: sessionId, section, ...change }),
    autoModeDefaultsRead: (version) => send({ op: "auto_mode_defaults_read", version }),
    userscriptRead: () => send({ op: "userscript_read" }),
    userscriptWrite: (source) => send({ op: "userscript_write", source }),
    userscriptLoad: () => send({ op: "userscript_load" }),
    userscriptDelete: () => send({ op: "userscript_delete" }),
  };
}
