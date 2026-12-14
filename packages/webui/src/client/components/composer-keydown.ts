// 入力欄の keydown 分岐の pure 関数。
// Composer.tsx (JSX) から分離しているのは、bun test で JSX runtime を
// 巻き込まずに分岐 spec を単体テストできるようにするため — 既存の webui/test
// も全て `.ts` (JSX を含まない) の import 慣習に揃える。

/** keydown event を送信か textarea 既定の改行かに分類する pure function。
 * Cmd+Enter (macOS) または Ctrl+Enter (Linux/Windows) で送信し、素の Enter と
 * Shift+Enter はどちらも既定の改行に任せる (false を返して preventDefault しない)。
 * IME 変換確定の Enter (`isComposing === true`) も変換 UI を壊さないよう既定に任せる。
 *
 * DOM を組まずにキーボード分岐だけを単体テストできるよう pure function にしている
 * (webui/test/composer.test.ts)。 */
export function shouldSendOnKeyDown(e: {
  key: string;
  isComposing?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  // shiftKey / altKey は分岐に使わないが、KeyboardEvent 由来の event object を
  // そのまま渡せるよう optional で受ける (test 側で `{ ..., shiftKey: true }`
  // 形式の spec 網羅を書きたいので必要)。
  shiftKey?: boolean;
  altKey?: boolean;
}): boolean {
  if (e.key !== "Enter") return false;
  if (e.isComposing) return false;
  return !!(e.metaKey || e.ctrlKey);
}
