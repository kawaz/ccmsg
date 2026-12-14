// Historical session search (DR-0021 Phase 2)。検索語は URL の `sb.*` が持つ
// (`?sb.search=…`、sidebar-url.ts / 表は docs/design/webui-url-grammar.md)。
// 開いているかどうかは store が持つ (sidebar-panel.ts)。フォームはサイドバーの中に一覧と並んで
// 出る (Sidebar.tsx)。path 側の view に
// しないのは、検索がメインペインの中身を置き換えないから — 結果を選んで
// Timeline へ遷移してもこのパネルは開いたままで、そこが要点になっている。
//
// 検索語を URL に書き戻すのは検索を**実行した**時だけ (replace)。打鍵ごとに
// URL を書き換えない。
//
// 結果クリックは履歴メタデータと送信済みクエリをキャッシュしてから Timeline へ
// 遷移する (ブックマークもパネルを閉じることもしない)。daemon の virtualConfigDirs
// transcript_read/fs_list/fs_read 解決 (DR-0021 §3.1, server.ts) により、
// 過去 sid の Timeline は live peer 無しで開ける。
import { useMemo, useState } from "preact/hooks";
import { type SessionSearchHit, type SessionSearchResponse } from "@ccmsg/protocol";
import { useApp } from "../context.ts";
import { sameJson, useStoreState } from "../useStore.ts";
import { selectedSid, type AppState } from "../store.ts";
import { timelineHref } from "../locator.ts";
import { pushNavigation, replaceNavigation } from "../navigation.ts";
import {
  buildSessionSearchRequest,
  DEFAULT_SESSION_SEARCH_FORM,
  errorMessage,
  formatBytes,
  matchRoleBadge,
  relTime,
  sessionSearchFormTimeoutMs,
  sessionSearchFormToTimelineSearch,
  sessionSearchHitLabel,
  sessionSearchReachText,
  shortSid,
  type SessionSearchForm,
} from "../utils.ts";
import { prefillSidebarState } from "../session-creator.ts";
import { parseSearchQuery, splitTextForHighlight, type SearchWord } from "../in-view-search.ts";
import { SearchModeToggles } from "./SearchBar.tsx";
import { isSessionBookmarked, sessionBookmarkFromHit } from "../session-bookmarks.ts";
import { StarMark } from "./StarMark.tsx";

/** One search-result "block" (DR-0021 §2.3: repo/wt·ws/SID/the newest
 * match's time/size/match-summary, clickable as a whole). A `<div role="button">` rather
 * than an actual `<button>` or `<a>`: a drag over the match lines selects their
 * text, and Space opens the hit as Enter does — a `<button>` starts no text
 * selection and an `<a>` turns the drag into a link drag and scrolls on Space
 * (Chromium and WebKit alike).
 *
 * The bookmark and resume buttons are the block's siblings, not its children,
 * as FileTree's and FileSearchPanel's row buttons are: a click or a key on
 * them never reaches the block, so nothing has to stop it. The CSS puts them
 * back on the block's first line (`.session-search-hit-actions`). */
function SearchResultRow({
  hit,
  bookmarked,
  bookmarkable,
  active,
  words,
  onSelect,
  onResume,
  onToggleBookmark,
}: {
  hit: SessionSearchHit;
  bookmarked: boolean;
  /** A bookmark belongs to the session's cwd (DR-0021 §2.4), so a hit whose cwd
   * Session Search could not restore has nothing to bookmark and shows no button. */
  bookmarkable: boolean;
  /** This hit's sid is the sidebar's current selection (keeps the opened hit
   * highlighted after clicking through to its Timeline) — same source of truth
   * SessionList uses (`selectedSid`, see store.ts's doc comment), so a
   * hit stays marked as long as its Timeline is what's open, and moves the
   * moment another row is. */
  active: boolean;
  words: SearchWord[];
  onSelect: () => void;
  /** Absent when the daemon cannot launch (`launch_available`), and the row
   * then offers no resume. */
  onResume: (() => void) | undefined;
  onToggleBookmark: () => void;
}) {
  const { repo, ws } = sessionSearchHitLabel(hit);
  return (
    <li class={active ? "session-search-hit active" : "session-search-hit"}>
      <div
        class="session-search-hit-main"
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect();
          }
        }}
      >
        <div class="session-search-hit-head">
          <span class="session-search-hit-repo">{repo || ws || shortSid(hit.sid)}</span>
          {repo && ws ? <span class="session-search-hit-ws">{ws}</span> : null}
          <span class="session-search-hit-sid">{shortSid(hit.sid)}</span>
        </div>
        <div class="session-search-hit-body">
          {/* A session never renamed has no title (protocol: `null` rather than a
           * guessed fallback), and nothing is shown in its place. */}
          {hit.title ? <div class="session-search-hit-title">{hit.title}</div> : null}
          <div class="session-search-hit-meta">
            最新の当たり {relTime(hit.latest_match_at)} · {formatBytes(hit.size)}
          </div>
          {hit.matches.length > 0 ? (
            <div class="session-search-hit-matches">
              {hit.matches.map((m, i) => (
                <div key={i} class={`session-search-match session-search-match-${m.role}`}>
                  <span class="session-search-match-badge">{matchRoleBadge(m.role)}</span>
                  <span class="session-search-match-text">
                    {splitTextForHighlight(m.text, words).map((piece, pieceIndex) =>
                      piece.colorIndex === null ? (
                        piece.text
                      ) : (
                        <mark
                          key={pieceIndex}
                          class="search-hl session-search-hl"
                          style={{
                            "--hl-color": `var(--search-color-${piece.colorIndex + 1})`,
                          }}
                        >
                          {piece.text}
                        </mark>
                      ),
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {bookmarkable || onResume !== undefined ? (
        <div class="session-search-hit-actions">
          {bookmarkable ? (
            <button
              type="button"
              class={"session-search-hit-bookmark" + (bookmarked ? " active" : "")}
              aria-pressed={bookmarked}
              aria-label={bookmarked ? "ブックマーク解除" : "ブックマーク"}
              title={bookmarked ? "ブックマーク解除" : "ブックマーク"}
              onClick={onToggleBookmark}
            >
              <StarMark on={bookmarked} fit />
            </button>
          ) : null}
          {onResume === undefined ? null : (
            <button
              type="button"
              class="session-search-hit-resume"
              title="このセッションを resume で再開"
              onClick={onResume}
            >
              resume
            </button>
          )}
        </div>
      ) : null}
    </li>
  );
}

const selectSessionBookmarks = (state: AppState): AppState["sessionBookmarks"] =>
  state.sessionBookmarks;

/** The config dirs the running agents were found under, in first-seen order. */
function agentConfigDirsOf(state: AppState): string[] {
  return [...new Set(state.agents.map((a) => a.config_dir))];
}

export function SessionSearchPanel({
  onClose,
  query,
}: {
  onClose: () => void;
  /** `sb.search` — the query the URL opened this panel on, or null. Seeds the
   * input once; from then on typing is the form's own state and the address
   * bar is rewritten only when a search is actually run (`runSearch`), so a
   * shared link reproduces the search that was performed rather than every
   * keystroke on the way to it. */
  query: string | null;
}) {
  const { store, ws } = useApp();
  const currentSid = useStoreState(store, selectedSid);
  const launchAvailable = useStoreState(store, (s) => s.launchAvailable);
  const sessionBookmarks = useStoreState(store, selectSessionBookmarks);
  const agentConfigDirs = useStoreState(store, agentConfigDirsOf, sameJson);
  const [form, setForm] = useState<SessionSearchForm>(() =>
    query === null ? DEFAULT_SESSION_SEARCH_FORM : { ...DEFAULT_SESSION_SEARCH_FORM, query },
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SessionSearchResponse | null>(null);
  const [resultForm, setResultForm] = useState<SessionSearchForm | null>(null);
  const resultWords = useMemo(
    () =>
      resultForm
        ? parseSearchQuery(resultForm.query, {
            caseSensitive: resultForm.caseSensitive,
            regex: resultForm.regex,
          }).words
        : [],
    [resultForm],
  );

  // config_dir トグルの候補 (DR-0021 §2.1: 複数検出時のみ表示) — daemon の
  // agents 応答で検出済みの config_dir と、直近の検索結果が返した config_dir の
  // 和集合。稼働中の agent が無い config_dir 配下の過去セッションも選択肢に含める。
  const configDirOptions = useMemo(() => {
    const set = new Set<string>();
    for (const dir of agentConfigDirs) set.add(dir);
    for (const hit of result?.hits ?? []) set.add(hit.config_dir);
    return [...set].sort();
  }, [agentConfigDirs, result]);

  function toggleConfigDir(dir: string): void {
    setForm((f) => {
      const active = new Set(f.configDirs.length === 0 ? configDirOptions : f.configDirs);
      if (active.has(dir)) {
        // Refuse to drop the last remaining selection — an empty array means
        // "no filter" (every config dir) on the wire, not "search nothing";
        // see buildSessionSearchRequest's doc comment.
        if (active.size <= 1) return f;
        active.delete(dir);
      } else {
        active.add(dir);
      }
      const next = [...active];
      return { ...f, configDirs: next.length === configDirOptions.length ? [] : next };
    });
  }

  async function runSearch(e: Event): Promise<void> {
    e.preventDefault();
    // 実行した検索語を URL に残す (replace: 検索のたびに戻るで辿る履歴を
    // 積まない)。
    replaceNavigation(`${location.pathname}${location.search}${location.hash}`, {
      ...store.getState().sidebar,
      search: form.query,
    });
    // The timeout is searched with as clamped, and the field shows it so.
    const submitted: SessionSearchForm = {
      ...form,
      configDirs: [...form.configDirs],
      timeoutMs: String(sessionSearchFormTimeoutMs(form.timeoutMs)),
    };
    setForm(submitted);
    setLoading(true);
    setError(null);
    try {
      const res = await ws.sessionSearch(buildSessionSearchRequest(submitted));
      if (res.ok) {
        setResult(res);
        setResultForm(submitted);
      } else {
        setError(res.error.msg);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  function openResult(hit: SessionSearchHit): void {
    store.dispatch({
      type: "session-search/opened",
      hit,
      search: sessionSearchFormToTimelineSearch(resultForm ?? form),
    });
    pushNavigation(timelineHref(hit.sid));
  }

  /** Open the launch form on this session rather than viewing it: type
   * `resume` with the session, its cwd, the model / effort the end of its
   * transcript ran as, and its title as the name — `claude --resume` does not
   * restore a title, so a resume that did not carry it would come back under a
   * derived name. A hit with no cwd still opens the form with the cwd picker
   * empty. The form's values go to the URL replacing the entry, and arriving
   * at a URL with them opens the launch panel (DR-0075). */
  function resumeResult(hit: SessionSearchHit): void {
    replaceNavigation(
      `${location.pathname}${location.search}${location.hash}`,
      prefillSidebarState({
        sessionId: hit.sid,
        ...(hit.cwd ? { cwd: hit.cwd } : {}),
        ...(hit.model ? { model: hit.model } : {}),
        ...(hit.effort ? { effort: hit.effort } : {}),
        ...(hit.title ? { title: hit.title } : {}),
      }),
    );
  }

  return (
    <div id="session-search-panel">
      <div class="session-search-header">
        <h3>Session Search</h3>
        <button
          type="button"
          class="session-search-close"
          onClick={onClose}
          aria-label="検索を閉じる"
        >
          ✕
        </button>
      </div>
      <form class="session-search-form" onSubmit={(e) => void runSearch(e)}>
        <div class="session-search-query-row">
          <textarea
            class="session-search-query"
            aria-label={
              form.regex
                ? "検索正規表現 (1 行 1 パターン、改行区切り OR)"
                : "検索パターン (空白区切り AND、改行区切り OR)"
            }
            placeholder={
              form.regex
                ? "regular expression\n1 行 1 パターン・改行で OR"
                : 'query words\n空白で AND・改行で OR・"引用句"'
            }
            value={form.query}
            onInput={(e) => setForm({ ...form, query: e.currentTarget.value })}
          />
          <SearchModeToggles
            caseSensitive={form.caseSensitive}
            onToggleCaseSensitive={() => setForm({ ...form, caseSensitive: !form.caseSensitive })}
            regexMode={form.regex}
            onToggleRegex={() => setForm({ ...form, regex: !form.regex })}
          />
        </div>
        <div class="session-search-row">
          <label class="session-search-toggle">
            <input
              type="checkbox"
              checked={form.targetUser}
              onChange={(e) => setForm({ ...form, targetUser: e.currentTarget.checked })}
            />
            user
          </label>
          <label class="session-search-toggle">
            <input
              type="checkbox"
              checked={form.targetAgent}
              onChange={(e) => setForm({ ...form, targetAgent: e.currentTarget.checked })}
            />
            agent
          </label>
        </div>
        <input
          type="text"
          placeholder="cwd words..."
          value={form.cwd}
          onInput={(e) => setForm({ ...form, cwd: e.currentTarget.value })}
        />
        <input
          type="text"
          placeholder="session id (partial)"
          value={form.sid}
          onInput={(e) => setForm({ ...form, sid: e.currentTarget.value })}
        />
        {configDirOptions.length > 1 ? (
          <fieldset class="session-search-config-dirs">
            <legend>config dir</legend>
            {configDirOptions.map((dir) => (
              <label key={dir} class="session-search-toggle">
                <input
                  type="checkbox"
                  checked={form.configDirs.length === 0 || form.configDirs.includes(dir)}
                  onChange={() => toggleConfigDir(dir)}
                />
                {dir}
              </label>
            ))}
          </fieldset>
        ) : null}
        <label class="session-search-row session-search-mtime">
          since
          <input
            type="text"
            placeholder="5d"
            value={form.mtimeWithin}
            onInput={(e) => setForm({ ...form, mtimeWithin: e.currentTarget.value })}
          />
        </label>
        <label class="session-search-row session-search-mtime">
          until
          <input
            type="text"
            placeholder="0"
            value={form.mtimeUntil}
            onInput={(e) => setForm({ ...form, mtimeUntil: e.currentTarget.value })}
          />
        </label>
        <label class="session-search-row session-search-mtime">
          timeout (ms)
          <input
            type="text"
            inputMode="numeric"
            placeholder="3000"
            value={form.timeoutMs}
            onInput={(e) => setForm({ ...form, timeoutMs: e.currentTarget.value })}
          />
        </label>
        <button type="submit" class="session-search-submit" disabled={loading}>
          {loading ? "検索中…" : "検索"}
        </button>
      </form>
      {error ? <p class="session-search-error">{error}</p> : null}
      {result ? (
        <>
          <ul class="session-search-results">
            {result.hits.map((hit) => {
              const bookmark = sessionBookmarkFromHit(hit);
              return (
                <SearchResultRow
                  key={hit.sid}
                  hit={hit}
                  bookmarked={isSessionBookmarked(sessionBookmarks, hit.cwd)}
                  bookmarkable={bookmark !== null}
                  active={hit.sid === currentSid}
                  words={resultWords}
                  onSelect={() => openResult(hit)}
                  onResume={launchAvailable ? () => resumeResult(hit) : undefined}
                  onToggleBookmark={() => {
                    if (bookmark) store.dispatch({ type: "session-bookmarks/toggled", bookmark });
                  }}
                />
              );
            })}
          </ul>
          {result.hits.length === 0 ? <p class="session-search-empty">該当なし</p> : null}
          <p class="session-search-reach">{sessionSearchReachText(result)}</p>
        </>
      ) : null}
    </div>
  );
}
