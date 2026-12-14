// FAB + floating popup panel の共通配管 (SessionInputComposer が使う)。
// 見た目 (fab button / panel markup) は各所で構造が異なるため統合せず、
// open state / openTicket / 外側クリック close のイベント配管だけを担う。
//
// `useDismissOnOutsidePointer` (pointerdown/up + 移動量閾値) とはイベントモデルが異なる
// (こちらは click 単発判定) ため統合しない。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { clickKind } from "./click-kind.ts";

export interface FabPopup {
  open: boolean;
  /** fab クリックのたびにインクリメントされるカウンタ。0 は「まだ開かれて
   * いない」sentinel。Composer への focusOnOpen 伝搬に使う。
   * 使わない呼び出し側は無視してよい。 */
  openTicket: number;
  openPanel: () => void;
  closePanel: () => void;
  /** パネル DOM に付ける ref。外側クリック判定の contains() チェック対象。 */
  panelRef: { current: HTMLDivElement | null };
}

/** `blocked` が true の間は外側クリック listener を張らない (送信中の
 * 誤操作による中断を避ける用途、SessionInputComposer の sending ガード)。常時 listener で構わない呼び出し側は `false` を渡す。
 *
 * `onClose` は close (外側クリック / 明示 close 呼び出しの両方) のたびに
 * 呼ばれる — close と同時に片付けたい state (エラー表示等) がある呼び出し側用。 */
/** window blur 時に「cross-origin iframe がクリックされた」と見なすか。
 * `activeElement` が IFRAME かつ panel の外側にある時だけ true。
 * 判定を pure 関数に切り出してあるのは、hook 本体が DOM + focus 挙動前提で
 * bun test から回せないため (useDraggable の `clampPosition` /
 * `isPanelDragHandle` と同じ流儀)。 */
export function isOutsideIframeFocus<E extends { tagName?: string }>(
  activeElement: E | null,
  panel: { contains: (n: E) => boolean } | null,
): boolean {
  if (!activeElement || activeElement.tagName !== "IFRAME") return false;
  // panel 自身が内包する iframe は「外側」ではない (他の内外判定と同じ基準)。
  if (panel && panel.contains(activeElement)) return false;
  return true;
}

export function useFabPopup(blocked: boolean, onClose?: () => void): FabPopup {
  const [open, setOpen] = useState(false);
  const [openTicket, setOpenTicket] = useState(0);
  const panelRef = useRef<HTMLDivElement | null>(null);
  // onClose はインライン関数で渡されうる (`() => setError(null)` 等) —
  // deps に直接入れると closePanel の identity が
  // 毎 render 変わり、外側クリック listener の effect / 呼び出し側の
  // useCallback deps 連鎖を毎 render 無効化してしまう。ref 経由で最新を
  // 参照し、closePanel は安定 identity を保つ (抽出前の handleClose /
  // closePanel が useCallback([]) 安定だった性質の維持)。
  // 写すのは commit 後 (render 中に ref を書かない)。読むのは handler と
  // effect だけなので、常に commit 済みの最新が見える。
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  const openPanel = useCallback(() => {
    setOpen(true);
    setOpenTicket((n) => n + 1);
  }, []);

  const closePanel = useCallback(() => {
    setOpen(false);
    onCloseRef.current?.();
  }, []);

  // フォーム外の **click** で閉じる。mousedown / touchstart はスクロール開始でも
  // 発火して誤閉するため不可。open 中のみ listener を張り、閉時は不要な listener を避ける。
  //
  // 外側の click でも閉じないもの:
  //  - 文字を選び終えた click (ドラッグで選んだ後の click。選択範囲が残っていて、
  //    押した先がリンクやボタンでない): 開いたパネルの comment のタブに、その引用を
  //    差し出すため (DR-0062 §3)。選択は読むだけ。
  //  - このパネルを開く操作 (`aria-controls` がパネルの id を指す要素、吹き出しの
  //    「返信」等) の click: 頼まれた中身に切り替えて開いたままにする。
  //
  // capture-phase pointerdown で「押した瞬間」に panel 内かを記録し、click 時に優先する。
  // 添付ピルの × 等を押すと click が document に届く前に React が該当 `<li>` を DOM から
  // 除去してしまい、`panel.contains(e.target)` だけでは外側クリックと誤判定するため。
  // 閉じる判定自体は click のままなので、スクロール gesture で誤閉しない性質も維持される。
  useEffect(() => {
    if (!open) return;
    if (blocked) return;
    // pointerdown 時点で panel 内だったかどうか。click 時に target が DOM
    // から外れていても、押した瞬間が内側なら内側クリックとして扱う。
    let pressedInside = false;
    const onPointerDown = (e: PointerEvent) => {
      const panel = panelRef.current;
      pressedInside = !!(panel && e.target instanceof Node && panel.contains(e.target));
    };
    // panel の上に開いたモーダル (箱から開いた画像の lightbox 等、top layer の
    // `<dialog>`) の中の click は外側の click でない: その間 panel は inert で、
    // 押せるのはモーダルだけ。判定は capture phase で行う — モーダルは自分の
    // click handler で close() するので、document の bubble に来た時には
    // もう `:modal` でない。その click event を覚えておき、bubble で見る。
    let clickInModal: Event | null = null;
    const onClickCapture = (e: MouseEvent) => {
      const panel = panelRef.current;
      const modal = e.target instanceof Element ? e.target.closest("dialog:modal") : null;
      clickInModal = panel && modal && !modal.contains(panel) ? e : null;
    };
    const onClick = (e: MouseEvent) => {
      if (pressedInside) {
        pressedInside = false;
        return;
      }
      if (clickInModal === e) return;
      const panel = panelRef.current;
      if (!panel || !(e.target instanceof Node)) return;
      if (panel.contains(e.target)) return;
      if (clickKind(e) === "choice") return;
      const on = e.target instanceof Element ? e.target : e.target.parentElement;
      const opener = on?.closest("[aria-controls]") ?? null;
      if (panel.id !== "" && opener?.getAttribute("aria-controls") === panel.id) return;
      closePanel();
    };
    // listener 装着は次 macrotask に defer する。
    // FAB をドラッグで動かした後に FAB を押して開くと、`useFabPanelPositionLink` の
    // `useLayoutEffect` がパネルの位置を state に書き、Preact はその再描画の中で
    // この effect を同期で実行する。同じ click の bubbling 中に document click
    // listener が装着され、FAB クリック自体を「外側クリック」と誤判定して即閉じる
    // (Chromium と WebKit で、装着をその場で行うと開かないことを確かめた)。
    // `setTimeout(0)` で開閉トリガーの click が完全に終わってから装着する。
    let attached = false;
    const timer = setTimeout(() => {
      document.addEventListener("pointerdown", onPointerDown, true);
      document.addEventListener("click", onClickCapture, true);
      document.addEventListener("click", onClick);
      attached = true;
    }, 0);
    return () => {
      clearTimeout(timer);
      if (attached) {
        document.removeEventListener("pointerdown", onPointerDown, true);
        document.removeEventListener("click", onClickCapture, true);
        document.removeEventListener("click", onClick);
      }
    };
  }, [open, blocked, closePanel]);

  // cross-origin iframe (Terminal タブの hyoui embed) 内のクリックで閉じる。
  // iframe 内のイベントは親 document に伝播しないため、上の click 判定が効かない。
  // 代わりに window の blur 時に `document.activeElement` が外側 IFRAME になったことで検知する
  // (別タブ / 別ウィンドウ切替では activeElement が IFRAME にならないため誤発火しない)。
  // close しても panel は unmount されず、書きかけの本文・添付は保持される。
  useEffect(() => {
    if (!open) return;
    if (blocked) return;
    const onBlur = () => {
      if (isOutsideIframeFocus(document.activeElement, panelRef.current)) closePanel();
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [open, blocked, closePanel]);

  return { open, openTicket, openPanel, closePanel, panelRef };
}
