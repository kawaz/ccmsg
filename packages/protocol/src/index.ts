// The shapes of the JSON that crosses process boundaries, shared by the
// daemon, the CLI, the webui and the hooks (DR-0038 §3), and the constants
// both ends of them must agree on. This file re-exports every module beside
// it; which module holds which shape, who reads it and the house rules for
// reading are laid out in docs/design/protocol-package.md.

export * from "./version.ts";
export { compareVersions } from "./version-compare.ts";
export * from "./paths.ts";
export * from "./tree-order.ts";
export * from "./module-op.ts";
export * from "./config-migration.ts";
export * from "./search-query.ts";
export * from "./file-search-query.ts";
export * from "./ccmsg-address.ts";
export * from "./ccmsg-direct-transcript.ts";
export * from "./parse.ts";
export * from "./agy.ts";
export * from "./agy-view.ts";
export * from "./conversation-wake.ts";
export * from "./watch.ts";
import { AgyErrorCode } from "./agy.ts";
export * from "./json-value.ts";
export * from "./transcript-content.ts";
export * from "./transcript-attachment.ts";
export * from "./transcript-row.ts";
export * from "./transcript-tool-result.ts";
export * from "./agent-meta.ts";
export * from "./session-files.ts";
export * from "./allowed-origins.ts";
export * from "./say-dictionary.ts";
export * from "./say-command.ts";
export * from "./webui-url.ts";
export * from "./workflow-run.ts";
export * from "./sidecar.ts";
export * from "./watch-child.ts";
export * from "./watch-notice.ts";
export * from "./peer-tools.ts";
export * from "./peer-tools-text.ts";
export * from "./permit-request.ts";
export * from "./bookmarks.ts";
export * from "./gone-sessions.ts";
export * from "./prompt-rows.ts";
export * from "./landed-prompts.ts";
export * from "./secret.ts";
export * from "./userscript.ts";
export * from "./btw.ts";
export * from "./entrypoint.ts";
export * from "./project-auto-mode.ts";
export * from "./comments.ts";
export * from "./comment-reply.ts";
export * from "./nothing-to-reply.ts";
export * from "./user-message-kind.ts";
export * from "./launch.ts";
export * from "./session-tool.ts";
export * from "./request-override.ts";
export * from "./login-identity.ts";
export * from "./event-samples.ts";
export * from "./request.ts";
export * from "./session-status.ts";
export * from "./response.ts";
export * from "./stream-event.ts";
export * from "./frame.ts";
export * from "./attachment-upload.ts";
import type { LlmRequestInfo } from "./stream-event.ts";
import type { SessionRepository, SessionVcs } from "./response-sessions.ts";

/** Default HTTP/WS bind for `/ws` (DR-0004 §3).
 *  `CCMSG_HTTP_BIND=off` disables it. Loopback only — a browser's Same-Origin
 *  Policy does not gate WebSocket connections, so binding beyond loopback (or
 *  trusting source-IP alone, e.g. a shared tailnet CGNAT range) would let any
 *  page a browser has open reach this daemon. tailscale serve (or any other
 *  reverse proxy) forwards to loopback from the outside; see `CCMSG_HTTP_ALLOW_ORIGIN`
 *  for allowing that proxy's Origin through the check below. */
export const DEFAULT_HTTP_BIND = "127.0.0.1:8642,[::1]:8642";

/** Default source-IP allowlist for `/ws` and HTTP fallback (DR-0004 §3).
 *  loopback only — override with `CCMSG_HTTP_ALLOW`
 *  (comma-separated CIDR/IP). This is a defense-in-depth belt against a misconfigured
 *  `CCMSG_HTTP_BIND`; the actual trust boundary for browser clients is the `Origin`
 *  header check (see `CCMSG_HTTP_ALLOW_ORIGIN`), since source IP alone can't
 *  distinguish this daemon's own webui from any other page open in the same browser. */
export const DEFAULT_HTTP_ALLOW = "127.0.0.0/8,::1";

/** fs_read (DR-0008) sends at most this many bytes of a file's head; larger
 * files come back `truncated: true` so the viewer can say so instead of
 * silently showing a partial file. */
export const FS_READ_MAX_BYTES = 512 * 1024;

/** DR-0018 §3.1 defaults the config schema gives an absent field. */
export const DEFAULT_DIR_TREE_DEPTH = 2;
export const DEFAULT_LAUNCH_TIMEOUT_SECONDS = 10;
export const DEFAULT_LAUNCH_MAX_CONCURRENCY = 4;

/** transcript_read (DR-0009) returns at most this many bytes of jsonl lines
 * per request; the viewer pages with byte offsets instead of asking for more.
 * 1 MB balances two costs measured on real transcripts: a larger page makes
 * the initial render heavier (every record is materialized into the DOM), a
 * smaller one makes the reader press "older" more often (500 KB was too
 * small, 2 MB too heavy). */
export const TRANSCRIPT_READ_MAX_BYTES = 1024 * 1024;

/** transcript_read's cap for a read with `before` (the viewer's "older").
 * Larger than the tail's: a reader going back is usually loading history to
 * search it with the browser's find-in-page, and a small page only means
 * pressing "older" over and over. */
export const TRANSCRIPT_READ_OLDER_MAX_BYTES = 5 * 1024 * 1024;

/** Historical session search response caps (DR-0021 Phase 1). These are wire
 * contract limits so every client can render truncation consistently. */
export const SESSION_SEARCH_RESULT_MAX = 50;
export const SESSION_SEARCH_MATCH_SUMMARY_MAX = 3;

/** How long a session_search reads (`timeout_ms`, DR-0021 §2.2): the default,
 * and the range any asked value is clamped to. */
export const SESSION_SEARCH_TIMEOUT_DEFAULT_MS = 3000;
export const SESSION_SEARCH_TIMEOUT_MIN_MS = 1000;
export const SESSION_SEARCH_TIMEOUT_MAX_MS = 15000;

/** `ms` clamped to the session_search timeout range. */
export function clampSessionSearchTimeout(ms: number): number {
  return Math.max(SESSION_SEARCH_TIMEOUT_MIN_MS, Math.min(ms, SESSION_SEARCH_TIMEOUT_MAX_MS));
}

/** Fallback length of an upstream prompt cache window, for events that carry
 * neither `cache_expires_at` nor `origin`. Both sides count down to the same
 * deadline, so the assumed length has to be shared; when the gateway states
 * the real one, that wins over this guess. */
export const LLM_PROMPT_CACHE_TTL_MS = 5 * 60 * 1000;

/** When the cache window opened by one request closes, in epoch ms. The
 * daemon prunes with it and the webui draws the ring to it, so the arithmetic
 * lives here once rather than once per side.
 *
 * The gateway states `origin` on every request event, so on such an event a
 * missing deadline is not silence about the cache — it is the gateway saying
 * this request cached nothing, and the window closed the moment it opened.
 * Only an event carrying no `origin` at all falls back to the assumed five
 * minutes. */
export function llmCacheWindowEndMs(info: {
  ts: number;
  cache_expires_at?: number;
  origin?: LlmRequestInfo["origin"];
}): number {
  if (info.cache_expires_at !== undefined) return info.cache_expires_at;
  if (info.origin !== undefined) return info.ts;
  return info.ts + LLM_PROMPT_CACHE_TTL_MS;
}

// ---------------------------------------------------------------------------
// Wire: identity
// ---------------------------------------------------------------------------

export interface SessionIdentity {
  role: "session";
  sid: string;
  /** absolute path the session is working in, from the fixed sources alone
   * (DR-0003 §3 「所在の正本」): `CCMSG_CWD`, the session state file
   * `sidecar begin` writes, `CLAUDE_PROJECT_DIR`. Empty means the caller could not name it, and
   * the daemon then keeps the location it registered earlier instead of
   * blanking it — `repo_root`/`branch` and what the daemon derives from the
   * cwd move with it as one group. */
  cwd: string;
  /** absolute path of this session's Claude Code transcript jsonl (DR-0009).
   * Announced only through the CCMSG_TRANSCRIPT_PATH override; the daemon
   * otherwise finds the session's own `projects/<project>/<sid>.jsonl` at
   * hello time. Validated there, and it is the ONLY file transcript_read
   * serves for this sid. */
  transcript_path?: string;
  /** absolute path of the repository container holding ALL of this repo's
   * workspaces/worktrees (DR-0008 addendum). When announced and accepted by
   * the daemon's hello-time validation (absolute, realpath-resolvable, a
   * strict ancestor of cwd, not "/" or $HOME itself), it becomes the
   * containment root and fs_list/fs_read base so sibling workspaces are
   * browsable. Rejected or absent = cwd is both the browse base and containment root. */
  repo_root?: string;
  /** current branch / bookmark name of the session's checkout, as the hello
   * announces it: the daemon puts it in `vcs.branch` (the only source of a jj
   * bookmark). Empty/absent when detached or unknown. */
  branch?: string;
  /** the version control of the cwd (`PeerInfo.vcs`). The daemon derives it
   * from cwd, taking `branch` from the hello when it names one; a hello does
   * not carry it. Moves with the location group. */
  vcs?: SessionVcs;
  /** the forge repository of the cwd (`PeerInfo.repository`). Derived by the
   * daemon from cwd, as vcs is. Moves with the location group. */
  repository?: SessionRepository;
  /** absolute path of the CLAUDE_CONFIG_DIR this session runs under, as the
   * daemon normalized it at hello time. It adds the directory to those whose
   * sessions a send may reach (`send_message`, DR-0039 §3).
   * Absent when the client did not announce one. */
  config_dir?: string;
}
export interface UserIdentity {
  role: "user";
}
export type Identity = SessionIdentity | UserIdentity;

// ---------------------------------------------------------------------------
// Wire: requests, replies and pushes, one JSON per line
// ---------------------------------------------------------------------------
//
// The requests and their replies are schemas: request.ts and the request-*.ts
// files it joins, response.ts and the response-*.ts files it joins, and the
// pushes in stream-event.ts (DR-0038). What follows are limits the replies
// keep to.

/** Maximum paths per fs_stat_batch request. A single agent message rarely
 * exceeds a handful of file references; the cap defends the daemon against
 * a runaway client from opening an unbounded loop of stat syscalls. Chosen
 * generously (256) so a heavily-cited migration report still fits in one
 * batch without needing multi-round coordination. */
export const FS_STAT_BATCH_MAX_PATHS = 256;

/** Maximum hits one fs_find reply carries. A name search is a navigation aid:
 * past a screenful or two the user narrows the query rather than scrolling, so
 * a modest cap keeps the response small and the walk short. */
export const FS_FIND_RESULT_MAX = 200;

/** Maximum directory entries one fs_find walk will visit before giving up,
 * independent of how many matched. Bounds the syscall cost of a search in a
 * repo whose tree is enormous (a monorepo with vendored dependencies), so one
 * request cannot stall the daemon's synchronous handler indefinitely — the
 * same concern MAX_DIR_TREE_DEPTH addresses for dir_tree. */
export const FS_FIND_VISIT_MAX = 50_000;

/** Bounds on LlmStatsRequest.days. One day is the smallest window the gateway
 * buckets by. The ceiling is a sanity bound rather than a real span — a
 * century of days: the gateway clamps any request to what it actually holds,
 * and the UI's widest view ("yearly") deliberately asks for more than that to
 * mean "everything". It exists only so a typo cannot ask for an absurd number. */
export const LLM_STATS_DAYS_MIN = 1;
export const LLM_STATS_DAYS_MAX = 36_524;

// ---------------------------------------------------------------------------
// Attachment upload over multipart HTTP (DR-0015 §2.3). The body it answers
// with is AttachmentUploadResponseSchema (attachment-upload.ts).
// ---------------------------------------------------------------------------

/** DR-0015 §2.2 default upload size cap (bytes). Overridable via
 * `CCMSG_ATTACHMENT_MAX_BYTES`; upload exceeding this returns HTTP 413. */
export const DEFAULT_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Error codes (string, per DR-0003 §1)
// ---------------------------------------------------------------------------

export const ErrorCode = {
  bad_request: "bad_request",
  // module_hello (DR-0071 §4): the parent of the process at the other end of
  // the socket is not a Claude Code session this daemon reaches, or runs
  // another session than the one the name names.
  unknown_peer: "unknown_peer",
  hello_required: "hello_required",
  // hello (DR-0002 §4): the daemon is shutting down (a version upgrade, a
  // change of login, a restart or a stop) and takes no new client; the
  // client waits for it to exit and connects to the daemon that follows.
  daemon_shutting_down: "daemon_shutting_down",
  invalid_args: "invalid_args",
  // Workspace file access (DR-0008)
  session_not_found: "session_not_found",
  path_forbidden: "path_forbidden",
  not_found: "not_found",
  // fs_create: never overwrites an existing filesystem entry.
  file_exists: "file_exists",
  // fs_edit (in-place text edit): file was modified between read and write.
  file_conflict: "file_conflict",
  // fs_edit: on-disk content sniffed as binary (NUL byte in head) — refusing
  // ensures this op can only mutate what the viewer could faithfully display.
  not_a_text_file: "not_a_text_file",
  // Session launcher (DR-0018): no valid session_launcher configuration means
  // both directory browsing and launch remain closed.
  launcher_not_configured: "launcher_not_configured",
  // session_launch: the launch command could not be started (not found, not
  // executable). No exit code exists, so the reply cannot take its shape.
  launch_command_unavailable: "launch_command_unavailable",
  // session_launch: `launch_max_concurrency` launches are already running, or the
  // daemon is shutting down. Nothing was run; the caller may ask again.
  launch_busy: "launch_busy",
  // session_restart (DR-0028 「restart」): the launch command cannot resume this
  // session (the session's process records no cwd). Checked before the process
  // is stopped.
  restart_unavailable: "restart_unavailable",
  // session_restart: the process was not observed gone within the kill grace,
  // so the launch command was not run.
  restart_timeout: "restart_timeout",
  // DR-0023 host translation: the daemon is not running on macOS, the helper
  // cannot be built/found, or its persistent process failed.
  translate_unavailable: "translate_unavailable",
  translate_helper_failed: "translate_helper_failed",
  // llm_usage: `<configDir>/config.json` has no valid `llm_usage_url`, so there
  // is nothing to proxy. Distinct from llm_usage_unavailable so the webui can
  // tell "operator never set this up" (hide the feature) from "the gateway is
  // down right now" (show the error and let the user retry).
  llm_usage_not_configured: "llm_usage_not_configured",
  // llm_usage: the gateway was configured but did not answer usably — refused
  // the connection, timed out, returned a non-2xx status, or sent a body that
  // is not the expected JSON shape.
  llm_usage_unavailable: "llm_usage_unavailable",
  // llm_stats: the same two distinctions as llm_usage, for the independently
  // configured spend endpoint (`llm_stats_url`).
  llm_stats_not_configured: "llm_stats_not_configured",
  llm_stats_unavailable: "llm_stats_unavailable",
  // llm_status: the same two distinctions again, for the independently
  // configured upstream-service endpoint (`llm_status_url`). Separate from the
  // usage pair because a gateway old enough to serve usage may not serve
  // status at all, and the webui hides only the part it cannot fill.
  llm_status_not_configured: "llm_status_not_configured",
  llm_status_unavailable: "llm_status_unavailable",
  // sandbox_grant: `<configDir>/config.json` has no usable
  // `sandbox_origin_template`, so there is no origin to mint a URL on
  // (DR-0030 §7.1). Same "operator never set this up" role
  // llm_usage_not_configured plays — hello's `sandbox_available` normally
  // keeps the webui from asking at all, and this covers the window where the
  // config changed under a live connection.
  sandbox_not_configured: "sandbox_not_configured",
  // claude_update (DR-0043 §6): `claude` is not on the daemon's PATH.
  claude_not_found: "claude_not_found",
  // session_dump_adjust with model hydrogen (DR-0081 §4): `agy` is not on the
  // daemon's PATH.
  agy_not_found: "agy_not_found",
  // claude_update: `claude update` exited non-zero; the msg carries the exit
  // code and the gist of its stderr.
  claude_update_failed: "claude_update_failed",
  // claude_update: the update exited 0, but `claude --version` failed or its
  // first word is not a version. The update may have happened; the version
  // the daemon holds is unchanged.
  claude_version_unreadable: "claude_version_unreadable",
  // claude_update: an earlier claude_update is still running. Nothing was run.
  claude_update_busy: "claude_update_busy",
  // claude_update: the run did not end within CLAUDE_UPDATE_TIMEOUT_MS and was
  // stopped.
  claude_update_timeout: "claude_update_timeout",
  // turn_abort (DR-0044 §2), session_rename (DR-0047): the session runs, but
  // no live run of it has a hooks module to ask. No other route (a key sent to the terminal, a
  // signal) is tried (DR-0039 §7).
  no_module: "no_module",
  // turn_abort: the modules asked run no main-loop turn (it had ended).
  no_turn: "no_turn",
  // turn_abort: no module stopped the turn — the engine refused
  // `$.turn.abort`, or no answer came in time, so whether it stopped is not
  // known. The msg says which.
  abort_failed: "abort_failed",
  // session_rename (DR-0047): no module renamed the session — the engine
  // refused `$.command.run`, or no answer came in time, so whether it will be
  // renamed is not known. The msg says which.
  rename_failed: "rename_failed",
  // permit_permission_apply (DR-0040 §12): the project's settings file is not
  // JSON, or its `permissions.allow` is not a list of strings. Nothing was
  // written; the msg says what does not read.
  settings_unreadable: "settings_unreadable",
  // permit_permission_apply: reading or writing the settings file failed
  // otherwise (permission, a directory in the way). The msg carries the error.
  settings_write_failed: "settings_write_failed",
  // userscript_write (DR-0057 §1): the source did not pass the check (a
  // syntax error, no `userscript` export, an import the browser cannot
  // resolve) or did not build; nothing was saved and the msg is the output.
  // userscript_load: the source was edited by hand after the save and its
  // build again did not pass.
  userscript_invalid: "userscript_invalid",
  // A start or a restart (DR-0063 §4): `project-auto-mode.json` is not
  // JSON or not of its shape, or the settings file for the launch could not
  // be written. The command was not run (and a restart did not stop the
  // session): without the settings the person's soft_deny / hard_deny would
  // silently not hold. project_auto_mode_read / _write: the file does not
  // read, and nothing was written.
  project_auto_mode_unreadable: "project_auto_mode_unreadable",
  // auto_mode_defaults_read (DR-0063 §7): `claude auto-mode defaults` or
  // `claude --version` failed, did not end within its time, or wrote what
  // does not read. The msg says which. Nothing is kept; the next read runs it
  // again.
  auto_mode_defaults_unavailable: "auto_mode_defaults_unavailable",
  // session_dump_adjust (DR-0081 §4): the model run ended without the
  // adjusted file — it exited non-zero, or exited 0 without writing it. The
  // msg carries the exit code and the gist of what it printed.
  dump_adjust_failed: "dump_adjust_failed",
  // session_dump_adjust: the model run did not end within
  // DUMP_ADJUST_TIMEOUT_MS and was stopped.
  dump_adjust_timeout: "dump_adjust_timeout",
  // comment_update / comment_delete / queue_send / unconfirmed_settle /
  // comment_resolve / prompt_queue_update / prompt_queue_delete (DR-0062 §9): the record is not the version the person
  // saw (another tab or device changed or sent it first). Nothing changed.
  conflict: "conflict",
  // comment_add / comment_update / comment_delete / comment_resolve /
  // queue_send / unconfirmed_settle / comment_reply / prompt_queue_add /
  // prompt_queue_update / prompt_queue_delete (DR-0062 §8) / read_mark_set
  // (DR-0068 §4) / gone_session_remove (DR-0082 §7): the daemon could not write
  // the line to its state dir (a full disk, permissions). Nothing changed;
  // the msg carries the error.
  state_not_writable: "state_not_writable",
  // session_search: a later session_search on the same connection stopped
  // this one before it finished (DR-0021 §3.1); its asker re-ran the search.
  search_superseded: "search_superseded",
  // agy_run / agy_status / agy_abort / agy_models (DR-0066 §6): the agy tool's own.
  ...AgyErrorCode,
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
