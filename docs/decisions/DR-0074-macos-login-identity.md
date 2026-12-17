# DR-0074: セッションと daemon が属する macOS のログイン (`bootsessionuuid` と `asid`) を保持し、「現在のログイン」との違いを警告し、daemon を現在のログインで再起動し、別のログインに残ったセッションのエージェントのコンテキストにメッセージを 1 回だけ追加する

- Status: Accepted (2026-12-08) — §1〜§3・§5 と Q1〜Q7 は kawaz 裁定済み (2026-12-08)、§4 と §18 は kawaz 2026-12-15 の指示 — ✅ 実装済み (Web UI の §14・§15: `login-warning.ts` の `loginWarningOf`、`components/LoginWarning.tsx` の `StatusLoginWarning` / `TimelineLoginNotice`、store の `daemonLogins`、app.css の `.status-login-elsewhere` / `.status-login-warning` / `.tl-login-notice`。§18: `hooks/login-note.ts` の `LOGIN_NOTE`・`loginNoteDue`、`hooks/module-pipe.ts` の `pipeLogins`)
- Date: 2026-12-08

「Decision」は kawaz 2026-12-08 と 2026-12-15 の要件をそのまま記載したものと、未決の問いへの裁定 (「裁定」)。「Decision の細部 (起草者 2026-12-08)」は、要件を実現するために起草者が設計したもので、裁定で確定した部分はその節に記載する。調査の記録は [findings 2026-12-08-macos-login-identity](../findings/2026-12-08-macos-login-identity.md) (以下 findings) にある。本 DR で「ログイン」は `bootsessionuuid` と `asid` の組を指し、「現在のログイン」は daemon と同じ利用者の GUI のログインを指す (§9)。

## Context

### 現象

kawaz 2026-12-08「ccmsg起動中にmacのログアウト/ログインを行うと色々動作がおかしくなる(特に認証周りのauthsockの認可とかそいういうのがおそらく何かが切れてsshとかが使えなくなる)ことがわかっている。」

所有者の他のスクリプトは、次の 2 つの値の組を「今のログイン」の識別子として使用している。

```bash
bootsessionuuid=$(sysctl -n kern.bootsessionuuid)
asid=$(/usr/bin/id -A | grep ^asid= | grep -Eo "[0-9]+")
```

### 識別子の性質 (findings で確認したこと)

- `asid` (audit session id) はプロセスの credential に属し、fork で子に継承され、権限なしには変更できない (XNU のソース、`man 2 setaudit_addr`、実機で 4 種類の起動経路を観測)。端末アプリの新しいタブ (`login -flp`) は GUI のログインの `asid` を引き継ぐ
- GUI のログインごとに launchd の login ドメイン (`gui/<uid>`) が作られ、その `asid` で識別される (`man 1 launchctl`)。カーネルは使用中の値と重ならない `asid` を 100000 から順に採番する (XNU)。旧ログインのプロセスが生存している限り、新しいログインには別の `asid` が割り当てられる (実際のログアウト・ログインでの観測は未実施)
- `kern.bootsessionuuid` は起動時に 1 回生成される (XNU `IOPMrootDomain::initializeBootSessionUUID`)。同じ起動の間に生存しているプロセスはすべて同じ値を読むため、生存中のプロセスどうしの比較では `asid` のみが違いを表す。`asid` の採番は起動ごとに 100000 から始まり、別の起動で同じ値が現れうるため、組にすることで起動をまたいでも一意になる
- 同じ利用者でも、GUI のログイン以外の audit session (launchd の Background のドメイン、遠隔接続) が並存する (findings 5 節)
- 別のプロセスの `asid` を root 権限なしで pid から取得する手段は無かった (`launchctl procinfo`・`auditon(A_GETPINFO_ADDR)` は権限が必要、`launchctl bsexec` は切り替わらない)。Unix socket の接続相手の `asid` は `getsockopt(SOL_LOCAL, LOCAL_PEERTOKEN)` でカーネルから取得できた (Bun の `bun:ffi`、daemon 側とクライアント側の両方向、findings 6 節)
- GUI のログインの `asid` は、GUI のログインに属さないプロセスからも `launchctl print gui/<uid>` (`handle`)・`launchctl print user/<uid>` (`gui asid`)・`scutil` の `State:/Users/ConsoleUser` (`kCGSSessionAuditIDKey`) で読めた。`launchctl print` の出力は API ではないと `man 1 launchctl` が明記している
- 別の session のプロセスは自分を GUI のログインの session へ移せない (`launchctl asuser` は `Operation not permitted`)。ただし `launchctl bootstrap gui/<uid> <plist>` で登録したジョブは GUI のログインの session で実行された (Background の session からの試験 1 回)

### 今の daemon とセッションのプロセスの関係

- daemon はクライアント (CLI) の `ensureDaemon` が detached で起動する ([DR-0002](./DR-0002-daemon-supervision.md) §2)。launchd のサービスではなく、起動したクライアントの `asid` を継承する
- 中継プロセス (`ccmsg sidecar pipe`) は Claude Code のプロセスの子 ([DR-0071](./DR-0071-module-pipe-connection.md) Q7) であり、Claude Code のプロセスと同じ `asid` を継承する
- daemon が起動するセッション (Session Launcher の起動コマンド、[DR-0028](./DR-0028-session-kill.md) の `session_restart`) は daemon の子として起動され、daemon の `asid` を継承する。このため、daemon が旧ログインのままであれば、Web UI からセッションを再起動しても旧ログインのままになる
- daemon が停止すると、中継プロセスは接続を閉じられて終了し、module が 250 ms〜5 秒の間隔で起動し直して新しい daemon に名乗り直す (DR-0071 §3、`hooks/module-pipe.ts`)

## 目的

ログアウト・ログインの後に旧ログインに残ったプロセスを、利用者が Web UI と CLI で識別でき、どれを起動し直せば回復するかを判断できるようにする。daemon は利用者の操作を待たずに現在のログインで動作する状態に戻る。

増やしたくないもの:

- エージェントのコンテキストに入る情報 (アイドル中のセッションを起床させる通知、tool `peers` の項目、同じ現在のログインに対する §18 のメッセージの繰り返し)
- セッションの自動の再起動
- 利用者の自己申告や環境変数に依存した判定 (カーネルまたは launchd から読む値で判定する)
- daemon を外部の supervisor に常駐登録すること ([DR-0002](./DR-0002-daemon-supervision.md) §2)

## Decision

kawaz 2026-12-08 の要件。原文:

> session情報にプロセス起動時のasidとbootsessionuuidを含めておいてほしい。他のスクリプトではこんな風にとって2つ合わせて「今のログイン」の識別子として利用してる。

> agentのpeerツールに出す必要は無いかもしれないがcliでは取りたい。また、daemon側で雑タイミングのポーリングまたはイベント駆動で取れるならそれでも良いが、まぁ要はasidの変化を検出できるようにしておいて、もし既存セッションとの食い違いがあれば Status 画面に bootsessionuuidとasidを出しておいて違いがあれば警告表示と回復するには一度プロセス再起動で治るということがわかっているのでそれを行うよう促すメッセージ表示をするようにしてください。TL一番下辺りにも「現在のログイン」が変わったので再起動すべきというメッセージを出してください。エージェントのコンテキストに変化を通知する必要はありません(休眠セッションが無駄に起きてコスト発生が起きるべきではないので)

> また daemon 自身も起動時のbootsessionuuidとasidを持っておきその変化を検出したらdaemon自身は自動で再起動するようにしてください。各セッションを再起動するかどうかはバックグラウンドやエージェントの稼働状況もあるので自動では行いません。

> 表示自体は常に表示を追加します。警告が異なる場合に出るだけです。

> sidecar pipeだっけ？も自動で再起動して良いと思う。これはdaemonがsidecarを殺せば自動で起動してくるんだっけ？

kawaz 2026-12-15 の要件 (別のログインに残ったセッションについて)。原文:

> 人が対応するまでそのエージェントは謎にネットワークが繋がらなかったりKeychainアクセスが失敗し始めたりして無駄な確認で混乱したりするから、別ログインに関してはTLに再起動ボタンを置くんじゃなく、この状態で始めてターンが動くときに「現在のプロセスはログインを跨いで生存しており、ネットワークやKeychainアクセスなどで様々な不具合が起きやすい状態にあります。ccms_v1_session で自身の再起動を行うことで正常化出来ます。実施タイミングは任せます。」というのを一度コンテキストに追加するようにしましょう。対象はmainのみで良いです。なおこの指示は現在のログインに対して1度だけで良いです。でないと任せると言っている以上は再起動前に確認などを始めるでしょうけど、その都度同じメッセージが追加されるべきではないので。再起動されたらそのフラグは消して良いでしょう(コンテキスト追加したというフラグはdaemonではなくmodのメモリ内に持てば自然とクリアされますね)。

> daemonは既に自動ログインは持ってますよね。あとはタイミングかな。今のチェックイベントだとタイミングが遅くなるかもしれないのでいつ確認するべきかを考え直すべきですね。

### 1. 各セッションの情報にログインを含める

各セッションの情報に、そのセッションのプロセスの `asid` と `bootsessionuuid` を含める。

### 2. CLI で取得できる。エージェントの tool `peers` には含めない

`ccmsg peers` で取得できる。エージェント向けの tool `peers` (op `peer_list`) には含めない。

### 3. Status 画面と Timeline の表示

- Web UI の Status 画面に、そのセッションの `bootsessionuuid` と `asid` を常に表示する
- 「現在のログイン」とセッションの値が異なる場合にのみ、警告と、プロセスの再起動で回復することを促すメッセージを追加で表示する
- Timeline の最下部付近に、値が異なる場合にのみ、「現在のログイン」が変化したため再起動すべき旨のメッセージを表示する

### 4. エージェントのコンテキストには、ターンの実行時に 1 回だけメッセージを追加する

- 値の変化をエージェントのコンテキストに通知して、アイドル中のセッションを起床させることはしない
- セッションのプロセスが現在のログインとは別のログインにある状態で、メインセッションのターンが実行される時に、再起動で正常化できることを伝えるメッセージをコンテキストに 1 回だけ追加する。追加するのは現在のログインに対して 1 回とし、追加済みのフラグは hooks module のメモリに持つ (セッションの再起動で消える)。subagent・teammate のコンテキストには追加しない (§18)

### 5. daemon は自動で再起動し、各セッションは自動で再起動しない

- daemon 自身も起動時の `bootsessionuuid` と `asid` を保持し、「現在のログイン」が変化したことを検出した場合は自動で再起動する
- 各セッションは自動では再起動しない (バックグラウンドの処理やエージェントの稼働状況があるため)。版の古い、長く止まっているセッションの自動の再起動は [DR-0079](./DR-0079-auto-restart-stale-sessions.md) で定め、別のログインのセッションはその対象から外す
- 中継プロセス (`ccmsg sidecar pipe`) は自動で起動し直してよい (§11)

### 裁定 (kawaz 2026-12-08)

起草時の「未決」を次のとおり裁定した。各項目の比較は Alternatives Considered に記載する。

- **Q1 = A (各セッションの `asid` の取得経路)**: daemon が run の接続の相手から `getsockopt(SOL_LOCAL, LOCAL_PEERTOKEN)` で読み取る。§7 の設計が確定した
- **Q2 = C (「現在のログイン」の定義)**: daemon と同じ利用者の GUI のログイン (launchd の `gui/<uid>`) とする。§9 の定義が確定した
- **Q3 = A (「現在のログイン」の読み取り手段)**: `launchctl print user/<uid>` の `gui asid` の行から読み取る。§9 の 3 つの結果 (既知・ログインなし・不明) とともに確定した
- **Q4 = A (変化の検出の方式)**: §9 の契機 (daemon と別の `asid` の接続、Web UI の接続、セッションの起動の直前) と 60 秒ごとの読み取りとする
- **Q5 (daemon を入れ替える経路)**: 経路 A (クライアントによる入れ替え) と、launchd でのログイン時の daemon の起動 (`ccmsg service`) とする。原文: 「そもそも再起動後に手動で起動しなきゃならないのが不便だったのですが、ユーザがログイン時にlaunchdでdaemon起動するのはだめなん？」。起草時の経路 B (daemon が登録する一時ジョブ) は採用しない。§10 が確定した
- **Q6 (一時ジョブの環境変数から除く値)**: 経路 B を採用しないため不要。ログイン時のジョブの環境変数は、ユーザのログインシェルを介して取得する (§10)
- **Q7 (GUI のログイン以外で起動したセッション)**: 遠隔接続の端末などで起動したセッションも警告の対象とする。警告の文は、ログアウト・ログインで旧ログインに残ったセッションにも、遠隔接続のセッションにも成立する文にする (基本形: 「このセッションのプロセスは、現在のログインとは別のログインで起動しています」)。§14・§15 の文はこの形とする

## Decision の細部 (起草者 2026-12-08)

この節のうち、§7 の取得経路 (Q1)、§9 の「現在のログイン」の定義・読み取り手段・3 つの結果・契機と 60 秒の読み取り (Q2〜Q4)、§10 の経路 A と launchd でのログイン時の起動 (Q5・Q6)、§14・§15 の警告の対象と文の形 (Q7) は裁定で確定した。§18 のメッセージの文面・対象 (メインセッションのみ)・現在のログインに対する 1 回・フラグを module のメモリに持つことは kawaz 2026-12-15 の指示、daemon も別のログインにある間は追加しないこと・文面中の tool 名をエージェントが呼び出す名前にすること・フラグを現在のログインごとに持つことは統括の決定 (kawaz に伝達済み) である。それ以外 (§6 の値の形、§8 の読み取り手段、§9 の実装の細部、§10 のジョブの登録・plist・環境変数の細部、§11、§12 の項目名、§13 の出力の形、§14・§15 の配置と表示の細部、§16、§18 の値の取得と判定のタイミング) は起草者の設計である。

### 6. ログインの値の形と対象の OS

- ログインの値は `{ bootsessionuuid: string, asid: number }` とし、2 つの項目がともに等しい場合に同じログインとする
- macOS でのみ取得する。他の OS では値を保持せず、表示は `—` とし、警告と daemon の再起動は行わない

### 7. 各セッションの値は、run の接続の相手からカーネルで読み取る

- daemon は、run を名乗る接続 (中継プロセスの `module_hello` の接続と、旧版の module のサイドカーの `sidecar_hello` の接続) を受け付けた時点で、`getsockopt(SOL_LOCAL, LOCAL_PEERTOKEN)` で接続相手の `asid` を読み取り、その run の記録 (`sidecar-runs.ts` の `SidecarRun`) に保持する。pid の読み取り (`peer-pid.ts` の `LOCAL_PEERPID`) と同じ箇所で、同じ `bun:ffi` の呼び出しを使う
- 接続相手は Claude Code のプロセスの子 (中継プロセス、サイドカー) であり、Claude Code のプロセスと同じ `asid` に属する (Context)。`asid` は権限なしには変化しないため、読み取った値は Claude Code のプロセスの起動時の値と同じ
- `bootsessionuuid` は daemon 自身の値 (§8) を使用する。同じ起動の間に生存しているプロセスはすべて同じ値を読むため (Context)
- セッションの値 (`PeerInfo.login`) は、そのセッションの生存中の run のうち最後に開始した run の値とする (`hyoui_session_id` の `withTerminal` と同じ選び方、[DR-0035](./DR-0035-user-input-via-composer-fill.md) §3)
- hooks module の無いセッション (登録簿のみで把握するセッション、[DR-0034](./DR-0034-peer-socket-injection.md) §5) は値を保持しない。表示は `—` とし、警告は表示しない
- hooks module の変更は不要。旧版の module のセッションも、daemon の更新後に名乗り直した時点で値を保持する
- 接続相手の `asid` は、daemon の Unix socket (`daemon.sock`) の接続を受け付けた時点で 1 回読み取り、接続に保持する。run の名乗りはその値を使い、§9 の契機の判定にも同じ値を使う

### 8. daemon 自身の値

- daemon は起動時に `getaudit_addr` で自分の `asid` を、`sysctlbyname("kern.bootsessionuuid")` で `bootsessionuuid` を読み取り、生存中保持する (外部コマンドを起動しない、findings 7 節)
- 値は起動時に 1 回のみ読み取る。daemon の `asid` は daemon の生存中は変化しない

### 9. 「現在のログイン」の定義と読み取り

- 「現在のログイン」は、daemon と同じ利用者の GUI のログイン (launchd の `gui/<uid>` ドメイン) とする。`bootsessionuuid` は daemon 自身の値、`asid` は `launchctl print user/<uid>` の `gui asid` の行から読み取る (裁定 Q2・Q3)
- 読み取りの結果は次の 3 つのいずれかとする:
  - **既知**: `gui asid` の値を読み取れた
  - **ログインなし**: `launchctl print` は成功したが `gui asid` の行が無い (GUI のログインが無い)
  - **不明**: `launchctl` の実行に失敗した、または出力を解釈できなかった
- 「ログインなし」と「不明」の間は、セッションの警告と daemon の再起動を行わない。`launchctl print` の出力は API ではないため、解釈できない出力を「ログインが変化した」と扱わず「不明」に倒す
- 出力の解釈: 出力の構造 (先頭の行が `user/<uid> = {`、最後の行が対応する閉じ括弧 `}`) を確認し、`gui asid` の語を含む行がすべて既知の形 (1 つのタブ、`gui asid = <10 進の整数>`) で 1 つの値であれば「既知」とする。構造を確認でき、`gui asid` の語を含む行が 1 つも無い場合のみ「ログインなし」とする。それ以外 (構造を確認できない出力、`gui asid` の語を含むが既知の形と一致しない行、値の異なる複数の行) は「不明」とする。「ログインなし」の実際の出力は未観測である (findings の未確認の事項)。`launchctl` は `/bin/launchctl` を空の環境で起動し、終了コードが 0 以外の場合と 2 秒を超えた場合は「不明」とする (1 回の実測は 14 ms。2 秒は応答しない `launchctl` が hello の応答を止め続けないための上限)
- 読み取る契機 (裁定 Q4):
  - daemon の Unix socket への接続のうち、接続相手の `asid` (`LOCAL_PEERTOKEN`) が daemon 自身の `asid` と異なるもの。新しいログインで起動したクライアント (CLI、新しいセッションの `ccmsg sidecar begin` と中継プロセス) の接続が該当する
  - 利用者の hello (role が `user` の hello。Web UI の WebSocket の接続と CLI のコマンド)。daemon は読み取りを終えてから hello に応答し、応答の `current_login` は読み取った値とする。Web UI は hello の応答の後に購読を開始するため、読み取りの結果を push のみで伝えると、購読の前の変化を受け取れない
  - daemon がセッションを起動する直前 (Session Launcher の起動、tool `launch`、`session_restart`)。起動したセッションの警告の判定に、その時点の現在のログインを使うため。起動は読み取りの完了を待たない
  - daemon の起動時と、その後の 60 秒ごとの定期的な読み取り
- 読み取りの最中に依頼された読み取りは、同じ読み取りの結果を共有する (`launchctl` を重ねて起動しない)。セッションの hello と ping は読み取りを行わず、最後の読み取りの結果を返す
- 60 秒ごとの読み取りの根拠: 上の 3 つの契機は、いずれも新しいログインのプロセスか Web UI の操作を伴う。Web UI は別の端末 (Tailscale 経由の端末など、[DR-0004](./DR-0004-webui-architecture.md) §3) から開いている場合はログアウト・ログインの後も接続が維持され (daemon が生存する場合)、新しい接続の契機が発生しない。その表示が古いまま残る時間の上限を 60 秒とする。1 回の読み取りは `launchctl` の起動 1 回 (実測 14 ms) であり、60 秒に 1 回の負荷は無視できる。ログアウトからログインまでは利用者の操作を伴うため、秒単位の検出は不要と判断した (間隔の値は観測に基づくものではない)
- 読み取った値が前回と異なる場合、daemon は Web UI に push する (§12)

### 10. daemon を現在のログインで起動し直す

daemon は自分自身を現在のログインの session へ移せない (findings 9 節: `launchctl asuser` は `Operation not permitted`)。そのため、現在のログインに属するプロセスに新しい daemon を起動させる。経路は次の 2 つ (裁定 Q5)。

- **経路 A (クライアントが入れ替える)**: `ensureDaemon` (`packages/cli/src/client.ts`) が、版の比較 (DR-0002 §4) の後に、daemon のログイン (hello の応答の `login`、§12) と自分自身のログイン (`getaudit_addr`) を比較する。異なり、かつ自分自身の `asid` が「現在のログイン」(§9 と同じ `launchctl print user/<uid>` の読み取り。daemon のログインが自分と異なる場合のみ読む) と一致し、かつ自分自身の版が daemon の版以上の場合に、`{ op: "shutdown", reason: "login" }` を送信し、旧 daemon の終了を待ってから daemon を起動する (版の入れ替えと同じ手順)。自分自身が現在のログインでない場合 (旧ログインに残ったセッションの Bash から実行した CLI、遠隔接続の端末の CLI) は入れ替えない。このため、経路 A の判定によって旧ログインのクライアントが daemon を旧ログインの daemon に置き換えることは起きない (版の入れ替えなど経路 A 以外の起動は Consequences)。daemon の方が新しい版の場合も入れ替えない (旧い版のクライアントが daemon を旧い版に戻すと、新しい版のクライアントが版の比較で再び入れ替え、交互に入れ替わるため)。hello の応答に `login` を含まない daemon (macOS 以外、本 DR の実装前の版) は入れ替えない (実装前の版は版の比較で入れ替わる)
- **launchd でのログイン時の起動 (`ccmsg service`)**: 利用者が `ccmsg service register` で登録した場合、ログインのたびに launchd が GUI のログインのドメイン (`gui/<uid>`) でジョブを 1 回実行する。ジョブのプロセスは現在のログインの session に属するため (findings 9 節)、ジョブが経路 A の `ensureDaemon` を実行すると、旧ログインの daemon は入れ替わり、daemon が無ければ現在のログインで起動する。登録は opt-in であり、登録しない場合は経路 A のみが動作する
  - 登録: `~/Library/LaunchAgents/com.github.kawaz.claude-ccmsg.daemon.plist` を書き、`launchctl bootstrap gui/<uid>` で読み込む (ログインのたびに launchd が読み込む)。解除は `launchctl bootout` と plist の削除。macOS 以外では、原因と代わりの起動方法 (`ccmsg daemon start`) を記載したエラーを返す
  - plist: `RunAtLoad` を真、`KeepAlive` を設定しない。版の入れ替えはクライアントが行い (DR-0002 §4)、停止した daemon は次のクライアントが起動するため、launchd に daemon を常駐させない。`AbandonProcessGroup` を真とする (daemon は detached で自分のプロセスグループを持つが、ジョブの終了で launchd が子を終了させないため)。`ProcessType` を `Interactive` とする (未指定の場合に launchd が適用する CPU・I/O の制限を避けるため)。読み込みの時点でもジョブは 1 回実行される
  - ジョブの判定: 現在のログインと同じログインで、ジョブの版以上の daemon が動作中であれば、ログインシェルを実行せずに終了する (入れ替えも起動も不要なため。登録の時点の実行が動作中の daemon を止めない)。それ以外の場合に、ログインシェルの環境を取得して `ensureDaemon` を実行する
  - ジョブが実行するもの: PATH ランチャー (`packages/cli/path-launcher.sh`、`just install-launcher` で配置する) 経由の `ccmsg service run`。plugin の更新でパスが変わらない実行ファイルがランチャーのみのため。登録時に PATH 上でランチャーが見つからない場合は、配置の手順を記載したエラーを返す。plist の `EnvironmentVariables` には、ランチャーが必要とする `PATH` (`jq` と `bun` のディレクトリと基本のコマンドのディレクトリのみ。登録のたびに長くならない)、登録したシェルの `CLAUDE_CONFIG_DIR` (ランチャーがどの config dir の plugin を実行するか)、daemon のファイルの場所を決める変数 (`PATH_ENV_KEYS`: `CCMSG_STATE_DIR`・`XDG_STATE_HOME`・`CCMSG_CONFIG_DIR`・`XDG_CONFIG_HOME`・`CCMSG_DATA_DIR`・`XDG_DATA_HOME` のうち値のあるもの) を記載する。値の無い変数は記載しないことで「無い」状態も固定する。既に別の値で登録された plist がある場合は差分を示して置き換えず、`--force` で置き換える (登録したシェルと今のシェルで daemon の場所が異なる可能性があるため)
  - 環境変数: launchd が起動するプロセスはシェルの環境を持たないため、`ccmsg service run` はユーザのログインシェル (`SHELL`、無ければパスワードデータベースの値) を `-lic` で 1 回実行し (標準入力は `/dev/null`)、その環境を読む。出力は印 (実行ごとに作る値) で区切った `env -0` の形で読み、設定ファイルが出力する他の文字列と区別する。daemon の環境は、launchd の環境 (plist の値を含む) の上にログインシェルの環境を重ねる。plist に固定した値 (`CLAUDE_CONFIG_DIR` と `PATH_ENV_KEYS`) は、ジョブとジョブが起動する daemon の両方で、ログインシェルの値より優先する (plist に無い変数は、ログインシェルに値があっても含めない)。登録したシェルと同じ plugin と daemon に到達するため。環境の取得は、終了の印を読み取った時点で完了とする (設定ファイルが標準出力を継承する常駐プロセスを起動した場合に、出力が閉じるまで待たないため)。その後、シェルの終了を 1 秒まで待ち (印の後に残るのはログアウトの設定ファイルのみで、`zsh -lic` は印の 1 ms 以内に終了した)、0 以外で終了した場合は取得した環境を採用しない。1 秒までに終了しない場合は取得した環境を採用する。シェルは別のプロセスグループで起動し、10 秒以内に終了の印を出力しない場合はグループ単位で終了させる (`zsh -lic` の実測 0.7〜1.12 秒に余裕を持たせた値)。環境を取得できない場合 (時間切れ、印を出力せずに終了、印の後に 0 以外で終了) は launchd の環境のまま起動する。対応するシェルは、`-lic` と、コマンドの後の位置引数 (`$1`) を解釈する sh 系のシェル (zsh・bash・sh) である。それ以外のシェルでは印を出力できず、launchd の環境のまま起動する。どちらの環境を使ったかは、ジョブの記録 (`<state dir>/service.log`、plist の `StandardOutPath`・`StandardErrorPath`) に書く。ジョブは daemon.log に書き込まない (daemon.log のローテーションは daemon のみが行うため)。daemon を起動する時の既存の環境変数の扱い (DR-0002 §2 の `env-patterns.ts` と `TMPDIR` の置き換え) はそのまま適用する
  - 状態の確認: `ccmsg service status` は `{ registered, label, path, service: { loaded, running, pid, last_exit } }` を返す。`registered` は plist の有無、`service` は `launchctl print gui/<uid>/<label>` の最上位の `state`・`pid`・`last exit code` の行から読む。読み取れない項目 (動作中でない時の `pid`、終了したことの無い時の `last_exit`) は省略する。読み込まれていない場合は `{ loaded: false, running: false }`
  - 置き換えと解除で `launchctl bootout` が失敗した場合は、plist を置き換え・削除せず、`bootout_failed` として launchctl の出力と対処を返す
  - CLI の基準との差分: 所有者の CLI の基準 (reference の `cli-design/daemon-subcommands`) の `service` の体系に合わせる。差分は次のとおり。常駐の監督者 (`daemon supervise`) を登録せず、ログイン時に 1 回実行するジョブを登録する (ccmsg の daemon は 1 台で、監督者を持たない)。`service start`・`stop`・`log` を持たない (ジョブは 1 回実行のため起動・停止の対象が無い。記録は `<state dir>/service.log`)。ジョブが実行する `service run` を持つ。`status` は `registered` と `service` のみを返し、監督者の頼み口の到達 (最上位の `running`・`pid`) と `instances` を持たない
- 経路 A は shutdown の理由に `login` を記録する (daemon.log の `graceful shutdown (login)`)
- daemon の再起動はセッションの会話に何も投入しない (DR-0002 §4「更新通知も会話へ投入しない」と同じ)
- 未確認: ログアウトの時に launchd が旧ログインの daemon を終了させるか (daemon は launchd のジョブではなく、detached で起動したプロセスである)。終了させない場合は、ログイン時のジョブの経路 A で入れ替わる
- 未確認: ジョブの `ProcessType` (`Interactive`) が、ジョブから起動した daemon に継承されるか

### 11. 中継プロセスの扱い (kawaz 2026-12-08 の問いへの回答)

- daemon が停止すると (§10 の経路 A でも、ログイン時のジョブでも)、中継プロセスは接続を閉じられて終了し、module が 250 ms から倍にしつつ最大 5 秒の間隔で起動し直して、新しい daemon に名乗り直す (`hooks/module-pipe.ts` の `readPipe`・`reopenLater`・`keepPipe`、DR-0071 §3)。daemon が中継プロセスを終了させた場合も同じ経路で起動し直す。そのため、daemon の再起動に加えて中継プロセスを終了させる手順は不要
- 中継プロセスを起動し直しても、ログインの問題は解消しない。中継プロセスは Claude Code のプロセスの子として起動され、Claude Code のプロセスの `asid` を継承するため、起動し直した後も旧ログインのままである。また、症状 (ssh が使用できない等) が起きるのは Claude Code のプロセスとその子 (Bash の tool が起動するコマンド) であり、中継プロセスは daemon の Unix socket との中継のみを行い、ログインに結び付いた資源を使用しない
- 新しい daemon は、名乗り直した中継プロセスの接続から各セッションの `asid` を読み取る (§7)。旧ログインのセッションは旧ログインの値のまま記録され、§14・§15 の警告の対象になる

### 12. protocol に追加する項目

- `LoginIdentitySchema`: `{ bootsessionuuid: string, asid: number }` (`asid` は符号なしの整数) (`packages/protocol/src/login-identity.ts`)。「現在のログイン」の値は `CurrentLoginSchema` (`LoginIdentity` または `null`)
- `PeerInfo.login`: optional の `LoginIdentity` (§7)。`peers` の応答と `peers` の push に含め、`peersCompareKey` に含める (run の名乗りと終了でのみ変化する)
- op `peer_list` の応答 (tool `peers`) には追加しない (§2)
- hello の応答と ping の応答: `login` (daemon 自身の値、§8) と `current_login` (§9 の結果。既知なら `LoginIdentity`、ログインなしなら `null`、不明なら項目なし)
- stream event `{ ev: "current_login", current_login }` (`CurrentLoginStreamEventSchema`、`login-identity.ts`): §9 の読み取り結果が変化した時に Web UI の購読者へ push する (`claude_version` の push と同じ形)。`module_hello` を受けた hooks module の pipe にも同じフォーマットで書き込む (§18)
- `module_hello` の応答: `session_login` (セッションのプロセスのログイン)・`login`・`current_login` (`RunLoginsSchema`、§18)。いずれも、daemon が値を取得できていない場合は項目なし
- shutdown の `reason` に `login` を使う (`reason` は文字列のため、protocol の変更は無い)
- hooks module が `module_hello` の応答と `current_login` の push を読むため (§18)、`PROTOCOL_VERSION` の minor を上げる (DR-0002 §4)。CLI と Web UI だけが読む項目は、plugin の更新で同時に更新される

### 13. CLI

- `ccmsg peers`: 応答をそのまま JSON で出力する既存の形のため、各セッションの `login` が出力される。help の `peers` の説明に `login` を追記する
- `ccmsg status`: ping の応答を出力する既存の形のため、daemon 自身の `login` と `current_login` が出力される
- `ccmsg service register [--force] | unregister | status | run` を追加する (§10)。help (`ccmsg service --help` と `--help-full`) に記載する。リポジトリに補完の定義は無い

### 14. Status 画面

- Status タブの「セッション情報」の表 ([DR-0020](./DR-0020-session-status-tab.md)) の `PID` の後に、`BOOTSESSIONUUID` と `ASID` の行を常に表示する。値が無い場合は `—`。既存の `Fact` の部品を使い、値のコピーボタンを付ける
- `PeerInfo.login` と `current_login` がともに既知で、値が異なる場合のみ:
  - 2 つの行の値を警告の色 (`--danger`、`CCMSG` の行の古い client の表示と同じ) にし、title に現在のログインの値を表示する
  - 表の直後に警告のメッセージを表示する。文: 「このセッションのプロセスは、現在のログインとは別のログインで起動しています (現在のログインの asid は `<asid>`)。ssh や認証の操作が失敗することがあります。プロセスを再起動すると回復します。」。続けて、同じ画面の「セッション操作」の再起動のボタン ([DR-0028](./DR-0028-session-kill.md)) を案内する
  - daemon 自身のログインも現在のログインと異なる場合 (§10 の入れ替えがまだ行われていない場合。ログイン時のジョブを登録していない場合に、現在のログインのクライアントが接続するまでの間) は、「daemon も現在のログインとは別のログインで動作しているため、このまま再起動しても同じログインで起動します。現在のログインの端末で `ccmsg daemon restart` を実行してから再起動してください。」を併記する
- `current_login` がログインなしまたは不明の場合は、警告を表示しない

### 15. Timeline の最下部のメッセージ

- セッション本体の Timeline の末尾に、§14 の警告の条件が成り立つ間のみ、メッセージを 1 行表示する。文: 「このセッションのプロセスは、現在のログインとは別のログインで起動しています。再起動してください。」。daemon も以前のログインの場合は §14 と同じ文を併記する
- 配置は [DR-0054](./DR-0054-timeline-day-bands.md) §1 の末尾の並びの `Waiting...` ([DR-0059](./DR-0059-timeline-waiting-notice.md)) の後、`↑最新のプロンプトへ移動↑` の前とする。部品と扱いは `Waiting...` と同じ (`timeline/bubbles.tsx` の `WaitingNotice` と同じ形の行、`components/LoginWarning.tsx` の `TimelineLoginNotice`)。会話の行として扱わない (既読・検索・選択・位置・ブックマークのいずれも対象にしない)。色は `--danger`
- subagent・teammate・agy の会話の Timeline、Files・Status・Terminal タブには表示しない (DR-0059 §1 と同じ範囲)
- 表示の有無は Web UI が store の `peers` と `current_login` から描画時に導出する

### 16. エージェントへの通知

- daemon はログインの変化を、セッションの会話への投入 (`notice.append`、`prompt.send`、`agent.send` など daemon から module への依頼) で伝えない。会話に入るのは、module が §18 の条件で追加するメッセージだけである
- tool `peers` の応答 (op `peer_list`) には含めない (§12)
- daemon の再起動に伴う、中継プロセスの再接続後の `module_hello` は、会話の turn を発生させない (DR-0071 の既存の動作)
- §18 のメッセージは、メインセッションのターン中にだけ追加し、turn を発生させない

### 17. 変更対象のファイル

- protocol: `packages/protocol/src/login-identity.ts` (`LoginIdentitySchema`・`CurrentLoginSchema`・`RunLoginsSchema`・`CurrentLoginStreamEventSchema`)、`response-sessions.ts` (`PeerInfo.login`、hello の応答の `login`・`current_login`、`module_hello` の応答の §18 の項目)、`response-host.ts` (ping の `login`・`current_login`)、`stream-event.ts` (`current_login`)、`protocol-version.ts` (§18 で minor を上げる)、shutdown の `reason`
- daemon:
  - `packages/daemon/src/peer-pid.ts` (`LOCAL_PEERTOKEN` の読み取りを追加)
  - `login-identity.ts` (自分の `asid` と `bootsessionuuid` の読み取り、`launchctl print user/<uid>` の解釈、現在のログインの読み取りと 60 秒の読み取り)
  - `server.ts` (接続時の `asid` の読み取り、`peerInfoOf` と `peersCompareKey`、hello と ping と `module_hello` の応答、`current_login` の push (Web UI と module の pipe)、§9 の契機と 60 秒の読み取り、shutdown の `reason`)
  - `sidecar-runs.ts` (run の記録に `asid`)
  - `server.ts` の `startLaunch` と `session_restart` (起動の直前の読み取り、§9)
- CLI: `packages/cli/src/client.ts` (`ensureDaemon` の経路 A)、`packages/cli/src/service.ts` (`ccmsg service`)、`packages/cli/src/index.ts` (`peers`・`status`・`service` の help)
- protocol: `packages/protocol/src/paths.ts` (`PATH_ENV_KEYS`)
- hooks module (§18): `hooks/login-note.ts` (文面・条件・フラグ・判定)、`hooks/module-pipe.ts` (`module_hello` の応答と push の値の保持、`pipeLogins`・`loginListeners`)、`hooks/bus.ts` (判定のタイミング)、`hooks/register.ts`
- Web UI: `packages/webui/src/client/store.ts` (`daemonLogins`: daemon の `login` と `current_login`)、`ws.ts` (hello・ping の応答と `ev:"current_login"` の取り込み)、`login-warning.ts` (警告の条件と文)、`components/LoginWarning.tsx` (§14 の警告と §15 の行)、`components/StatusPanel.tsx` (§14)、`components/timeline/Timeline.tsx` (§15)、`app.css`
- テスト: 各パッケージの対応するテスト (`packages/daemon/test/module-hello.test.ts`、`packages/daemon/test/current-login.test.ts`、`hooks/register.test.ts`、`packages/cli/test/cli.test.ts`、`packages/cli/test/version-mismatch.test.ts` など)
- docs: [DR-0002](./DR-0002-daemon-supervision.md) §2・§4、[DR-0054](./DR-0054-timeline-day-bands.md) §1、[DR-0020](./DR-0020-session-status-tab.md) の表、README の Web UI の機能一覧と `ccmsg service`、CHANGELOG

### 18. 別のログインに残ったセッションのエージェントへのメッセージ

- メッセージ (kawaz 2026-12-15 の文面。tool 名はエージェントが呼び出す名前 `mcp__ccmsg-v1__session`。`hooks/login-note.ts` の `LOGIN_NOTE`): 「現在のプロセスはログインを跨いで生存しており、ネットワークやKeychainアクセスなどで様々な不具合が起きやすい状態にあります。mcp__ccmsg-v1__session で自身の再起動を行うことで正常化出来ます。実施タイミングは任せます。」
- 追加する条件: セッションのプロセスのログイン・daemon 自身のログイン・現在のログインがすべて既知で、セッションのログインが現在のログインと異なり、daemon のログインが現在のログインと等しい。daemon も別のログインにある間は追加しない (その間にセッションを再起動すると daemon のログインで起動し、module のメモリのフラグは再起動で消えるため、追加・再起動・追加を繰り返す)。daemon が現在のログインに切り替わった後 (§10) に追加する
- 1 回: 追加した時点の現在のログインを、追加済みのフラグとして module のメモリに持つ (module がリロードされると消える)。フラグには追加したログインをすべて記録し、そのいずれかが現在のログインである間は追加しない (現在のログインが A → B → A と戻っても、A にはもう追加しない)。まだ追加していないログインが現在のログインになり、条件が成り立てば追加する。セッションのプロセスを再起動すると module がリロードされるため、フラグは消える。メッセージが会話に入らなかった場合 (`$.session.append` の失敗、上位の plugin による拒否、メッセージを付けたプロンプトの drop と submit の失敗) はフラグを取り消し、次の判定で追加する。フラグは判定のたびに追加より先に立てるため、同時に実行された判定で 2 回追加することはない
- 対象: メインセッションの会話のみ。subagent・teammate の会話には追加しない。composer の無いセッション (`-p`) には追加しない
- 値の取得: daemon は `module_hello` の応答に、セッションのプロセスのログイン (`session_login`: `module_hello` を送った接続の相手 (中継プロセス) の `asid` (§7) と daemon の `bootsessionuuid`)、daemon 自身のログイン (`login`)、最後に読み取った現在のログイン (`current_login`) を含める。現在のログインの読み取り結果が変化した時は、`module_hello` を受けた module の pipe にも `{ ev: "current_login" }` を書き込む。module は、`module_hello` が成功した pipe の値 (応答の値を、その後の push の現在のログインで上書きしたもの) だけを使い、pipe が閉じたら破棄する。判定は module が持つ値の比較だけで行い、判定のたびに daemon に問い合わせない。daemon の切り替えで pipe が再接続して `module_hello` を送るまでの間の判定では、値が無いため追加せず、フラグも立てない
- daemon は、現在のログインの読み取りを待たずに `module_hello` に応答する (§9)。daemon の起動直後に `module_hello` を送った module は `current_login` の無い応答を受け取り、読み取りの完了後に push された値で判定する
- 判定のタイミング:
  - `prompt.submit` (利用者の入力、background task の通知、別セッションからのメッセージ、module が送る起床メッセージ。findings 2026-11-26-idle-notification-events の 2 節)。メッセージは会話の行としては追加せず、プロンプトの `context` に入れて下位の hook に渡す。プロンプトと一緒に会話に入るため、そのターンの最初の request に含まれる (同 findings の 3 節の `PC`。`context` は transcript に `hook_additional_context` の行として残る)。下位の hook がプロンプトを drop した場合はメッセージも入らず、ターンも始まらないので、フラグを取り消す。行として `next` の前に追加すると、drop されても行はアイドル中のメインの会話に残り (engine には追加した行を削除する API が無い)、`next` の後に追加するとターンの開始後になり、最初の request に間に合わないことがあるため。slash command の送信 (`command` のあるもの) では判定しない。built-in の command はターンを始めないことがあり、`/clear` では終了する会話にメッセージが残ってフラグだけが立つため。ターンを始める command は、そのターンの `turn.start` で判定する
  - teammate からの配送の行 (`door: "note"`) が会話に入った後。teammate の配送は `prompt.submit` を経ずにメインセッションのターンを始めるため、idle notification のメッセージ (DR-0039 §10) と同じ箇所で追加する。配送の行が拒否された場合 (`{ deny }`) は会話に入らずターンも始まらないため、追加しない
  - メインセッションの `turn.start` の前。上の 2 つを経ずに始まったターンのため。`turn.start` で追加した行は、そのターンの最初の request に含まれないことがあり (findings 2026-11-26-idle-notification-events の 3 節)、その場合は次の request に含まれる
  - メインセッションのターン中に daemon が値を再送した時 (再接続後の `module_hello` の応答と `current_login` の push)。長いターンの途中で daemon が切り替わった場合に、ターンの終了を待たずに追加する。ターン中に追加した行は、そのターンの次の request に含まれる (同 findings の 3 節の `RA`)
- メインセッションがターン中でない時に値が変わった場合は追加せず、次のターンの開始時に判定する。ターン中でないメインの会話に追加した行はターンを開始させずに次のターンを待つが、その間に利用者がセッションを再起動した場合に、再起動後の request に古いメッセージが含まれるかは未確認のため
- リモート接続の端末で起動したセッションにも同じ条件で追加する (kawaz 2026-12-15)。daemon は `asid` だけを比較し、リモート接続かどうかは区別しない。メッセージを受けたセッションが自身を再起動すると、daemon が起動コマンドでセッションを起動するため、daemon と同じログインになる

## 影響を受ける既存の記述

- [DR-0002](./DR-0002-daemon-supervision.md) §2「外部 supervisor 不使用」: ログイン時の起動の opt-in の登録 (`ccmsg service`、§10) を持つ。常駐の監視 (`KeepAlive`) は行わない
- [DR-0002](./DR-0002-daemon-supervision.md) §4: クライアントが daemon を入れ替える条件に、版の比較に加えてログインの比較 (§10 の経路 A) が加わる。shutdown の `reason` に `login` が加わる
- [DR-0054](./DR-0054-timeline-day-bands.md) §1 の末尾の並び: `Waiting...` の後にログインのメッセージ (§15) が加わる
- [DR-0020](./DR-0020-session-status-tab.md) の identity の表: `BOOTSESSIONUUID` と `ASID` の行が加わる (§14)
- [DR-0059](./DR-0059-timeline-waiting-notice.md) §2「その下に来るのはフロー外の「↑最新のプロンプトへ移動↑」のみ」: ログインのメッセージが `Waiting...` の下に加わる
- [DR-0071](./DR-0071-module-pipe-connection.md) §6: daemon が module の pipe に書き込むものに `{ ev: "current_login" }` が加わり、`module_hello` の応答に §18 のログインの項目が加わる

## Alternatives Considered

| 案 | 不採用の理由 |
|---|---|
| 各セッションの `asid` を hooks module が `/usr/bin/id -A` と `sysctl -n kern.bootsessionuuid` で読み、`module_hello` で名乗る (Q1 の B) | 値が module の自己申告になる。旧版の module のセッションは module の更新後に起動したものしか対象にならない。module の変更と bundle の更新が必要で、module の読み込みごとに外部コマンドを 2 回起動する。裁定は A (daemon が `LOCAL_PEERTOKEN` で読む) |
| 「現在のログイン」を daemon の起動時の値とする (Q2 の A) | daemon 自身の値は生存中変化しないため、ログインの変化を検出できない |
| 「現在のログイン」を最後に接続したクライアントの値とする (Q2 の B) | 旧ログインに残ったセッションの Bash から実行した CLI (`ccmsg notify` など) や遠隔接続の端末の CLI が接続するたびに値が入れ替わる |
| 「現在のログイン」を `scutil` の `State:/Users/ConsoleUser` の `kCGSSessionAuditIDKey` で読む (Q3 の B) | コンソールの利用者の値であり、高速ユーザスイッチで別の利用者がコンソールを使用している間は、自分の GUI のログインを返さない (未確認)。`SessionInfo` の各項目の意味は公開文書で未確認 |
| 「現在のログイン」を `auditon(A_GETSINFO_ADDR)` で `asid` を走査して探す (Q3 の C) | `auditon` は macOS 11 から deprecated で、`asid` の範囲を走査する必要がある。旧ログインの daemon から `launchctl print` が動作しないと判明した場合は併用する |
| `scutil` を常駐する子プロセスとして起動し、`n.watch` で変化の通知を待機する (Q4 の B) | 子プロセスを 1 つ常駐させ、その終了と再起動を管理する必要がある。ログアウト・ログインで通知が届くか、旧ログインの daemon から `scutil` が動作するかは未確認 |
| 60 秒ごとの読み取りのみで検出する (Q4 の C) | 新しいログインのクライアントの接続の時点で検出できず、最大 60 秒の間、表示が古いまま残る |
| GUI のログイン以外 (遠隔接続の端末など) で起動したセッションを警告の対象から外す (Q7) | session の `flags` (`IS_REMOTE`) で判定する必要があり、判定の材料が増える。そのセッションも GUI のログインの資源を使用できない |
| daemon が pid から各セッションの `asid` を読み取る | root 権限なしでは取得できない (`launchctl procinfo`、`auditon(A_GETPINFO_ADDR)`、findings 5 節) |
| 環境変数 `SECURITYSESSIONID` で各プロセスのログインを判定する | 親から継承される値であり、プロセスの実際の session と一致しない場合がある (findings 10 節)。daemon の環境を継承して起動したセッションは daemon の値を継承する |
| daemon が自分自身を現在のログインの session に移して再起動する (`launchctl asuser`) | 別の session のプロセスからは `Operation not permitted` (findings 9 節) |
| 「現在のログイン」が変化したら daemon がその場で終了し、次のクライアントの `ensureDaemon` に起動を任せる | 新しいログインのクライアントが接続するまで daemon が不在になり、Web UI と各セッションの tool が使用できなくなる。旧ログインのまま動作を続け、§10 の経路で入れ替える方が停止時間が短い |
| daemon を launchd の常駐サービスとして登録し、launchd に監視させる (`KeepAlive`、または登録を必須にする) | 版の入れ替えはクライアントが行う (DR-0002 §4) ため、launchd が旧い版を起動し直すと入れ替えと競合する。登録を必須にすると DR-0002 §2 の「意識せず使える」要件と、インストール手順を増やさない方針に反する。採用したのは opt-in の登録によるログイン時の 1 回の起動であり、常駐の監視ではない |
| daemon が「現在のログイン」の変化を検出したら、`gui/<uid>` ドメインに一時ジョブを登録し (`launchctl bootstrap`)、ジョブに `ccmsg daemon restart` を実行させる (起草時の経路 B、Q5 の B) | ログイン時に launchd で daemon を起動する方 (`ccmsg service`) が同じ目的をより単純に満たす。旧ログインの daemon から `launchctl bootstrap gui/<uid>` が成功するかが未確認で、ジョブに渡す環境変数から旧ログインに結び付いた値 (`SECURITYSESSIONID`・`LaunchInstanceID`・launchd の `SSH_AUTH_SOCK`) を除く一覧 (Q6) も未確認の前提に依存していた。ログイン時のジョブはログインシェルの環境で起動するため、除く一覧が不要になる (裁定: kawaz 2026-12-08) |
| ログイン時のジョブが `ccmsg daemon restart` を実行する | 登録の時点の実行 (`RunAtLoad`) のたびに、同じログインで動作中の daemon を再起動する。`ensureDaemon` (版の入れ替えと経路 A) であれば、ログイン時は旧ログインの daemon を入れ替え、同じログイン・同じ版以上の daemon は残す |
| ログイン時のジョブの環境変数を登録時のシェルの環境で固定する | 登録の後にシェルの設定を変更しても反映されない。plist に固定するのは、ランチャーに到達するための値と daemon のファイルの場所を決める値のみとし、それ以外はログインのたびにログインシェルから読む |
| 「現在のログイン」が変化したら各セッションを自動で再起動する | 要件 5 (kawaz 2026-12-08) |
| ログインの変化をそのたびにセッションの会話に通知する | アイドル中のセッションを起床させる (要件 4、kawaz 2026-12-08)。同じ現在のログインに対して同じメッセージが何度も追加される (kawaz 2026-12-15)。§18 は条件が成り立った後の最初のターンで 1 回だけ追加する |
| Timeline に再起動のボタンを置く | 利用者が対応するまでの間、エージェントはネットワークや Keychain の失敗の原因が分からず、無駄な確認を続ける (kawaz 2026-12-15)。Timeline の末尾のメッセージの行 (§15) は表示する |
| daemon も別のログインにある間にメッセージを追加する | その間にセッションを再起動すると daemon のログインで起動するため回復せず、module のメモリのフラグは再起動で消えるので、追加・再起動・追加を繰り返す |
| 判定のたびに daemon に問い合わせる (`ping` など) | メインセッションのターンの開始のたびに daemon との往復を待つ (応答しない daemon ではタイムアウトまで待つ)。ターンの途中の変化は問い合わせの時点まで分からない。値が変わるのは `module_hello` の応答と push の時だけで、module が持つ値の比較で足りる |
| ターンの途中の tool の呼び出しの前後でも判定する | 判定に使う値が変わるのは `module_hello` の応答と push の時だけで、その時点で判定するため、tool の呼び出しの時点で判定しても結果は変わらない |
| メインセッションがターン中でない時にも、値の変化の時点で追加する | 「ターンが動くとき」(kawaz 2026-12-15) より前に会話に入る。追加した行がターンを待つ間に利用者が再起動した場合の扱いが未確認 |
| `prompt.submit` で、プロンプトが入る前にメッセージを会話の行として追加し、drop された時に削除する | engine には追加した行を削除する API が無い (`$.session` に `append` はあるが、行を削除する API は無い)。drop されるとメッセージだけがアイドル中のメインの会話に残る |
| 追加済みのフラグを直近の 1 つの現在のログインだけで持つ | 現在のログインが A → B → A と戻ると A に 2 回追加する。「現在のログインに対して1度だけ」(kawaz 2026-12-15) に反する |
| 追加済みのフラグをセッションの id ごとに持つ (`/clear` の後にもう 1 度追加する) | 「現在のログインに対して1度だけ」(kawaz 2026-12-15)。`/clear` の後の扱いは Consequences |
| daemon の再起動時に中継プロセスを明示的に終了させる | daemon の停止で中継プロセスは終了し、module が起動し直すため不要。起動し直しても `asid` は変わらない (§11) |

## Consequences

- ログアウト・ログインの後、旧ログインに残ったセッションは Status 画面と Timeline の末尾で識別できる。回復は利用者がセッションを再起動して行う
- daemon は、現在のログインのクライアントが接続した時点 (経路 A) と、ログイン時のジョブ (`ccmsg service register` で登録した場合) で、現在のログインで起動し直す。その間、Web UI と各セッションの tool は数秒停止し、中継プロセスは自動で名乗り直す
- ログイン時のジョブを登録すると、OS の再起動の後もセッションを開く前から daemon が動作する。ジョブは PATH ランチャーを前提とする
- 経路 A 以外で daemon が起動する場合 (版の入れ替え、`ccmsg daemon restart`、daemon が不在の時のクライアントによる起動) は、実行したクライアントのログインで daemon が起動する。旧ログインに残ったセッションのクライアントや遠隔接続の端末のクライアントが起動した daemon は、次の現在のログインのクライアントの接続 (経路 A) か、ログイン時のジョブが入れ替える。この挙動は許容する
- ジョブの `ProcessType` を `Interactive` としたが、その設定がジョブから起動した daemon に継承されるかは未確認である
- `launchctl` が応答しない場合、利用者の hello は読み取りの上限 (2 秒) まで毎回待機する
- 2 つのクライアントが同時に入れ替え (版または経路 A) を開始した場合、後発のクライアントは旧 daemon の終了を待機してから、先発が起動した daemon に接続する
- daemon が旧ログインのままの間に Web UI から再起動したセッションは、旧ログインで起動する。§14・§15 の文で daemon の再起動を先に行うよう案内する
- `PeerInfo` と ping の応答に項目が増える。tool `peers` の応答は変わらない
- daemon は 60 秒ごとと、利用者の hello・別のログインの接続・セッションの起動の直前に `launchctl` を 1 回起動する
- macOS 以外では、値を保持せず、警告と daemon の再起動を行わない
- 別のログインに残ったセッションのエージェントは、daemon が現在のログインに切り替わった後の最初のターン (ターンの途中で切り替わった場合はそのターンの次の request) で、再起動で正常化できることをメッセージで受け取る。再起動のタイミングはエージェントが決める
- 追加済みのフラグは module のメモリにだけ持ち、module がリロードされるまで保持するため、`/clear` の後の会話には同じ現在のログインの間は追加せず、compaction でメッセージが要約から消えても再追加しない。プロセスを再起動せずに module がリロードされた場合 (plugin の更新など) は、同じ現在のログインでももう 1 度追加する
- リモート接続の端末で起動したセッションにも同じメッセージが追加される。そのセッションが自身を再起動すると、daemon が Session Launcher の起動コマンドでセッションを起動するため ([DR-0028](./DR-0028-session-kill.md) の restart)、リモート接続の端末からは切り離され、daemon と同じログインで動作する
- `PROTOCOL_VERSION` の minor を上げるため、更新前に起動したセッションは Web UI で ccmsg の版が黄色になる (セッションの再起動で解消する)。更新前の module は `current_login` の push を無視する (debug log に 1 行出力する)
- ログアウト・ログインをまたいだ挙動の多くは一次資料からの推定であり、所有者の実機確認 (findings) で `launchctl print` が旧ログインの daemon から動作しないと判明した場合は、Q3 の C (`auditon(A_GETSINFO_ADDR)` の走査) を併用する

## 関連

- [findings 2026-12-08-macos-login-identity](../findings/2026-12-08-macos-login-identity.md) — 識別子の性質、取得手段の観測、所有者に依頼する実機確認の手順
- [DR-0002](./DR-0002-daemon-supervision.md) §2・§4 — daemon の起動経路、版の入れ替え、graceful stop
- [DR-0071](./DR-0071-module-pipe-connection.md) §3・§4・Q7 — 中継プロセスの起動し直し、接続相手の pid の読み取り、中継プロセスの親
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 — run の名乗りと `hyoui_session_id`
- [DR-0020](./DR-0020-session-status-tab.md) — Status タブ
- [DR-0028](./DR-0028-session-kill.md) — セッションの停止と再起動
- [DR-0054](./DR-0054-timeline-day-bands.md) §1・[DR-0059](./DR-0059-timeline-waiting-notice.md) — Timeline の末尾の並び
- [DR-0018](./DR-0018-session-launcher.md) — Session Launcher (daemon の子としてセッションを起動する)
