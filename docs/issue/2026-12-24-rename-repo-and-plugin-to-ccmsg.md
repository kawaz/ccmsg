---
title: "新しいリポ kawaz/ccmsg にコードを移し、plugin を ccmsg の名前で出して ccmsg-v1 と入れ替える"
status: open
category: task
created: 2026-12-24
origin: "workboard-personal の incubator セッション (kawaz の指示)"
---

# 新しいリポ kawaz/ccmsg にコードを移し、plugin を ccmsg の名前で出して ccmsg-v1 と入れ替える

## kawaz の指示 (2026-12-24、原文)

- 「あり、そしたらclaude-ccmsgをccmsgにリネームしてプラグイン名とかもclaude-を取りたい。」
- 「はい、なので段階的な計画を立てて実施して下さい。」
- 「今のプラグインが-v1という名前がついているのでv1なしの名前とは共存できると考えてます。」
- 「リネームというよりは新規リポを作ってそちらにコードを移動、まずはプラグイン名を変えて共生状態を作り、v1プラグインを消す感じかな?」

方針は最後の発言のとおり。今のリポ (kawaz/claude-ccmsg、plugin 名 `ccmsg-v1`) は動かしたまま残し、新しいリポ kawaz/ccmsg に plugin 名 `ccmsg` で置く。両方が入った状態を経て、最後に `ccmsg-v1` を外す。

直前に、ccmsg v2 の 4 リポ (旧 kawaz/ccmsg、ccmsg-protocol、ccmsg-webui、ccmsg-webui-snapshots) を `-v2` 付きの名前に変え、private にしてアーカイブし、ローカルを削除している。

## この方針の利点 (起票側の評価)

- 今動いている物に手を入れない。全セッションが `ccmsg-v1` で連絡している最中に、その marketplace の名前や URL を変えずに済む
- 戻すのが簡単。新しい側で問題が出たら、新しい plugin を無効にするだけで元の状態になる
- 面ごと・セッションごとに順に替えられる

悪い面。

- 入れ替えが終わるまで、コードが 2 つのリポに分かれる。その間の修正をどちらに入れるかを決めておかないと、片方だけ直る
- 中身が同じ plugin を 2 つ並べるので、同じセッションで両方を有効にすると衝突する (下の「共存で起きること」)

## 途中でやって、戻したこと

incubator のセッションが、最初の指示を受けて GitHub のリポ名を kawaz/claude-ccmsg → kawaz/ccmsg に変えた。その後に方針が「新しいリポを作る」に変わったので、kawaz/claude-ccmsg に戻した (2026-12-24)。

- 戻した後、`gh api repos/kawaz/claude-ccmsg` は kawaz/claude-ccmsg を返す。personal 面の marketplace の clone で `git fetch` が通る。v1 の webui は HTTP 200
- 一度名前を変えた名残で、`kawaz/ccmsg` という URL は今 kawaz/claude-ccmsg へ転送される。新しいリポ kawaz/ccmsg を作れば、転送は消えて新しいリポを指す

## 観測した現状 (2026-12-24)

名前が現れる場所。

| 場所 | 今の値 |
|---|---|
| `.claude-plugin/plugin.json` の `name`、`marketplace.json` の `name` と plugin の `name`、`package.json` の `name` | `ccmsg-v1` |
| `plugin.json` と `package.json` の `repository` | `kawaz/claude-ccmsg` |
| 追跡ファイル中の `ccmsg-v1` (docs 以外) | 29 ファイル、167 箇所 |
| 各面の `settings.json` の `extraKnownMarketplaces` と `plugins/known_marketplaces.json` (personal、emrd) | `ccmsg-v1` → `{"source":"github","repo":"kawaz/claude-ccmsg"}` |
| 各面の `settings.json` の `enabledPlugins` (personal、emrd) | `ccmsg-v1@ccmsg-v1` |
| セッションから見えるツール名 | `mcp__ccmsg-v1__send` など |
| PATH の launcher | `~/.local/bin/ccmsg-v1` (`ccmsg` はそこへの symlink)。インストール済みの `ccmsg-v1` plugin の版を読んで起動する |
| daemon の state | `~/.local/state/ccmsg/` (`daemon.sock`、`daemon.pid`、`sessions/`、`trace.jsonl`) |
| `~/.config/ccmsg/project-auto-mode.json` | キー `repo:github.com/kawaz/claude-ccmsg` (dotfiles 側にも同じファイル) |
| このリポの未 push のコミット | 34 個 (main の先。v0.556.0 より後) |

`ccmsg` という名前の席に残っている v2 の名残。

- personal と emrd の `settings.json` の `extraKnownMarketplaces` と `known_marketplaces.json` に、`ccmsg` という名前の marketplace がある。source は directory で、`~/.local/state/ccmsg/.claude-personal-2f49b514/plugins/claude` (emrd は `.claude-emrd-17631c4f`) を指す。`enabledPlugins` には `ccmsg` の plugin は無い
- `~/.local/state/ccmsg/` に、v2 の `.claude-*-<hash>/`、`.codex-*`、`config/` が、v1 の daemon の物と混ざって残っている
- `plugins/data/ccmsg-ccmsg` (personal)、`plugins/data/claude-ccmsg-claude-ccmsg` (emrd) が残っている

## 共存で起きること (起票側の見立て。実機では確かめていない)

`ccmsg-v1@ccmsg-v1` と `ccmsg@ccmsg` は、名前が違うので Claude Code の上では別の plugin として並べて入れられる (marketplace、plugin、ツール名の接頭辞、`plugins/data/` の置き場が別になる)。

ただし中身が同じ物なので、1 つのセッションで両方を有効にすると次がぶつかる。

- hooks が 2 回走る (同じ発言を 2 回記録・配送する、セッション開始の案内が 2 回入る)
- daemon の socket・pid・state の置き場 (`~/.local/state/ccmsg/`) が同じなので、2 つの版が 1 つの daemon を取り合う
- PATH の `ccmsg` がどちらの版を起動するかが決まらない

「両方が入っている」ことと「両方が同時に有効」は分けて扱う。入れておくのは両方、有効にするのはセッションごとに片方、という形になる。daemon を 1 つにして両方の plugin から使うのか、置き場を分けて 2 つ動かすのかは、段 2 で決める必要がある。

## 段階の案

各段の終わりで、連絡が通ること (`peers` に出る、`send` が届く) を確かめてから次へ進む。段 5 までは、新しい plugin を無効にすれば元の状態に戻る。

### 段 1: `ccmsg` の席を空ける

- [ ] personal と emrd の `settings.json` / `known_marketplaces.json` から、v2 の `ccmsg` という marketplace の項を外す。Claude Code の設定ファイルなので、エージェントは直接書けない。kawaz の操作か、permit ツールの承認が要る
- [ ] `plugins/data/ccmsg-ccmsg`、`plugins/data/claude-ccmsg-claude-ccmsg` の中身を見て片付ける (新しい plugin の `CLAUDE_PLUGIN_DATA` が `plugins/data/ccmsg-ccmsg` になるので、古い中身が混ざらないようにする)
- [ ] `~/.local/state/ccmsg/` に残る v2 の物を、v1 が使っている物と見分けて片付ける

### 段 2: 共存の形を決める

- [ ] daemon と state を、新旧の plugin で共有するか分けるかを決める。共有するなら、新旧の版の daemon の差し替え (新しい版の sidecar が古い版の daemon に話しかける、またはその逆) が通ることを確かめる。分けるなら、置き場と socket の名前を変える
- [ ] PATH の `ccmsg` と `ccmsg-v1` を、それぞれどちらの plugin の版に向けるかを決める
- [ ] 入れ替えの間、修正をどちらのリポに入れるかを決める (新しいリポを正にして、古いリポは止める、など)

### 段 3: 新しいリポ kawaz/ccmsg を作ってコードを移す

- [ ] 履歴を持って行くかを決める。持って行くなら、今のリポを新しいリポへ push する (未 push の 34 個をどう扱うかも決める)。持って行かないなら、初回のコミットに今の内容を置く
- [ ] kawaz/ccmsg を public で作る (kawaz のリポは public が既定)
- [ ] `marketplace.json` の `name`、plugin の `name`、`package.json` の `name` を `ccmsg` にする。`repository` を `kawaz/ccmsg` にする。ツール名は `mcp__ccmsg__*` になる
- [ ] 自分の名前を書いている所を直す: launcher がインストール済みの plugin を探す名前、hooks・skill・案内文の中のツール名 (`mcp__ccmsg-v1__*`)、skill 名 (`ccmsg-v1:ccmsg`)、テスト
- [ ] リリースのワークフローが新しいリポで通ることを確かめる (attestation を入れるなら、bump-semver の `docs/issue/2026-12-24-roll-out-attestation-to-other-repos.md` の手順)

### 段 4: 1 つの面で、新しい plugin を入れて試す

- [ ] 担当セッションの少ない面で、marketplace `ccmsg` (github の kawaz/ccmsg) を足し、`ccmsg@ccmsg` を入れる。`ccmsg-v1@ccmsg-v1` は入れたまま
- [ ] 試すセッションだけ、`ccmsg-v1` を無効にして `ccmsg` を有効にする。`peers`、`send`、`say`、`permit`、`session`、webui が動くことを確かめる
- [ ] 新しい plugin のセッションと、古い plugin のセッションの間で、`send` が届くことを確かめる

### 段 5: 残りの面とセッションを替える

- [ ] 面ごとに、`ccmsg@ccmsg` を有効・`ccmsg-v1@ccmsg-v1` を無効にする。動いているセッションは再起動した時に替わる
- [ ] 名前が現れる外側の物を直す: claude-rules-personal の rule と reference (`mcp__ccmsg-v1__*`、skill 名 `ccmsg-v1:ccmsg`、セッション開始時の案内文)、各面の `settings.json` の `autoMode` や `permissions` に書かれたツール名、`~/.config/ccmsg/project-auto-mode.json` のキー、caddy-app-proxy の `links.json`、sandbox-jev の `justfile`、各プロジェクトのメモリ

### 段 6: `ccmsg-v1` を外す

- [ ] 全面で、`ccmsg-v1` のツールを使っているセッションが残っていないことを確かめる
- [ ] marketplace `ccmsg-v1`、`enabledPlugins` の `ccmsg-v1@ccmsg-v1`、`~/.local/bin/ccmsg-v1`、`plugins/cache/ccmsg-v1`、`plugins/data/ccmsg-v1-ccmsg-v1` (permit の状態や辞書が入っていれば、先に新しい側へ移す) を外す
- [ ] kawaz/claude-ccmsg をアーカイブする (v2 のリポと同じく、改名して private にするかは kawaz が決める)
- [ ] ローカルの `~/.local/share/repos/github.com/kawaz/claude-ccmsg/` を片付ける。Claude Code のセッション履歴は cwd ごとに置かれるので、`--resume` したい会話の id を先に控える

## 決まっていないこと

- 履歴を新しいリポへ持って行くか (段 3)
- daemon と state を共有するか分けるか (段 2)
- `ccmsg-v1` という名前を、rule・memory・docs の過去の記述からどこまで直すか

## 担当セッションの決定と進捗 (2026-12-24)

観測の裏取りは `docs/findings/2026-12-24-rename-to-ccmsg-coexistence-facts.md`。上の「観測した現状」「共存で起きること」と食い違う点は findings が正。

### 決定

- daemon と state は新旧の plugin で共有する。分けると新旧のセッションの間で `send` と `peers` が通らない
- 新しいリポへは履歴ごと持って行き、版は続きの番号にする。新しい側が常に上の版になり、daemon の取り合いが起きない。今のリポは新しいリポを出した時点でリリースを止める
- 1 つのセッションで両方の plugin を有効にしない (`watch` の登録が移し合いになり、案内が二重に入る)。面ごとに `ccmsg-v1` を無効・`ccmsg` を有効に同時に切り替える
- 最初に試す面は bare
- 面は personal・emrd・bare の 3 つ

### 済んだこと

- [x] v0.557.0: daemon と Web UI が plugin 名 `ccmsg-v1` と `ccmsg` の両方のツール呼び出しを同じに扱う。自分の名前は `packages/protocol/src/peer-tools.ts` の `CCMSG_PLUGIN` から導く (DR-0039 §3)
- [x] v0.558.0: 自動再起動が、module の名乗った plugin 名のインストール記録と版を比べる (DR-0079 A26・A27)

### 新しいリポで名前を変える時に手で直す箇所

- `packages/protocol/src/peer-tools.ts` の `CCMSG_PLUGIN`
- `.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json` (2 か所)、`package.json` の `name` と `repository`
- `packages/cli/path-launcher.sh` の `plugin=` の行 (PATH に置いた物は `just install-launcher` で置き直す。`~/.local/bin/ccmsg` が symlink だと止まるので先に退避する)
- `skills/ccmsg/SKILL.md`、`README.md`、`README-ja.md`
- `just build-hooks`
- リポ名に依存する箇所: `packages/webui/src/client/changelog-url.ts`、launchd のラベル (`packages/cli/src/service.ts`)、添付の置き場 `claude-ccmsg-<uid>` (`packages/daemon/src/attachment.ts` と、それを読む Web UI の正規表現。変えるなら過去の会話の添付リンクも認識し続ける)

### kawaz の確認待ち

- public のリポ `kawaz/ccmsg` の作成と履歴の push
- personal と emrd の `settings.json` / `known_marketplaces.json` から v2 の `ccmsg` marketplace の項を外す

### 上の段階の案に足すもの

- claude-rules-personal の `for-all/plugins.json` と `repos_mapping.local.json` (直さないと `just plugins-setup` が `ccmsg-v1` を入れ直す)
- personal と emrd の `permissions.allow` の `mcp__ccmsg-v1__*` 4 件
- v2 の marketplace は `~/.local/state/ccmsg/.claude-*-<hash>/plugins/claude` を指すので、marketplace の項を外してから v2 のディレクトリを消す
