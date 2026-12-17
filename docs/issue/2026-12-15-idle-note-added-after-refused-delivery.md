---
title: idle notification のメッセージが、拒否された teammate の配送の後にも追加される
status: open
category: bug
created: 2026-12-15
---

# idle notification のメッセージが、拒否された teammate の配送の後にも追加される

## 現象

`hooks/bus.ts` の `session.append` の `idle-note` は、`after` で `next` の戻り値を受け取らずに `noteIdleNotifications` を呼ぶ。下位の plugin か engine が行を拒否した場合 (戻り値が `{ deny }`) は、teammate の配送の行は会話に追加されず、その配送に応答するターンも始まらないが、idle notification のメッセージ (DR-0039 §10) は追加される。

同じ `fanOut` の `transcript-push` (`rowAppended`) と `login-note` (`loginDelivered`、DR-0074 §18) は戻り値を受け取り、拒否された行を対象から外している。

## 確認済み・未確認

- 確認済み: `idle-note` の `after` が戻り値を引数に取っていないこと (コードリーディングによる)
- 未確認: 拒否された配送の後にメッセージが追加された場合に、アイドル中のメインセッションの会話にメッセージだけが残るか、次のターンで実害があるか。拒否が実際に発生する頻度

## 受け入れ条件

- [ ] 配送の行が拒否された場合は、idle notification のメッセージを追加しない
- [ ] `door: "note"` の `next` が `{ deny }` を返すケースのテストがある

## 経緯

DR-0074 §18 (別ログインのセッションへのメッセージ) のレビューで、`login-note` の同種の不具合を修正した際に見つけた (2026-12-15)。
