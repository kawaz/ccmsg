---
title: テストの一時ディレクトリが、全体の実行でまれに消されずに残る (gone- は修正済み、pi- が未特定)
status: open
category: bug
created: 2026-12-15
---

# テストの一時ディレクトリが、全体の実行でまれに消されずに残る (gone- は修正済み、pi- が未特定)

## 現象

`just coverage` (全テスト) の実行 1 回で、`packages/webui/test/session-creator.test.ts` の後に走る後始末の検査 (`packages/testkit/src/test-env.ts:55`) が次の失敗を出した (2026-12-15)。

```text
error: 1 temp file(s) were not removed by the test that made them (the run removed them; each name's prefix names the test file, and what it held follows it):
/tmp/ccmsg-run-XOa1j1/gone-7JkUl2
  login-sessions/
  login-sessions/F43D1F64-B0CE-4F28-B399-0D881D03E2F0.100010.json
```

接頭辞 `gone-` の一時ディレクトリは `packages/daemon/test/gone-sessions.test.ts` が `tmp("gone-")` で作る (同ファイルの `perTestTmpDir()`)。

## 観測

| 実行 | 結果 |
|---|---|
| `just push` の中の coverage (1 回目) | この失敗は出ない (別の 1 件が失敗) |
| `just coverage` (2 回目) | この失敗が出た |
| `bun test packages/webui/test/notification-badges-place.dom.test.ts packages/webui/test/session-creator.test.ts` | 通る |
| `just push` の中の coverage (3 回目) | 通る |

3 回の全体の実行のうち 1 回だけ出た。その間のコードの違いは CSS とテストの期待値 1 行だけで、`gone-sessions` には触れていない。

2026-12-17 の `just ci` でも、同じ検査が 1 回落ちた (次の実行では出ない)。この時に残っていたのは `gone-` ではなく、`pi-cfg-*` と `/tmp/pi-*` (`packages/daemon/test/peer-harness.ts` などが作る一時ディレクトリ) だった。残るのは `gone-sessions` のテストに限らない。

## `gone-` の原因 (2026-12-17、修正済み)

`packages/daemon/test/gone-sessions.test.ts` の「another change leaves the wait under way, and starts one when there is none」が、待ちの `fire()` で保存を始めた後、書き終わりを待たずに終えていた。後始末 (`perTestTmpDir` の `afterEach`) が一時ディレクトリを消した後に保存が書き込み、`login-sessions/` ごと作り直されて残った。試験の最後で保存の書き終わりを待つ形に直した。2026-12-17 の `just push` の coverage でも同じ `gone-` の残りが 1 回出ている。

## 確かめていないこと

- `pi-cfg-*` と `/tmp/pi-*` が残る原因 (こちらは未修正)

## 受け入れ条件

- [ ] 残る条件を再現して原因を特定する
- [ ] 全体の実行を繰り返しても後始末の検査が落ちない
