// The wire's replies to session requests (daemon -> client), as schemas
// (DR-0038): hello, the peers and messages between sessions, and what the
// person does to a session from the webui. response.ts joins them with the
// other topics' replies, by the op each answers.
//
// Fields the client does not know are left out rather than refused
// (`v.object`): see response.ts.
import * as v from "valibot";
import { LaunchFieldsSchema, SessionLaunchResponseSchema } from "./launch.ts";
import { CurrentLoginSchema, LoginIdentitySchema, RunLoginsSchema } from "./login-identity.ts";
import type { Output } from "./parse.ts";
import { SendMessageResultSchema } from "./peer-tools.ts";
import { SessionPermitSchema } from "./permit-request.ts";
import {
  SessionErrorEntrySchema,
  SessionInputReadinessSchema,
  SessionStatusSnapshotSchema,
  SessionTurnSchema,
} from "./session-status.ts";
import { AgentAppendReasonSchema, UserPromptModuleReasonSchema } from "./sidecar.ts";
import { ClaimedProtocolSchema, ProtocolVersionSchema } from "./protocol-version.ts";

export const HelloResponseSchema = v.object({
  ok: v.literal(true),
  version: v.string(),
  /** The protocol version this daemon speaks (`PROTOCOL_VERSION`). A client
   * of another major never gets here — its hello is refused — so the major is
   * the client's own; the minor is what a client's minor is compared with
   * (DR-0002 §4). */
  protocol: ProtocolVersionSchema,
  /** DR-0018 拡張 (docs/issue/archive/2026-07-21-webui-terminal-tab-embed.md):
   * user role の hello にのみ `<configDir>/config.json` の `terminal_gateway_url`
   * (`http://` / `https://` のみ、末尾スラッシュ有無は不問) を返す。
   * 未設定・スキーム不正・role="session" では省略し、webui は未設定なら
   * Terminal タブ自体を出さない。 */
  terminal_gateway_url: v.optional(v.string()),
  /** True when the daemon has a usable `llm_usage_url` configured, echoed to
   * user-role hellos only (same posture as terminal_gateway_url). The URL
   * itself is deliberately NOT sent: the daemon is the one that fetches it
   * (the gateway serves no CORS headers), so the browser needs to know only
   * whether the `llm_usage` op is worth offering. Absent means unconfigured,
   * and the webui then hides the usage screen entirely rather than showing a
   * menu entry that can only ever error. */
  llm_usage_available: v.optional(v.boolean()),
  /** True when the daemon has a usable `llm_stats_url` configured. Same
   * posture and same reasons as llm_usage_available, and reported separately
   * because the two endpoints are configured independently — one can be set
   * up without the other, and the webui shows only the section it can fill. */
  llm_stats_available: v.optional(v.boolean()),
  /** True when the daemon has a usable `llm_status_url` configured. Same
   * posture and same independence as the two flags above: a gateway can serve
   * quota without serving upstream status (an older build does exactly that),
   * and the webui then shows the quota screen with no service strip rather
   * than a strip that can only ever error. */
  llm_status_available: v.optional(v.boolean()),
  /** True when the daemon has a usable `sandbox_origin_template` configured
   * (DR-0030 §7.1), user-role hellos only. Same posture as the two flags
   * above: the template itself stays server-side (the client only ever
   * receives whole URLs from `sandbox_grant`), and an unconfigured daemon —
   * one with no canddy sandbox domain in front of it — makes the webui hide
   * the "HTML として開く" / "生ダウンロード" buttons entirely rather than
   * offer a button that can only fail. */
  sandbox_available: v.optional(v.boolean()),
  /** True when the daemon has a `session_launcher` configured, user-role
   * hellos only (DR-0018 §3.4). Same posture as the flags above: without it
   * the webui offers neither the launch form nor a fork from the Timeline,
   * which could only answer launcher_not_configured. */
  launch_available: v.optional(v.boolean()),
  /** The `translate_plamo_url` config key (DR-0049), echoed to user-role
   * hellos only, as terminal_gateway_url is. Unlike the llm_* flags the URL
   * itself is sent: the browser fetches the translation server directly, and
   * the daemon never does. Absent means unconfigured, and the webui then
   * offers no `ja(plamo)` tab. */
  translate_plamo_url: v.optional(v.string()),
  /** The macOS login the daemon's own process runs in (DR-0074 §8), read
   * once at its start. Absent on an OS other than macOS. */
  login: v.optional(LoginIdentitySchema),
  /** The login the user is logged in at now (CurrentLoginSchema, DR-0074 §9).
   * A user-role hello is answered after the daemon has read it again. */
  current_login: v.optional(CurrentLoginSchema),
});
export type HelloResponse = Output<typeof HelloResponseSchema>;

/** A ccmsg client for one sid whose hello the daemon refused, for speaking a
 * major this daemon does not (DR-0002 §4). Overwritten, never accumulated —
 * the offending client reconnects every few seconds, so the useful reading is
 * "still happening as of `last_seen`", not how many times it tried. */
export const StaleClientInfoSchema = v.object({
  /** ISO time of that client's most recent attempt. */
  last_seen: v.string(),
  /** ccmsg build it reported, when it reported one. */
  version: v.optional(v.string()),
  /** The protocol it announced (`claimedProtocol`): a client that named none,
   * or a bare number, is of major 1 with no minor. */
  protocol: ClaimedProtocolSchema,
});
export type StaleClientInfo = Output<typeof StaleClientInfoSchema>;

/** One remote of a session's checkout, as its git config names it. `url` is
 * the configured URL with the credentials taken out: the userinfo of a
 * scheme URL is dropped whole, except that an `ssh://` URL keeps its user
 * name (the login on the host, not a secret) and loses only a password. An
 * scp-style `user@host:path` stays as written, its `user@` being that same
 * login. */
export const SessionVcsRemoteSchema = v.object({
  name: v.string(),
  url: v.string(),
});
export type SessionVcsRemote = Output<typeof SessionVcsRemoteSchema>;

/** The version control a session's cwd is under, as the daemon reads it off
 * the checkout's files. */
export const SessionVcsSchema = v.object({
  /** The marker found nearest the cwd going up (`.jj` before `.git` when
   * both sit in one directory). */
  type: v.picklist(["git", "jj"]),
  /** The name of the jj workspace / git linked worktree the cwd is in: the
   * workspace's directory name. Absent in jj's default workspace and git's
   * main worktree. Never a branch. */
  workspace: v.optional(v.string()),
  /** The branch / bookmark checked out: what the session's hello announced,
   * else a git checkout's `HEAD`. Absent when neither names one (a detached
   * HEAD, a jj workspace whose hello named none). */
  branch: v.optional(v.string()),
  /** Every remote the git config holds (for jj, its backing git store's), in
   * the config's order. Empty when there is none. */
  remotes: v.array(SessionVcsRemoteSchema),
});
export type SessionVcs = Output<typeof SessionVcsSchema>;

/** The forge repository a session works on: from the `origin` remote (else
 * the only remote), else from the checkout path `repos/<host>/<owner>/<name>`.
 * The last segment of the repository's path is `name` and everything before
 * it is `owner`, so a GitLab subgroup's `group/sub/demo` is owner
 * `group/sub`, name `demo`. */
export const SessionRepositorySchema = v.object({
  /** The remote's host as written (an ssh config alias stays the alias). */
  host: v.string(),
  owner: v.string(),
  name: v.string(),
  /** The repository's web page (`https://<host>/<path>`, an http(s)
   * remote's own scheme and port kept), with the credentials, the `.git`
   * suffix and a trailing `/` dropped. */
  url: v.string(),
});
export type SessionRepository = Output<typeof SessionRepositorySchema>;

export const PeerInfoSchema = v.object({
  sid: v.string(),
  /** The session's name (what `/rename` sets), as the agents rows give it
   * for this sid. Absent while no row names one. */
  name: v.optional(v.string()),
  cwd: v.string(),
  /** Absent when the cwd is under no jj / git checkout. */
  vcs: v.optional(SessionVcsSchema),
  /** Absent when neither a remote nor the checkout path names one. */
  repository: v.optional(SessionRepositorySchema),
  /** present iff the session announced a transcript the daemon accepted —
   * the webui uses this to decide whether a Timeline view is available */
  transcript_path: v.optional(v.string()),
  /** present iff the session announced a repo container the daemon accepted —
   * fs browsing is rooted here (all workspaces/worktrees visible) instead of
   * cwd, and the webui highlights the session's own workspace within it */
  repo_root: v.optional(v.string()),
  /** ISO time this session first registered with the running daemon (stable
   * across reconnects while the daemon lives; resets on daemon restart) */
  connected_at: v.optional(v.string()),
  /** ISO time the session last did something (DR-0053 §3): the latest timestamp of its transcript's rows, read when the daemon first knew the session, and the requests by which it worked since (rows going into its conversation, its agent's ccmsg tools). Connecting and naming a run are not activity, so a daemon started again does not reset it. The `ev:"peers"` push of a change of this alone comes a few seconds later, with the others in that time; a `peers` reply has it as of now. Absent while neither has said anything. */
  last_activity_at: v.optional(v.string()),
  /** ISO time the *user* last put something into this session's timeline: a prompt they typed, or a ccmsg message a person sent it. Distinct from `last_activity_at`, which the session's own work moves — this one only moves when kawaz says something, which is what the sidebar's default ordering wants (daemon: session-user-input.ts). From the live fold of the transcript while the session's hooks module has a run named, else from the whole read of the transcript when the daemon first knew the session (DR-0053 §4); both judge the rows the same.
   *
   * Absent while the daemon has found none: the session has no readable transcript, nobody has typed into it yet, or it predates the `origin`/`promptSource` fields the fold reads. Clients sort a peer without it after every peer that has one rather than treating it as epoch. */
  last_user_input_at: v.optional(v.string()),
  /** The model the session's main thread runs as, as raw spelling (DR-0053 §4): its hooks module's (`SessionFacts.model`, a launch-time `[1m]` kept) while the module has said one, else the model of the main thread's last assistant row of its transcript (`claude-fable-5-2`). Absent while neither is known. */
  model: v.optional(v.string()),
  /** The effort that goes with `model`, from the same source (`SessionFacts.effort`, or that assistant row's `effort`). Absent when that source has none (a row Claude Code wrote before it recorded the effort, a module before the first request). */
  effort: v.optional(v.string()),
  /** The share of the main thread's context window its conversation takes (`tokens / window` of the hooks module's `SessionFacts.context`), rounded to 2 decimals: 0.53 is 53 %. Not capped at 1. Absent while the module has said no `tokens` (no module, before the first reply, right after a compaction). */
  context_used: v.optional(v.pipe(v.number(), v.minValue(0))),
  /** What kind of process runs the session, in Claude Code's word (`kind` of its `sessions/<pid>.json`, what `claude agents --json` shows): "interactive", "background" … an open set, so not narrowed to a list. Absent while the daemon has no record of the session read (agents poll off, the config dir not read whole, no record names it). */
  kind: v.optional(v.string()),
  /** What the process is doing, in Claude Code's word (`status` of the same record): "idle", "busy", "waiting", "shell" … an open set. Absent with `kind`, or when the record names none. Whether the main thread answers a turn is the hooks module's (`SessionFacts.turn`), not this. */
  status: v.optional(v.string()),
  /** ISO time Claude Code last wrote `status` (`statusUpdatedAt` of the record). Absent when the record names none. With several processes of one session, all three are the record whose `status` was written last. */
  status_updated_at: v.optional(v.string()),
  /** ccmsg build of the client that last hello'd for this sid, when it
   * announced one (`HelloRequest.ccmsg_version`). */
  ccmsg_version: v.optional(v.string()),
  /** The protocol version that client announced (`HelloRequest.protocol`):
   * of the daemon's major, since a hello of another is refused, and of any
   * minor. A minor other than the daemon's is a client that can drop what
   * the daemon sends it without a word; restarting the session fixes it
   * (DR-0002 §4). Absent while no ccmsg client of the session has hello'd
   * (a session the daemon knows from the agents poll alone). */
  protocol: v.optional(ProtocolVersionSchema),
  /** Set while the daemon has seen a client for this sid whose hello it
   * refused. The session itself is fine — some *other* ccmsg process of the
   * same session (typically its sidecar, which lives as long as the session
   * and was started before an upgrade) is the stale one, and it is invisible
   * otherwise: it retries
   * forever, its hello is refused every time, and nothing in the UI moves.
   * Cleared by any hello from that sid the daemon accepts. */
  stale_client: v.optional(StaleClientInfoSchema),
  /** Whether a person's input can reach this session now
   * (SessionInputReadiness), on the `peers` reply and the `ev:"peers"` push
   * alike, so a client knows it for a session it follows no status of (one
   * with no transcript yet, or seen only on its Terminal tab). Absent until
   * the daemon has judged it once. */
  input_readiness: v.optional(SessionInputReadinessSchema),
  /** The `HYOUI_SESSION_ID` a live run of the session named (module_hello,
   * DR-0071 §3): the terminal its hooks
   * module presses Enter on, the same value `AgentInfo.hyoui_session_id`
   * carries per process. With several live runs naming one, the run that
   * started last. Absent while no live run names a terminal (no hooks module,
   * its module has not named the run yet, or the session runs outside
   * hyoui). For the person's `ccmsg peers`; the agent's `peers` tool reads
   * `peer_list`, which does not carry it. */
  hyoui_session_id: v.optional(v.string()),
  /** The macOS login the session's process runs in (DR-0074 §7): the `asid`
   * the kernel tells of the process that named a live run of the session
   * (module_hello), a child of the
   * Claude Code process and of its login, with the daemon's own
   * `bootsessionuuid`. With several live runs, the run that started last
   * among those whose `asid` was read. Absent while no live run has one (no
   * hooks module, an OS other than macOS). Compared with the hello and ping
   * replies' `current_login` to tell a session left in an earlier login. For
   * the person's `ccmsg peers` and the webui; `peer_list` does not carry it. */
  login: v.optional(LoginIdentitySchema),
});
export type PeerInfo = Output<typeof PeerInfoSchema>;

export const PeersResponseSchema = v.object({
  ok: v.literal(true),
  peers: v.array(PeerInfoSchema),
});
export type PeersResponse = Output<typeof PeersResponseSchema>;

export const SubscribeAckSchema = v.object({
  ok: v.literal(true),
  subscribed: v.literal(true),
});
export type SubscribeAck = Output<typeof SubscribeAckSchema>;

/** notify's reply, and what `ccmsg notify` prints: what came of the notice
 * for the session it names, in send_message's words (DR-0039 §9). */
export const NotifyResponseSchema = v.object({
  ok: v.literal(true),
  result: SendMessageResultSchema,
});
export type NotifyResponse = Output<typeof NotifyResponseSchema>;

export const SayReadResponseSchema = v.object({
  ok: v.literal(true),
  /** echo of the acked tool_use ids */
  ids: v.array(v.string()),
});
export type SayReadResponse = Output<typeof SayReadResponseSchema>;

/** One say of a session, as notification_list answers it. */
export const SessionSaySchema = v.object({
  /** The tool_use's id: what `say_read` names. */
  tool_use_id: v.string(),
  /** The time of the transcript row that made the call. For a subagent's or
   * teammate's say the daemon got pushed before it read the agent's
   * transcript, the time it got the row pushed (the time ev:"agent_says"
   * carries). */
  ts: v.string(),
  text: v.string(),
  /** The subagent or teammate that called it; absent on the main thread. */
  agent_id: v.optional(v.string()),
});
export type SessionSay = Output<typeof SessionSaySchema>;

export const NotificationListResponseSchema = v.object({
  ok: v.literal(true),
  sid: v.string(),
  /** Oldest first. Whether one is unread is ev:"say_unread"'s. */
  says: v.array(SessionSaySchema),
  /** Oldest first. Whether one is unread is ev:"permit_state"'s. */
  permits: v.array(SessionPermitSchema),
});
export type NotificationListResponse = Output<typeof NotificationListResponseSchema>;

/** The fields of one cwd-picker entry beside its children. */
const DirTreeEntryFieldsSchema = v.object({
  path: v.string(),
  is_dir: v.literal(true),
});

/** One directory-only cwd-picker entry. `children` absent means the depth
 * boundary was reached and the UI may lazily fetch this path.
 *
 * Design rationale: a type cannot be inferred from a schema that refers to
 * itself (TypeScript reports the circularity), so the recursive part — and
 * only it — is written as an interface that the schema is annotated with.
 * Every other field is the inferred type of DirTreeEntryFieldsSchema. */
export interface DirTreeEntry extends Output<typeof DirTreeEntryFieldsSchema> {
  readonly children?: readonly DirTreeEntry[];
}
export const DirTreeEntrySchema: v.GenericSchema<DirTreeEntry> = v.object({
  ...DirTreeEntryFieldsSchema.entries,
  children: v.optional(v.array(v.lazy(() => DirTreeEntrySchema))),
});

export const DirTreeResponseSchema = v.object({
  ok: v.literal(true),
  entries: v.array(DirTreeEntrySchema),
});
export type DirTreeResponse = Output<typeof DirTreeResponseSchema>;

/** session_launcher_config reply — see its request doc comment. Read once
 * when the form opens; the config changes only across a daemon restart. */
export const SessionLauncherConfigResponseSchema = v.object({
  ok: v.literal(true),
  root_dirs: v.array(v.string()),
});
export type SessionLauncherConfigResponse = Output<typeof SessionLauncherConfigResponseSchema>;

/** session_runs_as reply: what the session runs as now, each field as the
 * source that decides it spells it (`spelledRunsAs`: the session override's
 * value the hooks module reports, else the session's own as the module names
 * it, else the newest main-context assistant row of the transcript). A field
 * is absent when no source names one (no facts held, no answer in the
 * transcript). A spelling may name no picklist value (`namedRunsAs` leaves it
 * out), and a restart that leaves that field out leaves it to the launch
 * command. */
export const SessionRunsAsResponseSchema = v.object({
  ok: v.literal(true),
  model: v.optional(v.pipe(v.string(), v.nonEmpty())),
  effort: v.optional(v.pipe(v.string(), v.nonEmpty())),
});
export type SessionRunsAsResponse = Output<typeof SessionRunsAsResponseSchema>;

/** Payload of a completed session_kill (DR-0028), delivered inside
 * the session_kill reply. `terminated: true` = the process was observed gone
 * within the ~3s grace. `terminated: false` is NOT a failure: both SIGTERM
 * sends succeeded but the process was still alive when the grace expired —
 * the UI presents this as "signal sent, termination unconfirmed" and a human
 * decides whether to kill harder (the daemon never SIGKILLs). */
export const SessionKillResponseSchema = v.object({
  ok: v.literal(true),
  terminated: v.boolean(),
});
export type SessionKillResponse = Output<typeof SessionKillResponseSchema>;

/** Payload of a completed session_restart (DR-0028 「restart」): the process
 * was observed gone, and the launch command ran to resume `session_id` (the
 * request's). `exit_code` / `stdout` / `stderr` are session_launch's: a
 * non-zero code means the session was stopped and the command did not resume
 * it. */
export const SessionRestartResponseSchema = v.object({
  ...SessionLaunchResponseSchema.entries,
  restarted: v.literal(true),
  session_id: LaunchFieldsSchema.entries.resume.wrapped,
});
export type SessionRestartResponse = Output<typeof SessionRestartResponseSchema>;

/** Payload of a session_rename (DR-0047): a live run's hooks module ran
 * `/rename` (`renamed`) or asked the engine to run it once the session is
 * idle (`queued`, the session was answering a turn). `title` is the trimmed
 * name the module was given. */
export const SessionRenameResponseSchema = v.object({
  ok: v.literal(true),
  title: v.string(),
  outcome: v.picklist(["renamed", "queued"]),
});
export type SessionRenameResponse = Output<typeof SessionRenameResponseSchema>;

/** Payload of a watch_user_abort (DR-0077 §21): the registration `id` is
 * stopped and removed. */
export const WatchUserAbortResponseSchema = v.object({
  ok: v.literal(true),
  id: v.string(),
});
export type WatchUserAbortResponse = Output<typeof WatchUserAbortResponseSchema>;

/** Why a user_prompt did not reach the session (DR-0035 §5). Nothing is
 * sent by another route in any of these cases.
 *
 * The module's own reasons are UserPromptModuleReason (sidecar.ts). The
 * daemon adds `no_module`: no run of the session has a hooks module that took
 * the request (the plugin not loaded or of a ccmsg that does not know
 * `prompt.send`, a session without a composer, the session gone).
 *
 * With several runs, `no_composer` / `no_terminal` / `session_changed` are
 * the last run's answer after every run gave one of the three. */
export const UserPromptReasonSchema = v.picklist([
  ...UserPromptModuleReasonSchema.options,
  "no_module",
]);
export type UserPromptReason = Output<typeof UserPromptReasonSchema>;

/** Payload of a completed user_prompt (DR-0035 §5).
 *
 * - `accepted`: the session took the text as a person's prompt
 * - `not_delivered`: it did not, for `reason`; the text went nowhere else
 * - `unconfirmed`: a sidecar took the request but no answer came within the
 *   daemon's wait. The text may or may not be in the session — it shows in the
 *   session's timeline if it is — so a caller keeps it rather than sending it
 *   again blindly. `received_at` is when the daemon took the request, by the
 *   daemon's clock (ISO-8601): the time the prompt's transcript row, written
 *   by the same machine, is compared with when the caller looks for it there
 *   (DR-0035 §5) */
export const UserPromptResponseSchema = v.variant("outcome", [
  v.object({ ok: v.literal(true), outcome: v.literal("accepted") }),
  v.object({
    ok: v.literal(true),
    outcome: v.literal("not_delivered"),
    reason: UserPromptReasonSchema,
  }),
  v.object({
    ok: v.literal(true),
    outcome: v.literal("unconfirmed"),
    received_at: v.pipe(
      v.string(),
      v.check((at) => Number.isFinite(Date.parse(at)), "Expected an ISO-8601 time"),
    ),
  }),
]);
export type UserPromptResponse = Output<typeof UserPromptResponseSchema>;

/** Payload of a request_override (DR-0041 §3): whether a hooks module took
 * the change — `applied` (a live run's module applied it), `unconfirmed`
 * (written to the runs, and none answered in time), or `no_module` (no live
 * run of the session has a module). The daemon holds the session override
 * either way, and sends it again to a run that names itself. What the
 * requests are sent with afterwards comes as ev:"request_override". */
export const RequestOverrideDeliverySchema = v.picklist(["applied", "unconfirmed", "no_module"]);
export type RequestOverrideDelivery = Output<typeof RequestOverrideDeliverySchema>;

export const RequestOverrideResponseSchema = v.object({
  ok: v.literal(true),
  delivery: RequestOverrideDeliverySchema,
});
export type RequestOverrideResponse = Output<typeof RequestOverrideResponseSchema>;

/** Payload of a turn_abort (DR-0044 §2): a live run's hooks module stopped
 * the main loop's running turn. Every other outcome is an error. */
export const TurnAbortResponseSchema = v.object({ ok: v.literal(true) });
export type TurnAbortResponse = Output<typeof TurnAbortResponseSchema>;

/** Why an user_message did not reach the subagent (DR-0039 §6): the module's
 * AgentAppendReason, or as for user_prompt, `no_module` (no run's module
 * took the request), `session_changed` (/clear, /resume) or `ended`. */
export const UserMessageReasonSchema = v.picklist([
  ...AgentAppendReasonSchema.options,
  "no_module",
  "session_changed",
  "ended",
]);
export type UserMessageReason = Output<typeof UserMessageReasonSchema>;

/** Payload of a completed user_message: `appended` (the subagent's next
 * request carries it), `not_delivered` for `reason`, or `unconfirmed` (a
 * sidecar took the request but no answer came in time). */
export const UserMessageResponseSchema = v.variant("outcome", [
  v.object({ ok: v.literal(true), outcome: v.literal("appended") }),
  v.object({
    ok: v.literal(true),
    outcome: v.literal("not_delivered"),
    reason: UserMessageReasonSchema,
  }),
  v.object({ ok: v.literal(true), outcome: v.literal("unconfirmed") }),
]);
export type UserMessageResponse = Output<typeof UserMessageResponseSchema>;

/** Payload of a sidecar_reply the daemon was waiting for. */
export const SidecarReplyResponseSchema = v.object({
  ok: v.literal(true),
});
export type SidecarReplyResponse = Output<typeof SidecarReplyResponseSchema>;

/** Payload of a module_hello the daemon took: the connection is the
 * session's, and the run is live until it closes. With the logins the
 * module decides the agent's note on a process that outlived its login by
 * (RunLoginsSchema, DR-0074 §18), and the daemon's protocol, by which the
 * module knows what the daemon takes (DR-0077 §14). A daemon of 2.52 or
 * earlier says no protocol. */
export const ModuleHelloResponseSchema = v.object({
  ok: v.literal(true),
  ...RunLoginsSchema.entries,
  protocol: v.optional(ProtocolVersionSchema),
});
export type ModuleHelloResponse = Output<typeof ModuleHelloResponseSchema>;

/** Payload of a session_facts the daemon took (newer facts than it held, or
 * older ones it dropped: the module has nothing to do about either). */
export const SessionFactsResponseSchema = v.object({
  ok: v.literal(true),
});
export type SessionFactsResponse = Output<typeof SessionFactsResponseSchema>;

/** Payload of a completed session_env.
 * `env` is the session process's environment as name→value pairs.
 *
 * On macOS the source is `ps eww`, whose output is space-separated with no
 * quoting, so a value containing a space cannot be told apart from the next
 * variable by tokenizing alone. The daemon reconstructs values by treating a
 * token as a new variable only when it matches `NAME=`; a value that itself
 * contains a `NAME=`-shaped token is the one case that mis-splits. Linux
 * reads `/proc/<pid>/environ` (NUL-separated), which has no such ambiguity.
 * Values are returned verbatim and are NOT redacted — the caller decides how
 * to present secrets. */
export const SessionEnvResponseSchema = v.object({
  ok: v.literal(true),
  /** The pid the environment was read from, after the same ps verification
   * session_kill applies. Surfaced so the UI can show what it actually read. */
  pid: v.number(),
  env: v.record(v.string(), v.string()),
});
export type SessionEnvResponse = Output<typeof SessionEnvResponseSchema>;

export const SessionSearchMatchSchema = v.object({
  role: v.picklist(["user", "agent"]),
  text: v.string(),
  timestamp: v.optional(v.string()),
});
export type SessionSearchMatch = Output<typeof SessionSearchMatchSchema>;

export const SessionSearchHitSchema = v.object({
  sid: v.string(),
  config_dir: v.string(),
  /** absolute path selected only from detected config dirs' projects trees */
  file: v.string(),
  cwd: v.nullable(v.string()),
  /** `owner/repo` when cwd matches the known repos path convention */
  repo: v.nullable(v.string()),
  /** repo-relative workspace/worktree path when present */
  ws: v.nullable(v.string()),
  /** When the session's newest message the query matched was written
   * (DR-0021 §2.3): the hits are ordered by it, newest first. With an empty
   * query every message matches, and this is the transcript's last write
   * (`updated_at`). */
  latest_match_at: v.string(),
  /** The transcript file's last write. */
  updated_at: v.string(),
  size: v.number(),
  /** The newest messages the query matched, newest first, at most
   * SESSION_SEARCH_MATCH_SUMMARY_MAX. */
  matches: v.array(SessionSearchMatchSchema),
  /** The session's own title (`/rename`, transcript `custom-title` records),
   * the first one in the part of the file the search read: with a query the
   * whole file, with an empty one its early part that establishes `cwd`. A
   * session never renamed, or renamed only after that part, has `null` here
   * rather than a guessed fallback. */
  title: v.nullable(v.string()),
  /** What the session was last running as, read from the newest main-context
   * assistant record at the end of the file: raw transcript spellings
   * (`message.model`, e.g. "claude-fable-5[1m]", and the row-level `effort`,
   * e.g. "medium"), left for the client to map onto its own vocabulary. A
   * resume relaunches this session, so these are what its next run should
   * default to. Both are optional and independently absent: a transcript whose
   * tail carries no such record answers neither, and one written by a CC
   * version that predates row-level `effort` answers only `model`. */
  model: v.optional(v.string()),
  effort: v.optional(v.string()),
});
export type SessionSearchHit = Output<typeof SessionSearchHitSchema>;

export const SessionSearchResponseSchema = v.object({
  ok: v.literal(true),
  /** Matching sessions, newest `latest_match_at` first. */
  hits: v.array(SessionSearchHitSchema),
  /** Transcripts in the window (config dirs, cwd, sid, mtime_within..mtime_until). */
  files_total: v.number(),
  /** How many of them were read, newest first. */
  files_searched: v.number(),
  /** The update time of the oldest transcript read; null when none was. */
  oldest_searched_mtime: v.nullable(v.string()),
  /** Why the search ended: `all` — every transcript in the window was read;
   * `timeout` — `timeout_ms` ran out; `hit_limit` — more sessions matched
   * than SESSION_SEARCH_RESULT_MAX, or that many matched and no transcript left
   * unread can hold a newer match (its last write is not newer than the
   * answer's oldest `latest_match_at`), so `hits` are the newest
   * SESSION_SEARCH_RESULT_MAX of the transcripts read. */
  ended_by: v.picklist(["all", "timeout", "hit_limit"]),
});
export type SessionSearchResponse = Output<typeof SessionSearchResponseSchema>;

/** Where a fork's copied history ends, when the session is a fork whose
 * ancestor transcript still exists. */
export const ForkOriginSchema = v.object({
  /** The ancestor the copied records came from. */
  sid: v.string(),
  /** uuid of the last copied record: the seam sits immediately after it. */
  boundary_uuid: v.string(),
  /** How many records were copied — how far into the file the seam is, for a
   * client that wants to say so without holding the whole window. */
  copied: v.number(),
});
export type ForkOrigin = Output<typeof ForkOriginSchema>;

/** `origin` is null both when the session is not a fork and when it is one
 * whose ancestor file is gone: neither case has a seam a viewer could place,
 * and the difference is not observable from what remains on disk. */
export const ForkOriginResponseSchema = v.object({
  ok: v.literal(true),
  origin: v.nullable(ForkOriginSchema),
});
export type ForkOriginResponse = Output<typeof ForkOriginResponseSchema>;

/** Where a `session_dump_file` dump landed. `bytes` lets a client say how
 * much was written without reading the file back. */
export const SessionDumpFileResponseSchema = v.object({
  ok: v.literal(true),
  /** Absolute path of the written dump file (text), on the daemon host. */
  path: v.string(),
  bytes: v.number(),
});
export type SessionDumpFileResponse = Output<typeof SessionDumpFileResponseSchema>;

/** Where a `session_dump_adjust` run wrote the adjusted dump, and its size. */
export const SessionDumpAdjustResponseSchema = v.object({
  ok: v.literal(true),
  /** Absolute path of the adjusted file, on the daemon host, beside the dump. */
  path: v.string(),
  bytes: v.number(),
});
export type SessionDumpAdjustResponse = Output<typeof SessionDumpAdjustResponseSchema>;

/** One live session process, as Claude Code records it in
 * `<config dir>/sessions/<pid>.json`, annotated with which CLAUDE_CONFIG_DIR
 * it is in. Field names follow Claude Code's (camelCase), and `kind` /
 * `status` stay plain strings so newer Claude Code values don't break older
 * daemons. */
export const AgentInfoSchema = v.object({
  pid: v.number(),
  cwd: v.string(),
  /** "interactive" | "background" (upstream values, open set) */
  kind: v.string(),
  /** When the process started, epoch ms. A resume is a new process and
   *  starts its own count. */
  startedAt: v.number(),
  /** The Claude Code version the process runs, e.g. "2.1.310". Absent when
   *  the record names none. */
  version: v.optional(v.string()),
  /** What started the process, in Claude Code's spelling: "cli",
   *  "claude-desktop", "claude-vscode" … (an upstream-controlled open set).
   *  Absent when the record names none. */
  entrypoint: v.optional(v.string()),
  sessionId: v.string(),
  name: v.optional(v.string()),
  /** Claude Code's own word for the process: "waiting" while a dialog waits
   *  for the person (`waitingFor` says which), "shell" while a background
   *  shell (a Monitor) runs, otherwise "idle" / "busy" … (an
   *  upstream-controlled open set). Whether the session answers a turn is
   *  `turn`'s, not this. */
  status: v.optional(v.string()),
  /** When Claude Code last wrote `status`, epoch ms. Absent when the record
   *  names none. */
  statusUpdatedAt: v.optional(v.number()),
  /** Human-readable detail for the current status, e.g. "dialog open". */
  waitingFor: v.optional(v.string()),
  /** the CLAUDE_CONFIG_DIR the session is in, as a realpath */
  config_dir: v.string(),
  /** The `HYOUI_SESSION_ID` the live run tied to this row's process named
   *  (module_hello, DR-0071 §3): the terminal its hooks module presses Enter
   *  on. Absent when no run is tied to the process (the session has no hooks
   *  module, or its module has not named the run yet) or the run named no
   *  terminal. Per process: resuming the same sessionId in a new process
   *  is a new run with its own terminal. */
  hyoui_session_id: v.optional(v.string()),
  /** Whether the session's main thread is answering a turn, and since when,
   *  as its hooks module said (session_facts, DR-0035 §3). Absent when no
   *  module has said anything of the session: it has none (an older plugin,
   *  a config home that does not load it), or the daemon has not heard from
   *  it yet. */
  turn: v.optional(SessionTurnSchema),
});
export type AgentInfo = Output<typeof AgentInfoSchema>;

export const AgentsResponseSchema = v.object({
  ok: v.literal(true),
  agents: v.array(AgentInfoSchema),
  /** ISO time of the round that read `agents`; null when none has run yet */
  polled_at: v.nullable(v.string()),
});
export type AgentsResponse = Output<typeof AgentsResponseSchema>;

export const SessionStatusResponseSchema = v.object({
  ...SessionStatusSnapshotSchema.entries,
  ok: v.literal(true),
  sid: v.string(),
});
export type SessionStatusResponse = Output<typeof SessionStatusResponseSchema>;

export const SessionStatusSubscribeResponseSchema = SessionStatusResponseSchema;
export type SessionStatusSubscribeResponse = SessionStatusResponse;

export const SessionStatusUnsubscribeResponseSchema = v.object({
  ok: v.literal(true),
  sid: v.string(),
});
export type SessionStatusUnsubscribeResponse = Output<
  typeof SessionStatusUnsubscribeResponseSchema
>;

export const SessionErrorsResponseSchema = v.object({
  ok: v.literal(true),
  /** Only sessions currently stopped on an error appear; a recovered session
   * drops out of the list rather than appearing with an empty error. Sorted
   * by sid for a stable compare on the daemon's change check. */
  errors: v.array(SessionErrorEntrySchema),
});
export type SessionErrorsResponse = Output<typeof SessionErrorsResponseSchema>;
