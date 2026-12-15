---
title: 待機通知の文が、拒否された teammate の配達の後にも足される
status: open
category: bug
created: 2026-12-15
---

# 待機通知の文が、拒否された teammate の配達の後にも足される

## 現象

`hooks/bus.ts` の `session.append` の `idle-note` は、`after` で `next` の結果を受け取らずに `noteIdleNotifications` を呼ぶ。下の plugin か engine が行を拒否した場合 (結果が `{ deny }`) は、配達の行は会話に入らず、その配達に応えるターンも始まらないが、待機通知の文は足される。

同じ `fanOut` の `transcript-push` (`rowAppended`) と `login-note` (`loginDelivered`、DR-0074 §18) は結果を受け取り、拒否された行を除いている。

## 確かめたこと・確かめていないこと

- 確かめた: `idle-note` の `after` が結果を引数に取っていないこと (コードの読み取り)
- 確かめていない: 拒否された配達の後に文が足された時に、止まっている本体の会話に文だけが残るか、次のターンで害があるか。拒否が実際に起きる頻度

## 受け入れ条件

- [ ] 拒否された配達の行の後に、待機通知の文を足さない
- [ ] `door: "note"` の `next` が `{ deny }` を返す場合のテストがある

## 経緯

DR-0074 §18 (ログインの案内) のレビューで、同じ形の不具合を `login-note` で直した時に見つけた (2026-12-15)。
