---
title: テストの一時ディレクトリが、全テスト実行でまれに削除されずに残る (gone- は修正済み、pi- は原因未特定)
status: open
category: bug
created: 2026-12-15
---

# テストの一時ディレクトリが、全テスト実行でまれに削除されずに残る (gone- は修正済み、pi- は原因未特定)

## 現象

`just coverage` (全テスト) の実行で、`packages/webui/test/session-creator.test.ts` の後に実行されるクリーンアップの検査 (`packages/testkit/src/test-env.ts:55`) が、次のエラーで失敗した (2026-12-15)。

```text
error: 1 temp file(s) were not removed by the test that made them (the run removed them; each name's prefix names the test file, and what it held follows it):
/tmp/ccmsg-run-XOa1j1/gone-7JkUl2
  login-sessions/
  login-sessions/F43D1F64-B0CE-4F28-B399-0D881D03E2F0.100010.json
```

プレフィックス `gone-` の一時ディレクトリは、`packages/daemon/test/gone-sessions.test.ts` が `tmp("gone-")` で作成する (同ファイルの `perTestTmpDir()`)。

## 観測

| 実行 | 結果 |
|---|---|
| `just push` 内の coverage (1 回目) | この失敗は発生しない (別の 1 件が失敗) |
| `just coverage` (2 回目) | この失敗が発生した |
| `bun test packages/webui/test/notification-badges-place.dom.test.ts packages/webui/test/session-creator.test.ts` | 成功 |
| `just push` 内の coverage (3 回目) | 成功 |

全テスト実行 3 回のうち 1 回だけ発生した。その間のコードの差分は CSS とテストの期待値 1 行だけで、`gone-sessions` は変更していない。

2026-12-17 の `just ci` でも、同じ検査が 1 回失敗した (次の実行では発生しない)。この時に残っていたのは `gone-` ではなく、`pi-cfg-*` と `/tmp/pi-*` (`packages/daemon/test/peer-harness.ts` などが作成する一時ディレクトリ) だった。残るのは `gone-sessions` のテストに限らない。

## `gone-` の原因 (2026-12-17、修正済み)

`packages/daemon/test/gone-sessions.test.ts` の「another change leaves the wait under way, and starts one when there is none」が、タイマーの `fire()` で保存処理を開始した後、書き込みの完了を待たずに終了していた。`perTestTmpDir` の `afterEach` が一時ディレクトリを削除した後に保存処理が書き込み、`login-sessions/` ごと再作成されて残った。テストの最後で保存処理の完了を `await` するように修正した。2026-12-17 の `just push` 内の coverage でも、同じ `gone-` の残存が 1 回発生している。

## 未確認

- `pi-cfg-*` と `/tmp/pi-*` が残る原因 (未修正)

## 受け入れ条件

- [ ] 残る条件を再現して原因を特定する
- [ ] 全テスト実行を繰り返しても、クリーンアップの検査が失敗しない
