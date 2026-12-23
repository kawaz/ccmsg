---
title: btw.e2e.ts が fork の応答待ちでタイムアウトし、全件失敗する
status: open
category: bug
created: 2026-12-23
---

# btw.e2e.ts が fork の応答待ちでタイムアウトし、全件失敗する

## 現象

`packages/webui/e2e/btw.e2e.ts` を単体で実行すると 0 pass、4 fail になる (2026-12-23)。最初の Chromium のテストが 60 秒でタイムアウトし、残りはブラウザが閉じた後の失敗になる。

```text
(fail) btw in chromium > sent from the input box, a btw comes after the item it was asked at, runs, grows to its answer and stays after a reload [60011.81ms]
  ^ this test timed out after 60000ms.
error: the pipe ended
(fail) btw in chromium > 取り消し stops a running btw, which ends canceled [88.42ms]
error: click: Target page, context or browser has been closed
(fail) btw in chromium > a comment asked as a btw from the comment tab is answered by a fork, ... [3.32ms]
error: goto: Could not connect to the server.
(fail) btw in webkit > (unnamed) [7012.02ms]
 0 pass
 4 fail
```

実行コマンド:

```bash
caffeinate -d env -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_CHILD_SESSION -u CCMSG_SID bun test --preload ./packages/webui/e2e/screen-check.ts ./packages/webui/e2e/btw.e2e.ts
```

## 観測

| 対象 | 実行回数 | 結果 |
|---|---|---|
| 作業コピー (v0.553.2 + comment タブの初期選択の変更) | 2 | 2 回とも 0 pass、4 fail |
| `Release v0.553.2` (`10c0560e8`) を別ディレクトリに展開して `bun install` | 1 | 0 pass、4 fail (同じテストが同じ形で失敗) |

- 最初の失敗は `btw.e2e.ts` の `answerFork` の応答待ち
- `the pipe ended` は `packages/daemon/test/module-run.ts` の reader が投げている
- 同じ日に `comment-select`、`comment-files`、`comment-reply`、`comment-edit`、`compose-keys`、`fab-queue`、`written-markdown` の各 e2e は全件 pass

## 未特定

- 失敗の原因
- いつから失敗しているか (`Release v0.553.2` より前の版は実行していない)
- `the pipe ended` がタイムアウトの原因か、タイムアウト後の後始末の結果か
