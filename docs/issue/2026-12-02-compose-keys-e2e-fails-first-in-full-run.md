---
title: just e2e 全体の先頭で compose-keys.e2e.ts の FAB の Tab の試験が 1 回落ちた (単独では通る、原因未特定)
status: open
category: bug
created: 2026-12-02
---

# just e2e 全体の先頭で compose-keys.e2e.ts の FAB の Tab の試験が 1 回落ちた (単独では通る、原因未特定)

## 症状

`just e2e` を全体実行すると、先頭に走る `packages/webui/e2e/compose-keys.e2e.ts` の FAB Tab テスト 1 件が Chromium で失敗する。同一ファイルを単独実行すると再現せず (全件 pass)、原因は未特定。

```
(fail) the input boxes' keys, in chromium > the FAB's box: Tab goes round the textarea and the chosen side, ← / → choose, Space runs, Esc closes [78.26ms]
 337 pass
 1 fail
```

90 行目で Tab 押下後のフォーカスが `send-split-side send-split-now` に移らず、`session-input-textarea` に留まっていた。

## 観測履歴

- **2026-12-02**: Files の markdown 既定表示をプレビューに変更した確認で `just e2e` を全体実行した際、先頭の `compose-keys.e2e.ts` で上記 1 件が失敗。単独で 2 回実行すると 2 回とも通過 (4 pass / 0 fail)。変更内容はこの画面に触れていない。
- **2026-12-03**: 左ペインスワイプ修正の確認で `just e2e` 全体を 2 回実行し、2 回とも同じ箇所 (90 行目、`session-input-textarea` のまま) で失敗。同日、変更なしの `main` workspace で全体実行しても同様に失敗し、単独実行では 2 回とも通過した (いずれもディスプレイ消灯中で WebKit は未実行)。

- **2026-12-09**: daemon の入れ替わりの修正の確認で `just e2e` 全体を 1 回実行し、Chromium の 194 件は全件通過した (ディスプレイ消灯中で WebKit は未実行)。この回で失敗は再現しなかった
- **2026-12-24**: 3 分割ボタンの ⌘+Shift の変更の確認で、Chromium のこのテスト 1 件だけを単独で 10 回ずつ実行すると、変更前 (v0.555.0) は 9 回、変更後は 6 回失敗した (フォーカスが `session-input-textarea` に留まる同じ形)。「単独では通る」は成り立たなくなっている

## 未特定事項と方針

- 全体実行の先頭で走る場合だけ起きるのか (ブラウザ起動直後のフォーカス状態やページ読み込み順の影響など) は未確認。
- 再現条件と原因を特定するまで、テスト側を緩める対処 (待機追加や timeout 延長) は行わない。

## 次に必要な観測

- [ ] `just e2e` 全体を数回実行し、先頭での失敗再現率とログを記録する
- [ ] 失敗時に Tab 押下直前の `document.activeElement` を出力させ、フォーカス状態を特定する
