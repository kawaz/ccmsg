// The Status tab's section of the tool watch (DR-0077 §12, §21): the
// registrations the session's Status lists (those it runs and the `owner:
// "cwd"` ones of its cwd, from the daemon's session_status), each with what
// the tool's `status` says of it and its stop; then the notices the session
// was given, one item a registration, read off the transcript as every other
// item of the Status (WT-Q11), named by the registration's `description`
// while it is listed and by its id otherwise. Nothing is drawn
// while there is neither.
import { useState } from "preact/hooks";
import type { AgentTreeGroups, SessionWatchNotice, WatchStatus } from "@ccmsg/protocol";
import { useApp } from "../context.ts";
import {
  watchNoticeSummary,
  watchStopConfirm,
  watchStopResultText,
  watchSummary,
} from "../watch-view.ts";
import { CopyButton } from "./CopyButton.tsx";
import { Fold } from "./Fold.tsx";
import { ActionRow } from "./StatusSessionForms.tsx";

/** One registration: its name, the line of its status, its stop, and, folded
 * under them, the whole of what `status` answers of it. */
function WatchRow({
  watch,
  sid,
  tree,
  stopping,
  onStop,
}: {
  watch: WatchStatus;
  sid: string;
  /** The session's agents, to name the one that registered it. */
  tree: AgentTreeGroups | undefined;
  /** A stop of some registration is out: every stop waits. */
  stopping: boolean;
  onStop: () => void;
}) {
  const json = JSON.stringify(watch, null, 2);
  return (
    <ActionRow
      name={watch.description}
      description={watchSummary(watch, sid, tree)}
      detail={
        <Fold
          class="status-fold status-watch-detail"
          summaryClass="status-fold-summary"
          summary="status"
        >
          <div class="status-watch-json">
            <CopyButton value={json} label="status" />
            <pre>{json}</pre>
          </div>
        </Fold>
      }
    >
      <button
        type="button"
        class="status-action-open status-watch-stop"
        data-phase={watch.phase}
        disabled={stopping}
        onClick={onStop}
      >
        停止
      </button>
    </ActionRow>
  );
}

/** One registration's notices: its name (the registration's `description`
 * while it is listed, its id otherwise, as a notice names no description)
 * and the line of the last, folding out the last's text. */
function NoticeItem({ notice, name }: { notice: SessionWatchNotice; name: string }) {
  return (
    <Fold
      class="status-fold status-watch-notice"
      summaryClass="status-fold-summary"
      summary={
        <>
          <span class="status-watch-notice-name">{name}</span>
          <span class={`status-watch-notice-line status-watch-notice-${notice.last.kind}`}>
            {watchNoticeSummary(notice)}
          </span>
        </>
      }
    >
      <pre class="status-watch-notice-text">{notice.last.text}</pre>
      {notice.last.truncated === true ? (
        <p class="status-watch-notice-cut">
          長いので先頭だけを表示している。全文はセッションの会話にある
        </p>
      ) : null}
    </Fold>
  );
}

export function StatusWatches({
  sid,
  watches,
  notices,
  agentTree,
}: {
  sid: string;
  watches: readonly WatchStatus[];
  notices: readonly SessionWatchNotice[];
  /** The session's agents, to name those that registered one. */
  agentTree?: AgentTreeGroups;
}) {
  const { ws } = useApp();
  const [stopping, setStopping] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  if (watches.length === 0 && notices.length === 0) return null;

  function stop(watch: WatchStatus): void {
    if (!window.confirm(watchStopConfirm(watch))) return;
    setStopping(true);
    setResult(null);
    void ws
      .watchUserAbort(sid, watch.id)
      .then((reply) => setResult(watchStopResultText(reply)))
      .catch((e: unknown) => setResult(`止められなかった: ${String(e)}`))
      .finally(() => setStopping(false));
  }

  return (
    <section class="status-section status-watches">
      <h3 class="status-section-title">watch</h3>
      {watches.length > 0 ? (
        <ul class="status-actions status-watch-list" aria-label="watch の登録">
          {watches.map((watch) => (
            <WatchRow
              key={watch.id}
              watch={watch}
              sid={sid}
              tree={agentTree}
              stopping={stopping}
              onStop={() => stop(watch)}
            />
          ))}
        </ul>
      ) : null}
      {result !== null ? <p class="status-kill-result">{result}</p> : null}
      {notices.length > 0 ? (
        <div class="status-watch-notices" aria-label="watch の通知">
          <h4 class="status-watch-caption">通知</h4>
          {notices.map((notice) => (
            <NoticeItem
              key={notice.id}
              notice={notice}
              name={watches.find((watch) => watch.id === notice.id)?.description ?? notice.id}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}
