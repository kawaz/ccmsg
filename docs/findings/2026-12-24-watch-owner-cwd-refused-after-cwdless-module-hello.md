# 新しいセッションの `watch` の `owner: "cwd"` が「cwd を ccmsg が知らない」で断られる (2026-12-24)

- Date: 2026-12-24 (16:55〜17:05 JST 頃の実機)
- 対象: ccmsg-v1 v0.558.0 (`main` の ecb833db3)、protocol 2.56、Claude Code 2.1.357 / 2.1.358、macOS (Darwin 25.5.0)
- 動機: 業務用リポの 2 つのセッションで、`watch` の `run` を `owner: "cwd"` で呼ぶと「登録できなかった: このセッションの cwd を ccmsg が知らないので、owner "cwd" では登録できない」で失敗し、`session_id` なら登録できた。`peers` にはそのセッションの cwd が出ていた
- 方法:
  - daemon・hooks module・CLI のコードの読解
  - `~/.local/state/ccmsg/` の `daemon.log` と `sessions/`、`~/.claude-*/projects/` の transcript の読み取り
  - 隔離した daemon での再現。動いている daemon とセッションには触れていない
- 時刻はログのまま UTC で書く

## 要点

- hooks module は、cwd を書いた状態ファイル `~/.local/state/ccmsg/sessions/<sid>.json` ができる前に daemon へ名乗る。v0.558.0 の daemon は、`owner: "cwd"` の判定にその接続の名乗りの cwd だけを使うので、cwd は名乗り直すまで空のままになる
- `peers` が出す cwd は別の値で、直後の `ccmsg sidecar begin` の hello で埋まる
- 登録の拒否だけでなく、同じ cwd の `"cwd"` の登録の移動先にならず、`status` / `abort` の範囲にも入らない
- v0.554.0〜v0.558.0 の変更は原因ではない。12-15 のセッションでも同じ失敗が起きている。daemon の再起動は cwd を失わせず、名乗り直しを起こすので逆に直る
- daemon が従うべき所在の決まりは [DR-0077](../decisions/DR-0077-watch-tool.md) §18 にある

## 事実

### cwd の出どころ (v0.558.0 のコード)

| 使う側 | 値の出どころ |
|---|---|
| `watch_run` の `owner: "cwd"`、`"cwd"` の登録の移動先の候補、tool の `status` / `abort` の範囲 | module の接続の `conn.identity.cwd` (`packages/daemon/src/server.ts` の `moduleCwdOf`)。`module_hello` の時だけ入る |
| `peers`、Status タブの一覧 | `daemon.sessions` の `meta.cwd` (同 `registerSession`)。どの接続の hello でも、agents の poll でも埋まる |

1. `session.start` で、`ccmsg sidecar begin` と中継プロセスの起動が並行に走る (`hooks/bus.ts` の `registerBus`、`hooks/session-lifecycle.ts` の `sessionStarted`)
2. module は名乗る直前に状態ファイルを読み、無ければ cwd を省く (`hooks/module-pipe.ts` の `moduleHelloOf`)
3. `begin` は VCS の情報を調べてから状態ファイルを書き、自分の接続で hello する (`packages/cli/src/index.ts` の `runSidecarBegin`)。埋まるのは `meta.cwd` だけである
4. module が名乗り直すのは、中継プロセスを開き直した時、`sid` が変わった時、端末が後から見つかった時だけで、cwd が後で分かっても名乗り直さない

### 失敗したセッションの記録

2 つとも ccmsg の起動機能で起動したセッションだった (手で起動したものではない)。

```
2026-12-24T07:27:15.404Z [info] session_launch: by=user cwd="<業務用リポ>/main" session_id=d3d1efee-06fd-4621-81a1-f713177e1285 …
2026-12-24T07:27:16.181Z [info] module d3d1efee-….my18o28imzysvhe7 named pid=3201 pipe=3347 …
2026-12-24T07:49:12.632Z [info] session_launch: by=user cwd="<業務用リポ>/main" session_id=4962addb-7bfd-4db6-b208-47cefc82bf6d …
2026-12-24T07:49:12.804Z [info] module 4962addb-….my19gapjthgvh3i1 named pid=5954 pipe=6088 …
```

| セッション | 名乗り | 状態ファイルの `updated_at` | 差 | 失敗した `watch` |
|---|---|---|---|---|
| `d3d1efee` | 07:27:16.181 | 07:27:16.234 | 53 ms 後 | 07:30:17.328 |
| `4962addb` | 07:49:12.804 | 07:49:12.942 | 138 ms 後 | 07:51:53.614 |

- `updated_at` は書き込みの直前に取る時刻で、2 つとも新しい `sid` だった。名乗りの時点で状態ファイルは無い
- どちらも名乗りはこの 1 回だけで、daemon v0.558.0 の起動 (07:24:13) の後に daemon は入れ替わっていない
- 同じ cwd の `e6b1e8f6` も名乗り 01:44:04.178、状態ファイル 01:44:04.305 で同じ順序だった。`owner: "cwd"` は一度も試していない (`run` の 31 件すべてが `session_id`)

### 過去の `owner: "cwd"` の登録

`~/.claude-*/projects/` の transcript にある `owner: "cwd"` の呼び出しと結果 25 件を、`daemon.log` の名乗り (`named pid=`) と突き合わせた。

| 結果 | 件数 | 名乗りの状況 |
|---|---|---|
| このエラー | 7 (3 セッション) | 全件、名乗りは 1 回だけで、状態ファイルより前 |
| 成功 | 8 | 全件、3 回以上名乗った後 |
| 成功 | 9 | ログの保存期間 (2026-12-12T10:43 以後) より前で、確かめられない |
| 他の引数のエラー | 1 | - |

- エラー 7 件のうち 5 件は 2026-12-15 のセッション (名乗り 09:11:19.539、状態ファイル 09:11:19.606)
- 名乗りと状態ファイルの時刻を比べられた 81 セッションのうち、76 で名乗りが先だった。resume で前の状態ファイルが残っていれば cwd 付きで名乗れるので、76 の全部が cwd なしで名乗ったとは言えない

### 再現

`packages/daemon/test/helpers.ts` の `startTestDaemon` (state / config / data / HOME を隔離した daemon)、`module-run.ts` の `startModuleRun` (中継プロセスの代わり)、実物の `ccmsg sidecar begin` を使うスクリプトで行った。`module_hello` は、module と同じく状態ファイルを読み、無ければ `cwd` を省く。

1. 接続を開き、状態ファイルの無い `sid` で `module_hello` を送る
2. `ccmsg sidecar begin --sid <sid> --cwd <work>` を実行し、終了を待つ
3. 別の接続で `peers` を見て、1 の接続で `watch_run` を `owner: "cwd"` (`handoff_delay: "0ms"`) と `"session_id"` で送る
4. 1 の接続で `module_hello` を送り直し (状態ファイルがあるので `cwd` 付き)、`watch_run` を送る
5. 対照: 別の `sid` で、`begin` の後に `module_hello` を送ってから `watch_run` を送る
6. 3 つ目の `sid` で、`module_hello`、`begin` の順に行い、`watch_status` の件数と `daemon.log` の `moves to` の行を見る。その後 `module_hello` を送り直して、もう一度見る

v0.558.0 の出力 (2 回とも同じ):

```
手順 3  peers の cwd                "<work>"
        watch_run owner=cwd         {"ok":false,"error":{"code":"invalid_args","msg":"このセッションの cwd を ccmsg が知らないので、owner \"cwd\" では登録できない"}}
        watch_run owner=session_id  {"ok":true,…}
手順 4  watch_run owner=cwd         {"ok":true,…}
手順 5  watch_run owner=cwd         {"ok":true,…}
手順 6  watch_status の件数 0、moves to の行 0
        名乗り直した後              件数 2、moves to の行 2
```

- `startedAt` は名乗り直しでも同じ値にする。書き換えると別のプロセスとして扱われ、手順 4 が `conflict` になる
- この daemon は agents の poll を切っている (`CCMSG_AGENTS_POLL=off`)

[DR-0077](../decisions/DR-0077-watch-tool.md) §18 の「セッションの所在」に従う daemon では、手順 3 の `owner: "cwd"` が受け付けられ、手順 6 は名乗り直す前に登録 3 件 (手順 3〜5 の `"cwd"` の登録) がすべて移る。

## 推測

- 新しい `sid` で起動したセッションは、起動の仕方 (手で / 起動機能) と面によらず、ほぼ毎回この状態になる。コードに起動の仕方による違いは無いが、手で起動した例は個別に確かめていない
- poll が動いていても移動先にならない。poll の回の判定も同じ `moduleCwdOf` を読む

## 確かめられなかった事

- 実物の `claude` を隔離した環境で起動しての再現。`watch` の呼び出しにモデルの応答が要るため行っていない
- `/reload-plugins` で module が名乗り直すか。`hooks/bus.ts` のコメントでは読み込み直しでも `session.start` が走るが、`daemon.log` (12-12 以後) に daemon の起動と重ならない名乗り直しの記録が無い
- 中継プロセスだけを終わらせた時の名乗り直し。コードでは 250 ms から間隔を空けて開き直す (`reopenLater`)。daemon の再起動の後に開き直して名乗り直すことは、`daemon.log` で確かめた (`e6b1e8f6` の 04:17:35、07:00:10、07:24:15)
