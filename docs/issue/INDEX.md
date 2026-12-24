このファイルは local-issue が各 issue の frontmatter から生成する。手で編集しない (編集しても次の生成で戻る)。

| date | category | status | issue | title | blocked_by |
|---|---|---|---|---|---|
| 2026-12-08 | task | idea | [session-status-double-subscribe-on-direct-open](./2026-12-08-session-status-double-subscribe-on-direct-open.md) | セッションの URL を直接開いた直後に、session_status_subscribe が 2 回送信される |  |
| 2026-09-19 | idea | idea | [replace-chat-refs-with-quotes](./2026-09-19-replace-chat-refs-with-quotes.md) | ccmsg room/メッセージ参照を引用形式に置き換える |  |
| 2026-07-10 | design | idea | [webrtc-datachannel-transport](./2026-07-10-webrtc-datachannel-transport.md) | WebRTC DataChannel transport 構想 |  |
| 2026-07-10 | design | idea | [webui-bun-fullstack-serving](./2026-07-10-webui-bun-fullstack-serving.md) | Bun 1.3 fullstack 機能への webui 配信経路置換検討 |  |
| 2026-12-24 | task | open | [rename-repo-and-plugin-to-ccmsg](./2026-12-24-rename-repo-and-plugin-to-ccmsg.md) | 新しいリポ kawaz/ccmsg にコードを移し、plugin を ccmsg の名前で出して ccmsg-v1 と入れ替える |  |
| 2026-12-23 | bug | open | [btw-e2e-fails-on-fork-answer-wait](./2026-12-23-btw-e2e-fails-on-fork-answer-wait.md) | btw.e2e.ts が fork の応答待ちでタイムアウトし、全件失敗する |  |
| 2026-12-18 | bug | open | [event-samples-daemon-start-test-times-out-in-full-run](./2026-12-18-event-samples-daemon-start-test-times-out-in-full-run.md) | event-samples の daemon 起動テストが、全テスト実行で 1 回タイムアウトした |  |
| 2026-12-17 | task | open | [rewrite-paraphrased-terms-across-docs-and-strings](./2026-12-17-rewrite-paraphrased-terms-across-docs-and-strings.md) | ドキュメント・tool の説明・メッセージの文字列で、術語を日常語に言い直している箇所をリポジトリ全体で直す |  |
| 2026-12-15 | bug | open | [gone-sessions-test-leaves-temp-dir](./2026-12-15-gone-sessions-test-leaves-temp-dir.md) | テストの一時ディレクトリが、全テスト実行でまれに削除されずに残る (gone- は修正済み、pi- は原因未特定) |  |
| 2026-12-15 | bug | open | [idle-note-added-after-refused-delivery](./2026-12-15-idle-note-added-after-refused-delivery.md) | idle notification のメッセージが、拒否された teammate の配送の後にも追加される |  |
| 2026-12-11 | bug | open | [watch-old-module-reports-refused](./2026-12-11-watch-old-module-reports-refused.md) | protocol 2.46 の daemon は、2.45 以前の module が実行している watch の登録の報告を断り、その登録は status と abort から外れる |  |
| 2026-12-11 | bug | open | [watch-regex-hangs-shared-child](./2026-12-11-watch-regex-hangs-shared-child.md) | watch の破滅的な正規表現は約 400 ms で黙って一致しないになり、同じ子プロセスの他の登録も遅れる |  |
| 2026-12-09 | task | open | [remove-event-samples-op](./2026-12-09-remove-event-samples-op.md) | 古い版の module のための op event_samples の受け口を、古い版のセッションが居なくなったことを確認してから削除する |  |
| 2026-12-08 | design | open | [watch-tool-command-output-to-context](./2026-12-08-watch-tool-command-output-to-context.md) | コマンドの出力の変化をセッションのコンテキストに追加する tool の設計 |  |
| 2026-12-02 | bug | open | [compose-keys-e2e-fails-first-in-full-run](./2026-12-02-compose-keys-e2e-fails-first-in-full-run.md) | just e2e 全体の先頭で compose-keys.e2e.ts の FAB の Tab の試験が 1 回落ちた (単独では通る、原因未特定) |  |
| 2026-12-01 | task | open | [claude-code-2-1-333](./2026-12-01-claude-code-2-1-333.md) | Claude Code 2.1.333 の変化 (/compact の行が session.append に届く、session.state と prompt.submit の wait false) への対応 |  |
| 2026-11-29 | request | open | [agy-in-timeline](./2026-11-29-agy-in-timeline.md) | agy の会話を webui の Timeline とエージェントの一覧で読めるようにする |  |
| 2026-11-26 | idea | open | [idle-notification-drop-duplicate-result](./2026-11-26-idle-notification-drop-duplicate-result.md) | teammate の待機通知の result を、報告が別に届いている時は落とす |  |
| 2026-11-25 | request | open | [agy-tool](./2026-11-25-agy-tool.md) | agy (Antigravity の CLI) を ccmsg の tool から会話として使う |  |
| 2026-11-23 | task | open | [btw-leftovers-after-fork-migration](./2026-11-23-btw-leftovers-after-fork-migration.md) | btw を module の fork に替えた後に残った小さい後片付け |  |
| 2026-11-16 | design | open | [tool-use-result-pairing](./2026-11-16-tool-use-result-pairing.md) | TL で tool_use と tool_result を全部の tool で組にして表示する |  |
| 2026-11-13 | request | open | [request-commission-marker-stall-watchdog](./2026-11-13-request-commission-marker-stall-watchdog.md) | 返事が要る依頼にマーカーを付け、END が無いまま受け手が止まったら送り手に知らせる |  |
| 2026-11-11 | design | open | [vcs-workspace-name-from-jj-record](./2026-11-11-vcs-workspace-name-from-jj-record.md) | peers の vcs.workspace を jj の記録にある workspace 名から取る (今はディレクトリ名) |  |
| 2026-11-05 | bug | open | [timeline-push-cost-after-older](./2026-11-05-timeline-push-cost-after-older.md) | older で読み切った Timeline では live tail の push ごとに重い |  |
| 2026-10-18 | design | open | [split-pane-teammate-sessions](./2026-10-18-split-pane-teammate-sessions.md) | split pane の teammate を ccmsg のセッションとしてどう扱うか |  |
| 2026-10-18 | design | open | [translate-queue-cancel](./2026-10-18-translate-queue-cancel.md) | 詰まった翻訳が後続の翻訳を最大 240 s 止め、webui から取り消せない |  |
| 2026-09-10 | task | open | [ecosystem-review-2026-09](./2026-09-10-ecosystem-review-2026-09.md) | エコシステム外部レビュー (2026-09) の指摘への対応検討 |  |
| 2026-09-07 | design | open | [multi-host-cluster](./2026-09-07-multi-host-cluster.md) | 複数ホストの ccmsg daemon を mesh で束ねる (クラスタ化) |  |
| 2026-09-06 | design | open | [session-list-sections](./2026-09-06-session-list-sections.md) | セッション一覧のセクション再設計 (Paused / Disappeared / 生存統合) |  |
| 2026-08-20 | design | open | [timeline-message-hover-toolbar](./2026-08-20-timeline-message-hover-toolbar.md) | Timeline のメッセージバブル hover ツールバー設計 |  |
| 2026-07-24 | design | open | [ipad-voice-notify-webrtc-audio](./2026-07-24-ipad-voice-notify-webrtc-audio.md) | iPad webapp への音声割り込み通知 (WebRTC audio track + TTS) |  |
| 2026-07-12 | design | open | [passkey-signed-post-antispoofing](./2026-07-12-passkey-signed-post-antispoofing.md) | Passkey 署名による post のなりすまし対策強化 |  |
