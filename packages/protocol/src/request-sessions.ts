// The wire's session requests (client -> daemon), as schemas (DR-0038): the
// hello that identifies a connection, the peers and messages between
// sessions, and what the person does to a session from the webui (launch,
// kill, rename, type into it, look into it). request.ts joins them into one
// request and reads a line with them.
//
// Unknown fields are left out rather than refused (`v.object`): see
// request.ts for why.
import * as v from "valibot";
import { LaunchFieldsSchema, LaunchInputSchema } from "./launch.ts";
import { SessionCallSchema } from "./session-tool.ts";
import { RequestOverridePatchSchema, RequestOverrideSchema } from "./request-override.ts";
import type { Output } from "./parse.ts";
import {
  CcmsgPluginNameSchema,
  PeerListInputSchema,
  SendMessageInputSchema,
  UNANNOUNCED_CCMSG_PLUGIN,
} from "./peer-tools.ts";
import {
  PermitGrantedItemSchema,
  PermitInputSchema,
  PermitItemIndexSchema,
  PermitItemKindSchema,
} from "./permit-request.ts";
import {
  AgentAppendArgsSchema,
  PromptSendModeSchema,
  SessionFactsSchema,
  SidecarReplySchema,
  SidecarRunIdSchema,
} from "./sidecar.ts";
import { PROTOCOL_VERSION } from "./protocol-version.ts";
import { WatchIdSchema } from "./watch-child.ts";

/** A Claude Code session id as a request names one. Its shape (a lowercase
 * UUID) is the daemon's to check where it matters; the request only has to
 * name something. */
const SessionIdSchema = v.pipe(
  v.string(),
  v.nonEmpty("Expected a session id, not an empty string"),
);

export const HelloRequestSchema = v.object({
  op: v.literal("hello"),
  role: v.picklist(["session", "user"]),
  sid: v.optional(v.string()),
  cwd: v.optional(v.string()),
  transcript_path: v.optional(v.string()),
  repo_root: v.optional(v.string()),
  branch: v.optional(v.string()),
  /** CLAUDE_CONFIG_DIR of the session's own process — the CLI reads it from
   * its environment (falling back to Claude Code's default `$HOME/.claude`
   * when unset) and the daemon normalizes it. Only used to find the sessions
   * a send may reach: the daemon reads the live runs of every config dir it
   * knows (`send_message`, DR-0039 §3); never echoed back on the wire. */
  config_dir: v.optional(v.string()),
  /** The ccmsg build this client runs (`VERSION`). Diagnostic only — the
   * daemon never gates on it — but it is what turns "this session's client is
   * stale" into an actionable line: it names the version to upgrade from. */
  ccmsg_version: v.optional(v.string()),
  /** The protocol version this client speaks, of this daemon's major; its
   * minor may differ, and is served (DR-0002 §4). A hello of another major —
   * or naming none, or a bare number, the forms of major 1
   * (`UNANNOUNCED_PROTOCOL_MAJOR`) — is OtherMajorHelloRequest. */
  protocol: v.object({
    major: v.literal(PROTOCOL_VERSION.major),
    minor: v.pipe(v.number(), v.integer(), v.minValue(0)),
  }),
  /** How the browser arrived at the page this hello comes from
   * (`PerformanceNavigationTiming.type`: navigate / reload / back_forward /
   * prerender). Diagnostic only, and sent by the webui on the first hello of a
   * page load alone — a hello without it is a socket the same page re-opened,
   * which is exactly the distinction the daemon log needs to tell "kawaz
   * reloaded the tab" from "the tab reconnected on its own". */
  nav_type: v.optional(v.string()),
  /** Two-word summary of the browser this hello comes from
   * (`<platform>/<browser>`, e.g. `iPad/Safari`), not the raw user agent —
   * enough to name which device a connection belongs to in the daemon log,
   * with no fingerprinting surface beyond that. Diagnostic only. */
  ua: v.optional(v.string()),
});
export type HelloRequest = Output<typeof HelloRequestSchema>;

/** A hello of a major this daemon does not speak (DR-0002 §4). Only what the
 * refusal needs is read: the protocol it names, and which session's client
 * it is (filed as `PeerInfo.stale_client`). The rest of it is that major's
 * shape, and is not read. Its `protocol` is any announced form that is not
 * of this daemon's major (`claimedProtocol` reads it). */
export const OtherMajorHelloRequestSchema = v.object({
  op: v.literal("hello"),
  protocol: v.optional(
    v.union([
      v.pipe(v.number(), v.notValue(PROTOCOL_VERSION.major)),
      v.object({
        major: v.pipe(v.number(), v.notValue(PROTOCOL_VERSION.major)),
        minor: v.optional(v.number()),
      }),
    ]),
  ),
  role: v.optional(v.picklist(["session", "user"])),
  sid: v.optional(v.string()),
  ccmsg_version: v.optional(v.string()),
  /** Its old name, which the clients of the majors before carry. */
  client_version: v.optional(v.string()),
});
export type OtherMajorHelloRequest = Output<typeof OtherMajorHelloRequestSchema>;

/** The ccmsg build a hello of another major announces: `ccmsg_version`, else
 * `client_version`, the name the clients of the majors before carry. */
export function otherMajorCcmsgVersion(
  hello: Pick<OtherMajorHelloRequest, "ccmsg_version" | "client_version">,
): string | undefined {
  return hello.ccmsg_version ?? hello.client_version;
}

export const PeersRequestSchema = v.object({
  op: v.literal("peers"),
});
export type PeersRequest = Output<typeof PeersRequestSchema>;

/** Turn this connection into a stream of the webui's pushes (peers, agents,
 * says, …, stream-event.ts). User role only: what reaches a session is put
 * into its conversation instead (DR-0039 §9). */
export const SubscribeRequestSchema = v.object({
  op: v.literal("subscribe"),
});
export type SubscribeRequest = Output<typeof SubscribeRequestSchema>;

/** Put `text` into a session's conversation, from the calling session
 * (session role only, DR-0039 §9): the envelope and the way in are
 * send_message's. */
export const NotifyRequestSchema = v.object({
  op: v.literal("notify"),
  /** target session sid; absent = the caller's own. */
  sid: v.optional(v.string()),
  text: v.string(),
});
export type NotifyRequest = Output<typeof NotifyRequestSchema>;

/** Ask the person for permission (DR-0040, session role only): the caller's
 * `permit` tool. The daemon speaks the request's `voice`, or that a session is
 * asking (DR-0040 §6). The request itself is the call's row in the caller's
 * transcript, which the Timeline draws; the caller is the one asking, so the
 * request names no session. */
export const PermitRequestRequestSchema = v.object({
  op: v.literal("permit_request"),
  permit: PermitInputSchema,
});
export type PermitRequestRequest = Output<typeof PermitRequestRequestSchema>;

/** Mark requests for permission as read (the webui's 既読, and the 🔐
 * filter's 全て既読, DR-0040 §7) by the ids of their `permit` calls'
 * tool_use. User role only, as say_read is: what is unread is what the
 * person has not acted on. */
export const PermitReadRequestSchema = v.object({
  op: v.literal("permit_read"),
  ids: v.pipe(v.array(v.string()), v.nonEmpty("Expected at least one request id")),
});
export type PermitReadRequest = Output<typeof PermitReadRequestSchema>;

/** The webui's 許可する of a request (DR-0040 §8): it copied the permission
 * made of the intents and commands the person picked (✅), `items`. The
 * request is marked granted (and read), and those items run. User role
 * only. */
export const PermitGrantRequestSchema = v.object({
  op: v.literal("permit_grant"),
  sid: v.string(),
  tool_use_id: v.string(),
  items: v.pipe(v.array(PermitGrantedItemSchema), v.nonEmpty("Expected at least one item")),
});
export type PermitGrantRequest = Output<typeof PermitGrantRequestSchema>;

/** Read one attachment of a request for permission, as it is now (DR-0040
 * §3): the webui's opening it. User role only. The request is session `sid`'s
 * `permit` call `tool_use_id`, and `path` must be one it named, so the person
 * reads only what the asking session put in front of them. */
export const PermitAttachmentReadRequestSchema = v.object({
  op: v.literal("permit_attachment_read"),
  sid: v.string(),
  tool_use_id: v.string(),
  path: v.string(),
});
export type PermitAttachmentReadRequest = Output<typeof PermitAttachmentReadRequestSchema>;

/** Read the settings file a request's project permissions go into, as it is
 * now (DR-0040 §12): the webui's opening it. User role only; the file is the
 * one of the directory the call was made in, never one the caller chooses. */
export const PermitSettingsReadRequestSchema = v.object({
  op: v.literal("permit_settings_read"),
  sid: v.string(),
  tool_use_id: v.string(),
});
export type PermitSettingsReadRequest = Output<typeof PermitSettingsReadRequestSchema>;

/** Write one project permission of a request into the settings file, or
 * take it out (DR-0040 §12): the webui's buttons of its row. User role only.
 * `index` is its place in the call's `project_permissions`, and every rule
 * the daemon fixed for it is written at once: `change: "add"` adds them (an
 * add item's 適用), `change: "remove"` takes them out (an add item's 削除, a
 * remove item's 削除). An add item applied is run, taken out dismissed; a
 * remove item taken out is run (it has no add). Only into the settings file
 * of the directory the call was made in. */
export const PermitPermissionApplyRequestSchema = v.object({
  op: v.literal("permit_permission_apply"),
  sid: v.string(),
  tool_use_id: v.string(),
  index: PermitItemIndexSchema,
  change: v.picklist(["add", "remove"]),
});
export type PermitPermissionApplyRequest = Output<typeof PermitPermissionApplyRequestSchema>;

/** Mark one item of a request as not to be done (❌, DR-0040 §4), or take
 * that back (`dismissed: false`): the webui's ✖️ toggle of a command, a
 * project permission or an intent. User role only. The item is the call's,
 * by its kind and its place in that kind's list. The daemon only keeps it:
 * nothing goes to the asking session. */
export const PermitDismissRequestSchema = v.object({
  op: v.literal("permit_dismiss"),
  sid: v.string(),
  tool_use_id: v.string(),
  kind: PermitItemKindSchema,
  index: PermitItemIndexSchema,
  dismissed: v.boolean(),
});
export type PermitDismissRequest = Output<typeof PermitDismissRequestSchema>;

/** Mark says as read (the webui's 既読 button, DR-0045 §7) by the ids of
 * their tool_use. User role only: the unread count exists for the person
 * watching the session list, and a session acking its own speech would clear
 * a badge nobody looked at. An id that is neither unread nor read refuses
 * them all; ids all read already change nothing. */
export const SayReadRequestSchema = v.object({
  op: v.literal("say_read"),
  /** One for a bubble's 既読, every unread one the 🔔 filter shows for its
   * 「全て既読」. The ids are the ones the reader saw, so a say arriving
   * after the click stays unread. */
  ids: v.pipe(v.array(v.string()), v.nonEmpty("Expected at least one say id")),
});
export type SayReadRequest = Output<typeof SayReadRequestSchema>;

/** Every say and every request for permission of one session, read or
 * not: its main thread's and its subagents' and teammates' (the webui's 🔔
 * and 🔐 filters, DR-0050 §5). User role only, as say_read is. The first ask
 * reads the session's transcript and its agents' whole, once for both kinds;
 * the daemon keeps what it found and adds the rows it reads later to it, so a
 * later ask reads nothing. */
export const NotificationListRequestSchema = v.object({
  op: v.literal("notification_list"),
  sid: v.string(),
});
export type NotificationListRequest = Output<typeof NotificationListRequestSchema>;

/** Send a message to the session `to` names by its id: what the `send` tool
 * of a session's hooks module asks (session role only, DR-0039 §3).
 *
 * The daemon reads the live session runs afresh, finds the session, and
 * writes the envelope (`from: ccmsg:<sid>` of the asking session, no reply
 * line) into the peer socket of each of its runs when it has a hooks module.
 * A send to the asking session itself is not sent, and says so. With
 * `agent_id`, the text goes instead to that subagent or teammate of the
 * session, through the session's module (`agent.send`), marked as from the
 * asking session; the asking session may then be the one named, its own
 * agents being others. It answers the session's result. */
export const SendMessageRequestSchema = v.object({
  op: v.literal("send_message"),
  ...SendMessageInputSchema.entries,
});
export type SendMessageRequest = Output<typeof SendMessageRequestSchema>;

/** The sessions a send could go to, as send_message would find them: what the
 * `peers` tool of a session's hooks module asks (session role only,
 * DR-0039 §3). */
export const PeerListRequestSchema = v.object({
  op: v.literal("peer_list"),
  ...PeerListInputSchema.entries,
});
export type PeerListRequest = Output<typeof PeerListRequestSchema>;

/** Session-launcher cwd tree (DR-0018 §3.4, user role only). Requested roots
 * may be configured roots or any descendants: descendant roots are required
 * for LN-Q3 lazy expansion after the initial bounded fetch. */
export const DirTreeRequestSchema = v.object({
  op: v.literal("dir_tree"),
  roots: v.array(v.string()),
  /** Absent uses config dir_tree_depth; lazy expansion sends 1. */
  depth: v.optional(v.number()),
  /** Root-relative path substring; matching nodes and their ancestors survive. */
  filter: v.optional(v.string()),
});
export type DirTreeRequest = Output<typeof DirTreeRequestSchema>;

/** Session launch request (DR-0018 §3.4), from the user and from a session
 * alike (§3.8): the one launch command the config names is what runs, and the
 * caller chooses only the launch.
 *
 * Slow reply: the reply comes once the launch command has finished (up to
 * launch_timeout_seconds, the kill grace and the wait for its output). Requests of
 * one connection are answered concurrently (RequestEnvelope), so the wait
 * holds nothing else back. */
export const SessionLaunchRequestSchema = v.object({
  op: v.literal("session_launch"),
  launch: LaunchInputSchema,
});
export type SessionLaunchRequest = Output<typeof SessionLaunchRequestSchema>;

/** A call of a session's `session` tool (DR-0078, session role only): a
 * launch, a continue or a resume as session_launch starts it, a restart as
 * session_restart does it, a stop as session_kill does it (never SIGKILL),
 * answered with its outcome when it ends within TOOL_REPLY_WAIT_MS, and
 * otherwise with `running`, the outcome then going into the asking
 * conversation by notify: to the subagent `agent_id` when a subagent asked,
 * to the session's main thread otherwise, and to none when the call restarts
 * or stops the asking session itself. */
export const SessionToolRequestSchema = v.object({
  op: v.literal("session_tool"),
  call: SessionCallSchema,
  agent_id: v.optional(v.pipe(v.string(), v.nonEmpty("an agent id is not empty"))),
});
export type SessionToolRequest = Output<typeof SessionToolRequestSchema>;

/** What the webui's launch form needs before anything is picked: `root_dirs`,
 * the roots of its cwd tree (DR-0018 §3.4, user role). The models and efforts
 * offered come from the protocol's picklists, and the effort each model
 * starts on from the webui's own table, not from here.
 * `launcher_not_configured` when there is no `session_launcher`, as for the
 * launch itself. */
export const SessionLauncherConfigRequestSchema = v.object({
  op: v.literal("session_launcher_config"),
});
export type SessionLauncherConfigRequest = Output<typeof SessionLauncherConfigRequestSchema>;

/** What a session runs as now (user role, DR-0018 §3.9): the model and
 * effort the daemon fills a restart's or a resume's left-out fields with,
 * which the webui's Status forms 新セッションを起動 and 再起動 open on. Read
 * once as a form opens. */
export const SessionRunsAsRequestSchema = v.object({
  op: v.literal("session_runs_as"),
  /** The Claude Code session UUID whose model and effort to read. */
  session_id: SessionIdSchema,
});
export type SessionRunsAsRequest = Output<typeof SessionRunsAsRequestSchema>;

/** Terminate the OS process behind a Claude Code session (DR-0028, user role
 * only — session-role agents must never be able to kill each other). The
 * daemon resolves sid→pid FRESH at request time from Claude Code's state files
 * (`sessions/<pid>.json`) in the config dirs where it reaches the session
 * (never the agents rows, which can be a round stale — a stale pid is a
 * mis-kill), then verifies the
 * pid's command line still looks like a claude process (`ps -p <pid> -o
 * command=`, pid-reuse guard) before signalling. Kill sequence: SIGTERM →
 * ~1s wait → SIGTERM again if still alive (the claude TUI's first SIGTERM
 * only arms its quit-confirmation guard; the second confirms) → observe up
 * to ~3s total. Never escalates to SIGKILL (graceful shutdown / transcript
 * flush must not be broken by the daemon's own judgement).
 *
 * Slow reply like session_launch: the resolve + kill sequence takes up to
 * ~4s, and the one reply carrying the outcome comes back then. */
export const SessionKillRequestSchema = v.object({
  op: v.literal("session_kill"),
  /** The Claude Code session UUID whose process to terminate. The request
   * intentionally carries NO pid — a client-asserted pid would be a weaker
   * basis for killing than the daemon's own fresh resolution (DR-0028). */
  session_id: SessionIdSchema,
  /** DR-0028: escalate to SIGKILL when true. Absent /
   * false runs the normal two-shot SIGTERM sequence.
   * SIGKILL is irreversible and can break transcript flush, so the daemon
   * never chooses it on its own — the caller must explicitly opt in after
   * observing that a graceful attempt failed (webui: 「終了確認」で `terminated:
   * false` を観測してから「強制終了 (-KILL)」に切り替わったボタンをもう一度
   * 押す 2 段動線)。sid→pid 解決と ps 検証は force 時も同じで、pid-reuse ガード
   * だけは絶対に外さない。 */
  force: v.optional(v.boolean()),
});
export type SessionKillRequest = Output<typeof SessionKillRequestSchema>;

/** The text the webui's restart form opens with (DR-0028 「restart」): the
 * restarted session's first prompt unless the person changes or clears it.
 * Whether the session had cron / schedule jobs is not looked at; the line
 * asks the session to put back whatever it had. */
export const RESTART_PROMPT =
  "プロセス再起動 (resume) しました。teammate/subagentはSendMessage(agentId)で再開可能。workflow等もIDで再開可能。backgroundやcron/scheduleがあれば貼り直し。";

/** Restart a session (DR-0028 「restart」, user role only): stop its process as
 * session_kill does, and once it is observed gone, resume the same id through
 * the launch command (DR-0018), with the model / effort the request names
 * (each absent, what the session runs as), the name it runs as and the first
 * prompt it names, if any. Every reason to refuse is checked before the process is stopped.
 *
 * Slow reply like session_launch: up to the kill grace and the launch
 * command's wait. */
export const SessionRestartRequestSchema = v.object({
  op: v.literal("session_restart"),
  /** The session to restart. No pid, for the reason session_kill takes none. */
  session_id: SessionIdSchema,
  /** The resumed session's first prompt, read as the launch's `prompt` (not
   * empty). Absent: the session is resumed without a prompt (kawaz
   * 2026-12-08), waiting for its first input. */
  prompt: LaunchFieldsSchema.entries.prompt,
  /** The resumed session's model, read as the launch's `model`. Absent for
   * the model the session runs as. */
  model: LaunchFieldsSchema.entries.model,
  /** The resumed session's effort, read as the launch's `effort`. Absent for
   * the effort the session runs as. */
  effort: LaunchFieldsSchema.entries.effort,
});
export type SessionRestartRequest = Output<typeof SessionRestartRequestSchema>;

/** Rename a running Claude Code session (user role only, DR-0047): the
 * daemon hands the name to every live run's hooks module as a
 * `session.rename` request, and the module runs the built-in `/rename <title>`
 * with `$.command.run`, which is what a person typing it does. The engine runs
 * it once the session is idle, so a session answering a turn is renamed after
 * the turn (`outcome: "queued"`). The name the session ends up with is the
 * agents rows' `name`, which follows Claude Code's state file.
 *
 * Errors: `invalid_args` (an empty title, one over RENAME_TITLE_MAX_LEN, or
 * one with a control character), `session_not_found`, `no_module` (no live
 * run has a hooks module; no other route is tried, DR-0039 §7),
 * `rename_failed` (the engine refused, or no module answered in time).
 *
 * Slow reply: it waits for the modules' replies (DR-0029). */
export const SessionRenameRequestSchema = v.object({
  op: v.literal("session_rename"),
  /** The Claude Code session UUID to rename. */
  session_id: SessionIdSchema,
  /** The new title, as the user typed it. Leading/trailing whitespace is
   * trimmed; control characters are rejected (invalid_args). */
  title: v.string(),
});
export type SessionRenameRequest = Output<typeof SessionRenameRequestSchema>;

/** Stop a registration of the tool `watch` from the Status tab (user role
 * only, DR-0077 §21, WT-Q14): the one `id` of those the session's Status
 * lists (the registrations it runs, and the `owner: "cwd"` ones of its cwd).
 * The daemon stops it as the tool's `abort` does, the module that ran it
 * adding the text that it ended with `reason: "user_abort"`.
 *
 * Errors: `not_found` (no such registration in the session's list). */
export const WatchUserAbortRequestSchema = v.object({
  op: v.literal("watch_user_abort"),
  /** The session whose Status lists the registration. */
  session_id: SessionIdSchema,
  id: WatchIdSchema,
});
export type WatchUserAbortRequest = Output<typeof WatchUserAbortRequestSchema>;

/** Put what the person wrote into a session as their own prompt (user role
 * only, DR-0035 §1).
 *
 * The daemon writes one `prompt.send` SidecarRequest to a sidecar of a live
 * run of the session. The session's hooks module fills the composer with the
 * text and sends Enter to its own terminal, so the harness records the prompt
 * as typed by a person (`origin: { kind: "human" }`, `promptSource: "typed"`),
 * not as a message from a peer. The module answers with a SidecarReply
 * (through SidecarReplyRequest), and the reply to this op is what that answer
 * says — or `unconfirmed` when none came in time.
 *
 * Runs are asked one at a time, each try under an id of its own: the next run
 * is asked only after one answers `no_composer` or `no_terminal`, which say it
 * cannot take a person's input at all. Asking two runs that both have a
 * composer would put the text in twice (DR-0035 §3). */
export const UserPromptRequestSchema = v.object({
  op: v.literal("user_prompt"),
  session_id: SessionIdSchema,
  /** The prompt, verbatim. Several lines become one prompt. Must hold
   * something other than whitespace. */
  text: v.pipe(
    v.string(),
    v.check((text) => text.trim() !== "", "Expected text with something other than whitespace"),
  ),
  /** The one-shot override (DR-0041 §4): the model and the effort of the
   * main-thread requests of the turn the prompt starts or joins, to that
   * turn's end. It goes with the prompt, so it is in force only when the
   * prompt is. Each absent for the session override's. */
  model: RequestOverrideSchema.entries.model,
  effort: RequestOverrideSchema.entries.effort,
  /** `bash` to run the text as the person's bash mode command (`! <text>`),
   * absent for a prompt (PromptSendModeSchema). A bash mode command starts
   * no prompt.submit, so the one-shot override is not tied to it. */
  mode: v.optional(PromptSendModeSchema),
});
export type UserPromptRequest = Output<typeof UserPromptRequestSchema>;

/** Change the session override of a session's main-thread requests (user
 * role only, DR-0041 §3): the model and the effort they carry instead of the
 * session's own until changed again. It updates the one-shot override's
 * fields it changes too, so it is in force from the next request. `model` /
 * `effort` are read as in a JSON Merge Patch: absent keeps, `null` clears, a
 * value sets. The daemon holds the override and sends it to every live run's
 * hooks module, and again to a run that names itself later. */
export const RequestOverrideRequestSchema = v.object({
  op: v.literal("request_override"),
  session_id: SessionIdSchema,
  model: RequestOverridePatchSchema.entries.model,
  effort: RequestOverridePatchSchema.entries.effort,
});
export type RequestOverrideRequest = Output<typeof RequestOverrideRequestSchema>;

/** Stop the turn a session's main loop is running now (user role only,
 * DR-0044 §2). The daemon hands it to every live run's hooks module as a
 * `turn.abort` request and answers once one stopped it (`{ ok: true }`) or
 * none could: `session_not_found`,
 * `no_module`, `no_turn` (it had ended), `abort_failed`. A subagent's turn is
 * not stopped. */
export const TurnAbortRequestSchema = v.object({
  op: v.literal("turn_abort"),
  session_id: SessionIdSchema,
});
export type TurnAbortRequest = Output<typeof TurnAbortRequestSchema>;

/** Add what a person wrote to the conversation of a running subagent of a
 * session (user role only, DR-0039 §6). The daemon hands it to a run's hooks
 * module as an `agent.append` request; the subagent's next request carries
 * it, the session's main thread does not. Context, not a prompt: it grants
 * nothing. */
export const UserMessageRequestSchema = v.object({
  op: v.literal("user_message"),
  session_id: SessionIdSchema,
  agent_id: AgentAppendArgsSchema.entries.agentId,
  text: AgentAppendArgsSchema.entries.text,
});
export type UserMessageRequest = Output<typeof UserMessageRequestSchema>;

/** Hand the daemon a session's hooks module's SidecarReply (session role,
 * DR-0035 §1). Taken only from the session the request was written to, and
 * only the first reply under an id counts. The reply's `result` is read by
 * the daemon with the schema of the op it asked (see SidecarReplySchema). */
export const SidecarReplyRequestSchema = v.object({
  op: v.literal("sidecar_reply"),
  reply: SidecarReplySchema,
});
export type SidecarReplyRequest = Output<typeof SidecarReplyRequestSchema>;

/** A session's hooks module names its run, as the session, on the connection
 * its pipe holds to the daemon (`ccmsg sidecar pipe`, DR-0071 §3): the hello
 * of the connection and the name of the run in one line. It is the first
 * line on the connection, and again whenever the session changes its id
 * (/clear, /resume).
 *
 * The daemon does not take the session from the line alone: it reads the
 * process at the other end of the connection (the pipe) from the kernel,
 * takes that process's parent as the Claude Code process, and checks `sid`
 * against the parent's `sessions/<pid>.json` (DR-0071 §4); a mismatch is
 * refused as `unknown_peer`. The run counts among the session's live runs
 * until the connection closes, and takes the daemon's requests to the
 * session's module on that connection (`module_request` pushes). */
export const ModuleHelloRequestSchema = v.object({
  op: v.literal("module_hello"),
  sid: SessionIdSchema,
  protocol: HelloRequestSchema.entries.protocol,
  ccmsg_version: v.optional(v.string()),
  /** The name of the plugin the run's module was loaded from: whose install
   * `ccmsg_version` is a version of (DR-0079 §7). A module that does not say
   * it is UNANNOUNCED_CCMSG_PLUGIN's. */
  ccmsg_plugin: v.optional(CcmsgPluginNameSchema, UNANNOUNCED_CCMSG_PLUGIN),
  /** Where the session is, as `ccmsg sidecar begin` wrote it to the
   * session's state file (DR-0071 Q4); each absent while the file does not
   * say it. */
  cwd: v.optional(v.string()),
  repo_root: v.optional(v.string()),
  branch: v.optional(v.string()),
  /** The run's CLAUDE_CONFIG_DIR as its hooks module reads it; absent when
   * the variable is unset. */
  config_dir: v.optional(v.pipe(v.string(), v.nonEmpty())),
  run_id: SidecarRunIdSchema,
  /** When the run started (the hooks module was loaded), epoch ms: the
   * order of a session's runs (the oldest is asked a user_prompt first). */
  started_at: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  /** The hyoui terminal (its HYOUI_SESSION_ID) the run's hooks module presses
   * Enter on; absent when the run has none, where a person's input cannot be
   * submitted (`no_terminal`). */
  hyoui_session_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
});
export type ModuleHelloRequest = Output<typeof ModuleHelloRequestSchema>;

/** Hand the daemon what a session's hooks module knows of its session
 * through Claude Code itself (session role, DR-0035 §3): `ccmsg sidecar
 * facts` sends it each time a part moves. The facts are the session's (its
 * hello), replace the ones the daemon holds unless they are older, and go
 * when the session does. */
export const SessionFactsRequestSchema = v.object({
  op: v.literal("session_facts"),
  facts: SessionFactsSchema,
});
export type SessionFactsRequest = Output<typeof SessionFactsRequestSchema>;

/** Read the environment variables of a session's own process (user role
 * only). The env is read from the resolved pid rather than
 * from the daemon's session connection: the subscribe helper the session
 * spawns carries whatever Claude Code added on the way down, which is not
 * the session process's environment. sid→pid resolution and the ps
 * pid-reuse verification are shared verbatim with session_kill — reading a
 * recycled pid's environment would disclose an unrelated process's secrets. */
export const SessionEnvRequestSchema = v.object({
  op: v.literal("session_env"),
  /** The Claude Code session UUID whose process environment to read. Carries
   * no pid for the same reason session_kill doesn't — a client-asserted pid
   * is a weaker basis than the daemon's own fresh resolution. */
  session_id: SessionIdSchema,
});
export type SessionEnvRequest = Output<typeof SessionEnvRequestSchema>;

/** Search historical Claude Code session transcripts under daemon-detected
 * config dirs (DR-0021 Phase 1, user role only). */
export const SessionSearchRequestSchema = v.object({
  op: v.literal("session_search"),
  /** newline-separated clauses, OR-ed; blank lines are ignored, and a clause's
   * whitespace-separated terms are ANDed across the session's messages */
  query: v.optional(v.string()),
  /** default false; preserves pattern/text case when matching */
  case_sensitive: v.optional(v.boolean()),
  /** default false; treats each non-blank query line as a RegExp pattern */
  regex: v.optional(v.boolean()),
  /** default true; includes the text the person typed into the session */
  target_user: v.optional(v.boolean()),
  /** default true; includes the agent's text answers */
  target_agent: v.optional(v.boolean()),
  /** space-separated, case-insensitive substring words matched against restored cwd */
  cwd: v.optional(v.string()),
  /** UUID substring filter */
  sid: v.optional(v.string()),
  /** intersected with daemon-detected dirs; paths outside that set are ignored */
  config_dirs: v.optional(v.array(v.string())),
  /** `<number>m`, `<number>h`, or `<number>d`; default `5d`. How far back the
   * search reaches: transcripts updated longer ago are not read. */
  mtime_within: v.optional(v.string()),
  /** Same format; default `0d` (now). Where the search starts going back:
   * transcripts updated more recently than this are not read. Must be newer
   * than `mtime_within`, or the window is empty and the request is refused. */
  mtime_until: v.optional(v.string()),
  /** How long the search reads, in ms, clamped to
   * SESSION_SEARCH_TIMEOUT_MIN_MS..SESSION_SEARCH_TIMEOUT_MAX_MS; default
   * SESSION_SEARCH_TIMEOUT_DEFAULT_MS. A transcript being read when it runs
   * out is read to its end, then the search answers what it found. */
  timeout_ms: v.optional(v.number()),
});
export type SessionSearchRequest = Output<typeof SessionSearchRequestSchema>;

/**
 * Ask where a forked session stopped being a copy of its ancestor (user role
 * only). `claude --fork-session` duplicates the ancestor's records into the new
 * file preserving each `uuid`, rewriting only `sessionId`
 * (docs/findings/2026-08-11-checkpoint-rewind.md §5) — so nothing inside the
 * file marks the seam, and answering needs the sibling transcripts the daemon
 * can already enumerate. There is no client-supplied path: the sid resolves
 * through the same historical resolver transcript_read uses, and only its own
 * project directory is scanned.
 */
export const ForkOriginRequestSchema = v.object({
  op: v.literal("fork_origin"),
  sid: v.string(),
});
export type ForkOriginRequest = Output<typeof ForkOriginRequestSchema>;

/**
 * Write a session's dump to a file in that session process's `$TMPDIR` (a
 * temp directory of the daemon's when the session has none to read) and
 * answer with its absolute path (user role only). The dump itself is what
 * `ccmsg dump` produces; what this op adds is a durable artifact whose path a
 * successor session can be handed, instead of a payload that would have to
 * travel through the browser and back out again. The sid resolves through the
 * same historical resolver transcript_read uses, and the client never supplies
 * a path — the daemon picks the destination. The file is
 * always written as text (`formatTextDump`'s form), not jsonl: a successor
 * session is meant to read it directly rather than parse it as structured
 * data.
 */
export const SessionDumpFileRequestSchema = v.object({
  op: v.literal("session_dump_file"),
  sid: v.string(),
  /** Inclusive lower bound, as either a timezone-qualified ISO 8601 timestamp
   * or a transcript record `uuid`; same parsing as `ccmsg dump --since`. A
   * uuid cuts at that record's position rather than its clock, so records
   * sharing its timestamp stay on their own side of the boundary — which is
   * why the webui, which shows each record's uuid, can offer an exact "from
   * this message on". A uuid no record in the session carries is refused. */
  since: v.optional(v.string()),
  /** Inclusive upper bound, in the same two forms as `since`. */
  until: v.optional(v.string()),
  /** Drop assistant thinking blocks (`ccmsg dump --no-thinking`). */
  no_thinking: v.optional(v.boolean()),
  /** Drop in-process agent machinery (`ccmsg dump --no-agent`). */
  no_agent: v.optional(v.boolean()),
});
export type SessionDumpFileRequest = Output<typeof SessionDumpFileRequestSchema>;

/** The models a dump adjustment can run on (DR-0081 §4): `sonnet` through
 * `claude -p`, `hydrogen` through `agy -p`. */
export const DumpAdjustModelSchema = v.picklist(["sonnet", "hydrogen"]);
export type DumpAdjustModel = Output<typeof DumpAdjustModelSchema>;

/**
 * Rewrite a dump `session_dump_file` wrote, by running a model once
 * non-interactively over it with the person's prompt (user role only,
 * DR-0081 §4). `path` is the path `session_dump_file` answered: the daemon
 * takes only a dump it wrote itself as the input. `model` picks which model
 * runs. The answer is the path of the adjusted file, written beside the dump.
 * Slow: it waits for the whole model run.
 */
export const SessionDumpAdjustRequestSchema = v.object({
  op: v.literal("session_dump_adjust"),
  path: v.pipe(v.string(), v.minLength(1)),
  prompt: v.pipe(v.string(), v.minLength(1)),
  model: DumpAdjustModelSchema,
});
export type SessionDumpAdjustRequest = Output<typeof SessionDumpAdjustRequestSchema>;

/** One-shot fetch of the latest agents rows (user role
 * only). The webui uses this for the initial paint; subsequent changes arrive
 * as `ev:"agents"` stream events. */
export const AgentsRequestSchema = v.object({
  op: v.literal("agents"),
});
export type AgentsRequest = Output<typeof AgentsRequestSchema>;

export const SessionStatusRequestSchema = v.object({
  op: v.literal("session_status"),
  sid: v.string(),
});
export type SessionStatusRequest = Output<typeof SessionStatusRequestSchema>;

export const SessionStatusSubscribeRequestSchema = v.object({
  op: v.literal("session_status_subscribe"),
  sid: v.string(),
});
export type SessionStatusSubscribeRequest = Output<typeof SessionStatusSubscribeRequestSchema>;

export const SessionStatusUnsubscribeRequestSchema = v.object({
  op: v.literal("session_status_unsubscribe"),
  sid: v.string(),
});
export type SessionStatusUnsubscribeRequest = Output<typeof SessionStatusUnsubscribeRequestSchema>;

/** One-shot fetch of every connected session currently stopped on a harness
 * API error (user role only). The webui uses this for the initial paint;
 * later changes arrive as `ev:"session_errors"` stream events. Unlike
 * `session_status`, this is not per-sid: the sidebar has to colour *other*
 * sessions' rows, and subscribing a full status fold per visible peer is the
 * cost DR-0020 §2.1 (a) explicitly avoided. The daemon instead folds the one
 * api_error pattern over every connected peer's transcript tail. */
export const SessionErrorsRequestSchema = v.object({
  op: v.literal("session_errors"),
});
export type SessionErrorsRequest = Output<typeof SessionErrorsRequestSchema>;
