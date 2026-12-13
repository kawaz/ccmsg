import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import {
  AgentMetaTextSchema,
  AgentToolResultSchema,
  AssistantMessageSchema,
  BashToolResultSchema,
  ErrorCode,
  FORK_DESCRIPTION,
  isKnownAttachment,
  isKnownContentBlock,
  isKnownToolUse,
  isKnownTranscriptRow,
  isTeammateSpawnedResult,
  jsonText,
  MAX_WATCH_NOTICE_ITEMS,
  MonitorToolResultSchema,
  parseWith,
  PluginNoteAttachmentSchema,
  pluginNoteTexts,
  readWatchNotice,
  SendMessageToolResultSchema,
  TaskCreateToolResultSchema,
  TaskNotificationQueuedCommandSchema,
  TaskNotificationUserRowSchema,
  TaskStopToolResultSchema,
  TaskUpdateToolResultSchema,
  ToolUseFilePathSchema,
  ToolUseSchema,
  TranscriptRowLineSchema,
  WATCH_NOTICE_TEXT_MAX,
  WATCH_NOTICE_TOOL,
  WorkflowToolResultSchema,
  type AgentMeta,
  type AgentTreeGroups,
  type AgyConversationSummary,
  type AgentTreeNode,
  type AgentTreeNodeState,
  type AgentTreeWorkflowGroup,
  type AgentTreeWorkflowPhase,
  type AssistantMessage,
  type AssistantRow,
  type AttachmentRow,
  type JsonValue,
  type KnownToolUse,
  type QueueOperationRow,
  type SendMessageToolResult,
  type SessionApiError,
  type SessionAutoRestart,
  type SessionBackgroundStatus,
  type SessionContextUsage,
  type SessionFacts,
  type SessionTurn,
  type SessionInputReadiness,
  type SessionStatusSnapshot,
  type SessionTeammate,
  type SessionTodo,
  type SessionWorkflowStatus,
  type SubagentResult,
  type TaskReminderItem,
  type TaskStopToolResult,
  type TouchedFile,
  type TouchedFileOrigin,
  type TaskUpdateToolResult,
  type TeammateSpawnedResult,
  type ToolUse,
  type ToolUseBlock,
  type TranscriptRow,
  type UserRow,
  type SessionWatchNotice,
  type WatchStatus,
} from "@ccmsg/protocol";
import {
  resolveTranscript,
  scanTranscriptLines,
  type SessionLookup as TranscriptSessionLookup,
  type TranscriptConn,
  type TranscriptLog,
  type TranscriptResult,
} from "./transcript.ts";
import type { LineFold } from "./transcript-relay.ts";
import { RUN_ID_RE, realSessionDir, sessionSubdirOrUndefined } from "./agent-transcripts.ts";
import { readWorkflowDrilldown } from "./workflow-drilldown.ts";
import { discoverWorkspaceFolders } from "./workspace-folders.ts";
import { detectConfigDirs } from "./agents.ts";
import { createMtimeCache } from "./mtime-cache.ts";
import { type AgentStateOf, NO_ACTIVE_AGENT } from "./agent-activity.ts";
import { wireLine } from "./wire-line.ts";

const SCAN_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_TOOL_USES = 1000;

/** How many terminal task notifications the fold holds for tasks it has not
 * seen launched (SessionStatusState.earlyTaskEnds). A held end is applied by
 * the launch result of a call already in flight when the notification was
 * written, normally the next few rows; the notifications held meanwhile are
 * those of tasks launched before the transcript or outside this fold's view,
 * which never find a launch and are only dropped by this bound. */
export const MAX_EARLY_TASK_ENDS = 64;

/** String prefilter before JSON.parse. Context usage and DR-0024 file path
 * inputs appear frequently, so they weaken the filter, but transcripts are only
 * a few thousand lines and parsing happens once plus incremental tail batches. */
const PREFILTER = [
  '"name":"TaskCreate"',
  '"name":"TaskUpdate"',
  // Shared task-store snapshots injected into the main transcript. These are
  // the only place a subagent's TaskCreate/TaskUpdate becomes visible to the
  // session we fold (the tool_use rows themselves land in subagents/*.jsonl).
  '"type":"task_reminder"',
  '"name":"TaskStop"',
  '"name":"Workflow"',
  '"name":"Monitor"',
  '"name":"Agent"',
  '"name":"SendMessage"',
  '"msg_id"',
  '"run_in_background":true',
  '"task":{"id"',
  '"workflowName"',
  '"backgroundTaskId"',
  '"agentId"',
  '"updatedFields"',
  '"timeoutMs"',
  '"task_type"',
  '"teammate_spawned"',
  '"file_path":',
  '"notebook_path":',
  '"cache_read_input_tokens"',
  // Harness API-error rows (api_error fold). Observed rows also carry a
  // `usage` object and would pass via cache_read_input_tokens above, but the
  // classification must not silently depend on synthetic rows keeping a
  // token count they have no real use for.
  '"isApiErrorMessage":true',
  "<task-notification>",
  "<teammate-message",
  // Oversized `! <cmd>` results, whose sidecar path joins the DR-0024
  // allowlist. These rows carry no tool input, so no `file_path` key admits
  // them.
  "<persisted-output>",
  // File-shaped attachment rows (ATTACHMENT_PATH_FIELD). Their path lives in
  // `filename`, not the `file_path` key that admits tool rows, so each type
  // this fold reads needs its own marker here.
  '"type":"edited_text_file"',
  '"type":"file"',
  // The tool watch's notices, in a plugin's note (DR-0077 §12): the `tool`
  // of their first line's JSON, escaped or not in the row.
  WATCH_NOTICE_TOOL,
] as const;

export function isSessionStatusCandidate(line: string): boolean {
  return PREFILTER.some((part) => line.includes(part));
}

/** The end the notifications of a task not launched yet name
 * (SessionStatusState.earlyTaskEnds): its status and time, and the notices
 * read for it (taskNotice). */
interface HeldTaskEnd {
  status: string;
  ended_at: string;
  notices: Set<string>;
}

/** A tool call whose result changes the status, waiting for that result. */
interface PendingToolUse {
  call: ToolUse;
  timestamp: string;
}

/** A call of the known tool `TName`, its input read by the tool. */
type CallOf<TName extends KnownToolUse["name"]> = Extract<KnownToolUse, { readonly name: TName }>;

/** session_status needs the transcript fields plus the containment root metadata
 * used by DR-0024 external-file classification. Kept structural so server.ts's
 * registry remains the concrete owner. */
export interface SessionStatusLookup extends TranscriptSessionLookup {
  get(sid: string):
    | {
        meta: { transcript_path?: string; cwd: string; repo_root?: string };
      }
    | undefined;
}

type TeammateState = SessionTeammate;

export interface SessionStatusState {
  todos: Map<string, SessionTodo>;
  workflows: Map<string, SessionWorkflowStatus>;
  background: Map<string, SessionBackgroundStatus>;
  context?: SessionContextUsage;
  teammates: Map<string, TeammateState>;
  pendingToolUse: Map<string, PendingToolUse>;
  /** Terminal task notifications for a task id neither `workflows` nor
   * `background` holds yet, by task id. Claude Code can write the
   * notification of a task that ended at once before the result of the call
   * that launched it; the end is applied when that result adds the task
   * (launchTask). Oldest first, at most MAX_EARLY_TASK_ENDS. */
  earlyTaskEnds: Map<string, HeldTaskEnd>;
  /** By task id, the notices (taskNotice) of the notifications read for the
   * launch of the task `workflows` or `background` holds: a row carrying one
   * of them again changes nothing (foldNotification). A new launch of the
   * task id starts its own (launchTask). */
  taskEndNotices: Map<string, Set<string>>;
  /** DR-0024 containment root, realpath-normalized. Undefined disables
   * touched-file collection fail-closed when the session root cannot be
   * resolved. */
  containmentRoot?: string;
  /** Every file the transcript names, keyed by its canonical spelling
   * (`canonicalize`). The keys outside `containmentRoot` are the exact read allowlist
   * shared with SessionStatusSnapshot.touched_files and fs_read_external
   * (requests are compared after the same canonicalization); the keys inside
   * it are published root-relative and grant nothing. The value is
   * display-only provenance (see TouchedFileOrigin); the higher-ranked origin
   * wins when several records name one path, so the reported origin does not
   * depend on which row the fold saw first. */
  touchedFiles: Map<string, TouchedFileOrigin>;
  /** How a transcript-named absolute path becomes its `touchedFiles` key.
   * A fold of the daemon's is given its sid's pinned canonicalization
   * (pinnedCanonicalizer); a fold standing alone resolves each path as it
   * folds it. */
  canonicalize: (absPath: string) => string;
  /** Latest-turn API error, or undefined while the session looks healthy.
   * Set by an `isApiErrorMessage` assistant row, cleared by the next real
   * assistant row (see classifyApiErrorRow). */
  apiError?: SessionApiError;
  /** The tool watch's notices the transcript holds, by registration id, the
   * one noticed last last (DR-0077 §12). At most MAX_WATCH_NOTICE_ITEMS. */
  watchNotices: Map<string, SessionWatchNotice>;
  /** The notes (`rowUuid`) of the watch notices folded lately: the harness
   * writes a note's row when it is held and again when it is sent, which is
   * the same notice. At most MAX_WATCH_NOTE_IDS, the oldest dropped. */
  watchNoteIds: Set<string>;
}

/** How many notes the fold remembers to tell a note's sent row from a new
 * notice. A note is sent with the next request, so its two rows stand a few
 * rows apart; notices held meanwhile are few. */
const MAX_WATCH_NOTE_IDS = 256;

export function createSessionStatusState(
  containmentRoot?: string,
  canonicalize: (absPath: string) => string = canonicalizeExternalPath,
): SessionStatusState {
  return {
    todos: new Map(),
    workflows: new Map(),
    background: new Map(),
    teammates: new Map(),
    pendingToolUse: new Map(),
    earlyTaskEnds: new Map(),
    taskEndNotices: new Map(),
    containmentRoot,
    touchedFiles: new Map(),
    canonicalize,
    watchNotices: new Map(),
    watchNoteIds: new Set(),
  };
}

async function resolveContainmentRoot(
  sessions: SessionStatusLookup,
  sid: string,
): Promise<string | undefined> {
  const entry = sessions.get(sid);
  if (!entry) return undefined;
  const base = entry.meta.repo_root ?? entry.meta.cwd;
  if (!base || !path.isAbsolute(base)) return undefined;
  try {
    return await fs.promises.realpath(base);
  } catch {
    return undefined;
  }
}

/** DR-0026 workspace detection anchor. Deliberately the session's own cwd
 * (its working copy), not the possibly-widened repo_root — a
 * `.code-workspace` sits in a specific worktree's checkout, and its siblings
 * should not inherit its allowlist. Returns undefined the same way
 * resolveContainmentRoot does when the session lacks a usable cwd. */
async function resolveWorkspaceAnchor(
  sessions: SessionStatusLookup,
  sid: string,
): Promise<string | undefined> {
  const entry = sessions.get(sid);
  if (!entry) return undefined;
  const cwd = entry.meta.cwd;
  if (!cwd || !path.isAbsolute(cwd)) return undefined;
  try {
    return await fs.promises.realpath(cwd);
  } catch {
    return undefined;
  }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate === root || candidate.startsWith(prefix);
}

/** DR-0024 touched-file fold. File tools are recorded at tool_use appearance,
 * without waiting for tool_result: the DR defines the allowlist from call input,
 * failed reads merely become not_found later, and routing these calls through
 * pendingToolUse would let their volume evict the status tools protected by its
 * MAX_PENDING_TOOL_USES bound. The call is read for its path alone
 * (ToolUseFilePathSchema): the grant is defined by the path the call named,
 * so a call whose other fields are wrong still grants it, while one with no
 * path as text (a broken __unparsedToolInput) grants nothing. Empty or
 * relative paths are skipped. NotebookEdit/MultiEdit had no observed
 * transcript examples when DR-0024 was accepted, so their notebook_path /
 * file_path handling defensively follows the tool definitions. */
function foldToolFile(state: SessionStatusState, block: ToolUseBlock): boolean {
  const read = parseWith(ToolUseFilePathSchema, block);
  if (!read.ok) return false;
  const call = read.value;
  return addTouchedFile(
    state,
    call.name === "NotebookEdit" ? call.input.notebook_path : call.input.file_path,
    call.name === "Read" ? "read" : "edit",
  );
}

/** Spelling used for every DR-0024 touched_files entry, and the spelling a
 * request must reduce to before it is compared against that set. The allowlist
 * is a set of exact files, so the two sides only ever agree if they apply the
 * *same* canonicalization — the transcript names a path as the tool call spelled
 * it (`/var/folders/...`, `/tmp/...`), while the file's realpath goes through
 * macOS's `/private` symlinks, and a one-sided realpath makes those two
 * spellings of one file miss each other.
 *
 * Resolution is realpath when the target exists, otherwise the nearest existing
 * ancestor's realpath plus the missing lexical remainder (resolveContained's
 * flavor): a Write target does not exist yet and a previously read file may have
 * been removed, and without the ancestor step such an entry could never equal the
 * realpath the file gets once created. When no ancestor resolves either (or the
 * walk hits a non-ENOENT error), the normalized lexical path is the answer and a
 * read of it fails as not_found.
 *
 * `absPath` must already be absolute; callers reject relative input themselves. */
export function canonicalizeExternalPath(absPath: string): string {
  const normalized = path.normalize(absPath);
  try {
    return fs.realpathSync(normalized);
  } catch {
    let cursor = path.dirname(normalized);
    for (;;) {
      let real: string;
      try {
        real = fs.realpathSync(cursor);
      } catch (e) {
        const parent = path.dirname(cursor);
        const missing = e instanceof Error && "code" in e && e.code === "ENOENT";
        if (!missing || parent === cursor) return normalized;
        cursor = parent;
        continue;
      }
      return path.join(real, path.relative(cursor, normalized));
    }
  }
}

/** Which origin a path keeps when several records name it: the tools that
 * write outrank Read, which outranks attachments — the webui hides the
 * project's own reads, so a file the session edited must not be hidden by
 * having also been read. */
const TOUCHED_ORIGIN_RANK: Record<TouchedFileOrigin, number> = { edit: 2, read: 1, attachment: 0 };

/** Canonicalize one transcript-named absolute path and record it. Shared by
 * every fold that names a file so they agree on normalization and on the
 * fail-closed behaviour when the session root is unresolvable. The root itself
 * is skipped: it is the tree's own top, not a file the session touched. */
function addTouchedFile(
  state: SessionStatusState,
  rawPath: string,
  origin: TouchedFileOrigin,
): boolean {
  if (!state.containmentRoot) return false;
  if (rawPath === "" || !path.isAbsolute(rawPath)) return false;

  const canonical = state.canonicalize(rawPath);
  if (canonical === state.containmentRoot) return false;
  const current = state.touchedFiles.get(canonical);
  if (current !== undefined && TOUCHED_ORIGIN_RANK[current] >= TOUCHED_ORIGIN_RANK[origin])
    return false;
  state.touchedFiles.set(canonical, origin);
  return true;
}

/** The published spelling of one touched file: root-relative inside the
 * containment root (what fs_read and the Files tree address it by), the
 * canonical absolute path elsewhere (what fs_read_external is granted). */
function touchedFilePath(containmentRoot: string | undefined, canonical: string): string {
  if (containmentRoot === undefined || !isInsideRoot(containmentRoot, canonical)) return canonical;
  return path.relative(containmentRoot, canonical);
}

/** `sid`'s DR-0024 exact read allowlist: the absolute touched_files entries of
 * its session_status snapshot, whatever their origin, and the files the daemon
 * itself wrote for it (`store.writtenFiles`, DR-0024 §4.3). Root-relative
 * entries are left out — fs_read serves them, and a request to
 * fs_read_external is absolute anyway. One set, so no consumer can check one
 * source and forget the other. */
export function externalReadAllowlist(
  store: Pick<SessionStatusStore, "writtenFiles">,
  sid: string,
  files: readonly TouchedFile[] | undefined,
): Set<string> {
  const allow = new Set<string>(store.writtenFiles.get(sid));
  for (const file of files ?? []) if (path.isAbsolute(file.path)) allow.add(file.path);
  return allow;
}

/** Grant `sid` reads of `absPath`, a file the daemon wrote for that session
 * (DR-0024 §4.3): the dump session_dump_file wrote and the file its
 * session_dump_adjust wrote. The path is canonicalized once, now, the way a
 * touched_files entry is pinned, so a symlink swapped in afterwards leads a
 * request elsewhere and is refused. */
export function grantWrittenFile(
  store: Pick<SessionStatusStore, "writtenFiles">,
  sid: string,
  absPath: string,
): void {
  const granted = store.writtenFiles.get(sid) ?? new Set<string>();
  granted.add(canonicalizeExternalPath(absPath));
  store.writtenFiles.set(sid, granted);
}

function addPendingToolUse(state: SessionStatusState, call: ToolUse, timestamp: string): void {
  state.pendingToolUse.set(call.id, { call, timestamp });
  while (state.pendingToolUse.size > MAX_PENDING_TOOL_USES) {
    const oldest = state.pendingToolUse.keys().next().value;
    if (typeof oldest !== "string") break;
    state.pendingToolUse.delete(oldest);
  }
}

function isTrackedToolUse(call: ToolUse): boolean {
  // Workflow's input is not read, only its result.
  if (!isKnownToolUse(call)) return call.name === "Workflow";
  switch (call.name) {
    // 同期 Agent (subagent) も Status に載せるため、run_in_background / name の
    // 有無に関わらず全 Agent tool_use を追跡する (teammate 判定は applyToolResult
    // 側の foldTeammateSpawn が result.status で行う)。
    case "Agent":
      return true;
    case "Bash":
      return call.input.run_in_background === true;
    case "TaskCreate":
    case "TaskUpdate":
    case "TaskStop":
    case "Monitor":
    case "SendMessage":
      return true;
    default:
      return false;
  }
}

/** The latest accepted assistant usage row replaces the prior observation even
 * when the total decreases after compaction. Tail batches produce at most one
 * push after all lines are folded, so changing context on normal assistant
 * turns does not create one write per line. */
function foldContextUsage(state: SessionStatusState, row: AssistantRow): boolean {
  if (row.isSidechain) return false;
  const { model, usage } = row.message;
  if (model === "<synthetic>") return false;
  const tokens =
    usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
  if (tokens === 0) return false;
  // effort is a TOP-LEVEL row field (not under message). Older CC versions
  // (≤2.1.211 observed) do not write it, so absence keeps context.effort
  // undefined rather than failing the fold.
  const effort = row.effort;
  const timestamp = row.timestamp;
  const current = state.context;
  if (
    current &&
    current.tokens === tokens &&
    current.model === model &&
    current.effort === effort
  ) {
    return false;
  }
  state.context = { tokens, model, ...(effort !== undefined ? { effort } : {}), timestamp };
  return true;
}

/** What one assistant row says about the session's API-error state:
 * - `"error"` — a harness-synthesized error row ended the turn. Claude Code
 *   writes these as assistant messages ("Prompt is too long", "API Error: 500
 *   ...", "You're out of extra usage · resets 7pm", "Please run /login"), but
 *   they are the CLI reporting a stopped turn, and the session then sits doing
 *   nothing until the user intervenes. The row's `error` says how Claude Code
 *   classified it; it is the only place the classification is written for a
 *   session with or without a hooks module (DR-0039 §2).
 * - `"clear"` — a real, model-generated assistant row: the agent is answering
 *   again, so whatever error preceded it is over. This is what keeps the state
 *   scoped to the *latest* turn instead of latching on the first error ever
 *   seen. A new user turn is not itself a clear signal — the user typing does
 *   not mean the error is resolved (`Prompt is too long` survives it), and the
 *   assistant row that follows within the same turn settles it either way.
 * - `undefined` — the row says nothing either way. Notably synthetic rows with
 *   `isApiErrorMessage: false` (the harness's own "No response requested.")
 *   are not the agent speaking, so they must not clear a preceding error.
 *
 * Sidechain rows never signal: subagent transcripts interleave into the same
 * file, and neither a subagent's failure nor its recovery describes what the
 * main context is doing.
 *
 * Exported for session-errors.ts, which folds this one pattern across every
 * connected peer without paying for a full status fold per session. */
export type ApiErrorSignal = { kind: "error"; error: SessionApiError } | { kind: "clear" };

export function classifyApiErrorRow(row: AssistantRow): ApiErrorSignal | undefined {
  if (row.isSidechain) return undefined;
  if (row.isApiErrorMessage !== true) {
    // A real turn is one the model produced; `<synthetic>` marks every row the
    // harness wrote itself, error or not.
    return row.message.model !== "<synthetic>" ? { kind: "clear" } : undefined;
  }
  const text = errorText(row.message.content);
  if (text === "") return undefined;
  return {
    kind: "error",
    error: {
      text,
      timestamp: row.timestamp,
      ...(row.error !== undefined ? { kind: row.error } : {}),
    },
  };
}

/** Joins an error row's text blocks. Observed rows carry exactly one, but the
 * content is a normal block array, so a multi-block row concatenates rather
 * than reporting only its first line. */
function errorText(content: AssistantMessage["content"]): string {
  return content
    .flatMap((block) =>
      isKnownContentBlock(block) && block.type === "text" && block.text !== "" ? [block.text] : [],
    )
    .join("\n")
    .trim();
}

function foldApiError(state: SessionStatusState, row: AssistantRow): boolean {
  const signal = classifyApiErrorRow(row);
  if (!signal) return false;
  if (signal.kind === "clear") {
    if (!state.apiError) return false;
    state.apiError = undefined;
    return true;
  }
  const current = state.apiError;
  // A retry burst writes several error rows for one stall; the newest wins so
  // the UI shows the error the user is actually stuck on.
  if (current?.text === signal.error.text && current.timestamp === signal.error.timestamp) {
    return false;
  }
  state.apiError = signal.error;
  return true;
}

function foldAssistant(state: SessionStatusState, row: AssistantRow): boolean {
  let changed = foldContextUsage(state, row);
  if (foldApiError(state, row)) changed = true;
  for (const block of row.message.content) {
    if (!isKnownContentBlock(block) || block.type !== "tool_use") continue;
    if (foldToolFile(state, block)) changed = true;
    // The model wrote the input: one that does not read as its tool's is a
    // call that failed, and says nothing about the status.
    const read = parseWith(ToolUseSchema, block);
    if (read.ok && isTrackedToolUse(read.value)) {
      addPendingToolUse(state, read.value, row.timestamp);
    }
  }
  return changed;
}

/** DR-0020 addendum: TaskUpdate の `addBlockedBy` / `addBlocks` は既存集合への
 * 追加なので、現在値に merge して重複排除し数値優先で並べる (実データの ID は
 * 数字文字列が多いため数値順にし、非数値は辞書順)。空配列は undefined にして
 * 「無い時は field を出さない」不変条件を保つ。 */
function compareTaskIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

function mergeTaskIdList(
  current: readonly string[] | undefined,
  additions: readonly string[] | undefined,
): { list: readonly string[] | undefined; changed: boolean } {
  if (additions === undefined || additions.length === 0) return { list: current, changed: false };
  const set = new Set(current ?? []);
  let changed = false;
  for (const id of additions) {
    if (!set.has(id)) {
      set.add(id);
      changed = true;
    }
  }
  if (!changed) return { list: current, changed: false };
  return { list: [...set].sort(compareTaskIds), changed: true };
}

function taskIdListEquals(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return (a?.length ?? 0) === 0 && (b?.length ?? 0) === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The current state of a task an update names. A task the fold has not seen
 * created (its creation predates the transcript, or a subagent made it) starts
 * from "(unknown)" and "pending" for what the update does not say. */
function applyTodoUpdate(
  state: SessionStatusState,
  call: CallOf<"TaskUpdate">,
  result: Exclude<TaskUpdateToolResult, string>,
): boolean {
  if (!result.success) return false;
  const { taskId, status, owner, subject, addBlockedBy, addBlocks } = call.input;
  if (
    status === undefined &&
    owner === undefined &&
    subject === undefined &&
    addBlockedBy === undefined &&
    addBlocks === undefined
  ) {
    return false;
  }

  // status:"deleted" removes the task from the TUI's todo list, so the folded
  // current state drops it too (DR-0020 § 2.1 "TUI 同等") instead of keeping a
  // "deleted"-status entry forever. Returns true only when something was removed.
  if (status === "deleted") return state.todos.delete(taskId);

  const current = state.todos.get(taskId);
  const nextOwner = owner ?? current?.owner;
  const blockedBy = mergeTaskIdList(current?.blocked_by, addBlockedBy).list;
  const blocks = mergeTaskIdList(current?.blocks, addBlocks).list;
  const next: SessionTodo = {
    id: taskId,
    subject: subject ?? current?.subject ?? "(unknown)",
    status: status ?? current?.status ?? "pending",
    ...(nextOwner !== undefined ? { owner: nextOwner } : {}),
    ...(blockedBy !== undefined && blockedBy.length > 0 ? { blocked_by: blockedBy } : {}),
    ...(blocks !== undefined && blocks.length > 0 ? { blocks } : {}),
  };
  if (
    current &&
    current.status === next.status &&
    current.subject === next.subject &&
    current.owner === next.owner &&
    taskIdListEquals(current.blocked_by, next.blocked_by) &&
    taskIdListEquals(current.blocks, next.blocks)
  ) {
    return false;
  }
  state.todos.set(taskId, next);
  return true;
}

/** Full task-id list straight from a task_reminder item. Unlike the TaskUpdate
 * path this one is authoritative (the harness writes both directions, including
 * the `blocks` back-edges `addBlockedBy` never states), so it replaces rather
 * than merges. An empty list collapses to undefined, matching the "no field
 * when empty" invariant snapshot relies on. */
function taskIdListFrom(ids: readonly string[]): readonly string[] | undefined {
  return ids.length > 0 ? [...new Set(ids)].sort(compareTaskIds) : undefined;
}

/** DR-0020 addendum: a subagent's TaskCreate / TaskUpdate lands in
 * `subagents/*.jsonl`, which this fold never reads — so folding tool_use rows
 * alone loses every task a worker owns, while the TUI (reading the shared
 * store) shows them. The one place the shared store surfaces in the main
 * transcript is the `task_reminder` attachment the harness injects, carrying
 * `{id, subject, status, owner, blocks, blockedBy}` per task.
 *
 * Applied as an **upsert, never a removal**, because the attachment is not a
 * snapshot of the whole store: observed transcripts show its content narrowing
 * to the most recent batch and going empty once that batch is fully completed,
 * while earlier tasks stay addressable (ids keep climbing, `TaskGet` still
 * resolves them). Treating `content: []` as "no tasks" would therefore erase
 * tasks the tool_use fold recorded correctly. Removal stays the exclusive job
 * of `TaskUpdate status:"deleted"`, which the attachment can never contradict —
 * deleted tasks simply never appear in it.
 *
 * A reminder is built slightly before it is injected, so it can restate a
 * status a newer tool_use row already advanced. The staleness is bounded by the
 * next reminder or the next TaskUpdate for that id, both of which win by
 * arriving later in the file. */
function foldTaskReminder(state: SessionStatusState, items: readonly TaskReminderItem[]): boolean {
  let changed = false;
  for (const item of items) {
    const id = item.id;
    const current = state.todos.get(id);
    const owner = item.owner ?? current?.owner;
    const blockedBy = taskIdListFrom(item.blockedBy);
    const blocks = taskIdListFrom(item.blocks);
    const next: SessionTodo = {
      id,
      subject: item.subject,
      status: item.status,
      ...(owner !== undefined ? { owner } : {}),
      ...(blockedBy ? { blocked_by: blockedBy } : {}),
      ...(blocks ? { blocks } : {}),
    };
    if (
      current &&
      current.status === next.status &&
      current.subject === next.subject &&
      current.owner === next.owner &&
      taskIdListEquals(current.blocked_by, next.blocked_by) &&
      taskIdListEquals(current.blocks, next.blocks)
    ) {
      continue;
    }
    state.todos.set(id, next);
    changed = true;
  }
  return changed;
}

/** The attachments whose payload names a file the session was shown grant a
 * read of it (`filename`, its absolute path). The kinds are listed one by one
 * rather than "any payload field that looks like a path": touched_files is an
 * authorization surface, so a future attachment kind widens it only once
 * someone has looked at its shape. A kind not listed still renders in the
 * timeline (the webui falls back to a generic path trailing); it just cannot be
 * opened from Files. Same grant shape as every other DR-0024 entry — one exact
 * path the transcript itself named. */
function foldAttachment(state: SessionStatusState, row: AttachmentRow): boolean {
  const attachment = row.attachment;
  if (!isKnownAttachment(attachment)) return foldWatchNotice(state, row);
  switch (attachment.type) {
    case "task_reminder":
      return foldTaskReminder(state, attachment.content);
    case "queued_command": {
      const notice = parseWith(TaskNotificationQueuedCommandSchema, attachment);
      return notice.ok && foldNotification(state, notice.value.prompt, row.timestamp);
    }
    case "edited_text_file":
    case "file":
      return addTouchedFile(state, attachment.filename, "attachment");
    default:
      return false;
  }
}

/** `text` cut at WATCH_NOTICE_TEXT_MAX characters, not inside a character
 * written as two. */
function cutNoticeText(text: string): { text: string; truncated?: true } {
  if (text.length <= WATCH_NOTICE_TEXT_MAX) return { text };
  let end = WATCH_NOTICE_TEXT_MAX;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

/** A plugin's note that is a notice of the tool watch (DR-0077 §12, WT-Q11):
 * its registration's item, by its id, counts it and keeps it as the last. The note's second row (held, then sent) is the same
 * notice. The items past MAX_WATCH_NOTICE_ITEMS noticed earliest go. */
function foldWatchNotice(state: SessionStatusState, row: AttachmentRow): boolean {
  if (row.isSidechain) return false;
  const read = parseWith(PluginNoteAttachmentSchema, row.attachment);
  if (!read.ok) return false;
  const noteId = read.value.rowUuid ?? row.uuid;
  if (state.watchNoteIds.has(noteId)) return false;
  let moved = false;
  for (const text of pluginNoteTexts(read.value)) {
    const notice = readWatchNotice(text);
    if (notice === null) continue;
    const before = state.watchNotices.get(notice.id);
    state.watchNotices.delete(notice.id);
    state.watchNotices.set(notice.id, {
      id: notice.id,
      count: (before?.count ?? 0) + 1,
      last: { at: row.timestamp, kind: notice.kind, ...cutNoticeText(text) },
      ...(notice.reason !== undefined ? { ended: notice.reason } : {}),
    });
    moved = true;
  }
  if (!moved) return false;
  state.watchNoteIds.add(noteId);
  for (const id of state.watchNoteIds) {
    if (state.watchNoteIds.size <= MAX_WATCH_NOTE_IDS) break;
    state.watchNoteIds.delete(id);
  }
  for (const id of state.watchNotices.keys()) {
    if (state.watchNotices.size <= MAX_WATCH_NOTICE_ITEMS) break;
    state.watchNotices.delete(id);
  }
  return true;
}

function applyTaskStop(
  state: SessionStatusState,
  call: CallOf<"TaskStop">,
  result: Exclude<TaskStopToolResult, string>,
  timestamp: string,
): boolean {
  const taskId = call.input.task_id;
  // Agent-teams teammates are stoppable via TaskStop by name: the observed
  // result carries task_type:"in_process_teammate" with input.task_id being
  // the teammate name (result.task_id is the internal task id). Without this
  // branch a stopped teammate keeps its last idle/active estimate forever.
  // A teammate unknown to the fold (e.g. spawn predates the transcript) is
  // not resurrected as a stopped-only entry.
  if (result.task_type === "in_process_teammate") {
    const teammate = state.teammates.get(taskId);
    if (!teammate || teammate.state === "stopped") return false;
    state.teammates.set(taskId, { ...teammate, state: "stopped" });
    return true;
  }
  const workflow = state.workflows.get(taskId);
  if (workflow) {
    if (workflow.status === "stopped" && workflow.ended_at === timestamp) return false;
    state.workflows.set(taskId, { ...workflow, status: "stopped", ended_at: timestamp });
    return true;
  }
  const background = state.background.get(taskId);
  if (!background) return false;
  if (background.status === "stopped" && background.ended_at === timestamp) return false;
  state.background.set(taskId, { ...background, status: "stopped", ended_at: timestamp });
  return true;
}

function foldTeammateSpawn(
  state: SessionStatusState,
  result: TeammateSpawnedResult,
  timestamp: string,
): boolean {
  const name = result.name;
  const current = state.teammates.get(name);
  const next: TeammateState = {
    ...(current ?? { name, spawned: false, state: "spawned" }),
    name,
    spawned: true,
    state: "spawned",
    agent_type: result.agent_type,
    color: result.color,
    spawned_at: timestamp,
  };
  state.teammates.set(name, next);
  return true;
}

function foldSendMessage(
  state: SessionStatusState,
  call: CallOf<"SendMessage">,
  result: Exclude<SendMessageToolResult, string>,
  timestamp: string,
): boolean {
  if (!result.success) return false;
  const name = call.input.to;
  const current = state.teammates.get(name);
  if (current?.last_sent_at === timestamp) return false;
  // Sending does not prove the recipient is active. A first-seen recipient
  // still needs a representable initial state; later sends preserve idle/spawned.
  state.teammates.set(name, {
    ...(current ?? { name, spawned: false, state: "active" }),
    last_sent_at: timestamp,
  });
  return true;
}

/** Add the task a launch result names to `tasks`, with the end a notification
 * already gave it (earlyTaskEnds) when it would otherwise be running.
 *
 * A result whose launch time equals that of the entry `tasks` already has for
 * the id is that same launch seen again, and leaves the entry as it is
 * (ended or not): Claude Code rewrites earlier rows
 * of the conversation (same uuid and timestamp) further down the transcript,
 * after the notification of the task's end, so taking the rewritten result
 * would put an ended task back to running. A result launched at another time
 * is a new launch of that task id, which reads its notifications afresh
 * (taskEndNotices). */
function launchTask<T extends { task_id: string; status: string; started_at: string }>(
  state: SessionStatusState,
  tasks: Map<string, T>,
  task: T,
): boolean {
  if (tasks.get(task.task_id)?.started_at === task.started_at) return false;
  const end = state.earlyTaskEnds.get(task.task_id);
  state.earlyTaskEnds.delete(task.task_id);
  state.taskEndNotices.delete(task.task_id);
  if (end === undefined || task.status !== "running") {
    tasks.set(task.task_id, task);
    return true;
  }
  tasks.set(task.task_id, { ...task, status: end.status, ended_at: end.ended_at });
  state.taskEndNotices.set(task.task_id, end.notices);
  return true;
}

/** A subagent an Agent call ran. One that runs in the background is running
 * until its task notification says otherwise; one the call waited for is done
 * with the status its result names, at the result's time. */
function foldSubagent(
  state: SessionStatusState,
  pending: PendingToolUse,
  call: CallOf<"Agent">,
  result: SubagentResult,
  timestamp: string,
): boolean {
  const isAsync = result.isAsync === true || result.status === "async_launched";
  // agent_type = subagent_type of the spawn call (`general-purpose`,
  // `Explore`, custom agent name...). Absent when Claude Code omits it from
  // the input row — keep the field optional rather than fabricate a value.
  const agentType = call.input.subagent_type;
  return launchTask(state, state.background, {
    task_id: result.agentId,
    kind: "agent",
    description: call.input.description,
    status: isAsync ? "running" : result.status,
    started_at: pending.timestamp,
    ...(agentType !== undefined ? { agent_type: agentType } : {}),
    ...(isAsync ? {} : { ended_at: timestamp }),
  });
}

function foldWorkflow(
  state: SessionStatusState,
  pending: PendingToolUse,
  result: JsonValue,
): boolean {
  const read = parseWith(WorkflowToolResultSchema, result);
  if (!read.ok || typeof read.value === "string") return false;
  const { taskId, workflowName, summary, status, runId } = read.value;
  // DR-0025 §1: `runId` is intentionally re-validated on the fold side
  // (transcript rows are AI-controlled input) — only `wf_XXXXXXXX-XXX` is
  // accepted, everything else is silently dropped and the workflow simply
  // has no `run_id` (drilldown disabled). See RUN_ID_RE for the exact
  // shape; the value is written back into `path.join` by
  // workflow-drilldown.ts, so no unvetted value ever reaches the fs.
  return launchTask(state, state.workflows, {
    task_id: taskId,
    name: workflowName,
    summary,
    status: status === "async_launched" ? "running" : status,
    started_at: pending.timestamp,
    ...(RUN_ID_RE.test(runId) ? { run_id: runId } : {}),
  });
}

/** Fold the result of a pending call, read by the tool that was called. A
 * result that does not read as its tool's (the error text of a failed call,
 * or a shape the tool no longer writes) changes nothing. */
function applyToolResult(
  state: SessionStatusState,
  pending: PendingToolUse,
  result: JsonValue,
  timestamp: string,
  isError: boolean,
): boolean {
  if (isError) return false;
  const { call } = pending;
  if (!isKnownToolUse(call)) {
    return call.name === "Workflow" && foldWorkflow(state, pending, result);
  }
  switch (call.name) {
    case "Agent": {
      const read = parseWith(AgentToolResultSchema, result);
      if (!read.ok || typeof read.value === "string") return false;
      return isTeammateSpawnedResult(read.value)
        ? foldTeammateSpawn(state, read.value, timestamp)
        : foldSubagent(state, pending, call, read.value, timestamp);
    }
    case "SendMessage": {
      const read = parseWith(SendMessageToolResultSchema, result);
      if (!read.ok || typeof read.value === "string") return false;
      return foldSendMessage(state, call, read.value, timestamp);
    }
    case "TaskCreate": {
      const read = parseWith(TaskCreateToolResultSchema, result);
      if (!read.ok || typeof read.value === "string") return false;
      const { id, subject } = read.value.task;
      const next: SessionTodo = { id, subject, status: "pending" };
      const current = state.todos.get(id);
      if (
        current &&
        current.subject === next.subject &&
        current.status === next.status &&
        current.owner === undefined
      ) {
        return false;
      }
      state.todos.set(id, next);
      return true;
    }
    case "TaskUpdate": {
      const read = parseWith(TaskUpdateToolResultSchema, result);
      if (!read.ok || typeof read.value === "string") return false;
      return applyTodoUpdate(state, call, read.value);
    }
    case "TaskStop": {
      const read = parseWith(TaskStopToolResultSchema, result);
      if (!read.ok || typeof read.value === "string") return false;
      return applyTaskStop(state, call, read.value, timestamp);
    }
    case "Monitor": {
      const read = parseWith(MonitorToolResultSchema, result);
      if (!read.ok || typeof read.value === "string") return false;
      return launchTask(state, state.background, {
        task_id: read.value.taskId,
        kind: "monitor",
        description: call.input.description,
        status: "running",
        started_at: pending.timestamp,
      });
    }
    case "Bash": {
      const read = parseWith(BashToolResultSchema, result);
      if (!read.ok || typeof read.value === "string") return false;
      const taskId = read.value.backgroundTaskId;
      if (taskId === undefined) return false;
      return launchTask(state, state.background, {
        task_id: taskId,
        kind: "bash",
        description: call.input.description,
        status: "running",
        started_at: pending.timestamp,
      });
    }
    default:
      return false;
  }
}

/** A teammate's message that is its idle notice rather than words. */
const IdleNotificationLineSchema = jsonText(
  v.looseObject({ type: v.literal("idle_notification") }),
);

function relayState(body: string): "active" | "idle" {
  const trimmed = body.trim();
  if (!trimmed.startsWith('{"type":"idle_notification"')) return "active";
  return parseWith(IdleNotificationLineSchema, trimmed).ok ? "idle" : "active";
}

function foldTeammateRelay(state: SessionStatusState, row: UserRow): boolean {
  const timestamp = row.timestamp;
  const content = row.message.content;
  if (typeof content !== "string") return false;
  if (!content.startsWith("Another Claude session sent a message:")) return false;

  const pattern =
    /<teammate-message\s+teammate_id="([^"]+)"([^>]*)>([\s\S]*?)<\/teammate-message>/g;
  let changed = false;
  for (const match of content.matchAll(pattern)) {
    const name = match[1];
    if (!name) continue;
    // teammate_id="system" carries lifecycle notices (teammate_terminated),
    // not a teammate's own message — never list "system" as a teammate.
    if (name === "system") continue;
    const attributes = match[2] ?? "";
    const body = match[3] ?? "";
    const color = /\bcolor="([^"]+)"/.exec(attributes)?.[1];
    const stateValue = relayState(body);
    const current = state.teammates.get(name);
    if (
      current?.last_received_at === timestamp &&
      current.state === stateValue &&
      (color === undefined || current.color === color)
    ) {
      continue;
    }
    state.teammates.set(name, {
      ...(current ?? { name, spawned: false, state: stateValue }),
      state: stateValue,
      last_received_at: timestamp,
      ...(color ? { color } : {}),
    });
    changed = true;
  }
  return changed;
}

/** DR-0024 addendum: the sidecar an oversized `! <cmd>` result was spilled to.
 * Claude Code replaces such a result with a `<persisted-output>` stub naming
 * the file it wrote next to the transcript, so the path is transcript-named in
 * exactly the sense the DR's allowlist already relies on — the same grant as a
 * `Read` tool input, and equally an exact-path one.
 *
 * The two patterns mirror `parsePersistedOutput` in the webui's
 * transcript-model.ts, which decides whether the bash card offers its "open the
 * full text" link. They are duplicated rather than shared because the daemon
 * does not otherwise reach into the webui's client code; should the two drift,
 * a path this side misses simply leaves that link dark (the card's existence
 * probe gates it), never the reverse.
 *
 * Anchoring `<persisted-output>` to the whole `<bash-stdout>` body is what
 * keeps a command's own output from naming arbitrary paths: to be folded, the
 * output must be nothing but the stub. A user who deliberately echoes one is
 * granting a read of their own choosing, which `! <cmd>` already permits far
 * more directly. */
const PERSISTED_STDOUT_RE = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/;
const PERSISTED_OUTPUT_RE =
  /^\s*<persisted-output>\s*([\s\S]*?)\n\s*Preview \(first [^)]*\):\n[\s\S]*?<\/persisted-output>\s*$/;
const PERSISTED_PATH_RE = /saved to:\s*(\S+)/;

function foldPersistedOutput(state: SessionStatusState, content: string): boolean {
  const stdout = content.match(PERSISTED_STDOUT_RE)?.[1];
  if (stdout === undefined) return false;
  const note = stdout.match(PERSISTED_OUTPUT_RE)?.[1];
  if (note === undefined) return false;
  const sidecar = note.match(PERSISTED_PATH_RE)?.[1];
  if (sidecar === undefined) return false;
  return addTouchedFile(state, sidecar, "read");
}

function foldUser(state: SessionStatusState, row: UserRow): boolean {
  let changed = foldTeammateRelay(state, row);
  const content = row.message.content;
  if (typeof content === "string") {
    if (foldPersistedOutput(state, content)) changed = true;
    const notice = parseWith(TaskNotificationUserRowSchema, row);
    if (notice.ok && foldNotification(state, notice.value.message.content, row.timestamp)) {
      changed = true;
    }
    return changed;
  }
  const result = row.toolUseResult;

  for (const block of content) {
    if (!isKnownContentBlock(block) || block.type !== "tool_result") continue;
    const pending = state.pendingToolUse.get(block.tool_use_id);
    if (!pending) continue;
    state.pendingToolUse.delete(block.tool_use_id);
    if (result === undefined) continue;
    if (applyToolResult(state, pending, result, row.timestamp, block.is_error === true)) {
      changed = true;
    }
  }
  return changed;
}

// The harness writes fixed-order tags (<task-id>, <tool-use-id>, <output-file>,
// <status>) before any tag whose body embeds user/tool-controlled text
// (<summary> carries the Monitor/Agent description verbatim; <event>/<result>
// carry raw output). Trim at the earliest of those three so a literal
// "<status>failed</status>" inside a description or output can never be
// mistaken for the genuine status tag.
function notificationPrefix(content: string): string {
  let end = content.length;
  for (const tag of ["<summary>", "<event>", "<result>"]) {
    const index = content.indexOf(tag);
    if (index >= 0 && index < end) end = index;
  }
  return content.slice(0, end);
}

function tagValue(content: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(content);
  return match?.[1]?.trim();
}

/** A queue-operation row's notification: the text it enqueued. */
function foldQueueOperation(state: SessionStatusState, row: QueueOperationRow): boolean {
  if (row.operation !== "enqueue" || row.content === undefined) return false;
  return foldNotification(state, row.content, row.timestamp);
}

/** End the task a notification's text names with the status it names, at
 * `timestamp`, the time of the row carrying it.
 *
 * Claude Code writes one notification to one or more rows, each with the
 * same text: a queue-operation (enqueue), a user row it marks with
 * `origin.kind` `task-notification`, and a queued command it marks with
 * `commandMode` `task-notification` (TaskNotificationUserRowSchema,
 * TaskNotificationQueuedCommandSchema). Each launch of a task keeps the
 * notices (taskNotice) of the notifications read for it: the first row of a
 * notification read changes the task, and a row of one already read changes
 * nothing. A notification not read before for the launch is another end of
 * it (an agent resumed and ended again, a task stopped after it was killed),
 * and its status replaces the task's. The end time never moves earlier
 * (laterTime): a row can be written further down than another and still
 * carry an earlier timestamp.
 *
 * Design rationale: the notification carries no id of its own, and its text
 * is the only thing that tells a row repeating it from a later end with the
 * same status. A launch gets a few notifications, so the notices kept grow
 * with the launches. */
function foldNotification(state: SessionStatusState, text: string, timestamp: string): boolean {
  if (!text.includes("<task-notification>")) return false;
  const prefix = notificationPrefix(text);
  const taskId = tagValue(prefix, "task-id");
  const status = tagValue(prefix, "status");
  if (!taskId || !status || status === "running") return false;
  const notice = taskNotice(text);

  const workflow = state.workflows.get(taskId);
  if (workflow) return endTask(state, state.workflows, workflow, status, timestamp, notice);
  const background = state.background.get(taskId);
  if (background) return endTask(state, state.background, background, status, timestamp, notice);
  holdEarlyTaskEnd(state, taskId, status, timestamp, notice);
  return false;
}

/** What tells one notification from another: the SHA-256 of its text, kept
 * rather than the text, which can be an agent's whole result. */
function taskNotice(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex");
}

/** The later of an end time and the time of a row that ends the task again;
 * `before` when the row's time is earlier, or `next` when there is none. */
function laterTime(before: string | undefined, next: string): string {
  if (before === undefined) return next;
  return Date.parse(next) < Date.parse(before) ? before : next;
}

/** `task` of `tasks` ended with `status`, read from the notification
 * `notice` at `timestamp`, unless that notification was read for its launch
 * already. */
function endTask<T extends { task_id: string; status: string; ended_at?: string }>(
  state: SessionStatusState,
  tasks: Map<string, T>,
  task: T,
  status: string,
  timestamp: string,
  notice: string,
): boolean {
  const notices = state.taskEndNotices.get(task.task_id) ?? new Set<string>();
  if (notices.has(notice)) return false;
  notices.add(notice);
  state.taskEndNotices.set(task.task_id, notices);
  const endedAt = laterTime(task.ended_at, timestamp);
  if (task.status === status && task.ended_at === endedAt) return false;
  tasks.set(task.task_id, { ...task, status, ended_at: endedAt });
  return true;
}

/** Hold the end of a task not launched yet as the newest of earlyTaskEnds,
 * dropping the oldest beyond MAX_EARLY_TASK_ENDS. A notification held for
 * the task id already changes nothing; another replaces the held status as
 * endTask does. Held ends are not part of the snapshot, so holding one
 * changes nothing a client sees. */
function holdEarlyTaskEnd(
  state: SessionStatusState,
  taskId: string,
  status: string,
  timestamp: string,
  notice: string,
): void {
  const held = state.earlyTaskEnds.get(taskId);
  state.earlyTaskEnds.delete(taskId);
  if (held === undefined) {
    state.earlyTaskEnds.set(taskId, { status, ended_at: timestamp, notices: new Set([notice]) });
  } else if (held.notices.has(notice)) {
    state.earlyTaskEnds.set(taskId, held);
  } else {
    held.notices.add(notice);
    state.earlyTaskEnds.set(taskId, {
      status,
      ended_at: laterTime(held.ended_at, timestamp),
      notices: held.notices,
    });
  }
  while (state.earlyTaskEnds.size > MAX_EARLY_TASK_ENDS) {
    const oldest = state.earlyTaskEnds.keys().next().value;
    if (typeof oldest !== "string") break;
    state.earlyTaskEnds.delete(oldest);
  }
}

/** Fold one candidate jsonl line. A line that does not read as a row is
 * ignored. */
export function foldLine(state: SessionStatusState, line: string): boolean {
  const read = parseWith(TranscriptRowLineSchema, line);
  return read.ok && foldRow(state, read.value);
}

/** Fold one row. A row of a kind the status does not follow is ignored. */
export function foldRow(state: SessionStatusState, row: TranscriptRow): boolean {
  if (!isKnownTranscriptRow(row)) return false;
  switch (row.type) {
    case "assistant":
      return foldAssistant(state, row);
    case "user":
      return foldUser(state, row);
    case "queue-operation":
      return foldQueueOperation(state, row);
    case "attachment":
      return foldAttachment(state, row);
    default:
      return false;
  }
}

/**
 * `sidDir` is the transcript path minus `.jsonl` — the sibling directory
 * where per-agent transcripts and workflow run artifacts live. Passing it
 * enables DR-0025 workflow drilldown; omitting it (older callers, tests
 * without an on-disk root) keeps the fold behaviour unchanged. Per-workflow
 * FS reads happen at snapshot time (not per line) because a workflow's
 * agent list can change even without a new transcript line — the state
 * json is written by the workflow harness independently. The FS cost is
 * bounded (workflow count × O(small json + short journal)) and only pays
 * on push, which the DR calls out as "sufficient granularity".
 */
export async function snapshot(
  state: SessionStatusState,
  sidDir?: string,
  /** DR-0026: `cwd`, the absolute realpath of the session cwd used to detect
   * `*.code-workspace` files at snapshot time, and `home`, the daemon's HOME
   * (DaemonHost.home) no folder of them may be or contain
   * (discoverWorkspaceFolders). Omitted (test helpers, unresolvable cwd)
   * suppresses the workspace_folders field entirely rather than publishing a
   * spurious empty allowlist. */
  workspace?: { cwd: string; home: string },
  /** Each agent's state, as the session's hooks module said of its agents'
   * turns (agent-activity.ts). Omitted, every agent is inactive. */
  agentStateOf: AgentStateOf = NO_ACTIVE_AGENT,
): Promise<SessionStatusSnapshot> {
  // agent_tree lookup shares the same "read at snapshot time" fold
  // pattern as readTeammateModels — meta.json / subagent transcripts are
  // written by the harness outside the transcript stream we fold, so a
  // per-line fold would miss late-appearing files. Skip entirely when we
  // don't know sidDir (constructed snapshots in tests).
  const agentTree = sidDir
    ? await readAgentTree(sidDir, `${sidDir}.jsonl`, agentStateOf)
    : undefined;
  const workflows: SessionWorkflowStatus[] = [];
  for (const workflow of state.workflows.values()) {
    const drilldown =
      sidDir && workflow.run_id && RUN_ID_RE.test(workflow.run_id)
        ? await readWorkflowDrilldown(sidDir, workflow.run_id)
        : undefined;
    workflows.push({
      ...workflow,
      ...(drilldown?.phases
        ? { phases: drilldown.phases.map(({ title, done, total }) => ({ title, done, total })) }
        : {}),
      ...(drilldown?.agents ? { agents: drilldown.agents } : {}),
    });
  }
  // Teammate model comes from meta.json at snapshot time (see
  // readTeammateModels). The scan only runs when there is at least one
  // teammate to annotate — an fs readdir per push would otherwise be paid
  // by every teamless session.
  const models = sidDir && state.teammates.size > 0 ? await readTeammateModels(sidDir) : undefined;
  // DR-0026: discovered inline at snapshot time — the workspace file is
  // hand-edited out of band and there is no transcript event to fold on.
  // Read cost is bounded (cwd top level only). Omit the field entirely when
  // nothing is found so older clients (no workspace_folders field) render
  // exactly the same shape as before this DR.
  const workspaceFolders = workspace
    ? await discoverWorkspaceFolders(workspace.cwd, workspace.home)
    : [];
  return {
    todos: [...state.todos.values()].map((todo) => ({ ...todo })),
    workflows,
    background: [...state.background.values()].map((task) => ({ ...task })),
    ...(state.context ? { context: { ...state.context } } : {}),
    teammates: [...state.teammates.values()].map((teammate) => {
      const model = models?.get(teammate.name);
      return { ...teammate, ...(model ? { model } : {}) };
    }),
    touched_files: [...state.touchedFiles]
      .map(([canonical, origin]) => ({
        path: touchedFilePath(state.containmentRoot, canonical),
        origin,
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    ...(state.apiError ? { api_error: { ...state.apiError } } : {}),
    ...(agentTree && (agentTree.agents.length > 0 || agentTree.workflows.length > 0)
      ? { agent_tree: agentTree }
      : {}),
    ...(workspaceFolders.length > 0 ? { workspace_folders: workspaceFolders } : {}),
    ...(state.watchNotices.size > 0
      ? { watch_notices: [...state.watchNotices.values()].reverse().map((item) => ({ ...item })) }
      : {}),
  };
}

/** Directory listings behind `subagents/`, memoized on each directory's own
 * mtime — which moves whenever an agent's meta.json or transcript is created
 * or removed, the only changes that alter the listing. Entries come back
 * sorted by name: readdir's order is filesystem-dependent (ext4 hashes, APFS
 * looks insertion-ordered) and that order reaches the Status / dump display,
 * so it is pinned here rather than at each use. The returned array is shared
 * with the cache — callers must not mutate it. */
const dirEntriesByPath = createMtimeCache<fs.Dirent[] | undefined>(128);

async function readDirEntries(dir: string): Promise<fs.Dirent[] | undefined> {
  return dirEntriesByPath.get(dir, async () => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
  });
}

/** Read `agent-*.meta.json` bodies, memoized on the file's mtime. A meta is
 * written when its agent spawns and is not rewritten afterwards, so this is a
 * hit on essentially every push after the first. `mtimeMs` rides along because
 * two callers need it (teammate same-name tie-break, transcript-less agent
 * liveness) and it cannot have changed on a hit. `meta` is undefined for a file
 * that cannot be read or does not read as an agent's record. */
const metaJsonByPath = createMtimeCache<{ meta: AgentMeta | undefined; mtimeMs: number }>(1024);

async function readAgentMeta(file: string): Promise<AgentMeta | undefined> {
  let text: string;
  try {
    text = await fs.promises.readFile(file, "utf-8");
  } catch {
    return undefined;
  }
  const read = parseWith(AgentMetaTextSchema, text);
  return read.ok ? read.value : undefined;
}

/** DR-0020 addendum 2026-07-18: teammate model lookup. Scans
 * `<sidDir>/subagents/agent-*.meta.json` for `taskKind:"in_process_teammate"`
 * entries and returns name → model (raw spawn-time value, `[1m]` suffix kept).
 * Read at snapshot time (not folded) for the same reason as workflow
 * drilldown / workspace_folders: meta.json is written by the harness
 * independently of transcript lines, so a fold would miss late-appearing
 * files. Same-name duplicates resolve to the meta.json with the newest
 * mtime (matching agent-transcripts.ts resolveTeammate). All fs/JSON errors
 * degrade to an absent entry. */
export async function readTeammateModels(sidDir: string): Promise<Map<string, string>> {
  const models = new Map<string, string>();
  const mtimes = new Map<string, number>();
  const realSidDir = await realSessionDir(sidDir);
  if (realSidDir === undefined) return models;
  // DR-0025 §5: only a `subagents/` that really lies inside the session
  // directory is listed, and only its regular files are read.
  const subagentsDir = await sessionSubdirOrUndefined(realSidDir, "subagents");
  if (subagentsDir === undefined) return models;
  const entries = await readDirEntries(subagentsDir);
  if (!entries) return models;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith("agent-") || !entry.name.endsWith(".meta.json")) continue;
    const metaPath = path.join(subagentsDir, entry.name);
    const cached = await metaJsonByPath.get(metaPath, async (stat) => ({
      meta: await readAgentMeta(metaPath),
      mtimeMs: stat.mtimeMs,
    }));
    if (!cached?.meta) continue;
    const { meta, mtimeMs } = cached;
    if (meta.taskKind !== "in_process_teammate") continue;
    const { name, model } = meta;
    if (name === undefined || model === undefined) continue;
    const prev = mtimes.get(name);
    if (prev !== undefined && prev >= mtimeMs) continue;
    mtimes.set(name, mtimeMs);
    models.set(name, model);
  }
  return models;
}

/** Max depth (inclusive) surfaced by readAgentTree. The top level is
 * depth 0, so a value of 5 admits depth 0..5 — matching the `spawnDepth`
 * ceiling CC itself enforces (observed via test fixture `Recursive depth-5
 * agent spawn`). The depth is the node's nesting in the assembled tree
 * (capAndSort), not its meta.json `spawn_depth`: a node nested deeper than
 * MAX_AGENT_TREE_DEPTH is dropped along with its descendants, and an orphan
 * placed at the top level counts from 0. */
const MAX_AGENT_TREE_DEPTH = 5;

/** How much of an agent transcript's end is read for its model and effort.
 * An assistant row is usually a few KiB; one carrying a large tool input can
 * exceed this, and then the agent shows no model until a shorter row lands
 * (DR-0020 addendum 2026-11-06). */
const AGENT_ENGINE_TAIL_BYTES = 128 * 1024;

/** The two fields of an assistant row the agent tree reads. Narrower than
 * `AssistantRowSchema` on purpose: a row whose content holds a block shape
 * ccmsg does not know yet still says which model wrote it. */
const AgentEngineRowLineSchema = jsonText(
  v.looseObject({
    type: v.literal("assistant"),
    message: v.looseObject({ model: v.string() }),
    effort: v.optional(v.string()),
  }),
);

interface AgentEngine {
  model: string;
  effort?: string;
}

/** Memoized on the transcript's mtime/size, so an idle agent's tail is read
 * once; a working agent's is read again on each snapshot after it wrote. */
const agentEngineByPath = createMtimeCache<AgentEngine | undefined>(1024);

/** The model and effort of the latest non-synthetic assistant row in the last
 * `AGENT_ENGINE_TAIL_BYTES` of an agent transcript. Never reads the whole
 * file. */
async function readAgentEngine(transcriptPath: string): Promise<AgentEngine | undefined> {
  return agentEngineByPath.get(transcriptPath, async (stat) => {
    const start = Math.max(0, stat.size - AGENT_ENGINE_TAIL_BYTES);
    const length = stat.size - start;
    if (length === 0) return undefined;
    let text: string;
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(transcriptPath, "r");
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      text = buf.subarray(0, bytesRead).toString("utf-8");
    } catch {
      return undefined;
    } finally {
      await handle?.close();
    }
    const lines = text.split("\n");
    // The first line of a window that starts mid-file is a cut row.
    const from = start > 0 ? 1 : 0;
    for (let i = lines.length - 1; i >= from; i--) {
      const line = lines[i];
      if (line === undefined || !line.includes('"assistant"')) continue;
      const read = parseWith(AgentEngineRowLineSchema, line);
      if (!read.ok || read.value.message.model === "<synthetic>") continue;
      const { effort } = read.value;
      return { model: read.value.message.model, ...(effort !== undefined ? { effort } : {}) };
    }
    return undefined;
  });
}

interface AgentMetaFile {
  /** agentId derived from filename: `agent-<agentId>.meta.json`. */
  agentId: string;
  /** absolute path to the .meta.json file. */
  metaPath: string;
  /** absolute path to the paired .jsonl transcript, when it is a regular
   * file in the same directory listing (a symlink in its place is not read,
   * DR-0025 §5). */
  transcriptPath: string | undefined;
  /** transcript file mtime (ms) when known, else meta.json mtime. */
  mtimeMs: number;
  /** the meta.json record. */
  meta: AgentMeta;
  /** model / effort the agent's transcript tail shows (readAgentEngine). */
  engine: AgentEngine | undefined;
}

/** Filename → agentId. The convention is `agent-<agentId>.meta.json`; the
 * agentId is whatever follows the `agent-` prefix and is used verbatim in
 * `agentTimelineHref` and as the parent lookup key. Returns `undefined` for
 * a filename that doesn't fit the shape (defensive against hand-edited /
 * unrelated files inside `subagents/`). */
function parseAgentIdFromFilename(filename: string): string | undefined {
  if (!filename.startsWith("agent-") || !filename.endsWith(".meta.json")) return undefined;
  const agentId = filename.slice("agent-".length, -".meta.json".length);
  return agentId.length > 0 ? agentId : undefined;
}

/** An assistant row, read for the content of its message alone: the tool
 * calls it made. */
const AssistantContentLineSchema = jsonText(
  v.looseObject({
    type: v.literal("assistant"),
    message: v.looseObject({ content: AssistantMessageSchema.entries.content }),
  }),
);

/** A `Workflow` call's result row, read for the run it started: the row's
 * `toolUseResult` names the workflow and its run id (DR-0025 §1). */
const WorkflowResultLineSchema = jsonText(
  v.looseObject({
    type: v.literal("user"),
    toolUseResult: v.looseObject({ workflowName: v.string(), runId: v.string() }),
  }),
);

/** What one transcript says of the agents and runs it started: the `id` of
 * each `Agent` tool_use block, and the run id of each `Workflow` result. */
interface StartedIds {
  ids: Set<string>;
  runIds: Set<string>;
}

/** Collect into `out` what one transcript line says of the agents and runs
 * it started (StartedIds). */
function collectAgentToolUseIds(line: string, out: StartedIds): void {
  // Cheap prefilter: only lines that name a workflow's run, or mention both
  // a tool_use id and the literal `"name":"Agent"`, need JSON parsing.
  if (line.includes('"runId":"wf_')) {
    const read = parseWith(WorkflowResultLineSchema, line);
    if (read.ok && RUN_ID_RE.test(read.value.toolUseResult.runId)) {
      out.runIds.add(read.value.toolUseResult.runId);
    }
  }
  if (!line.includes('"name":"Agent"')) return;
  if (!line.includes('"type":"tool_use"')) return;
  const read = parseWith(AssistantContentLineSchema, line);
  if (!read.ok) return;
  for (const block of read.value.message.content) {
    if (isKnownContentBlock(block) && block.type === "tool_use" && block.name === "Agent") {
      out.ids.add(block.id);
    }
  }
}

/** Per-file incremental scan state for {@link readAgentToolUseIds}. Retains
 * only the extracted Agent tool_use ids and Workflow run ids and the offset up
 * to the last COMPLETE line consumed, so memory is proportional to the number
 * of agents and runs a session started, not to transcript size. File identity is tracked the
 * same way transcript.ts's Watch does (ino + birthtime), because an
 * unlink+recreate can reuse the inode. */
interface AgentToolUseIdScan {
  ino: number;
  birthtimeMs: number;
  /** Bytes consumed; always sits on a newline boundary. */
  offset: number;
  ids: Set<string>;
  runIds: Set<string>;
}

/** Cap on cached transcripts. Entries are refreshed on access, so eviction
 * drops the least recently scanned file — a re-scan from offset 0 is correct,
 * just slower. */
const AGENT_TOOL_USE_ID_CACHE_MAX_FILES = 512;
const agentToolUseIdScans = new Map<string, AgentToolUseIdScan>();

/** Read the new tail of `file` into `scan`, advancing `scan.offset` only past
 * complete lines. A trailing partial line is parsed but not consumed, so a
 * transcript whose last line lacks a newline still contributes its ids (and
 * re-contributes them harmlessly on the next call — `ids` is a Set). */
async function scanAgentToolUseIdsFrom(
  file: string,
  scan: AgentToolUseIdScan,
  limit: number,
): Promise<void> {
  let fd: fs.promises.FileHandle;
  try {
    fd = await fs.promises.open(file, "r");
  } catch {
    return;
  }
  let offset = scan.offset;
  let carry = Buffer.alloc(0);
  try {
    while (offset < limit) {
      const toRead = Math.min(SCAN_CHUNK_BYTES, limit - offset);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead: n } = await fd.read(chunk, 0, toRead, offset);
      if (n === 0) break;
      offset += n;
      const data =
        carry.length === 0 ? chunk.subarray(0, n) : Buffer.concat([carry, chunk.subarray(0, n)]);
      let start = 0;
      for (;;) {
        const newline = data.indexOf(0x0a, start);
        if (newline < 0) break;
        collectAgentToolUseIds(data.toString("utf-8", start, newline), scan);
        start = newline + 1;
      }
      scan.offset = offset - (data.length - start);
      carry = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0);
    }
  } finally {
    await fd.close();
  }
  if (carry.length > 0) collectAgentToolUseIds(carry.toString("utf-8"), scan);
}

/** Union into `out` every `id` of an `Agent` tool_use block and every run id
 * of a `Workflow` result recorded in a .jsonl transcript. Used to reverse-map
 * a child meta's `toolUseId`, and a workflow run, back to its parent
 * transcript (= the file where the Agent tool_use was emitted, or the
 * Workflow call returned).
 *
 * Called once per transcript per status push, so it reads incrementally: the
 * ids found so far are cached per path and only bytes appended since the last
 * call are parsed. Truncation and file replacement reset the cache (ino /
 * birthtime / size-shrink checks, mirroring transcript.ts's Watch). */
async function readAgentToolUseIds(file: string, out: StartedIds): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    agentToolUseIdScans.delete(file);
    return;
  }
  let scan = agentToolUseIdScans.get(file);
  if (scan) {
    const replaced =
      scan.ino !== stat.ino ||
      (scan.birthtimeMs > 0 && stat.birthtimeMs > 0 && scan.birthtimeMs !== stat.birthtimeMs);
    if (replaced || stat.size < scan.offset) scan = undefined;
    else agentToolUseIdScans.delete(file); // re-inserted below to refresh recency
  }
  if (!scan) {
    scan = {
      ino: stat.ino,
      birthtimeMs: stat.birthtimeMs,
      offset: 0,
      ids: new Set(),
      runIds: new Set(),
    };
    if (agentToolUseIdScans.size >= AGENT_TOOL_USE_ID_CACHE_MAX_FILES) {
      const oldest = agentToolUseIdScans.keys().next();
      if (!oldest.done) agentToolUseIdScans.delete(oldest.value);
    }
  }
  agentToolUseIdScans.set(file, scan);
  if (stat.size > scan.offset) await scanAgentToolUseIdsFrom(file, scan, stat.size);
  for (const id of scan.ids) out.ids.add(id);
  for (const runId of scan.runIds) out.runIds.add(runId);
}

/** Build a `SessionStatusSnapshot.agent_tree` from `<sidDir>/subagents/`.
 *
 * Approach:
 *
 * 1. Enumerate `agent-*.meta.json` under `subagents/`.
 * 2. For each subagent meta, take its `parentAgentId`, or else locate its
 *    parent transcript by scanning the root `<rootSid>.jsonl` and each
 *    subagent `.jsonl` for the `Agent` tool_use id of its `toolUseId`
 *    (findParent). Agent-teams teammates, and subagents with neither field,
 *    attach directly under the root session.
 * 3. Assemble the tree, drop nodes exceeding `MAX_AGENT_TREE_DEPTH`, and
 *    orphan-fallback (attach to root) for nodes whose parent transcript
 *    couldn't be located — parent likely rotated or was never captured —
 *    and for nodes whose chain of parents loops back.
 *
 * State (`state` field, DR-0025 §2): `stateOf`, what the session's hooks
 * module said of its agents' turns (agent-activity.ts), for every node alike.
 * Nothing on disk (the transcripts' mtimes, the fold of the session's
 * transcript, a workflow's records) decides it.
 */
export async function readAgentTree(
  sidDir: string,
  rootTranscriptPath: string,
  stateOf: AgentStateOf = NO_ACTIVE_AGENT,
): Promise<AgentTreeGroups | undefined> {
  // DR-0025 §5: the directories read are the ones that really lie inside the
  // session directory (a symlinked `subagents/` or `subagents/workflows/`
  // pointing elsewhere counts as absent), and only regular files in their
  // listings are read — a symlinked meta.json, transcript or run directory is
  // passed over.
  const realSidDir = await realSessionDir(sidDir);
  if (realSidDir === undefined) return undefined;
  const subagentsDir = await sessionSubdirOrUndefined(realSidDir, "subagents");
  if (subagentsDir === undefined) return undefined;
  const entries = await readDirEntries(subagentsDir);
  if (!entries) return undefined;

  // (a) subagents/ 直下: teammate / 単発 subagent / それらの子孫。
  // agent id の順に読む (親の候補が複数の fork にある場合の選択を、readdir の順に依存させない)
  const metas: AgentMetaFile[] = [];
  const subagentFiles = regularFileNames(entries);
  for (const entry of entries.toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    if (!entry.isFile()) continue;
    const meta = await loadAgentMeta(subagentsDir, entry.name, subagentFiles);
    if (meta && !isBtwFork(meta.meta)) metas.push(meta);
  }
  // (b) subagents/workflows/<runId>/: workflow メンバー。run 単位でまとめる。
  // workflows/ 不在は空扱い (通常セッション)
  const workflowMembersByRun = new Map<string, AgentMetaFile[]>();
  const workflowsDir = await sessionSubdirOrUndefined(realSidDir, "subagents", "workflows");
  if (workflowsDir !== undefined) {
    for (const runEntry of (await readDirEntries(workflowsDir)) ?? []) {
      if (!runEntry.isDirectory()) continue;
      // RUN_ID_RE と同型の緩い基本判定 (path.join 前に traversal 文字を弾く)。
      if (!/^wf_[0-9a-f]{8}-[0-9a-f]{3}$/.test(runEntry.name)) continue;
      const runDir = path.join(workflowsDir, runEntry.name);
      const members = await readDirEntries(runDir);
      if (!members) continue;
      const runFiles = regularFileNames(members);
      const runMetas: AgentMetaFile[] = [];
      for (const m of members) {
        if (!m.isFile()) continue;
        const meta = await loadAgentMeta(runDir, m.name, runFiles);
        if (meta) runMetas.push(meta);
      }
      if (runMetas.length > 0) workflowMembersByRun.set(runEntry.name, runMetas);
    }
  }
  if (metas.length === 0 && workflowMembersByRun.size === 0) {
    return { agents: [], workflows: [] };
  }

  // What each transcript started (the `Agent` tool_use ids and Workflow run
  // ids), to map a meta's `toolUseId`, and a run, back to its parent.
  const rootAgentIds: StartedIds = { ids: new Set(), runIds: new Set() };
  await readAgentToolUseIds(rootTranscriptPath, rootAgentIds);
  const subagentIdMaps = new Map<string, StartedIds>();
  for (const m of metas) {
    const ids: StartedIds = { ids: new Set(), runIds: new Set() };
    if (m.transcriptPath !== undefined) await readAgentToolUseIds(m.transcriptPath, ids);
    subagentIdMaps.set(m.agentId, ids);
  }

  const forkIds = new Set(metas.filter((m) => isFork(m.meta)).map((m) => m.agentId));

  /** The first agent other than `self` whose transcript `has` the record,
   * preferring a non-fork agent to a fork — a fork's transcript copies its
   * parent's conversation (the records of the agents and runs the parent
   * started, its own spawning tool_use included), so only a fork's
   * transcript holds a copy. Among forks, the first in agent id order. */
  function startedBy(has: (started: StartedIds) => boolean, self?: string): string | undefined {
    let forkParent: string | undefined;
    for (const [agentId, started] of subagentIdMaps) {
      if (agentId === self || !has(started)) continue;
      if (!forkIds.has(agentId)) return agentId;
      forkParent ??= agentId;
    }
    return forkParent;
  }

  /** The parent of subagent `m` (not a teammate): null for the session
   * itself and for an agent whose parent is not found (orphan). DR-0025 §2:
   * a meta.json with a `parentAgentId` has that agent as its parent when it
   * is another agent read here (a teammate included), and is an orphan
   * otherwise (the real parent is not in the tree — a workflow member, say —
   * so the transcripts left to match are a fork's copies). This holds for an
   * agent without a `toolUseId` too: one that a Skill's forked execution
   * started from an agent. Without a `parentAgentId`, it is the session when
   * its transcript has the `Agent` tool_use of the meta.json's `toolUseId`,
   * or else the agent whose transcript has it (startedBy, leaving out the
   * agent's own); an agent with neither is an orphan. */
  function findParent(m: AgentMetaFile): string | null {
    const { parentAgentId, toolUseId } = m.meta;
    if (parentAgentId !== undefined) {
      return parentAgentId !== m.agentId && subagentIdMaps.has(parentAgentId)
        ? parentAgentId
        : null;
    }
    if (toolUseId === undefined || rootAgentIds.ids.has(toolUseId)) return null;
    return startedBy((started) => started.ids.has(toolUseId), m.agentId) ?? null;
  }

  /** The agent whose transcript has the Workflow result of run `runId`
   * (startedBy), or undefined for the session itself (and a run no transcript
   * names). */
  function runParent(runId: string): string | undefined {
    if (rootAgentIds.runIds.has(runId)) return undefined;
    return startedBy((started) => started.runIds.has(runId));
  }

  // The parent of each agent (null = root). Teammates sit at the top level
  // (DR-0025 §2).
  const parentOf = new Map<string, string | null>();
  for (const m of metas) {
    const isTeammate = m.meta.taskKind === "in_process_teammate";
    parentOf.set(m.agentId, isTeammate ? null : findParent(m));
  }
  // An agent whose chain of parents loops back (agents naming each other as
  // parent) is not reachable from the top level: the agents on the loop are
  // placed at the top level, so no agent drops out of the tree (DR-0025 §2).
  const settled = new Set<string>();
  for (const start of parentOf.keys()) {
    const chain: string[] = [];
    let cur: string | null = start;
    while (cur !== null && !settled.has(cur) && !chain.includes(cur)) {
      chain.push(cur);
      cur = parentOf.get(cur) ?? null;
    }
    if (cur !== null && !settled.has(cur)) {
      for (const onLoop of chain.slice(chain.indexOf(cur))) parentOf.set(onLoop, null);
    }
    for (const id of chain) settled.add(id);
  }

  interface WorkingNode {
    node: AgentTreeNode;
    parent: string | null; // null = root; string = parent agentId
  }
  const working = new Map<string, WorkingNode>();
  for (const m of metas) {
    const isTeammate = m.meta.taskKind === "in_process_teammate";
    const parentAgentId = parentOf.get(m.agentId) ?? null;
    const node = buildAgentTreeNode(m, isTeammate ? "teammate" : "subagent", stateOf(m.agentId));
    working.set(m.agentId, { node, parent: parentAgentId });
  }

  // Group nodes under their parents (by the parent's agentId); the children
  // are given to each node when the tree is assembled below (capAndSort).
  // Unknown-parent nodes stay at root as orphan fallback (already resolved to
  // `null` above).
  const agentRoots: AgentTreeNode[] = [];
  const childrenOf = new Map<string, AgentTreeNode[]>();
  for (const w of working.values()) {
    if (w.parent === null || !working.has(w.parent)) {
      // A parent that is not in `working`: its meta.json disappeared while we
      // were reading — treat as root.
      agentRoots.push(w.node);
    } else {
      const siblings = childrenOf.get(w.parent);
      if (siblings) siblings.push(w.node);
      else childrenOf.set(w.parent, [w.node]);
    }
  }

  // workflow run 単位で subgroup を組む。フェーズ情報の一次ソースは
  // readWorkflowDrilldown (SessionStatusView / TUI と同経路)。member の agentId
  // をキーに drilldown.agents の phase_index と進捗 (done の数) を突き合わせ、
  // node は meta.json から生成 (last_activity_ms は agent-<id>.jsonl mtime)。
  // node の state は他の agent と同じく stateOf。
  const workflowGroups: AgentTreeWorkflowGroup[] = [];
  for (const [runId, runMetas] of workflowMembersByRun) {
    const drilldown = await readWorkflowDrilldown(realSidDir, runId);
    const drillByAgent = new Map<
      string,
      { state: string; phase_index?: number; phase_title?: string }
    >();
    for (const a of drilldown?.agents ?? []) {
      drillByAgent.set(a.agent_id, {
        state: a.state,
        ...(a.phase_index !== undefined ? { phase_index: a.phase_index } : {}),
        ...(a.phase_title ? { phase_title: a.phase_title } : {}),
      });
    }

    // phase skeleton: drilldown.phases (state.json がある run) を正とし、
    // 無ければ空 (全 member を unassigned へ)。index は宣言元の index
    // (DrilldownPhase) を維持する — 並び順で振り直すと title 空の phase や
    // progress 補完分の後ろで番号がずれ、member が別 phase に入ってしまう。
    interface WorkingPhase {
      index: number;
      title: string;
      done: number;
      total: number;
      members: AgentTreeNode[];
    }
    const phaseByIndex = new Map<number, WorkingPhase>();
    for (const p of drilldown?.phases ?? []) {
      phaseByIndex.set(p.index, {
        index: p.index,
        title: p.title,
        done: p.done,
        total: p.total,
        members: [],
      });
    }

    const unassigned: AgentTreeNode[] = [];
    let latest = 0;
    let doneTotal = 0;
    let totalTotal = 0;
    for (const m of runMetas) {
      const drill = drillByAgent.get(m.agentId);
      const node = buildAgentTreeNode(m, "workflow_member", stateOf(m.agentId), {
        workflow_id: runId,
      });
      const idx = drill?.phase_index;
      const phase = idx !== undefined ? phaseByIndex.get(idx) : undefined;
      if (phase) {
        phase.members.push(node);
      } else {
        unassigned.push(node);
      }
      if (m.mtimeMs > latest) latest = m.mtimeMs;
    }

    // phase 統計は drilldown 値を優先する。
    const phases: AgentTreeWorkflowPhase[] = [];
    for (const wp of phaseByIndex.values()) {
      phases.push({
        index: wp.index,
        title: wp.title,
        done: wp.done,
        total: wp.total,
        members: wp.members,
      });
      doneTotal += wp.done;
      totalTotal += wp.total;
    }
    if (phases.length === 0) {
      // run 中 (state.json 未生成): 全 member が unassigned に入るため、
      // done/total は unassigned から集計する (done は掘り下げの state)。
      totalTotal = unassigned.length;
      doneTotal = 0;
      for (const n of unassigned) {
        if (drillByAgent.get(n.agent_id)?.state === "done") doneTotal += 1;
      }
    }

    const parentAgentId = runParent(runId);
    workflowGroups.push({
      workflow_id: runId,
      done: doneTotal,
      total: totalTotal,
      phases,
      unassigned,
      ...(latest > 0 ? { last_activity_ms: latest } : {}),
      ...(parentAgentId !== undefined ? { parent_agent_id: parentAgentId } : {}),
    });
  }
  workflowGroups.sort((a, b) => (b.last_activity_ms ?? 0) - (a.last_activity_ms ?? 0));

  // 深さ上限を適用する (agents 側のみ; workflow member はフェーズ内で常に
  // フラット列挙なので対象外)。root 直下 = depth 0、上限 MAX_AGENT_TREE_DEPTH。
  function capAndSort(nodes: readonly AgentTreeNode[], depth: number): AgentTreeNode[] {
    if (depth > MAX_AGENT_TREE_DEPTH) return [];
    const capped = nodes.map((n) => ({
      ...n,
      children: capAndSort(childrenOf.get(n.agent_id) ?? [], depth + 1),
    }));
    capped.sort((a, b) => (b.last_activity_ms ?? 0) - (a.last_activity_ms ?? 0));
    return capped;
  }
  return {
    agents: capAndSort(agentRoots, 0),
    workflows: workflowGroups,
  };
}

/** The names of the regular files in a directory listing (not symlinks). */
function regularFileNames(entries: readonly fs.Dirent[]): ReadonlySet<string> {
  return new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
}

/** Whether an agent was started as a fork of its parent's conversation
 * (DR-0072, "確かめたこと"). */
function isFork(meta: AgentMeta): boolean {
  return meta.agentType === "fork";
}

/** Whether an agent is a btw's fork, which the web UI shows as its btw
 * (DR-0060 §2): a fork a plugin started under the module's FORK_DESCRIPTION. */
function isBtwFork(meta: AgentMeta): boolean {
  return isFork(meta) && meta.description === FORK_DESCRIPTION && meta.pluginSteered === true;
}

/** `subagents/` や `subagents/workflows/<runId>/` から `agent-<agentId>.meta.json` を
 * 1 件読んで `AgentMetaFile` に整形する。JSON 破損・型不一致は undefined を返す。
 * transcript (`agent-<agentId>.jsonl`) は `regularFiles` にある通常ファイルのみ読み、
 * mtime は transcript を優先し、無ければ meta.json の値を使う。 */
async function loadAgentMeta(
  dir: string,
  fileName: string,
  regularFiles: ReadonlySet<string>,
): Promise<AgentMetaFile | undefined> {
  const agentId = parseAgentIdFromFilename(fileName);
  if (!agentId) return undefined;
  const metaPath = path.join(dir, fileName);
  const transcriptName = `agent-${agentId}.jsonl`;
  const transcriptPath = regularFiles.has(transcriptName)
    ? path.join(dir, transcriptName)
    : undefined;
  const cached = await metaJsonByPath.get(metaPath, async (stat) => ({
    meta: await readAgentMeta(metaPath),
    mtimeMs: stat.mtimeMs,
  }));
  if (!cached?.meta) return undefined;
  // The transcript's mtime is the agent's last activity, so it is statted
  // every time — it moves on every line the agent writes, which is exactly
  // what a cache would have to invalidate on anyway.
  let mtimeMs = cached.mtimeMs;
  let engine: AgentEngine | undefined;
  if (transcriptPath !== undefined) {
    try {
      mtimeMs = (await fs.promises.stat(transcriptPath)).mtimeMs;
    } catch {
      // Gone since the listing: the meta.json's mtime stands in.
    }
    engine = await readAgentEngine(transcriptPath);
  }
  return { agentId, metaPath, transcriptPath, mtimeMs, meta: cached.meta, engine };
}

/** meta.json + kind + state から `AgentTreeNode` を組み立てる。 */
function buildAgentTreeNode(
  m: AgentMetaFile,
  kind: AgentTreeNode["kind"],
  state: AgentTreeNodeState,
  extra?: { workflow_id?: string },
): AgentTreeNode {
  const { name, agentType, description, color, model, teamName } = m.meta;
  return {
    agent_id: m.agentId,
    spawn_depth: m.meta.spawnDepth,
    kind,
    state,
    children: [],
    ...(kind === "teammate" && name !== undefined ? { teammate_name: name } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(agentType !== undefined ? { agent_type: agentType } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(m.engine !== undefined ? { running_model: m.engine.model } : {}),
    ...(m.engine?.effort !== undefined ? { effort: m.engine.effort } : {}),
    ...(teamName !== undefined ? { team_name: teamName } : {}),
    ...(m.mtimeMs > 0 ? { last_activity_ms: m.mtimeMs } : {}),
    ...(extra?.workflow_id ? { workflow_id: extra.workflow_id } : {}),
  };
}

function deriveSidDir(file: string): string | undefined {
  return file.endsWith(".jsonl") ? file.slice(0, -".jsonl".length) : undefined;
}

export async function scanTranscript(
  file: string,
  state: SessionStatusState,
  endOffset?: number,
  also?: OneShotLineReader,
): Promise<void> {
  await scanTranscriptLines(file, endOffset, (line) => {
    if (isSessionStatusCandidate(line)) foldLine(state, line);
    also?.take(line);
  });
  also?.done();
}

/** What else is drawn from a transcript when its status is answered by a
 * one-shot read: each line, then word that the read reached the end (never
 * given when the read fails). The say of a session that is not live is
 * counted this way (say-unread.ts, DR-0045 §7), on the same read. */
export interface OneShotLineReader {
  take(line: string): void;
  done(): void;
}

/** A live session's settled Status fold (DR-0045 §5). */
interface LiveSessionStatus {
  /** Transcript path and containment root this fold was built from. A
   * session that names another of either is answered by a one-shot read
   * until its refold lands: the same transcript classified against a
   * different root would otherwise retain a stale DR-0024 allowlist. */
  file: string;
  root?: string;
  /** DR-0025 §1 / §2: sibling directory (`file` minus `.jsonl`) used to load
   * per-workflow phase / agent drilldown at snapshot time. */
  sidDir?: string;
  /** DR-0026 workspace anchor: session cwd realpath used to discover
   * `*.code-workspace` folders at snapshot time. Unlike `file`/`root` it is
   * NOT part of the fold's identity — the fold has no cwd-derived state
   * (workspace discovery re-reads disk each snapshot) — so a cwd-only
   * re-hello just refreshes this field in place (getSessionStatus). */
  cwd?: string;
  state: SessionStatusState;
}

/** The tabs following one session's Status. */
interface StatusSubscription {
  conns: Set<TranscriptConn>;
  /** The input readiness the last snapshot to them carried, so
   * refreshInputReadiness pushes only when it changed. */
  inputReadiness?: SessionInputReadiness["kind"];
  /** The tool watch's registrations the last snapshot to them carried, as
   * JSON, so refreshWatches pushes only when they changed. */
  watches?: string;
  /** The session's transcript as the last snapshot resolved it: whose config
   * dir refreshProcessEnded reads anew (transcriptConfigDir) at each round, a
   * symlink on its path being free to move meanwhile. */
  file?: string;
  /** The config dir the session's transcript is in, as last read
   * (transcriptConfigDir): where processEndedMoved asks whether the session's
   * processes have ended. Absent while no read found one. */
  configDir?: string;
  /** Whether the last snapshot to them carried `process_ended`, so
   * refreshProcessEnded pushes only when it changed. */
  processEnded?: boolean;
  /** Tail of the serialized push queue for this session (see pushSnapshot). */
  pushChain: Promise<void>;
}

export interface SessionStatusSnapshotSources {
  /** Whether a person's input can reach a session now, carried on every
   * snapshot as `input_readiness`. Not read off the transcript: it depends on
   * the runs the session's module named (user-prompt.ts inputReadiness). */
  inputReadiness?: (sid: string) => SessionInputReadiness;
  /** What the session's hooks module last said of it (session-facts.ts),
   * laid over the transcript's fold (withFacts). */
  facts?: (sid: string) => SessionFacts | undefined;
  /** Each agent's state in the session's agent tree now (agent-activity.ts,
   * DR-0025 §2). */
  agentStateOf?: (sid: string) => AgentStateOf;
  /** The agy conversations `sid` started (DR-0066), with their descendants
   * as the daemon keeps them (DR-0072 §8): the daemon writes their records
   * outside the transcript, read anew for each snapshot. */
  agyConversations?: (sid: string) => Promise<AgyConversationSummary[]>;
  /** What also reads `sid`'s transcript when its status is a one-shot read
   * (a session that is not live, or whose fold has not landed). */
  oneShotReader?: (sid: string) => OneShotLineReader;
  /** The registrations of the tool watch `sid`'s Status lists (DR-0077 §21):
   * the daemon keeps them outside the transcript, read anew for each
   * snapshot. */
  watches?: (sid: string) => WatchStatus[];
  /** The last restart the daemon did of `sid` on its own (DR-0079 §11),
   * kept in its memory. */
  autoRestart?: (sid: string) => SessionAutoRestart | undefined;
  /** Whether every process of `sid` has ended, judged in `configDir`, the
   * config dir its transcript is in (DR-0080 §1), carried as
   * `process_ended`. */
  processEnded?: (sid: string, configDir: string) => boolean;
}

/** Each source is absent where nothing can tell (tests of the fold alone). */
export interface SessionStatusStore extends SessionStatusSnapshotSources {
  /** The settled fold of each live session. */
  folds: Map<string, LiveSessionStatus>;
  /** By sid, independent of the folds: a session that is not live is
   * followed too, and is pushed when it becomes live. */
  subscriptions: Map<string, StatusSubscription>;
  /** The daemon's HOME (DaemonHost.home): the transcript of a sid no session
   * is connected as is looked up in its `.claude*` dirs, read anew on each
   * read (TranscriptResolveOptions.virtualConfigDirs), and no workspace
   * folder may be it or contain it (discoverWorkspaceFolders). */
  home: string;
  /** By sid, each transcript-named path (normalized) and the canonical
   * spelling it got the first time this daemon resolved it
   * (pinnedCanonicalizer). Least recently used first, at most
   * MAX_PINNED_SESSIONS sids. */
  canonicalPins: Map<string, Map<string, string>>;
  /** By sid, the canonical paths of the files the daemon wrote for that
   * session (grantWrittenFile, DR-0024 §4.3), for the daemon's lifetime. They
   * join the sid's external read allowlist (externalReadAllowlist). */
  writtenFiles: Map<string, Set<string>>;
}

/** How many sessions' canonical pins the daemon keeps. Each holds one entry
 * per distinct absolute path its transcript names (a few hundred, some tens
 * of KB); the bound keeps a daemon that has shown many past sessions from
 * growing without end. A session dropped from it is pinned afresh at its next
 * read, as after a daemon restart. */
export const MAX_PINNED_SESSIONS = 512;

export function createSessionStatusStore(
  home: string,
  sources: SessionStatusSnapshotSources = {},
): SessionStatusStore {
  return {
    folds: new Map(),
    subscriptions: new Map(),
    home,
    canonicalPins: new Map(),
    writtenFiles: new Map(),
    ...sources,
  };
}

/** `sid`'s DR-0024 canonicalization: a transcript-named path resolves to what
 * it resolved to the first time this daemon resolved it for `sid`, and only a
 * path not seen before is resolved now (canonicalizeExternalPath). Both of the
 * sid's folds use it — the live fold and the one-shot read of a session that
 * is not live — so a grant made from a path stays where the path led when the
 * session touched it: an ancestor or the file itself replaced by a symlink
 * afterwards leads a request elsewhere, and that elsewhere never joins the
 * allowlist, whichever of the two answers the request and however often the
 * session changes between them. The pins live in memory for the daemon's
 * lifetime (bounded by MAX_PINNED_SESSIONS); a restart resolves each path
 * anew at its first read, as the live fold's catch-up after a restart always
 * has. */
export function pinnedCanonicalizer(
  store: SessionStatusStore,
  sid: string,
): (absPath: string) => string {
  return (absPath) => {
    const key = path.normalize(absPath);
    const pins = sessionPins(store, sid);
    const pinned = pins.get(key);
    if (pinned !== undefined) return pinned;
    const canonical = canonicalizeExternalPath(key);
    pins.set(key, canonical);
    return canonical;
  };
}

/** `sid`'s pins, made the most recently used (made empty if it has none),
 * the least recently used session's dropped past MAX_PINNED_SESSIONS. */
function sessionPins(store: SessionStatusStore, sid: string): Map<string, string> {
  const pins = store.canonicalPins.get(sid) ?? new Map<string, string>();
  store.canonicalPins.delete(sid);
  store.canonicalPins.set(sid, pins);
  while (store.canonicalPins.size > MAX_PINNED_SESSIONS) {
    const oldest = store.canonicalPins.keys().next();
    if (oldest.done === true) break;
    store.canonicalPins.delete(oldest.value);
  }
  return pins;
}

function realpathOrUndefined(base: string | undefined): string | undefined {
  if (!base || !path.isAbsolute(base)) return undefined;
  try {
    return fs.realpathSync(base);
  } catch {
    return undefined;
  }
}

/** `sid`'s Status fold, for the transcript relay. A catch-up folds into a
 * detached state that replaces the settled one only when it lands, so a
 * snapshot never describes a prefix of the transcript; meanwhile the
 * previous fold stays served, or, for the first catch-up, a one-shot read.
 * Each settle that moved the fold pushes it to the session's subscribers.
 *
 * The root and anchor are resolved synchronously here: a restart runs inside
 * the relay's read, and the catch-up that follows is what costs. */
export function sessionStatusFold(
  store: SessionStatusStore,
  sessions: SessionStatusLookup,
  sid: string,
  log: TranscriptLog,
): LineFold {
  let settled: LiveSessionStatus | undefined;
  let next: LiveSessionStatus | undefined;
  let moved = false;
  const forget = (): void => {
    if (settled !== undefined && store.folds.get(sid) === settled) store.folds.delete(sid);
    settled = undefined;
  };
  return {
    restart(file) {
      if (file === undefined) {
        forget();
        next = undefined;
        return;
      }
      const meta = sessions.get(sid)?.meta;
      const root = realpathOrUndefined(meta?.repo_root ?? meta?.cwd);
      next = {
        file,
        root,
        sidDir: deriveSidDir(file),
        cwd: realpathOrUndefined(meta?.cwd),
        state: createSessionStatusState(root, pinnedCanonicalizer(store, sid)),
      };
    },
    take(line) {
      const fold = next ?? settled;
      if (fold !== undefined && isSessionStatusCandidate(line) && foldLine(fold.state, line)) {
        moved = true;
      }
    },
    settle() {
      if (next !== undefined) {
        settled = next;
        next = undefined;
        store.folds.set(sid, settled);
        moved = true;
      }
      if (!moved) return;
      moved = false;
      pushSnapshot(store, sessions, sid, log);
    },
    close() {
      forget();
      next = undefined;
    },
  };
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

/** The fill to show, and when it was observed: the newer of the
 * transcript's and the module's. Both are the input the last response of the
 * live window was answered over; the module's comes once per main-thread
 * turn (session.measure), the transcript's with each assistant row, so in a
 * long run of tool calls the transcript's is the newer one. */
function newerFill(
  context: SessionContextUsage | undefined,
  facts: SessionFacts,
): { tokens: number; timestamp: string } | undefined {
  const measured = facts.context;
  const folded = context?.tokens !== undefined ? context.tokens : undefined;
  // A row timestamp that does not parse is no newer than the module's.
  const foldedIsNewer =
    folded !== undefined &&
    context !== undefined &&
    measured !== undefined &&
    Date.parse(context.timestamp) > measured.at;
  if (measured?.tokens !== undefined && !foldedIsNewer) {
    return { tokens: measured.tokens, timestamp: isoAt(measured.at) };
  }
  if (folded !== undefined && context !== undefined) {
    return { tokens: folded, timestamp: context.timestamp };
  }
  return undefined;
}

/** The context as the transcript's fold has it, with what the hooks module
 * said laid over it: the window is only ever the module's; the effort it saw
 * names it over the transcript's; the fill is the newer of the two
 * (newerFill). The model stays the transcript's: it is the model that
 * answered (`claude-fable-5-1`), an override's included, where the module's
 * is the name the session was started or switched with (`fable[1m]`). The
 * module's model and effort go as `engine`, the session's own values the
 * overrides are read against (DR-0041 §5, §6). Without a response in the
 * transcript there is no context, and without facts the fold stands as it
 * is. */
export function contextWithFacts(
  context: SessionContextUsage | undefined,
  facts: SessionFacts | undefined,
): SessionContextUsage | undefined {
  if (facts === undefined || context === undefined) return context;
  const { model } = context;
  const window = facts.context?.window;
  const effort = facts.effort ?? context.effort;
  const fill = newerFill(context, facts);
  const timestamp = fill?.timestamp ?? context.timestamp;
  const engine = {
    ...(facts.model !== undefined ? { model: facts.model } : {}),
    ...(facts.effort !== undefined ? { effort: facts.effort } : {}),
  };
  return {
    ...(fill !== undefined ? { tokens: fill.tokens } : {}),
    ...(window !== undefined ? { window } : {}),
    model,
    ...(effort !== undefined ? { effort } : {}),
    timestamp,
    ...(engine.model !== undefined || engine.effort !== undefined ? { engine } : {}),
  };
}

/** A fold's snapshot with what is not read off the transcript laid over it:
 * the hooks module's facts (contextWithFacts, whether the main thread is
 * answering a turn, and the subagents running one, which only the module
 * says). */
export function withFacts(
  data: SessionStatusSnapshot,
  facts: SessionFacts | undefined,
): SessionStatusSnapshot {
  if (facts === undefined) return data;
  const { context: folded, ...rest } = data;
  const context = contextWithFacts(folded, facts);
  const turn = turnOf(facts);
  const subagents = facts.subagents?.map(({ since, ...agent }) => ({
    ...agent,
    ...(since !== undefined ? { since: isoAt(since) } : {}),
  }));
  return {
    ...rest,
    ...(context !== undefined ? { context } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
  };
}

/** Whether the session's main thread is answering a turn, as its hooks
 * module's facts say it, on the wire's clock (ISO). */
export function turnOf(facts: SessionFacts | undefined): SessionTurn | undefined {
  const turn = facts?.turn;
  return turn !== undefined ? { state: turn.state, since: isoAt(turn.since) } : undefined;
}

/** The snapshot of a fold with the session's input readiness and its hooks
 * module's facts beside it. */
async function fullSnapshot(
  store: SessionStatusStore,
  sid: string,
  state: SessionStatusState,
  sidDir: string | undefined,
  cwd: string | undefined,
  configDir: string | undefined,
): Promise<SessionStatusSnapshot> {
  const data = withFacts(
    await snapshot(
      state,
      sidDir,
      cwd ? { cwd, home: store.home } : undefined,
      store.agentStateOf?.(sid),
    ),
    store.facts?.(sid),
  );
  const agy = (await store.agyConversations?.(sid)) ?? [];
  const readiness = store.inputReadiness?.(sid);
  const watches = store.watches?.(sid) ?? [];
  const autoRestart = store.autoRestart?.(sid);
  const ended = configDir !== undefined && store.processEnded?.(sid, configDir) === true;
  return {
    ...data,
    ...(agy.length > 0 ? { agy_conversations: agy } : {}),
    ...(readiness !== undefined ? { input_readiness: readiness } : {}),
    ...(watches.length > 0 ? { watches } : {}),
    ...(autoRestart !== undefined ? { auto_restart: autoRestart } : {}),
    ...(ended ? { process_ended: true } : {}),
  };
}

/** The config dir transcript `file` is in (`<config dir>/projects/<project>/<sid>.jsonl`),
 * read off the file's realpath: a `projects/` (or any part of the path) that
 * is a symlink names the dir the file really is in, and that is what the
 * judgment compares with the dirs the daemon serves (DR-0080 §1). Undefined
 * for a file not laid out so, or one that does not resolve. */
async function transcriptConfigDir(file: string): Promise<string | undefined> {
  let real: string;
  try {
    real = await fs.promises.realpath(file);
  } catch {
    return undefined;
  }
  const projects = path.dirname(path.dirname(real));
  if (path.basename(projects) !== "projects") return undefined;
  return path.dirname(projects);
}

/** Push the followed sessions whose `process_ended` moved since their last
 * snapshot (DR-0080 §1). Called on each round of the agents poll, which is
 * what moves it, and on a run of a session's module named. The config dir of
 * each followed session's transcript is read anew first: a symlink on its
 * path may have moved since the subscribe. */
export async function refreshProcessEnded(
  store: SessionStatusStore,
  sessions: SessionStatusLookup,
  log?: TranscriptLog,
): Promise<void> {
  await Promise.all(
    [...store.subscriptions].map(async ([sid, subscription]) => {
      if (subscription.file !== undefined) {
        const configDir = await transcriptConfigDir(subscription.file);
        // Unsubscribed meanwhile, or resolved anew by a snapshot.
        if (store.subscriptions.get(sid) !== subscription) return;
        subscription.configDir = configDir;
      }
      if (processEndedMoved(store, sid, subscription)) pushSnapshot(store, sessions, sid, log);
    }),
  );
}

/** Whether `sid`'s `process_ended` now is other than what the last snapshot
 * to `subscription` carried. */
function processEndedMoved(
  store: SessionStatusStore,
  sid: string,
  subscription: StatusSubscription,
): boolean {
  const endedOf = store.processEnded;
  if (endedOf === undefined || subscription.configDir === undefined) return false;
  return endedOf(sid, subscription.configDir) !== (subscription.processEnded ?? false);
}

/** The tool watch's registrations of `sid` as a snapshot carries them, as
 * JSON: what refreshWatches compares. */
function watchesText(snapshot: SessionStatusSnapshot): string {
  return JSON.stringify(snapshot.watches ?? []);
}

/** Push the followed sessions whose input readiness moved since their last
 * snapshot. Called on what can move it without a transcript line: a run named
 * or gone, a session registered or forgotten, a poll that found a run's
 * harness gone. */
export function refreshInputReadiness(
  store: SessionStatusStore,
  sessions: SessionStatusLookup,
  log?: TranscriptLog,
): void {
  const readinessOf = store.inputReadiness;
  if (readinessOf === undefined) return;
  for (const [sid, subscription] of store.subscriptions) {
    if (readinessOf(sid).kind !== subscription.inputReadiness) {
      pushSnapshot(store, sessions, sid, log);
    }
  }
}

/** Push the followed sessions whose list of the tool watch's registrations
 * moved since their last snapshot (DR-0077 §21). Called on each change of the
 * registrations: one a session runs moves its own list, and one of `owner:
 * "cwd"` the list of every session of its cwd, which this finds by comparing
 * each list rather than by who ran what. */
export function refreshWatches(
  store: SessionStatusStore,
  sessions: SessionStatusLookup,
  log?: TranscriptLog,
): void {
  const watchesOf = store.watches;
  if (watchesOf === undefined) return;
  for (const [sid, subscription] of store.subscriptions) {
    const now = JSON.stringify(watchesOf(sid));
    if (now === subscription.watches) continue;
    // Taken as pushed now, so that the changes coming before the push lands
    // do not each queue one more.
    subscription.watches = now;
    pushSnapshot(store, sessions, sid, log);
  }
}

/** Push `sid`'s status to its subscribers, for what is not a transcript line
 * and so moves nothing else: what its hooks module said of it, and the agy
 * conversations it started (their records and their descendants). */
export function refreshSessionStatus(
  store: SessionStatusStore,
  sessions: SessionStatusLookup,
  sid: string,
  log?: TranscriptLog,
): void {
  pushSnapshot(store, sessions, sid, log);
}

/** Publish `sid`'s status to every subscriber of it.
 *
 * Callers are the relay's reads, the facts and readiness changes and the agy
 * conversations' records, none of
 * which can await: they must return before the snapshot's filesystem reads
 * finish. Each push is therefore queued behind the previous one for the same
 * session, so two lines arriving back to back can never have their writes
 * interleave or land reversed. This is ordering only — every push still
 * builds and delivers its own snapshot, nothing is coalesced into a window or
 * made to wait on another session (DR-0029). A push that lands after a later
 * fold simply publishes the newer state, which is what a subscriber wants
 * anyway. */
function pushSnapshot(
  store: SessionStatusStore,
  sessions: SessionStatusLookup,
  sid: string,
  log?: TranscriptLog,
): void {
  const subscription = store.subscriptions.get(sid);
  if (subscription === undefined) return;
  subscription.pushChain = subscription.pushChain.then(async () => {
    // Every subscriber may have left while this push waited its turn.
    if (subscription.conns.size === 0) return;
    try {
      const result = await getSessionStatus(store, sessions, sid);
      if (!result.ok) return;
      subscription.inputReadiness = result.data.input_readiness?.kind;
      subscription.watches = watchesText(result.data);
      subscription.processEnded = result.data.process_ended === true;
      const line = wireLine({ ev: "session_status", sid, ...result.data });
      for (const conn of subscription.conns) conn.write(line);
    } catch (e: unknown) {
      // One unreadable snapshot must not break the chain for later pushes, and
      // an unhandled rejection here would take the daemon down.
      log?.error(`session_status push failed sid=${sid}: ${String(e)}`);
    }
  });
}

/** `sid`'s status: its live fold while it describes the transcript and root
 * the session names now, otherwise one read of the transcript (a session
 * with no module, a closed one, or a live one whose first catch-up has not
 * landed). The one read canonicalizes touched files through the sid's pins
 * as the live fold does (pinnedCanonicalizer), so the allowlist it answers
 * with is the live fold's, not one re-resolved at each read. */
export async function getSessionStatus(
  store: SessionStatusStore,
  sessions: SessionStatusLookup,
  sid: string,
): Promise<TranscriptResult<SessionStatusSnapshot>> {
  const resolved = await resolveTranscript(sessions, sid, {
    virtualConfigDirs: () => detectConfigDirs(store.home),
  });
  if (!resolved.ok) return resolved;
  const root = await resolveContainmentRoot(sessions, sid);
  const cwd = await resolveWorkspaceAnchor(sessions, sid);
  const configDir = await transcriptConfigDir(resolved.file);
  const subscription = store.subscriptions.get(sid);
  if (subscription !== undefined) {
    subscription.file = resolved.file;
    subscription.configDir = configDir;
  }
  const live = store.folds.get(sid);
  if (live && live.file === resolved.file && live.root === root) {
    // The fold itself is cwd-independent (workspace discovery re-reads disk
    // at snapshot time), so a re-hello that moved the cwd while keeping the
    // same transcript+root doesn't need a refold — just refresh the anchor
    // so this snapshot and later pushes probe the new cwd. Keep the old
    // anchor when the fresh resolve fails (session momentarily connless).
    live.cwd = cwd ?? live.cwd;
    return {
      ok: true,
      data: await fullSnapshot(store, sid, live.state, live.sidDir, live.cwd, configDir),
    };
  }
  const state = createSessionStatusState(root, pinnedCanonicalizer(store, sid));
  try {
    await scanTranscript(resolved.file, state, undefined, store.oneShotReader?.(sid));
  } catch {
    return { ok: false, code: ErrorCode.not_found, msg: `transcript not found: ${sid}` };
  }
  return {
    ok: true,
    data: await fullSnapshot(store, sid, state, deriveSidDir(resolved.file), cwd, configDir),
  };
}

/** Follow `sid`'s status on `conn`: the answer is its status now, and each
 * change is pushed while the session is live. The conn is counted before the
 * answer is read, so a change landing meanwhile is pushed rather than lost. */
export async function subscribeSessionStatus(
  store: SessionStatusStore,
  sessions: SessionStatusLookup,
  sid: string,
  conn: TranscriptConn,
): Promise<TranscriptResult<SessionStatusSnapshot>> {
  let subscription = store.subscriptions.get(sid);
  if (subscription === undefined) {
    subscription = { conns: new Set(), pushChain: Promise.resolve() };
    store.subscriptions.set(sid, subscription);
  }
  subscription.conns.add(conn);
  const result = await getSessionStatus(store, sessions, sid);
  if (!result.ok) {
    unsubscribeSessionStatus(store, sid, conn);
    return result;
  }
  subscription.inputReadiness = result.data.input_readiness?.kind;
  subscription.watches = watchesText(result.data);
  subscription.processEnded = result.data.process_ended === true;
  // A round of the agents poll that landed after the answer judged the
  // session, while the answer was still on its way, is pushed behind it: the
  // answer is written as this returns, and a push reads the transcript first.
  if (processEndedMoved(store, sid, subscription)) pushSnapshot(store, sessions, sid);
  return result;
}

export function unsubscribeSessionStatus(
  store: SessionStatusStore,
  sid: string,
  conn: TranscriptConn,
): void {
  const subscription = store.subscriptions.get(sid);
  if (subscription === undefined) return;
  subscription.conns.delete(conn);
  if (subscription.conns.size === 0) store.subscriptions.delete(sid);
}

export function sessionStatusUnsubscribeAll(store: SessionStatusStore, conn: TranscriptConn): void {
  for (const sid of store.subscriptions.keys()) unsubscribeSessionStatus(store, sid, conn);
}

export function stopAllSessionStatus(store: SessionStatusStore): void {
  store.subscriptions.clear();
  store.folds.clear();
  store.canonicalPins.clear();
}
