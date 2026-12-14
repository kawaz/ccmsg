// Line-number file viewer for SessionView, with syntax highlighting for
// recognized extensions (DR-0008 v1 shipped plain-only and deferred
// highlighting to a follow-up issue over bundle-size concerns; see
// highlight.ts for the fine-grained Shiki bundle that unblocked it). Owns
// the fs_read
// round trip for the currently-selected path (component-effect pattern, same
// division of labor as FileTree for fs_list).
import type { ComponentChildren, ComponentProps, JSX } from "preact";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import {
  FS_READ_MAX_BYTES,
  type FsReadResponse,
  type PeerInfo,
  type WorkspaceFolder,
} from "@ccmsg/protocol";
import type { SessionTreeState } from "../store.ts";
import { useApp, useSandboxAvailable } from "../context.ts";
import { openSandboxTab } from "../sandbox-open.ts";
import { useLocationFragment } from "../useNavigationHistory.ts";
import { useResettableState } from "../useKeyedState.ts";
import { useStoreState } from "../useStore.ts";
import { useEffectEvent } from "../useEffectEvent.ts";
import type { Store } from "../useStore.ts";
import type { WsHandle } from "../ws.ts";
import { nextRequestGeneration } from "../request-generation.ts";
import {
  errorMessage,
  isExternalFilePath,
  isImagePath,
  isMarkdownPath,
  isWorkspaceFilePath,
} from "../utils.ts";
import {
  loadFilesView,
  DEFAULT_MARKDOWN_VIEW_MODE,
  resolveMarkdownViewMode,
  resolveMarkdownViewModePersist,
  saveFilesView,
} from "../files-view-store.ts";
import {
  detectLanguage,
  isHighlightEligible,
  tokenizeLines,
  type HighlightSpan,
} from "../highlight.ts";
import {
  alternateLinkReading,
  isRecoverableLinkError,
  previewFilePathCtx,
} from "../filepath-ref.ts";
import { fileHref, type Locator } from "../locator.ts";
import {
  BEFORE_NAVIGATION_EVENT,
  backOrReplace,
  currentEntryId,
  pushNavigation,
} from "../navigation.ts";
import { CopyButton } from "./CopyButton.tsx";
import { ErrorView } from "./ErrorView.tsx";
import {
  readViewerScroll,
  rememberViewerScroll,
  resolveViewerScrollTop,
  VIEWER_SCROLLER_SELECTOR,
} from "../viewer-scroll-store.ts";
import { makeMarkdownPathLinker } from "../filepath-linker.tsx";
import { useJsonStringCopy } from "../useJsonStringCopy.tsx";
import {
  MarkdownView,
  extractTaskStates,
  parseMarkdownDocument,
  type MarkdownTaskError,
  type MarkdownTaskListCtx,
} from "../markdown-view.tsx";
import {
  anchorTaskLine,
  locateTaskOrdinal,
  scanTaskStates,
  taskStatesAlign,
  toggledAnchor,
  toggleTaskLine,
} from "../markdown-task-list.ts";
import {
  highlightRenderedText,
  removeRenderedTextHighlights,
  setRenderedTextCurrent,
} from "../rendered-text-search.ts";
import { loopNextIndex, loopPrevIndex, parseSearchQuery } from "../in-view-search.ts";
import { SearchBar } from "./SearchBar.tsx";
import { CodeEditor } from "./CodeEditor.tsx";
import { toEditorText, toFileText } from "../editor-text.ts";
import {
  clearFileEditDraft,
  loadFileEditDraft,
  saveFileEditDraft,
  updateFileEditDraft,
  type FileEditDraft,
  type FileEditPlace,
} from "../file-edit-drafts.ts";
import { Tabs } from "./Tabs.tsx";
import { SVG_RUN_TITLE, SVG_RUN_UNRENDERABLE } from "./SvgFigure.tsx";
import { peerRepoSlug } from "../peer-location.ts";
import { FileQuoteMarks, type FileView } from "./FileComments.tsx";
import { QUOTABLE_CLASS, quotableAttributes } from "../quotable.ts";
import { SessionCommentsContext } from "./timeline/comment-context.ts";
import { fileAnchorPathOf } from "../file-comment.ts";
import { useScrollHold } from "../useScrollHold.ts";

/** The markdown preview of a file: the document with its outline and section
 * folds, gone to the place the URL names (`…/files?path=…#q1`). The URL's
 * fragment is read here rather than in the viewer, so only a drawn preview
 * follows the history entry for it. */
function MarkdownPreview({
  source,
  taskList,
  pathLinker,
  issueRepo,
}: {
  source: string;
  taskList: ComponentProps<typeof MarkdownView>["taskList"];
  pathLinker: ComponentProps<typeof MarkdownView>["pathLinker"];
  issueRepo: string | undefined;
}) {
  const fragment = useLocationFragment();
  return (
    <MarkdownView
      source={source}
      sourceLines
      tableOfContents
      foldSections
      taskList={taskList}
      pathLinker={pathLinker}
      issueRepo={issueRepo}
      fragment={fragment}
    />
  );
}

function splitLines(content: string): string[] {
  const lines = content === "" ? [] : content.split("\n");
  // Drop the single trailing empty segment a `\n`-terminated file produces —
  // editors don't count "the newline after the last line" as its own line.
  if (lines.length > 0 && lines[lines.length - 1] === "" && content.endsWith("\n")) {
    lines.pop();
  }
  return lines;
}

/** Owns the write behind a preview checkbox click (e.g. QUESTIONS.md
 * arbitration UX).
 *
 * **The click is applied to the view immediately** and the write happens
 * behind it. The earlier design refetched the file on every successful write,
 * which remounted the preview and threw away the scroll position — unusable
 * for ticking several boxes down a long document. Now a toggle patches the
 * cached source in place (`fs/file-patched`), so the only thing that changes
 * on screen is the one checkbox; if the write ultimately fails, that one
 * checkbox is put back and the reason appears *at that item*, which is where
 * the user is looking — a preview banner is off-screen the moment the document
 * is scrolled, so the rollback read as unexplained. The row also flashes once
 * as it reverts, since a checkbox quietly returning to its old state is easy
 * to miss. Failures are per-item (several writes can be in flight), and clear
 * on reload: they describe a disagreement between the view and disk, which is
 * precisely what ↻ resolves. Checkboxes stay clickable throughout: writes are
 * serialized through `queueRef` (one `fs_edit` in flight at a time, in click
 * order) rather than blocked, so a run of quick clicks all land.
 *
 * Each queued write resolves its item against a **freshly read** copy of the
 * file rather than the one the preview was rendered from. The rendered source
 * only supplies the anchor — the clicked item's own source line
 * (`anchorTaskLine`) — and the anchor is re-located in the fresh copy by
 * content (`toggleTaskLine`). That is what lets a click survive the case this
 * feature keeps hitting in practice: docs/QUESTIONS.md is rewritten by AI
 * sessions constantly, and under a whole-file lock every such rewrite turned
 * the user's next click into a conflict — including the reload-and-retry,
 * which raced the next rewrite. Now only a change to *the clicked item itself*
 * is a conflict.
 *
 * The write still goes through the same `fs_edit` optimistic-lock path the
 * 編集 mode's editor (TextFileEditor) uses (same authorization surfaces, same
 * `expected_mtime`/`expected_size` contract), with the lock token taken from
 * the fresh read — so the one thing content-matching cannot see, a write that
 * lands in the gap between this read and this edit, is still refused by the
 * daemon instead of clobbering.
 *
 * Note the cached `mtime`/`size` are deliberately *not* advanced on success.
 * The bytes written are the fresh read's, which may carry other edits the
 * cached view never saw, so the cache is knowingly behind disk — and the
 * 編集 mode's lock must keep reflecting that, or saving from 編集 would
 * clobber those other edits with a token that falsely claims to be current.
 *
 * Interaction is offered only when `findTaskLines`' scan of the source agrees
 * item-for-item with the parsed tree (`taskStatesAlign`); see
 * markdown-task-list.ts for why the two can disagree and why disagreement
 * must fail closed. `truncated` reads are excluded — on the rendered source
 * for the same reason the 編集 button is (the tail isn't in hand, so writing
 * back would truncate the file), and re-checked on the fresh read because the
 * file may have grown past the cap since. */
function useTaskListToggle({
  sid,
  path,
  kind,
  content,
  enabled,
  loadSeq,
}: {
  sid: string;
  path: string;
  kind: "contained" | "external" | "workspace";
  content: string;
  enabled: boolean;
  /** Bumped by the parent every time the file is (re)fetched from the daemon.
   * Failures describe a disagreement between the view and disk, so a reload —
   * the very action every message tells the user to take — has to clear them;
   * leaving them up made a resolved conflict look unresolved. */
  loadSeq: number;
}): { taskList: MarkdownTaskListCtx | undefined } {
  const { store, ws } = useApp();
  // Keyed by the ordinal the failed item occupies *now*, so the message lands
  // on that item's own row. Items are independent: one conflict must not clear
  // another item's message.
  const [errors, setErrors] = useState<ReadonlyMap<number, MarkdownTaskError>>(new Map());
  const seqRef = useRef(0);
  useEffect(() => {
    setErrors(new Map());
  }, [loadSeq, path]);

  // The displayed source as of *now*, not as of the last render: two clicks in
  // one tick must chain, and the second one's anchor has to be taken from the
  // text the first one already produced.
  const contentRef = useRef(content);
  contentRef.current = content;

  // Tail of the write chain. Serializing keeps the reads and writes of two
  // rapid clicks from interleaving — with `fs_edit` overwriting whole files,
  // an interleaved pair would have the second write built on a read taken
  // before the first one landed, silently dropping it.
  const queueRef = useRef<Promise<void>>(Promise.resolve());

  /** Attach a message to one item's row, replacing whatever that row was
   * showing. `seq` advances even for a repeat of the same text so the render
   * remounts and its flash replays. */
  const report = useCallback((ordinal: number, message: string) => {
    seqRef.current += 1;
    const seq = seqRef.current;
    setErrors((prev) => new Map(prev).set(ordinal, { message, seq }));
  }, []);

  const onToggle = useCallback(
    (ordinal: number, from: boolean, to: boolean) => {
      const anchor = anchorTaskLine(contentRef.current, ordinal, from);
      const optimistic = anchor && toggleTaskLine(contentRef.current, anchor, to);
      if (!anchor || !optimistic || !optimistic.ok) {
        // No anchor means the ordinal is the only coordinate we have — but it
        // is also the one the user just clicked, so the message still lands on
        // the right row.
        report(ordinal, "表示中の内容とファイルがずれています。↻ で再読み込みしてください。");
        return;
      }
      // Paint the click now; everything below runs behind the updated view.
      contentRef.current = optimistic.source;
      store.dispatch({ type: "fs/file-patched", sid, path, content: optimistic.source });
      setErrors((prev) => {
        if (!prev.has(ordinal)) return prev;
        const next = new Map(prev);
        next.delete(ordinal);
        return next;
      });

      // Undo touches only this item, located by what it reads like *after* the
      // optimistic flip — so a rollback lands correctly even if the user has
      // toggled other items in the meantime, and never reverts those.
      const rollback = (msg: string) => {
        const undone = toggleTaskLine(contentRef.current, toggledAnchor(anchor, to), from);
        if (!undone.ok) {
          // The item moved on and can no longer be pointed at; report against
          // the click's own ordinal so the message is still somewhere the user
          // was looking rather than nowhere.
          report(ordinal, msg);
          return;
        }
        contentRef.current = undone.source;
        store.dispatch({ type: "fs/file-patched", sid, path, content: undone.source });
        // Re-derive the ordinal from the rolled-back text: other items may have
        // been added or removed since the click, and the message has to sit on
        // the checkbox that just sprang back, not on whoever holds that
        // position now.
        report(locateTaskOrdinal(contentRef.current, anchor) ?? ordinal, msg);
      };

      queueRef.current = queueRef.current
        .then(async () => {
          const read = await (kind === "workspace"
            ? ws.fsReadWorkspace(sid, path)
            : kind === "external"
              ? ws.fsReadExternal(sid, path)
              : ws.fsRead(sid, path));
          if (!read.ok) {
            rollback(read.error.msg);
            return;
          }
          if (read.binary || read.truncated) {
            rollback("ファイルが大きすぎるか、テキストではないため書き込めません。");
            return;
          }
          const edited = toggleTaskLine(read.content, anchor, to);
          if (!edited.ok) {
            rollback(
              edited.reason === "conflict"
                ? "この項目は他のプロセスが変更しました。↻ で再読み込みしてから確認してください。"
                : edited.reason === "ambiguous"
                  ? "同じ内容の項目が複数あり、どれを操作したか特定できません。↻ で再読み込みしてください。"
                  : "この項目はファイルから削除されたか、書き換えられています。↻ で再読み込みしてください。",
            );
            return;
          }
          const res = await ws.fsEdit(sid, path, kind, edited.source, read.mtime, read.size);
          if (!res.ok) {
            rollback(
              res.error.code === "file_conflict"
                ? "他のプロセスがこのファイルを変更しました。↻ で再読み込みしてからやり直してください。"
                : res.error.msg,
            );
          }
        })
        .catch((err) => rollback(errorMessage(err)));
    },
    [store, ws, sid, path, kind, report],
  );

  const onDismissError = useCallback((ordinal: number) => {
    setErrors((prev) => {
      if (!prev.has(ordinal)) return prev;
      const next = new Map(prev);
      next.delete(ordinal);
      return next;
    });
  }, []);

  // Identity is part of MarkdownView's memo key, so it must stay stable
  // across unrelated re-renders or every parent render re-parses the file.
  // `errors` belongs in that key: a new failure has to reach the render, and
  // the map's identity only changes when one actually occurred.
  const taskList = useMemo(
    () => (enabled ? { onToggle, errors, onDismissError } : undefined),
    [enabled, onToggle, errors, onDismissError],
  );
  return { taskList };
}

/** The recovered reading, offered as a link. Derived from the failure itself
 * rather than searched for, so it is stated plainly — and it stays a link
 * rather than a redirect, since sending someone silently to an address they
 * did not ask for is harder to follow than the error was.
 *
 * Rendering `null` when there is no candidate is what lets both error
 * presentations mount it unconditionally. */
function DidYouMeanSuggestion({ sid, candidate }: { sid: string; candidate: string | null }) {
  if (candidate === null) return null;
  return (
    <div class="errorview-suggest">
      <p class="errorview-suggest-label">もしかして:</p>
      <p class="errorview-suggest-item">
        <a href={fileHref(sid, candidate)}>{candidate}</a>
      </p>
      <p class="errorview-suggest-note">
        リンクがリポジトリルート基準で書かれている場合、この位置になります。
      </p>
    </div>
  );
}

/** "Did you mean…" recovery for a link that landed on nothing.
 *
 * A relative markdown link resolves against the document holding it, which is
 * correct but routinely not what the author (usually an AI) meant — writing
 * `docs/x.md` inside `docs/QUESTIONS.md` yields `docs/docs/x.md`. An absolute
 * `/docs/x.md` has the mirror problem: a leading `/` always keeps its
 * filesystem reading, so an author who meant it root-relative lands on
 * nothing, and the documentation reading is what they wanted.
 *
 * This only runs once the target has already failed to open
 * (`isRecoverableLinkError`), and that ordering is what makes the candidate
 * trustworthy rather than a guess: a correctly-written link never reaches here,
 * and each candidate reverses a rebase the resolver itself performed
 * (`alternateLinkReading`). There is one candidate, and nothing else in the
 * tree is searched — a same-named file living elsewhere can never be suggested.
 *
 * It is still **offered, never taken**. Silently redirecting somewhere the
 * user did not ask for is harder to understand than the failure itself, so the
 * derivation earns a link, not a navigation.
 *
 * Returns `null` unless every precondition holds (a `from` hint, a recoverable
 * error, a reading the daemon confirms), so nothing renders in the ordinary
 * case of a genuinely missing file. */
function useDidYouMean({
  sid,
  path,
  from,
  cwd,
  active,
}: {
  sid: string;
  path: string;
  /** The document the link was written in, from the locator's `?from=`. */
  from: string | null;
  /** Session cwd — the tree both readings are recovered against. */
  cwd: string | undefined;
  /** Only probe on an error a wrong reading can explain. */
  active: boolean;
}): string | null {
  const { ws } = useApp();
  const [found, setFound] = useState<string | null>(null);

  useEffect(() => {
    setFound(null);
    if (!active || from === null || path === "") return;
    const lastSlash = from.lastIndexOf("/");
    const candidate = alternateLinkReading(
      path,
      lastSlash === -1 ? "" : from.slice(0, lastSlash),
      cwd,
    );
    if (candidate === null) return;
    // `alternateLinkReading` answers in absolute form and `fs_stat_batch` is an
    // absolute-path op, which reports the viewer-shaped path back.
    let cancelled = false;
    void ws
      .fsStatBatch(sid, [candidate])
      .then((res) => {
        if (cancelled || !res.ok) return;
        // A non-null slot means the daemon will serve it, and carries the
        // viewer-shaped path to link to.
        setFound(res.results[0]?.path ?? null);
      })
      .catch(() => {
        // A failed probe just means no suggestion — never surface it as a
        // second error on top of the 404 the user is already looking at.
      });
    return () => {
      cancelled = true;
    };
  }, [ws, sid, path, from, cwd, active]);

  return found;
}

/** The 編集 a file begins with, from the read it is begun on: the text, the
 * line ending to save it back with, the language to colour it in and the
 * optimistic lock's values are decided from it (DR-0051 §4). */
function draftFromRead(path: string, read: FsReadResponse): FileEditDraft {
  const opened = toEditorText(read.content);
  const lang = detectLanguage(path);
  return {
    text: opened.text,
    lineEnding: opened.lineEnding,
    lang: isHighlightEligible(lang, read.content, false) ? lang : null,
    expectedMtime: read.mtime,
    expectedSize: read.size,
    view: "code",
    place: null,
  };
}

/** Whether `locator` is `path` of session `sid` seen, not edited: the place a
 * 編集 of it was opened from. */
function isFileSeen(locator: Locator, sid: string, path: string): boolean {
  return (
    locator.view === "session" &&
    locator.tab === "files" &&
    locator.sid === sid &&
    locator.path === path &&
    locator.edit !== true
  );
}

/** In-place text-file editor. Uses fs_edit's optimistic-lock contract:
 * `expectedMtime`/`expectedSize` are the ones of the read the 編集 began on
 * (kept in the draft), so if something else touched the file since, the
 * daemon replies `file_conflict` and this component surfaces it as a distinct
 * actionable error (reload the viewer, not just "try again"). The parent owns
 * the read cache — on save success we bubble `onSaved()` so it can trigger the
 * existing refetch path (RefetchButton's `handleRefetch`), which is also what
 * a manual ↻ press does; there's no need for a second store action just for
 * the post-edit case.
 *
 * What it holds is the unsaved 編集 of `path` (file-edit-drafts.ts, DR-0051
 * §9): it opens on the draft as it was left (the text, コード or プレビュー,
 * the choice and the scroll) and keeps the draft up to date, so the 編集 goes
 * on when the screen comes back after another file. */
function TextFileEditor({
  sid,
  path,
  kind,
  draft,
  savedText,
  onCancel,
  onSaved,
  renderPreview,
}: {
  sid: string;
  path: string;
  kind: "contained" | "external" | "workspace";
  /** The draft as it is when the editor opens. Read once: what the editor does
   * next is written back to the draft, not taken from this prop. */
  draft: FileEditDraft;
  /** The file's text as it is saved (the viewer's read, line endings as the
   * editor has them). The 編集 is unsaved while its text differs. */
  savedText: string;
  onCancel: () => void;
  /** The save succeeded. `stillShown`: the 編集's entry is the one shown, as
   * when the save began (not left for another file meanwhile). */
  onSaved: (stillShown: boolean) => void;
  /** 編集中の中身のプレビューを描く。プレビューを出せない種類のファイルは
   * `null` で、「コード | プレビュー」のタブを出さない (DR-0051 §8) */
  renderPreview: ((source: string) => ComponentChildren) | null;
}) {
  const { ws } = useApp();
  // 改行コード・着色の言語・楽観ロックの値は編集を始めた時に決めたもの
  // (DR-0051 §4)。開いている間の再読み込みでは変えない (本文と同じ)。
  const [opened] = useState(draft);
  const [content, setContent] = useState(opened.text);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 未保存の編集 (下書き) は最初の変更で作る。開いただけの編集は下書きを
  // 持たず、閉じると次はその時に読んだ本文から始まる。
  const changeContent = (text: string) => {
    setContent(text);
    if (loadFileEditDraft(sid, path) === null) {
      saveFileEditDraft(sid, path, { ...opened, text, view });
    } else updateFileEditDraft(sid, path, { text });
  };

  // 「コード | プレビュー」(DR-0051 §8)。プレビューの間も編集領域は隠すだけで
  // 作り直さない。選択とスクロールの位置はプレビューへ切り替える時に覚えておき、
  // コードに戻った時に当て直す (プレビューの文字を選ぶと文書の選択が替わる)。
  const [view, setView] = useState<"code" | "preview">(opened.view);
  const placeRef = useRef<EditorPlace | null>(null);
  const selectView = (next: "code" | "preview") => {
    const el = bodyRef.current;
    if (next === view || !el) return;
    if (next === "preview") placeRef.current = editorPlace(el);
    setView(next);
    updateFileEditDraft(sid, path, { view: next });
  };
  useLayoutEffect(() => {
    const place = placeRef.current;
    const el = bodyRef.current;
    if (view !== "code" || place === null || !el) return;
    placeRef.current = null;
    restoreEditorPlace(el, place);
  }, [view]);

  // 編集領域の中の最後の選択。編集の画面が無くなる時 (別のファイルのリンクや
  // ツリーを押した後) には、文書の選択はもう押した所へ移っている。
  const lastChoiceRef = useRef<EditorChoice | null>(null);
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const doc = el.ownerDocument;
    const follow = () => {
      const chosen = editorChoice(el);
      if (chosen !== null) lastChoiceRef.current = chosen;
    };
    doc.addEventListener("selectionchange", follow);
    return () => doc.removeEventListener("selectionchange", follow);
  }, []);

  // 開いた時: 覚えていた位置へ (無ければ先頭にフォーカス)。プレビューで
  // 離れていたら、コードに戻った時に当てる。中身は CodeEditor が先に置いている
  // (子の layout effect が先に走る)。
  // 閉じる時: 位置を未保存の編集に書く。プレビューの間は編集領域が隠れて
  // scrollTop が 0 なので、切り替えた時に覚えた位置を書く。保存・キャンセルで
  // 閉じる時は編集が先に消えていて、何も書かない。
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const place = opened.place === null ? null : editorPlaceAt(el, opened.place);
    if (opened.view === "preview") placeRef.current = place ?? { selection: null, scrollTop: 0 };
    else if (place === null) el.focus();
    else restoreEditorPlace(el, place);
    return () => {
      const left = placeRef.current;
      const chosen = left?.selection ?? lastChoiceRef.current;
      updateFileEditDraft(sid, path, {
        place: {
          selection: chosen === null ? null : choiceOffsets(el, chosen),
          scrollTop: left?.scrollTop ?? el.scrollTop,
        },
      });
    };
  }, [opened, sid, path]);

  async function save(): Promise<void> {
    // Ref guards a rapid double-submit (Cmd+Enter twice / button double click)
    // in a single render — state updates are async so `saving` alone isn't
    // enough.
    if (savingRef.current) return;
    savingRef.current = true;
    // 保存の応答の間に別の場所へ移っていれば、応答の時点で編集を終える遷移を
    // しない (移った先の画面を引き戻さない)。
    const entry = currentEntryId();
    setSaving(true);
    setError(null);
    try {
      const res = await ws.fsEdit(
        sid,
        path,
        kind,
        toFileText(content, opened.lineEnding),
        opened.expectedMtime,
        opened.expectedSize,
      );
      if (res.ok) {
        onSaved(currentEntryId() === entry);
      } else if (res.error.code === "file_conflict") {
        setError(
          "他のプロセスがこのファイルを変更しました。↻ で再読み込みしてからやり直してください。",
        );
      } else {
        setError(res.error.msg);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  // 未保存の変更がある間は、編集の画面の枠の色と見出しの「未保存」で示す
  // (DR-0075)。保存するか元の中身に戻すと消える。
  const unsaved = content !== savedText;
  return (
    <form
      class="file-viewer file-editor"
      data-unsaved={unsaved ? "" : undefined}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <header class="viewer-header file-editor-header">
        <span class="viewer-path">{path}</span>
        {unsaved ? <span class="file-editor-unsaved">未保存</span> : null}
        {renderPreview !== null ? (
          <Tabs
            class="viewer-mode-toggle joined-buttons"
            tabClass="viewer-mode-btn"
            label="表示モード"
            selected={view}
            onSelect={selectView}
            items={[
              { id: "code", label: "コード" },
              { id: "preview", label: "プレビュー" },
            ]}
          />
        ) : null}
        <div class="file-editor-actions">
          <button type="button" onClick={onCancel} disabled={saving}>
            キャンセル
          </button>
          <button type="submit" disabled={saving}>
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </header>
      {error ? <p class="file-editor-error">{error}</p> : null}
      <CodeEditor
        editorRef={bodyRef}
        ariaLabel="ファイル本文"
        initialText={opened.text}
        lang={opened.lang}
        onChange={changeContent}
        onKeyDown={(e) => {
          if (e.metaKey && e.key === "Enter") {
            e.preventDefault();
            void save();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        disabled={saving}
        hidden={view === "preview"}
      />
      {view === "preview" && renderPreview !== null ? (
        <div class="viewer-preview">{renderPreview(content)}</div>
      ) : null}
    </form>
  );
}

/** A choice in the 編集 area, as the document's selection had it (direction
 * included). */
interface EditorChoice {
  anchorNode: Node;
  anchorOffset: number;
  focusNode: Node;
  focusOffset: number;
}

/** The place in the 編集 area a switch to the preview leaves: the choice and
 * the scroll. */
interface EditorPlace {
  selection: EditorChoice | null;
  scrollTop: number;
}

/** The document's choice, when it is in `el`. */
function editorChoice(el: HTMLElement): EditorChoice | null {
  const selection = el.ownerDocument.getSelection();
  const anchorNode = selection?.anchorNode ?? null;
  const focusNode = selection?.focusNode ?? null;
  return selection && anchorNode && focusNode && el.contains(anchorNode) && el.contains(focusNode)
    ? {
        anchorNode,
        anchorOffset: selection.anchorOffset,
        focusNode,
        focusOffset: selection.focusOffset,
      }
    : null;
}

function editorPlace(el: HTMLElement): EditorPlace {
  return { selection: editorChoice(el), scrollTop: el.scrollTop };
}

/** `chosen` as positions in the text of `el` (for a draft, which outlives the
 * area's nodes). Null when its nodes are no longer in `el`. */
function choiceOffsets(el: HTMLElement, chosen: EditorChoice): FileEditPlace["selection"] {
  if (!el.contains(chosen.anchorNode) || !el.contains(chosen.focusNode)) return null;
  const offset = (node: Node, at: number) => {
    const range = el.ownerDocument.createRange();
    range.setStart(el, 0);
    range.setEnd(node, at);
    return range.toString().length;
  };
  return {
    anchor: offset(chosen.anchorNode, chosen.anchorOffset),
    focus: offset(chosen.focusNode, chosen.focusOffset),
  };
}

/** The draft's `place` on the nodes `el` holds now. A position past the end
 * stands at the end. */
function editorPlaceAt(el: HTMLElement, place: FileEditPlace): EditorPlace {
  const at = (offset: number): [Node, number] => {
    const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let left = offset;
    let last: [Node, number] = [el, 0];
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const length = node.nodeValue?.length ?? 0;
      if (left <= length) return [node, left];
      left -= length;
      last = [node, length];
    }
    return last;
  };
  const chosen = place.selection;
  if (chosen === null) return { selection: null, scrollTop: place.scrollTop };
  const [anchorNode, anchorOffset] = at(chosen.anchor);
  const [focusNode, focusOffset] = at(chosen.focus);
  return {
    selection: { anchorNode, anchorOffset, focusNode, focusOffset },
    scrollTop: place.scrollTop,
  };
}

/** Puts the 編集 area back as `place` left it, with the focus in it. The text
 * nodes are the ones the choice was taken on: nothing edits the area while it
 * is hidden. */
function restoreEditorPlace(el: HTMLElement, place: EditorPlace): void {
  el.focus({ preventScroll: true });
  const chosen = place.selection;
  if (chosen && el.contains(chosen.anchorNode) && el.contains(chosen.focusNode)) {
    el.ownerDocument
      .getSelection()
      ?.setBaseAndExtent(
        chosen.anchorNode,
        chosen.anchorOffset,
        chosen.focusNode,
        chosen.focusOffset,
      );
  }
  el.scrollTop = place.scrollTop;
}

function isSvgPath(p: string): boolean {
  return p.toLowerCase().endsWith(".svg");
}

type SvgFileView = "render" | "source";

/**
 * 「描画 | ソース | 実行」of an `.svg` file (DR-0067 §1). 描画 is the image
 * (`/fs-serve` through `<img>`, scripts inert), ソース the file's text in the
 * ordinary text viewer. 実行 is not a view but an action: it opens the file's
 * `sandbox_grant` URL in a new tab exactly as SandboxActions' preview does, and
 * leaves the selection where it was. It is drawn only when hello reported
 * `sandbox_available`, and cannot be pressed while the image fails to load.
 * ソース cannot be pressed for a file the daemon read as binary (its text is
 * not sent), and says so.
 */
function SvgFileTabs({
  sid,
  path,
  kind,
  view,
  onView,
  unrenderable,
  binary,
}: {
  sid: string;
  path: string;
  kind: "contained" | "external" | "workspace";
  view: SvgFileView;
  onView: (view: SvgFileView) => void;
  unrenderable: boolean;
  binary: boolean;
}): JSX.Element {
  const { ws } = useApp();
  const available = useSandboxAvailable();
  const [error, setError] = useState<string | null>(null);
  const run = () => {
    setError(null);
    openSandboxTab(
      () => ws.sandboxGrant(sid, path, kind),
      (granted) => granted.url,
      setError,
    );
  };
  return (
    <>
      <Tabs
        class="viewer-mode-toggle joined-buttons"
        tabClass="viewer-mode-btn"
        label="表示モード"
        selected={view}
        onSelect={(id) => (id === "run" ? run() : onView(id))}
        items={[
          { id: "render", label: "描画" },
          binary
            ? {
                id: "source",
                label: "ソース",
                title: "このファイルはバイナリなのでソースを表示できない",
                disabled: true,
              }
            : { id: "source", label: "ソース" },
          ...(available
            ? [
                {
                  id: "run" as const,
                  label: "実行",
                  title: unrenderable ? SVG_RUN_UNRENDERABLE : SVG_RUN_TITLE,
                  disabled: unrenderable,
                },
              ]
            : []),
        ]}
      />
      {error ? <span class="viewer-banner">{error}</span> : null}
    </>
  );
}

function isHtmlPath(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

/**
 * Sandbox-origin affordances (DR-0030 §7.2): render an HTML file as HTML, or
 * download any file raw. Both need a MIME type the same-origin `/fs-serve`
 * deliberately refuses to emit, so both go through a `sandbox_grant` URL on a
 * different eTLD+1 and open in a new tab — the separate tab makes "this is
 * untrusted content on another origin" visible, which an iframe would hide.
 *
 * Renders nothing at all unless hello reported `sandbox_available`: a daemon
 * with no sandbox domain in front of it would fail every click, and the house
 * rule is to omit the control rather than show one that can only error. The
 * tab opens as sandbox-open.ts says.
 */
function SandboxActions({
  sid,
  path,
  kind,
}: {
  sid: string;
  path: string;
  kind: "contained" | "external" | "workspace";
}): JSX.Element | null {
  const { ws } = useApp();
  const available = useSandboxAvailable();
  const [error, setError] = useState<string | null>(null);
  if (!available) return null;

  const open = (download: boolean) => {
    setError(null);
    openSandboxTab(
      () => ws.sandboxGrant(sid, path, kind),
      (granted) => (download ? `${granted.url}?dl=1` : granted.url),
      setError,
    );
  };

  return (
    <>
      {isHtmlPath(path) ? (
        <button
          type="button"
          class="viewer-sandbox-btn"
          title="別 origin の新しいタブで HTML として表示する"
          onClick={() => open(false)}
        >
          HTML として開く
        </button>
      ) : null}
      <button
        type="button"
        class="viewer-sandbox-btn"
        title="別 origin 経由でこのファイルをそのままダウンロードする"
        onClick={() => open(true)}
      >
        生ダウンロード
      </button>
      {error ? <span class="viewer-banner">{error}</span> : null}
    </>
  );
}

/** One read of `path` into the session's cached file, tagged with a fresh
 * request generation (request-generation.ts) so the reducer drops the answer
 * if a read of another path — or a later read of this one — started
 * meanwhile.
 *
 * Three-way op selection for the path:
 * - relative → fs_read (DR-0008 containment root)
 * - absolute, under a workspace folder → fs_read_workspace (DR-0026
 *   directory-prefix allowlist)
 * - absolute, not under a workspace folder → fs_read_external (DR-0024
 *   exact-file allowlist)
 * Workspace check happens first because a workspace folder root can sit
 * anywhere on the filesystem and a transcript may also have Read'd a file
 * under that same root; in that case the workspace op is the correct
 * affordance (directory browsing works, touched_files stays as the
 * per-file safety net when the folder isn't listed as a workspace). */
function readFileIntoStore(
  store: Store,
  ws: WsHandle,
  sid: string,
  path: string,
  workspaceFolders: readonly WorkspaceFolder[],
): void {
  const generation = nextRequestGeneration();
  store.dispatch({ type: "fs/file-loading", sid, path, generation });
  void (
    isWorkspaceFilePath(path, workspaceFolders)
      ? ws.fsReadWorkspace(sid, path)
      : isExternalFilePath(path)
        ? ws.fsReadExternal(sid, path)
        : ws.fsRead(sid, path)
  )
    .then((res) => {
      if (res.ok) store.dispatch({ type: "fs/file-loaded", sid, path, generation, response: res });
      else
        store.dispatch({
          type: "fs/file-loaded",
          sid,
          path,
          generation,
          error: res.error.msg,
          errorCode: res.error.code,
        });
    })
    .catch((err) => {
      store.dispatch({ type: "fs/file-loaded", sid, path, generation, error: errorMessage(err) });
    });
}

export function FileViewer({
  sid,
  tree,
  peer,
  workspaceFolders,
}: {
  sid: string;
  tree: SessionTreeState;
  /** Source of the session's containment root (`repo_root ?? cwd`, matching
   * the daemon's `resolveRoot`), needed to turn the viewer's root-relative
   * path into the absolute anchor a markdown preview's relative links resolve
   * against. `undefined` (peer row not yet delivered) simply disables link
   * resolution for that render. */
  peer: PeerInfo | undefined;
  /** DR-0026 allowlist used to pick fs_read_workspace over fs_read_external
   * for absolute paths reachable through a `.code-workspace` folder. */
  workspaceFolders: readonly WorkspaceFolder[];
}) {
  const { store, ws } = useApp();
  const connStatus = useStoreState(store, (s) => s.connStatus);
  const path = tree.selectedPath;
  const selectedLineRange = tree.selectedLineRange;
  const selectedLineRef = useRef<HTMLDivElement | null>(null);
  const jsonCopy = useJsonStringCopy();
  const file = tree.file;
  const res = file?.response;
  // The effects below react to these values, not to the objects carrying
  // them: the store replaces `tree` / `file` on unrelated updates.
  const selectedStart = selectedLineRange?.start;
  const selectedEnd = selectedLineRange?.end;
  const hasLineRange = selectedStart !== undefined;
  const content = res?.content;
  const binary = res?.binary;
  const filePath = file?.path;

  useEffect(() => {
    if (!hasLineRange || content === undefined || binary) return;
    const frame = requestAnimationFrame(() =>
      selectedLineRef.current?.scrollIntoView({ block: "center" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [path, hasLineRange, selectedStart, selectedEnd, content, binary]);

  // Fetch whenever the locator points at a path this session hasn't already
  // loaded/attempted. Keyed by `file?.path` (not just presence of `file`) so
  // navigating from file A to file B re-fetches, but re-visiting the same
  // path (e.g. duplicate hashchange) does not. Gated on connStatus so a
  // direct `#s<sid>:<path>` link opened before the WS handshake completes
  // doesn't race ws.send() (rejects synchronously while not open, see
  // ws.ts) — the "読み込み中…" fallback below just holds until connStatus
  // flips to "connected", which re-evaluates this effect via the dep list.
  // Counts fetches of this viewer's file from the daemon (initial load, path
  // switch, and every ↻ / post-save refetch). Consumers that cache a judgement
  // about "the view vs disk" — task-list write failures — reset on it, since a
  // reload is exactly what resolves such a disagreement.
  const [loadSeq, setLoadSeq] = useState(0);

  useEffect(() => {
    if (!path) return;
    if (filePath === path) return;
    if (connStatus !== "connected") return;
    setLoadSeq((n) => n + 1);
    readFileIntoStore(store, ws, sid, path, workspaceFolders);
  }, [sid, path, filePath, connStatus, workspaceFolders, store, ws]);

  // Highlighting is a separate, best-effort layer on top of the plain lines
  // rendered below: `tokenize()` is async, so this starts as `null` (plain
  // text shown immediately) and swaps in colored spans once ready, keyed by
  // path so a fast file-to-file switch can't paint highlights for the
  // previous file over the new one.
  const lang = path ? detectLanguage(path) : null;
  const highlightEligible = res != null && isHighlightEligible(lang, res.content, res.binary);
  const [highlighted, setHighlighted] = useState<{ path: string; lines: HighlightSpan[][] } | null>(
    null,
  );

  // Markdown preview toggle: only offered for .md / .markdown paths
  // (isMarkdownPath). A session that has not toggled it yet opens markdown in
  // preview (DEFAULT_MARKDOWN_VIEW_MODE). HTML preview is deliberately not
  // implemented (see comment on the toggle-button block below).
  //
  // 復元規則: record.viewMode を per-sid の markdown 表示モード記憶として扱い、
  // markdown を開くたびに saved.viewMode を復元する (resolveMarkdownViewMode)。
  // 非 markdown (.ts 等) を挟んでも record.viewMode を "code" で上書きせず継承する
  // (resolveMarkdownViewModePersist) ことで、A(preview) → B → A で戻っても
  // コードビューへ落ちないようにする。同じ effect 内で復元値を含めた確定値を
  // 保存し、初期値 "code" が保存済み preview を上書きする race を防ぐ。
  const [viewMode, setViewMode] = useState<"code" | "preview">(DEFAULT_MARKDOWN_VIEW_MODE);
  // 描画 / ソース of an .svg file (DR-0067 §1). Back to 描画 whenever the
  // file changes (another path, another session), going back included; not
  // saved anywhere.
  const [svgView, setSvgView] = useResettableState<SvgFileView>([sid, path], () => "render");
  // The load (`path:loadSeq`) whose image failed: its 実行 cannot be pressed.
  // Every fetch of the file (↻, a save) is a new load, so its image is drawn
  // again and judged again, whatever its size.
  const [svgBrokenKey, setSvgBrokenKey] = useState<string | null>(null);
  // 編集 swaps the read-only line list for the code editor (CodeEditor). The
  // file is open in its 編集 while the URL says so (`?edit=true`, DR-0075):
  // 編集 pushes that URL and 保存 / キャンセル leave it. What has been typed
  // is the unsaved 編集 (file-edit-drafts.ts, DR-0051 §9), made on the first
  // change, kept when the 編集 is left by 戻る or another file, and taken up
  // again by 進む or 編集. The drafts live outside the component, so this one
  // renders again itself when it ends one.
  const [, setDraftsSeen] = useState(0);
  const draftsChanged = () => setDraftsSeen((n) => n + 1);
  const draft = path === null ? null : loadFileEditDraft(sid, path);
  const editRequested = tree.selectedEdit;
  // With no unsaved 編集 of the file, the 編集 begins from the file as read,
  // when it can be edited (read whole, not binary).
  const editorDraft =
    !editRequested || path === null
      ? null
      : (draft ??
        (res !== undefined && !res.binary && !res.truncated ? draftFromRead(path, res) : null));
  const editing = editorDraft !== null;
  const markdownEligible = path != null && isMarkdownPath(path);

  // Preview task-list interaction. Both hooks run unconditionally (hook-order
  // rule) and collapse to `undefined` for every file that isn't an
  // interactively-editable markdown preview.
  const previewSource = markdownEligible && res && !res.binary ? res.content : null;
  const taskListEnabled = useMemo(() => {
    if (previewSource === null || res?.truncated) return false;
    const scanned = scanTaskStates(previewSource);
    if (scanned.length === 0) return false;
    return taskStatesAlign(scanned, extractTaskStates(parseMarkdownDocument(previewSource)));
  }, [previewSource, res?.truncated]);
  // Markdown links in the preview resolve against the *previewed file's own
  // directory* (markdown convention, see `previewFilePathCtx`) rather than the
  // session cwd that message bodies use.
  const previewLinkCtx = useMemo(
    () =>
      markdownEligible && path !== null
        ? previewFilePathCtx(sid, path, peer?.repo_root ?? peer?.cwd)
        : undefined,
    [markdownEligible, sid, path, peer?.repo_root, peer?.cwd],
  );
  // No existence probe: link targets resolve synchronously so they are
  // clickable the moment the preview renders.
  const previewPathLinker = useMemo(() => makeMarkdownPathLinker(previewLinkCtx), [previewLinkCtx]);
  const taskToggle = useTaskListToggle({
    sid,
    path: path ?? "",
    kind: isWorkspaceFilePath(path ?? "", workspaceFolders)
      ? "workspace"
      : isExternalFilePath(path ?? "")
        ? "external"
        : "contained",
    content: previewSource ?? "",
    enabled: taskListEnabled && path != null,
    loadSeq,
  });

  // Hooks run unconditionally (hook-order rule); the probe itself is gated on
  // `active`, so this is inert for every load that isn't a 404 from a link.
  const didYouMean = useDidYouMean({
    sid,
    path: path ?? "",
    from: tree.selectedFrom,
    cwd: peer?.cwd,
    active: file?.status === "error" && isRecoverableLinkError(file.errorCode),
  });

  useEffect(() => {
    if (path === null) return;
    const saved = loadFilesView(sid);
    // 行範囲付きで開かれたら記憶より code を優先する (指定行は code ビューに
    // しか存在しない)。記憶自体は書き換えない — resolveMarkdownViewModePersist
    // 参照。
    const restored = resolveMarkdownViewMode(saved, path, hasLineRange);
    setViewMode(restored);
    saveFilesView(sid, {
      path,
      viewMode: resolveMarkdownViewModePersist(saved, path, restored, hasLineRange),
    });
  }, [sid, path, hasLineRange, selectedStart, selectedEnd]);
  // viewMode のユーザ操作は state 更新と同時に record へ書く (effect 監視
  // でなく操作起点 — 復元由来の setViewMode と書き込みが交錯しないように)。
  // toggle は markdown ファイルでしか render されない (markdownEligible 判定、
  // FileViewer 本体) ので、ここで書く viewMode は必ず「markdown モードの
  // last choice」の意味論を満たす。
  const selectViewMode = (mode: "code" | "preview") => {
    setViewMode(mode);
    if (path !== null) saveFilesView(sid, { path, viewMode: mode });
  };

  // Comments on a quote in this file (DR-0062 §3, §12): the path a comment
  // names it by, and the view's element a choice is made in (the source's
  // <pre>, the preview's box), read off the DOM after each render. The
  // element is marked as one a quote is chosen in (quotable.ts).
  const commentHost = useContext(SessionCommentsContext);
  const commentPath =
    path === null ? null : fileAnchorPathOf(path, commentHost?.root, commentHost?.cwd);
  const quotableMark = commentPath === null ? "" : ` ${QUOTABLE_CLASS}`;
  const quotableOf = (view: FileView): Record<string, string> =>
    commentPath === null ? {} : quotableAttributes({ kind: "file", path: commentPath, view });
  const [sourceRegion, setSourceRegion] = useState<Element | null>(null);
  const [previewRegion, setPreviewRegion] = useState<Element | null>(null);
  // The elements come and go with what the viewer shows: the file, its
  // content, the view, the 編集 mode.
  useLayoutEffect(() => {
    setSourceRegion(viewerRef.current?.querySelector(":scope > pre.viewer-body") ?? null);
    setPreviewRegion(viewerRef.current?.querySelector(":scope > .viewer-preview") ?? null);
  }, [path, res, editing, viewMode, markdownEligible]);
  // 「コメントした場所へ」 of a comment on this file (§13): its view is shown
  // (the quote is found again and brought into view by FileQuoteMarks). It
  // is chosen whatever view this render shows: the viewer that comes up for
  // it (the Files tab opened from the Timeline) restores the view it last
  // had in the same commit, after this render, so comparing with this
  // render's view would leave the restored one.
  const revealAsked = commentHost?.reveal ?? null;
  const revealRecord = useStoreState(store, (s) =>
    revealAsked === null ? undefined : s.comments.get(sid)?.get(revealAsked.value),
  );
  const revealView =
    revealRecord?.author === "user" &&
    revealRecord.anchor.kind === "file" &&
    revealRecord.anchor.path === commentPath
      ? revealRecord.anchor.view
      : null;
  const showRevealView = useEffectEvent((view: "source" | "preview") => {
    if (markdownEligible) selectViewMode(view === "preview" ? "preview" : "code");
  });
  useEffect(() => {
    if (revealView !== null) showRevealView(revealView);
  }, [revealAsked, revealView]);

  // ── スクロール位置の history entry 単位の記憶 / 復元 ──
  // スクロールするのは root ではなく中身側 (VIEWER_SCROLLER_SELECTOR)。
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const scroller = (): HTMLElement | null =>
    viewerRef.current?.querySelector<HTMLElement>(VIEWER_SCROLLER_SELECTOR) ?? null;
  // 戻ってきた時の位置を保つ (下の復元)。中身の要素は表示の切り替えで差し替わる
  // ので、commit のたびにその時の要素へ付け直す。
  const viewerHold = useScrollHold({
    get current() {
      return scroller();
    },
  });
  // 「離れる直前」= navigate イベントの発火時に、まだ現在の entry が
  // currentEntry である間に記録する (navigation.ts が intercept の前に
  // BEFORE_NAVIGATION_EVENT を投げる)。
  useEffect(() => {
    if (path === null) return;
    const capture = () => {
      const el = scroller();
      const key = window.navigation.currentEntry?.key;
      if (!el || !key) return;
      rememberViewerScroll(key, { path, top: el.scrollTop });
    };
    window.addEventListener(BEFORE_NAVIGATION_EVENT, capture);
    return () => window.removeEventListener(BEFORE_NAVIGATION_EVENT, capture);
  }, [path]);

  // 復元。back/forward で戻ってきた entry にだけ記録があるので、新規遷移
  // (= 新しい key) は自動的に素通りして従来どおり先頭から表示される。
  // 内容が描かれた後の layout effect なので、ペイント前に位置が決まる。
  // 「この entry でこの path は復元済み」の印。復元は 1 訪問につき 1 回だけ
  // — 記録は離脱時にしか更新されないので、滞在中の再レンダ (再取得 /
  // モード切替) で当て直すと、ユーザがその後に動かした位置を古い記録で
  // 引き戻してしまう。
  const visitRef = useRef<string | null>(null);
  const restoredRef = useRef(false);
  useLayoutEffect(() => {
    const el = scroller();
    const key = window.navigation.currentEntry?.key;
    if (!el || !key || path === null) return;
    // 「同じ entry の同じ path を見続けている」間だけ印を保つ。別の entry /
    // path を経由して戻ってきたら別の訪問なので、印は落として復元し直す
    // (= Back → Forward → Back の 2 周目も効く)。
    const visit = `${key}|${path}`;
    if (visitRef.current !== visit) {
      visitRef.current = visit;
      restoredRef.current = false;
    }
    if (restoredRef.current) return;
    const target = resolveViewerScrollTop(readViewerScroll(key), path, hasLineRange);
    if (target === null) return;
    restoredRef.current = true;
    // 復元は移動ではなく初期位置なので一瞬で当てる (保持の既定、`.viewer-preview`
    // の scroll-behavior: smooth に依らない)。markdown preview は画像や埋め込みの
    // 読み込みで後から高さが伸び、伸びる前の代入は末尾側でクランプされるので、
    // 保持 (useScrollHold) で中身が伸び縮みするたびに当て直し、読み手が自分で
    // 動かしたら手放す。保つ「要素」は中身の要素そのもので、位置は記録した値。
    viewerHold.toElement(el, () => target);
    return () => viewerHold.release();
  }, [
    path,
    filePath,
    file?.status,
    content,
    viewMode,
    hasLineRange,
    selectedStart,
    selectedEnd,
    viewerHold,
  ]);
  useEffect(() => {
    if (!highlightEligible || content === undefined || !lang || !path) return;
    let cancelled = false;
    void tokenizeLines(content, lang).then((lines) => {
      if (!cancelled) setHighlighted({ path, lines });
    });
    return () => {
      cancelled = true;
    };
  }, [highlightEligible, content, lang, path]);

  // In-view search (DR-0022 Phase 1): plain content lines (not highlighted
  // spans — see the "showPreview"/render block below for why search
  // deliberately bypasses Shiki tokens while a query is active) computed
  // early so this and the hooks below can run unconditionally before the
  // early-return guards further down (rules-of-hooks).
  const searchLines = useMemo(
    () => (content !== undefined && !binary ? splitLines(content) : []),
    [content, binary],
  );
  const [searchQueryText, setSearchQueryText] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const parsedSearch = useMemo(
    () =>
      parseSearchQuery(searchQueryText, { caseSensitive: searchCaseSensitive, regex: searchRegex }),
    [searchQueryText, searchCaseSensitive, searchRegex],
  );
  // Which line indices (0-based, into searchLines) satisfy the query's AND
  // filter, in document order — this is the "M" in "[N/M]" and the order
  // ↑/↓ nav walks (DR-0022 §2.2).
  const [matchingLineIndices, setMatchingLineIndices] = useState<number[]>([]);
  // A fresh search (new query text, toggle flip, or file switch) always
  // starts back at the first match — there is no meaningful "keep the old
  // position" once the match set itself has changed. The reset key is "the
  // query changed", not the match array's identity.
  const [searchCurrentIndex, setSearchCurrentIndex] = useResettableState<number>(
    [searchQueryText, searchCaseSensitive, searchRegex, path],
    () => (matchingLineIndices.length > 0 ? 1 : 0),
  );
  useEffect(() => {
    setSearchCurrentIndex((current) => {
      if (matchingLineIndices.length === 0) return 0;
      if (current <= 0) return 1;
      return Math.min(current, matchingLineIndices.length);
    });
  }, [matchingLineIndices.length, setSearchCurrentIndex]);
  const searchLineRefs = useRef(new Map<number, HTMLDivElement>());
  const registerSearchLineRef = useCallback((i: number, el: HTMLDivElement | null) => {
    if (el) searchLineRefs.current.set(i, el);
    else searchLineRefs.current.delete(i);
  }, []);
  useEffect(() => {
    // The registry Map itself is never replaced, only mutated, so the cleanup
    // clears whatever is registered when it runs.
    const lineElements = searchLineRefs.current;
    const matched: number[] = [];
    for (let i = 0; i < searchLines.length; i += 1) {
      const container = lineElements.get(i);
      const line = container?.matches(".viewer-preview")
        ? container
        : container?.querySelector<HTMLElement>(".viewer-text");
      if (!line) continue;
      if (parsedSearch.words.length === 0 || parsedSearch.hasError) {
        removeRenderedTextHighlights(line);
        continue;
      }
      const isMatch = highlightRenderedText(line, parsedSearch.words, () => {
        const position = matched.indexOf(i);
        if (position >= 0) setSearchCurrentIndex(position + 1);
      });
      if (isMatch) matched.push(i);
    }
    const currentLine = searchCurrentIndex > 0 ? matched[searchCurrentIndex - 1] : undefined;
    for (const [i, container] of lineElements) {
      const text = container.matches(".viewer-preview")
        ? container
        : container.querySelector<HTMLElement>(".viewer-text");
      if (text) setRenderedTextCurrent(text, i === currentLine);
    }
    setMatchingLineIndices((current) =>
      current.length === matched.length && current.every((line, i) => line === matched[i])
        ? current
        : matched,
    );
    return () => {
      for (const line of lineElements.values()) {
        const text = line.matches(".viewer-preview")
          ? line
          : line.querySelector<HTMLElement>(".viewer-text");
        if (text) removeRenderedTextHighlights(text);
      }
    };
  }, [
    searchLines,
    parsedSearch,
    matchingLineIndices,
    highlighted,
    searchCurrentIndex,
    setSearchCurrentIndex,
  ]);
  function scrollToMatch(oneBasedIdx: number) {
    const lineIdx = matchingLineIndices[oneBasedIdx - 1];
    if (lineIdx === undefined) return;
    searchLineRefs.current.get(lineIdx)?.scrollIntoView({ block: "center" });
  }
  // ↑/↓ move + scroll (DR-0022 §2.2); clicking a highlight only updates the
  // index (see the <mark onClick> below) — the loop wrap itself is the shared
  // pure helper also used by Timeline's in-view search.
  function searchPrev() {
    const next = loopPrevIndex(searchCurrentIndex, matchingLineIndices.length);
    setSearchCurrentIndex(next);
    scrollToMatch(next);
  }
  function searchNext() {
    const next = loopNextIndex(searchCurrentIndex, matchingLineIndices.length);
    setSearchCurrentIndex(next);
    scrollToMatch(next);
  }

  // 開いているファイルを強制再取得する。fs_read は別プロセスによる更新を
  // 自動検知しない (DR-0008 は push notify を持たない) ため、↻ ボタンで明示的に
  // 現 path を再取得する。path 不変で content だけ更新したいので useEffect の
  // deps 経由ではなく、通常の path 遷移と同じ readFileIntoStore を直接呼び
  // reducer / state 遷移の一貫性を保つ。
  const canRefetch = path != null && connStatus === "connected";
  const handleRefetch = () => {
    if (!canRefetch) return;
    setLoadSeq((n) => n + 1);
    readFileIntoStore(store, ws, sid, path, workspaceFolders);
  };
  const RefetchButton = () =>
    canRefetch ? (
      <button
        type="button"
        class="viewer-refetch"
        aria-label="ファイルを再取得"
        title="ファイルを再取得"
        onClick={handleRefetch}
      >
        {"↻"}
      </button>
    ) : null;

  if (!path) {
    return (
      <div class="file-viewer">
        <p class="viewer-empty">ファイルを選んでください</p>
      </div>
    );
  }

  if (!file || file.path !== path || file.status === "loading") {
    return (
      <div class="file-viewer">
        <p class="viewer-loading">読み込み中…</p>
      </div>
    );
  }

  if (file.status === "error") {
    // Three ways a file can fail to open, told apart by glyph and words rather
    // than by three different layouts. Following a markdown
    // link to a file that isn't there is a normal outcome — links no longer
    // verify their target first — so it reads as a 404 rather than as a raw
    // daemon string; a path outside what this session may read is a 403, which
    // is a different fact and says so; anything else is an actual failure and
    // keeps the daemon's own words. The "did you mean" recovery is offered on
    // all three, since a mis-read leading-`/` link lands on the second.
    const notFound = file.errorCode === "not_found";
    const forbidden = file.errorCode === "path_forbidden";
    return (
      <div class="file-viewer">
        <header class="viewer-header">
          <span class="viewer-path">{path}</span>
          <RefetchButton />
        </header>
        <ErrorView
          mark={notFound ? "404" : forbidden ? "403" : "!"}
          tone={notFound || forbidden ? "muted" : "danger"}
          title={
            notFound
              ? "このファイルはありません"
              : forbidden
                ? "このファイルは開けません"
                : "このファイルを読み込めませんでした"
          }
          detail={notFound || forbidden ? path : file.error}
          hint={
            notFound
              ? "左のファイル一覧から選び直してください。移動・削除された可能性があります。"
              : forbidden
                ? "このセッションが読める範囲の外にあります。左のファイル一覧から選び直してください。"
                : "上の ↻ で読み直せます。"
          }
        >
          <DidYouMeanSuggestion sid={sid} candidate={didYouMean} />
        </ErrorView>
      </div>
    );
  }

  if (!res) return null; // unreachable: status "loaded" always carries a response (store.ts invariant)

  // Image extensions get inline <img> preview regardless of the daemon's
  // binary-sniff verdict: PNG/JPEG/… trip the NUL-byte sniff (res.binary=true,
  // content dropped) while SVG is UTF-8 text (res.binary=false). Serving via
  // the /fs-serve HTTP endpoint sidesteps both the 512 KiB fs_read cap and
  // the base64 blow-up a data: URL would need. SVG is deliberately rendered
  // through <img src> (not inline in the DOM) so SVG-embedded <script> stays
  // inert (browsers do not execute scripts inside SVG loaded as an image).
  // Which authorization surface this path belongs to — the same three-way
  // choice the read/edit paths make, hoisted so the sandbox affordances in
  // every branch's header agree with it.
  const viewerKind = isWorkspaceFilePath(path, workspaceFolders)
    ? "workspace"
    : isExternalFilePath(path)
      ? "external"
      : "contained";
  const svgFile = isSvgPath(path);
  // One per load of the file: a new fetch draws the image again.
  const imageKey = `${path}:${loadSeq}`;
  const svgTabs = svgFile ? (
    <SvgFileTabs
      sid={sid}
      path={path}
      kind={viewerKind}
      view={svgView}
      onView={setSvgView}
      unrenderable={svgBrokenKey === imageKey}
      binary={res.binary}
    />
  ) : null;
  // An .svg on ソース falls through to the text viewer below.
  const imageMode = isImagePath(path) && !(svgFile && svgView === "source");
  if (imageMode) {
    const kind = viewerKind;
    const src = `/fs-serve?sid=${encodeURIComponent(sid)}&path=${encodeURIComponent(path)}&kind=${kind}`;
    return (
      <div class="file-viewer">
        <header class="viewer-header">
          <span class="viewer-path">{path}</span>
          <span class="viewer-banner">画像 ({res.size.toLocaleString()} bytes)</span>
          {svgTabs}
          <SandboxActions sid={sid} path={path} kind={kind} />
          <RefetchButton />
        </header>
        <div class="viewer-image-wrap">
          <img
            class="viewer-image"
            src={src}
            alt={path}
            // Force reload on ↻ refetch: each load of the file keys a new
            // <img>, so a fix that keeps the file's size is drawn too.
            key={imageKey}
            onError={svgFile ? () => setSvgBrokenKey(imageKey) : undefined}
          />
        </div>
      </div>
    );
  }

  if (res.binary) {
    return (
      <div class="file-viewer">
        <header class="viewer-header">
          <span class="viewer-path">{path}</span>
          {svgTabs}
          <SandboxActions sid={sid} path={path} kind={viewerKind} />
          <RefetchButton />
        </header>
        <p class="viewer-binary">バイナリファイル ({res.size.toLocaleString()} bytes)</p>
      </div>
    );
  }

  if (editorDraft !== null) {
    // 保存・キャンセルで編集を終える: 編集を開いた元 (同じファイルの閲覧) へ戻る。
    // 元が無ければ (編集の URL を直接開いた) 閲覧の URL に置き換える (DR-0075)。
    const leaveEdit = () =>
      backOrReplace(
        (previous) => isFileSeen(previous, sid, path),
        fileHref(sid, path, { section: tree.selectedSection }),
      );
    return (
      <TextFileEditor
        // One editor per file: another file's 編集 opens on its own draft.
        key={`${sid}\n${path}`}
        sid={sid}
        path={path}
        kind={viewerKind}
        draft={editorDraft}
        savedText={toEditorText(res.content).text}
        onCancel={() => {
          clearFileEditDraft(sid, path);
          draftsChanged();
          leaveEdit();
        }}
        onSaved={(stillShown) => {
          clearFileEditDraft(sid, path);
          draftsChanged();
          handleRefetch();
          if (stillShown) leaveEdit();
        }}
        // 見る時のプレビューと同じ描画。チェックボックスは押せない (押すと
        // ファイルに書くので、編集中の中身と食い違う)
        renderPreview={
          markdownEligible
            ? (source) => (
                <MarkdownPreview
                  source={source}
                  taskList={undefined}
                  pathLinker={previewPathLinker}
                  issueRepo={peer ? peerRepoSlug(peer) : undefined}
                />
              )
            : null
        }
      />
    );
  }

  const lines = searchLines;
  const highlightedLines = highlighted && highlighted.path === path ? highlighted.lines : null;
  const showPreview = markdownEligible && viewMode === "preview";
  return (
    <div class="file-viewer" ref={viewerRef}>
      <header class="viewer-header">
        <span class="viewer-path">{path}</span>
        {res.truncated ? (
          <span class="viewer-banner">
            先頭 {Math.floor(FS_READ_MAX_BYTES / 1024)}KB のみ表示 (全 {res.size.toLocaleString()}{" "}
            bytes)
          </span>
        ) : null}
        <SearchBar
          words={parsedSearch.words}
          queryText={searchQueryText}
          onQueryChange={setSearchQueryText}
          caseSensitive={searchCaseSensitive}
          onToggleCaseSensitive={() => setSearchCaseSensitive((v) => !v)}
          regexMode={searchRegex}
          onToggleRegex={() => setSearchRegex((v) => !v)}
          matchCount={matchingLineIndices.length}
          currentIndex={searchCurrentIndex}
          onPrev={searchPrev}
          onNext={searchNext}
          hasError={parsedSearch.hasError}
        />
        {/* Preview/Code toggle: rendered only for markdown-eligible paths
         * (isMarkdownPath) so non-markdown files don't get a dead button.
         * Deliberately not offered for .html (security scope: shipping raw
         * innerHTML in the same origin as the daemon UI is unsafe; HTML
         * viewing goes through SandboxActions in a separate-origin tab). */}
        {markdownEligible ? (
          <Tabs
            class="viewer-mode-toggle joined-buttons"
            tabClass="viewer-mode-btn"
            label="表示モード"
            selected={viewMode}
            onSelect={selectViewMode}
            items={[
              { id: "code", label: "コード" },
              { id: "preview", label: "プレビュー" },
            ]}
          />
        ) : null}
        {svgTabs}
        {/* ファイル本文全体をコピーする。truncated の時は先頭しか手元に無く、
         * 全体のつもりで一部だけコピーしてしまうのを防ぐため隠す (「編集」と同条件)。 */}
        {!res.truncated ? <CopyButton value={res.content} label="ファイルの本文" /> : null}
        {/* 「編集」: 現在のテキスト内容を CodeEditor で開いて fs_edit で上書きする。
         * truncated (先頭 512KB のみ取得済) の時は末尾が手元にないため隠して
         * 誤保存による切り詰めを防ぐ。コード表示・プレビュー表示のどちらからでも
         * 押せ、編集は常にコード表示から始まる (DR-0051 §8)。 */}
        {!res.truncated ? (
          <button
            type="button"
            class="viewer-edit-btn"
            // 未保存の編集 (下書き) があるファイルは、押すとその続きから開く
            // ことを、編集の画面の未保存の表示と同じ色で示す (DR-0075)
            data-draft={draft !== null ? "" : undefined}
            aria-label="ファイルを編集"
            title={draft !== null ? "ファイルを編集 (未保存の編集があります)" : "ファイルを編集"}
            // 編集の URL へ push する。未保存の編集があればその続きから、
            // 無ければ今読んでいる本文から始まる (DR-0075)
            onClick={() =>
              pushNavigation(fileHref(sid, path, { section: tree.selectedSection, edit: true }))
            }
          >
            編集
          </button>
        ) : null}
        <SandboxActions sid={sid} path={path} kind={viewerKind} />
        <RefetchButton />
      </header>
      {showPreview ? (
        // Feed the full loaded content to MarkdownView (which parses and
        // walks mdast → JSX, DR-0010). For truncated files, that's the
        // head bytes the daemon actually sent — the banner above already
        // tells the user why the tail is missing, so rendering "the
        // markdown of the head" is more useful than refusing to preview.
        // The trailing chunk may parse as an unclosed fence or half a
        // paragraph; that's a visible cue matching the banner, not a
        // silent truncation.
        <div
          class={`viewer-preview${quotableMark}`}
          {...quotableOf("preview")}
          ref={(el) => registerSearchLineRef(0, el)}
        >
          {/* Task-list write failures are *not* reported here. A banner at the
           * top of the preview is off-screen for anyone who scrolled down to
           * the item they clicked; the message is rendered at the item itself
           * instead, next to the checkbox that just sprang back.
           * `MarkdownView`'s `taskList` ctx carries them. */}
          <MarkdownPreview
            source={res.content}
            taskList={taskToggle.taskList}
            pathLinker={previewPathLinker}
            issueRepo={peer ? peerRepoSlug(peer) : undefined}
          />
          {previewRegion !== null && commentPath !== null ? (
            <FileQuoteMarks
              sid={sid}
              region={previewRegion}
              view="preview"
              content={res.content}
              path={commentPath}
            />
          ) : null}
        </div>
      ) : lines.length === 0 ? (
        <p class="viewer-empty-file">(空のファイル)</p>
      ) : (
        <pre
          class={`viewer-body json-copy-host${quotableMark}`}
          {...quotableOf("source")}
          {...jsonCopy.hostProps}
        >
          {lines.map((line, i) => {
            const spans = highlightedLines?.[i];
            const lineNumber = i + 1;
            const selected =
              selectedLineRange !== null &&
              lineNumber >= selectedLineRange.start &&
              lineNumber <= selectedLineRange.end;
            return (
              <div
                class={"viewer-line" + (selected ? " viewer-line-selected" : "")}
                key={i}
                ref={(el) => {
                  registerSearchLineRef(i, el);
                  if (lineNumber === selectedLineRange?.start) selectedLineRef.current = el;
                }}
              >
                {/* The line numbers are not what a comment's quote is chosen
                 * from (DR-0062 §3): a choice of them alone is no quote. */}
                <span class="viewer-lineno" data-comment-skip="">
                  {lineNumber}
                </span>
                <span class="viewer-text">
                  {spans
                    ? spans.map((span, j) =>
                        span.style ? (
                          <span class="shiki-tok" style={span.style} key={j}>
                            {span.text}
                          </span>
                        ) : (
                          span.text
                        ),
                      )
                    : line}
                </span>
              </div>
            );
          })}
          {jsonCopy.overlay}
          {sourceRegion !== null && commentPath !== null ? (
            <FileQuoteMarks
              sid={sid}
              region={sourceRegion}
              view="source"
              content={res.content}
              path={commentPath}
            />
          ) : null}
        </pre>
      )}
    </div>
  );
}
