// The sidebar's Show gones (DR-0082 §6): in SESSIONS, right below the list
// of the live sessions (`#session-list`, the tree at its end) and above
// GLOBALS, a fold of the sessions of the earlier macOS logins that are not
// here now: one fold per saved login (newest first, the newest open), headed
// by when it was saved, how many are gone in it and a short login id.
//
// It is closed on every page load (nothing is stored), and asks the daemon
// (`gone_sessions`) each time it is opened: the list is not pushed nor
// followed, as it is seldom looked at. Each row is a link to the session's
// page, as a row of the tree is; what to do with the session (start it again
// and the rest) is that page's Status tab's. The row's own operation is to
// take it off the list (DR-0082 §7): a × beside the link, shown the way a
// kept word's × is (hover-remove.ts), or a long touch on the row where
// nothing hovers. The daemon answers with the list as it is then.
//
// The sidebar's quick filter narrows the rows as it narrows the tree's
// (session-filter.ts): the list is asked for only when the fold is opened, as
// before, and what was asked is narrowed as the box changes.
import type { JSX } from "preact";
import { useRef, useState } from "preact/hooks";
import {
  type GoneSave,
  type GoneSession,
  type GoneSessionsResponse,
  type LoginIdentity,
  sameLogin,
} from "@ccmsg/protocol";
import { Avatar } from "../avatar.tsx";
import { useApp } from "../context.ts";
import { confirmRemoveOnLongTouch } from "../hover-remove.ts";
import { sessionHref } from "../locator.ts";
import {
  goneSessionFilterFields,
  type SessionFilter,
  sessionMatchesFilter,
} from "../session-filter.ts";
import { formatSessionModelEffort } from "../session-status-view.ts";
import { errorMessage, formatMsgTime, lastPathSegment, shortSid } from "../utils.ts";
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
function GoneSessionRow({
  session,
  error,
  onRemove,
}: {
  session: GoneSession;
  /** Why the last try to take this row off failed. */
  error: string | null;
  onRemove: () => void;
}) {
  const hasRepoWs = Boolean(session.repo || session.ws);
  const label =
    session.name ??
    (session.repo ? `${session.repo}@${session.ws ?? ""}` : null) ??
    lastPathSegment(session.cwd);
  return (
    <li
      class="session-row session-gone-row"
      onClick={selectSessionOnRowClick(session.sid)}
      onContextMenu={() => {
        if (confirmRemoveOnLongTouch(`「${label}」を一覧から消しますか?`)) onRemove();
      }}
    >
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
        <button
          type="button"
          class="session-gone-remove hover-remove"
          aria-label={`${label} を一覧から消す`}
          onClick={onRemove}
        >
          ×
        </button>
      </div>
      {error !== null ? (
        <div class="session-line2">
          <span class="session-error-text" role="alert">
            {error}
          </span>
        </div>
      ) : null}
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

type Failure = { readonly login: LoginIdentity; readonly sid: string; readonly msg: string };

/** The login as a short id a person can tell apart: the boot's first 8
 * characters and the audit session id. */
function shortLogin(login: LoginIdentity): string {
  return `${login.bootsessionuuid.slice(0, 8)}.${String(login.asid)}`;
}

/** One saved login: a fold headed by when it was saved, how many are gone in
 * it (of how many, under the quick filter) and its short id. Hidden when the
 * quick filter leaves none of its rows. */
function GoneSaveFold({
  save,
  first,
  filter,
  failure,
  onRemove,
}: {
  save: GoneSave;
  /** The newest save is open at first. */
  first: boolean;
  filter: SessionFilter | null;
  failure: Failure | null;
  onRemove: (login: LoginIdentity, sid: string) => void;
}) {
  const shown =
    filter === null
      ? save.sessions
      : save.sessions.filter((session) =>
          sessionMatchesFilter(goneSessionFilterFields(session), filter),
        );
  if (filter !== null && shown.length === 0) return null;
  const count =
    filter === null
      ? `${String(shown.length)} 件`
      : `${String(shown.length)}/${String(save.sessions.length)} 件`;
  return (
    <Fold
      class="session-tree-fold session-gone-save"
      summaryClass="session-tree-summary"
      open={first}
      summary={
        <span class="session-tree-name">
          {formatMsgTime(save.saved_at) || save.saved_at} · {count} · {shortLogin(save.login)}
        </span>
      }
    >
      {shown.length === 0 ? (
        <p class="session-filter-empty">居なくなったセッションはありません</p>
      ) : (
        <ul class="session-section-list">
          {shown.map((session) => (
            <GoneSessionRow
              key={session.sid}
              session={session}
              error={
                failure !== null &&
                failure.sid === session.sid &&
                sameLogin(failure.login, save.login)
                  ? failure.msg
                  : null
              }
              onRemove={() => onRemove(save.login, session.sid)}
            />
          ))}
        </ul>
      )}
    </Fold>
  );
}

function GoneSessionList({
  reply,
  filter,
  failure,
  onRemove,
}: {
  reply: GoneSessionsResponse;
  /** The quick filter's words, null when the box has none. */
  filter: SessionFilter | null;
  /** The row whose removal failed, and why. */
  failure: Failure | null;
  onRemove: (login: LoginIdentity, sid: string) => void;
}) {
  if (reply.saves.length === 0) {
    return <p class="session-filter-empty">前のログインの記録はありません</p>;
  }
  if (reply.saves.every((save) => save.sessions.length === 0)) {
    return <p class="session-filter-empty">居なくなったセッションはありません</p>;
  }
  const anyShown =
    filter === null ||
    reply.saves.some((save) =>
      save.sessions.some((session) =>
        sessionMatchesFilter(goneSessionFilterFields(session), filter),
      ),
    );
  if (!anyShown) {
    return <p class="session-filter-empty">絞り込みに合うセッションはありません</p>;
  }
  return (
    <>
      {reply.saves.map((save, index) => (
        <GoneSaveFold
          key={`${save.login.bootsessionuuid}.${String(save.login.asid)}`}
          save={save}
          first={index === 0}
          filter={filter}
          failure={failure}
          onRemove={onRemove}
        />
      ))}
    </>
  );
}

export function GoneSessions({ filter }: { filter: SessionFilter | null }) {
  const { ws } = useApp();
  const [shown, setShown] = useState<GoneState>({ state: "idle" });
  // The latest ask: an answer to an earlier one (the fold closed and opened
  // again before it came) is dropped.
  const asked = useRef(0);
  const [failure, setFailure] = useState<Failure | null>(null);

  /** The × of a row (or a long touch on it): the daemon takes the row off its
   * file and answers the list as it is; a failure stays beside the row. An
   * answer to a list asked before is dropped from then on. */
  const onRemove = (login: LoginIdentity, sid: string): void => {
    setFailure(null);
    ws.goneSessionRemove(login, sid).then(
      (res) => {
        if (res.ok) {
          asked.current += 1;
          setShown({ state: "loaded", reply: res });
        } else {
          setFailure({ login, sid, msg: res.error.msg });
        }
      },
      (err: unknown) => setFailure({ login, sid, msg: errorMessage(err) }),
    );
  };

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
            <GoneSessionList
              reply={shown.reply}
              filter={filter}
              failure={failure}
              onRemove={onRemove}
            />
          ) : shown.state === "loading" ? (
            shown.previous !== null ? (
              <GoneSessionList
                reply={shown.previous}
                filter={filter}
                failure={failure}
                onRemove={onRemove}
              />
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
