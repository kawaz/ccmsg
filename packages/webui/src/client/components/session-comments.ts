// What a session's screen holds of its comments for its Timeline, its Files
// and its input alike (DR-0062 §3, §12, §13): see SessionComments.
import { useCallback, useMemo, useRef, useState } from "preact/hooks";
import type {
  Asked,
  CommentTarget,
  CommentWriting,
  QuoteTaker,
  SessionComments,
} from "./timeline/comment-context.ts";

/** The state of a session's comments its screen holds (SessionView provides
 * it; a Timeline mounted alone holds its own), for the session whose root
 * and cwd are `root` and `cwd`. `hasInput` is whether the screen has the
 * session's input (SessionInputComposer), where a comment is written: none
 * for a session that has ended, or a Timeline shown alone. */
export function useSessionCommentsState(
  root: string | undefined,
  cwd: string | undefined,
  hasInput: boolean,
): SessionComments {
  const asked = useRef(0);
  const [taken, setWriting] = useState<CommentWriting | null>(null);
  const [askedWriting, setAskedWriting] = useState<Asked<CommentWriting> | null>(null);
  // What the input lends to take a quote chosen in a 返信's bubble: its own
  // FAB's and comment tab's, so a 返信 takes the same quote they would.
  const quoteTaker = useRef<QuoteTaker | null>(null);
  const lendQuoteTaker = useCallback((take: QuoteTaker) => {
    quoteTaker.current = take;
    return () => {
      if (quoteTaker.current === take) quoteTaker.current = null;
    };
  }, []);
  const ask = useCallback((target: CommentWriting, quotesIn?: Element) => {
    const quote = quotesIn === undefined ? null : (quoteTaker.current?.(quotesIn) ?? null);
    const value = quote ?? target;
    asked.current += 1;
    setWriting(value);
    setAskedWriting({ value, seq: asked.current });
  }, []);
  // The items selected that can be commented on, in the order they said so:
  // one row may draw several items (a prompt of several ccmsg messages), and
  // the first is the one a comment goes on.
  const [offered, setOffered] = useState<readonly CommentTarget[]>([]);
  const offerSelectedItem = useCallback((target: CommentTarget) => {
    setOffered((before) => [...before, target]);
    return () => setOffered((before) => before.filter((other) => other !== target));
  }, []);
  const [selected, setSelected] = useState<Asked<string> | null>(null);
  const select = useCallback((key: string | null) => {
    asked.current += 1;
    setSelected(key === null ? null : { value: key, seq: asked.current });
  }, []);
  const [reveal, setReveal] = useState<Asked<string> | null>(null);
  const revealFile = useCallback((cid: string | null) => {
    asked.current += 1;
    setReveal(cid === null ? null : { value: cid, seq: asked.current });
  }, []);
  // Changed only when what is lost changes, as each viewer reports whenever
  // it draws.
  const [lostByViewer] = useState(() => new Map<object, readonly string[]>());
  const [lostFiles, setLostFiles] = useState<ReadonlySet<string>>(() => new Set());
  const reportLostFile = useCallback(
    (viewer: object, lost: readonly string[] | null) => {
      if (lost === null || lost.length === 0) lostByViewer.delete(viewer);
      else lostByViewer.set(viewer, lost);
      const next = new Set([...lostByViewer.values()].flat());
      setLostFiles((before) =>
        before.size === next.size && [...next].every((cid) => before.has(cid)) ? before : next,
      );
    },
    [lostByViewer],
  );
  // Without the input nothing is written, whatever was taken while it was
  // there.
  const writing = hasInput ? taken : null;
  const writeOn = hasInput ? ask : null;
  const selectedItem = offered[0] ?? null;
  return useMemo(
    () => ({
      writing,
      setWriting,
      asked: askedWriting,
      writeOn,
      lendQuoteTaker,
      selectedItem,
      offerSelectedItem,
      selected,
      select,
      reveal,
      revealFile,
      lostFiles,
      reportLostFile,
      root,
      cwd,
    }),
    [
      writing,
      askedWriting,
      writeOn,
      lendQuoteTaker,
      selectedItem,
      offerSelectedItem,
      selected,
      select,
      reveal,
      revealFile,
      lostFiles,
      reportLostFile,
      root,
      cwd,
    ],
  );
}
