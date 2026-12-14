// The sidebar's Show gones (DR-0082 §6): in SESSIONS, right below the list
// of the live sessions (`#session-list`, the tree at its end) and above
// GLOBALS, a fold of the sessions of the previous macOS login that are not
// here now.
//
// It is closed on every page load (nothing is stored), and asks the daemon
// (`gone_sessions`) each time it is opened: the list is not pushed nor
// followed, as it is seldom looked at. Each row is a link to the session's
// page, as a row of the tree is; what to do with the session (start it again
// and the rest) is that page's Status tab's, so the row offers nothing else.
import type { JSX } from "preact";
import { useRef, useState } from "preact/hooks";
import type { GoneSession, GoneSessionsResponse } from "@ccmsg/protocol";
import { Avatar } from "../avatar.tsx";
import { useApp } from "../context.ts";
import { sessionHref } from "../locator.ts";
import { formatSessionModelEffort } from "../session-status-view.ts";
import { errorMessage, lastPathSegment, shortSid } from "../utils.ts";
import { Fold } from "./Fold.tsx";
import { SessionIdle, SessionModelEffort, selectSessionOnRowClick } from "./session-row-parts.tsx";

/** What the fold shows: nothing asked yet, the answer awaited (with the one
 * before, shown meanwhile), the answer, or why there is none. */
type GoneState =
  | { readonly state: "idle" }
  | { readonly state: "loading"; readonly previous: GoneSessionsResponse | null }
  | { readonly state: "loaded"; readonly reply: GoneSessionsResponse }
  | { readonly state: "failed"; readonly msg: string };

/** One gone session, drawn as a row of the tree is drawn (SessionList's
 * SessionRowItem): `repo@ws` (or the session's name, else the cwd's last
 * segment, and the whole cwd), the session's name under `repo@ws` when it has
 * one, the time since its last activity, its model/effort and its sid. */
function GoneSessionRow({ session }: { session: GoneSession }) {
  const hasRepoWs = Boolean(session.repo || session.ws);
  return (
    <li class="session-row session-gone-row" onClick={selectSessionOnRowClick(session.sid)}>
      <div class={hasRepoWs ? "session-line1" : "session-line1 session-line1-titled"}>
        <span class="session-lead session-disconnected">
          <Avatar seed={session.sid} size={16} />
        </span>
        <a href={sessionHref(session.sid)} class="session-main-link session-disconnected">
          {session.repo ? <span class="session-line1-repo">{session.repo}</span> : null}
          {session.ws ? (
            <span class="session-line1-ws">{session.repo ? `@${session.ws}` : session.ws}</span>
          ) : null}
          {hasRepoWs ? null : (
            <span class="session-title">{session.name ?? lastPathSegment(session.cwd)}</span>
          )}
        </a>
        {session.kind === "background" ? (
          <span class="session-badge session-badge-bg">bg</span>
        ) : null}
      </div>
      {hasRepoWs && session.name ? (
        <div class="session-line2">
          <span class="session-title">{session.name}</span>
        </div>
      ) : null}
      <div class="session-line3">
        {session.last_activity_at ? (
          <span class="session-activity">
            <SessionIdle since={session.last_activity_at} />
          </span>
        ) : null}
        <SessionModelEffort info={formatSessionModelEffort([session])} />
        <span class="session-sid">{shortSid(session.sid)}</span>
      </div>
      {hasRepoWs ? null : (
        <div class="session-line4">
          <span class="session-cwd">
            <bdi dir="ltr">{session.cwd}</bdi>
          </span>
        </div>
      )}
    </li>
  );
}

function GoneSessionList({ reply }: { reply: GoneSessionsResponse }) {
  if (reply.saved_at === undefined) {
    return <p class="session-filter-empty">前のログインの記録はありません</p>;
  }
  if (reply.sessions.length === 0) {
    return <p class="session-filter-empty">居なくなったセッションはありません</p>;
  }
  return (
    <ul class="session-section-list">
      {reply.sessions.map((session) => (
        <GoneSessionRow key={session.sid} session={session} />
      ))}
    </ul>
  );
}

export function GoneSessions() {
  const { ws } = useApp();
  const [shown, setShown] = useState<GoneState>({ state: "idle" });
  // The latest ask: an answer to an earlier one (the fold closed and opened
  // again before it came) is dropped.
  const asked = useRef(0);

  const onToggle = (e: JSX.TargetedEvent<HTMLDetailsElement, Event>): void => {
    if (!e.currentTarget.open) return;
    asked.current += 1;
    const ask = asked.current;
    setShown((before) => ({
      state: "loading",
      previous:
        before.state === "loaded"
          ? before.reply
          : before.state === "loading"
            ? before.previous
            : null,
    }));
    ws.goneSessions().then(
      (res) => {
        if (ask !== asked.current) return;
        setShown(
          res.ok ? { state: "loaded", reply: res } : { state: "failed", msg: res.error.msg },
        );
      },
      (err: unknown) => {
        if (ask !== asked.current) return;
        setShown({ state: "failed", msg: errorMessage(err) });
      },
    );
  };

  return (
    <div id="session-gone">
      <Fold
        class="session-tree-fold session-gone-fold"
        summaryClass="session-tree-summary"
        summary={<span class="session-tree-name">Show gones</span>}
        onToggle={onToggle}
      >
        <div class="session-gone-body">
          {shown.state === "loaded" ? (
            <GoneSessionList reply={shown.reply} />
          ) : shown.state === "loading" ? (
            shown.previous !== null ? (
              <GoneSessionList reply={shown.previous} />
            ) : (
              <p class="session-filter-empty">読み込み中…</p>
            )
          ) : shown.state === "failed" ? (
            <p class="session-filter-empty">{shown.msg}</p>
          ) : null}
        </div>
      </Fold>
    </div>
  );
}
