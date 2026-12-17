// How the Status tab words the tool watch's registrations and notices
// (DR-0077 §12, §21): pure, so StatusWatches.tsx stays the markup and the
// tests pin the words without a DOM.
import type {
  AgentTreeGroups,
  ErrorResponse,
  SessionWatchNotice,
  WatchStatus,
  WatchUserAbortResponse,
} from "@ccmsg/protocol";
import { agentNameById } from "./components/agent-tree-view.ts";
import { formatClockTime } from "./utils.ts";

/** The registration's kind: `restart`'s value, `every` with its interval. */
export function watchKindLabel(watch: WatchStatus): string {
  return watch.kind === "every" && watch.every !== undefined ? `every ${watch.every}` : watch.kind;
}

/** Each phase as the list says it. */
export const WATCH_PHASE_LABEL: Readonly<Record<WatchStatus["phase"], string>> = {
  running: "実行中",
  failing: "失敗中",
  waiting: "起動待ち",
};

/** Who owns the registration (`owner`, `session_proc` when not written). */
export function watchOwnerLabel(watch: WatchStatus): string {
  return `owner ${watch.registration.owner ?? "session_proc"}`;
}

/** The session its status names (`session_id`): this one, or another by the
 * head of its id. */
export function watchSessionLabel(watch: WatchStatus, sid: string): string {
  return watch.session_id === sid
    ? "このセッション"
    : `別のセッション ${watch.session_id.slice(0, 8)}`;
}

/** The subagent or teammate that registered it (`agent_id`), by its name in
 * the session's agent tree (its id while the tree does not name it), or
 * null for the main conversation's (DR-0077 §14). */
export function watchAgentLabel(watch: WatchStatus, tree?: AgentTreeGroups): string | null {
  return watch.agent_id === undefined ? null : `agent ${agentNameById(tree, watch.agent_id)}`;
}

/** How the last run started went, or null before the first: still running,
 * or how it ended (the time it ended, local). */
export function watchLastRunLabel(watch: WatchStatus): string | null {
  const run = watch.last_run;
  if (run === undefined) return null;
  if (run.ended_at === undefined) return `${formatClockTime(run.started_at)} から実行中`;
  const at = formatClockTime(run.ended_at);
  if (run.error !== undefined) return `${at} 起動できなかった`;
  if (run.timed_out === true) return `${at} run_timeout で停止`;
  if (run.signal !== undefined) return `${at} ${run.signal} で終了`;
  return `${at} 終了コード ${String(run.exit_code ?? "-")}`;
}

/** The one line under the registration's name: kind, phase, owner, the
 * session that runs it and the agent that registered it, how many runs, and
 * how the last went. */
export function watchSummary(watch: WatchStatus, sid: string, tree?: AgentTreeGroups): string {
  const last = watchLastRunLabel(watch);
  const agent = watchAgentLabel(watch, tree);
  return [
    watchKindLabel(watch),
    WATCH_PHASE_LABEL[watch.phase],
    watchOwnerLabel(watch),
    watchSessionLabel(watch, sid),
    ...(agent !== null ? [agent] : []),
    `${String(watch.runs)} 回`,
    ...(watch.failures > 0 ? [`${String(watch.failures)} 回続けて失敗`] : []),
    ...(last !== null ? [`前回 ${last}`] : []),
  ].join(" · ");
}

/** What window.confirm asks before the stop. */
export function watchStopConfirm(watch: WatchStatus): string {
  const to =
    watch.agent_id === undefined ? "実行しているセッションの会話" : "登録した agent の会話";
  return `登録「${watch.description}」を停止しますか? ${to}に、停止したこと (reason "user_abort") が追加されます。`;
}

/** What the stop came to, said under the list, or null when it went (the
 * row leaves the list). */
export function watchStopResultText(reply: WatchUserAbortResponse | ErrorResponse): string | null {
  return reply.ok ? null : `止められなかった (${reply.error.code}): ${reply.error.msg}`;
}

/** Each kind of notice as an item says it. */
export const WATCH_NOTICE_KIND_LABEL: Readonly<Record<SessionWatchNotice["last"]["kind"], string>> =
  {
    cmd_output: "出力",
    failure: "失敗",
    end: "終わり",
  };

/** The line of an item of notices: what the last was and when (local), how
 * many, and, once it ended, why. */
export function watchNoticeSummary(notice: SessionWatchNotice): string {
  return [
    `${WATCH_NOTICE_KIND_LABEL[notice.last.kind]} ${formatClockTime(notice.last.at)}`,
    `${String(notice.count)} 件`,
    ...(notice.ended !== undefined ? [`終わった (${notice.ended})`] : []),
  ].join(" · ");
}
