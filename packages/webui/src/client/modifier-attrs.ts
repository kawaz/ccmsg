// 押している modifier を `:root` (`<html>`) の属性で示す (DR-0043 §13)。
// Cmd (Meta)・Shift・Ctrl を押している間 `data-mod-meta` / `data-mod-shift` /
// `data-mod-ctrl` が付き、部品は CSS の属性セレクタだけで「modifier を押している間」
// の見た目を書ける。属性は継承プロパティを変えないので、セレクタが当たる要素だけが変わる。
//
// 状態はイベントの `metaKey` / `shiftKey` / `ctrlKey` から読み、キーの押下を数えない。
// 押したまま別のウィンドウへ移ると keyup が来ないため、window の blur とページが
// 隠れた時にすべて外す。入力欄 (`input` / `textarea` / `select` / contenteditable)
// にフォーカスがある間は付けず (文字入力中の Shift でちらつかせない)、フォーカスが
// 入力欄に入った時も外す。

interface ModifierState {
  metaKey: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
}

function isEditable(el: Element | null): boolean {
  if (el === null) return false;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  const tag = el.localName;
  return tag === "input" || tag === "textarea" || tag === "select";
}

/** `:root` の属性を modifier の状態に合わせるリスナーを window に入れ、外す関数を返す。 */
export function watchModifiers(): () => void {
  const root = document.documentElement;
  const apply = (state: ModifierState | null): void => {
    root.toggleAttribute("data-mod-meta", state !== null && state.metaKey);
    root.toggleAttribute("data-mod-shift", state !== null && state.shiftKey);
    root.toggleAttribute("data-mod-ctrl", state !== null && state.ctrlKey);
  };
  const onKey = (event: KeyboardEvent): void => {
    apply(isEditable(document.activeElement) ? null : event);
  };
  const clear = (): void => apply(null);
  const onFocusIn = (event: FocusEvent): void => {
    if (event.target instanceof Element && isEditable(event.target)) clear();
  };
  const onVisibility = (): void => {
    if (document.visibilityState === "hidden") clear();
  };
  window.addEventListener("keydown", onKey);
  window.addEventListener("keyup", onKey);
  window.addEventListener("blur", clear);
  window.addEventListener("focusin", onFocusIn);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    window.removeEventListener("keydown", onKey);
    window.removeEventListener("keyup", onKey);
    window.removeEventListener("blur", clear);
    window.removeEventListener("focusin", onFocusIn);
    document.removeEventListener("visibilitychange", onVisibility);
    clear();
  };
}
