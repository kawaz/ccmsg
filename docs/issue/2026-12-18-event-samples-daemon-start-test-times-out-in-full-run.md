---
title: event-samples の daemon 起動テストが、全テスト実行で 1 回タイムアウトした
status: open
category: bug
created: 2026-12-18
---

# event-samples の daemon 起動テストが、全テスト実行で 1 回タイムアウトした

## 現象

`just push` 内の coverage (全テスト、2026-12-18) で、`packages/daemon/test/event-samples.test.ts` の「the daemon's start > moves the files of the older form, in the background after it listens」が 5054 ms で失敗した (テストのタイムアウト 5 秒)。出力の先頭には `killed 1 dangling process` も出ていた。

```text
packages/daemon/test/event-samples.test.ts:
(fail) the daemon's start > moves the files of the older form, in the background after it listens [5054.75ms]
```

## 観測

| 実行 | 結果 |
|---|---|
| `just push` 内の coverage (全テスト) | このテストだけ失敗 (8834 pass、1 fail) |
| `bun test packages/daemon/test/event-samples.test.ts` を 3 回 | 3 回とも 20 pass、0 fail |

この時のコードの差分は tool の description・skill・テストの期待値で、daemon と `event-samples` は変更していない。

## テストの内容

daemon のプロセスを起動し (`spawnDaemonProc`)、socket に接続できるまで待ち (`waitConnectable`)、旧形式のファイルが移動されるまで待つ (`changedUntil`)。どちらの待機で 5 秒を使い切ったかは確認していない。

## 未確認

- タイムアウトした待機がどちらか
- 全テスト実行の負荷で daemon の起動が遅れただけか、移動の検知 (`changedUntil`) がイベントを取りこぼしたか

## 受け入れ条件

- [ ] タイムアウトの原因を特定する
- [ ] 全テスト実行を繰り返してもこのテストが失敗しない
