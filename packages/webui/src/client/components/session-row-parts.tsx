// The parts a row of the sidebar's session list is made of, shared by the
// rows of the live sessions (SessionList.tsx) and of the gone ones
// (GoneSessions.tsx).
import { sessionHref } from "../locator.ts";
import { pushNavigation } from "../navigation.ts";
import type { ModelEffortInfo } from "../session-status-view.ts";
import { useSharedNow } from "../useSharedNow.ts";
import { formatDuration } from "../utils.ts";

/** How often a row's idle time advances. */
const IDLE_TICK_MS = 10_000;

/** A row's idle time (since `since`, ISO). The only part of the list that
 * moves with the clock, so it alone renders on the tick: the rows, the tree
 * and its sums stay as they are until their data changes. Every row shares
 * one interval (useSharedNow), so they advance together in one render. */
export function SessionIdle({ since }: { since: string }) {
  const now = useSharedNow(IDLE_TICK_MS);
  return <span class="session-idle">{formatDuration(now - new Date(since).getTime())}</span>;
}

/** 行アイテム全体をセッション選択にする click ハンドラ。行の
 * 中で実際に文字があるのは 1 行目の `<a>` だけで、他の 3 行や行末の余白は
 * どれだけ広くても不感帯だった — 見た目が 1 個のカードなら、カードのどこを
 * 押しても選択になるのが読み手の期待。
 *
 * 素通しする (= 行選択を起こさない) のは 3 つ:
 * - **`a` / `button` / `input` などの上**: それぞれ自前の答えを持つ。1 行目の
 *   `<a>` は同じ遷移先なので二重発火を避けるだけだが、⭐ / ▶ ボタンは
 *   「選択」とは別の操作なので拾わせてはいけない。
 * - **修飾キー付き**: Shift/Cmd/Ctrl/Alt+click は「新しいウィンドウで」
 *   「新しいタブで」「選択を広げる」等のブラウザ側の意味を持つ。行の余白でそれを横取りしても行き先は用意できない。
 * - **テキスト選択が残っている時**: sid や path はマウスでなぞって読む対象
 *   (行の CSS で text カーソルを当てている)。ドラッグ選択の終わりにも click は飛ぶので、
 *   選択が生きている間は遷移させない。
 *
 * キーボード経路は 1 行目の `<a>` がそのまま担う (行に role="button" +
 * tabIndex を足すと、同じ行き先に tab stop が 2 つ並ぶだけになる)。 */
export function selectSessionOnRowClick(sid: string): (e: MouseEvent) => void {
  return (e) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    if (
      e.target instanceof Element &&
      e.target.closest("a, button, input, textarea, select, summary")
    ) {
      return;
    }
    if (window.getSelection()?.isCollapsed === false) return;
    pushNavigation(sessionHref(sid));
  };
}

/** sid の左に置く「今このセッションが何で走っているか」を `model/effort`
 * (`fable/low`) の 1 要素で出す。effort が報告されていない行は model だけで
 * `/` は付けない。値が立たない行では何も描かない — 詳細は
 * formatSessionModelEffort。 */
export function SessionModelEffort({ info }: { info: ModelEffortInfo | null }) {
  if (!info) return null;
  return (
    <span class="session-model">{info.effort ? `${info.model}/${info.effort}` : info.model}</span>
  );
}
