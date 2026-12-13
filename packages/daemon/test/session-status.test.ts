import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AgentTreeGroups,
  AgentTreeNode,
  AgentTreeWorkflowGroup,
  JsonObject,
  JsonValue,
  SessionStatusSnapshot,
} from "@ccmsg/protocol";
import {
  assistantContentRow,
  assistantMessage,
  assistantRow,
  attachmentRow,
  line,
  queueOperationRow,
  textBlock,
  toolResultBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import {
  createSessionStatusState,
  createSessionStatusStore,
  externalReadAllowlist,
  MAX_EARLY_TASK_ENDS,
  MAX_PINNED_SESSIONS,
  pinnedCanonicalizer,
  foldLine,
  isSessionStatusCandidate,
  readAgentTree,
  readTeammateModels,
  scanTranscript,
  snapshot,
} from "../src/session-status.ts";
import {
  startInProcessDaemon,
  stopInProcessDaemon,
  appendPushed,
  isKind,
  liveSessionConn,
  pushRows,
  streamMarker,
  sessionConn,
  stampRows,
  userConn,
  fixtureDir,
  defined,
} from "./helpers.ts";
import { PROTOCOL_VERSION } from "@ccmsg/protocol";

const SID_A = "aaaaaaaa-0000-4000-8000-000000000001";
const SID_B = "bbbbbbbb-0000-4000-8000-000000000002";

const START = "2026-07-14T16:27:55.672Z";
const END = "2026-07-14T16:28:55.672Z";

function toolUse(id: string, name: string, input: JsonObject, timestamp = START): string {
  return line(assistantContentRow([toolUseBlock(name, input, id)], { timestamp }));
}

function toolResult(
  id: string,
  result: JsonValue,
  timestamp = END,
  extra: JsonObject = {},
): string {
  return line(
    userContentRow([toolResultBlock("observed result", { tool_use_id: id, ...extra })], {
      timestamp,
      toolUseResult: result,
    }),
  );
}

/** An assistant row with the usage of one request, and no `effort` unless
 * given (the CC versions before 2.1.212 wrote none). */
function assistantUsage(
  tokens: {
    input: number;
    cacheRead: number;
    cacheCreation: number;
  },
  opts: {
    model?: string;
    timestamp?: string;
    isSidechain?: boolean;
    usage?: JsonValue;
    effort?: string;
  } = {},
): string {
  const { effort: _effort, ...row } = assistantRow({
    isSidechain: opts.isSidechain ?? false,
    timestamp: opts.timestamp ?? START,
    message: assistantMessage({
      model: opts.model ?? "claude-fable-5",
      usage: opts.usage ?? {
        input_tokens: tokens.input,
        cache_read_input_tokens: tokens.cacheRead,
        cache_creation_input_tokens: tokens.cacheCreation,
      },
      content: [textBlock("observed assistant output")],
    }),
  });
  // effort は top-level (message 配下ではない) — CC 2.1.212+ の実 transcript 形。
  return line(opts.effort !== undefined ? { ...row, effort: opts.effort } : row);
}

function teammateRelay(content: string, timestamp = END): string {
  return line(
    userContentRow(
      "Another Claude session sent a message:\n" +
        content +
        "\n\nThis came from another Claude session — reply through SendMessage.",
      { timestamp },
    ),
  );
}

function taskNotification(
  taskId: string,
  status?: string,
  opts: { operation?: string; bodyTag?: "event" | "result"; body?: string } = {},
): string {
  const body = opts.bodyTag ? `<${opts.bodyTag}>${opts.body ?? ""}</${opts.bodyTag}>` : "";
  return line(
    queueOperationRow({
      operation: opts.operation ?? "enqueue",
      timestamp: END,
      content:
        `<task-notification>\n<task-id>${taskId}</task-id>\n` +
        (status === undefined ? "" : `<status>${status}</status>\n`) +
        `${body}\n</task-notification>`,
    }),
  );
}

/** Shape copied verbatim from an observed row (Claude Code 2.1.x): the harness
 * wraps the shared task store in an `attachment` row whose `content` items carry
 * camelCase `blockedBy` and an `itemCount` mirror of the array length. */
function taskReminder(content: JsonValue[]): string {
  return line(
    attachmentRow(
      { type: "task_reminder", content, itemCount: content.length },
      { timestamp: END },
    ),
  );
}

async function apply(lines: string[], externalRoot?: string): Promise<SessionStatusSnapshot> {
  const state = createSessionStatusState(externalRoot ? fs.realpathSync(externalRoot) : undefined);
  for (const line of lines) {
    if (isSessionStatusCandidate(line)) foldLine(state, line);
  }
  return await snapshot(state);
}

/** `lines` as a transcript writes them: each ending in a newline. */
function jsonl(lines: readonly string[]): string {
  return lines.map((row) => `${row}\n`).join("");
}

function todoCreate(id = "1", subject = "First task"): string[] {
  return [
    toolUse("tc1", "TaskCreate", { subject, description: "desc", activeForm: "Working" }),
    toolResult("tc1", { task: { id, subject } }),
  ];
}

function todoUpdate(
  toolId: string,
  taskId: string,
  input: JsonObject,
  result: JsonObject = {
    success: true,
    taskId,
    updatedFields: ["status"],
    statusChange: { from: "pending", to: input.status ?? null },
  },
): string[] {
  return [toolUse(toolId, "TaskUpdate", { taskId, ...input }), toolResult(toolId, result)];
}

function monitorStart(taskId = "b1", toolId = "mon1"): string[] {
  return [
    toolUse(toolId, "Monitor", {
      command: "tail -f run.log",
      description: "watch run",
      persistent: true,
      timeout_ms: 0,
    }),
    toolResult(toolId, { taskId, timeoutMs: 0, persistent: true }),
  ];
}

describe("session status fold (DR-0020 Phase 1)", () => {
  test("直近 assistant usage の 3 入力トークン値を合算し model/timestamp と保存する", async () => {
    // 実 transcript の usage shape を最小化した fixture で、出力 token を含めず main context だけを測る。
    const result = await apply([
      assistantUsage({ input: 2, cacheRead: 617_281, cacheCreation: 2_588 }),
    ]);
    expect(result.context).toEqual({
      tokens: 619_871,
      model: "claude-fable-5",
      timestamp: START,
    });
  });

  test("compaction 後に usage 合算が減っても直近値へ上書き追従する", async () => {
    // context は累積最大値ではなく現在値なので、832384 から 147736 への減少を保持する。
    const result = await apply([
      assistantUsage({ input: 4, cacheRead: 830_000, cacheCreation: 2_380 }),
      assistantUsage({ input: 2, cacheRead: 145_000, cacheCreation: 2_734 }, { timestamp: END }),
    ]);
    expect(result.context?.tokens).toBe(147_736);
    expect(result.context?.timestamp).toBe(END);
  });

  test("synthetic assistant 行は直前の context 観測値を上書きしない", async () => {
    // <synthetic> は usage 全ゼロの harness 行であり、メインモデルの context として採用しない。
    const result = await apply([
      assistantUsage({ input: 1, cacheRead: 99_999, cacheCreation: 0 }),
      assistantUsage(
        { input: 0, cacheRead: 0, cacheCreation: 0 },
        { model: "<synthetic>", timestamp: END },
      ),
    ]);
    expect(result.context?.tokens).toBe(100_000);
    expect(result.context?.model).toBe("claude-fable-5");
  });

  test("usage 無しまたは record でない assistant 行を例外なく無視する", async () => {
    // status fold は通常テキスト行や壊れた usage shape が混じっても直前値を保持する。
    const state = createSessionStatusState();
    const accepted = assistantUsage({ input: 1, cacheRead: 1, cacheCreation: 1 });
    expect(foldLine(state, accepted)).toBe(true);
    for (const row of [
      line(assistantRow({ timestamp: END, message: { model: "claude-fable-5", content: [] } })),
      assistantUsage(
        { input: 0, cacheRead: 0, cacheCreation: 0 },
        { timestamp: END, usage: "not-record" },
      ),
    ]) {
      expect(foldLine(state, row)).toBe(false);
    }
    expect((await snapshot(state)).context?.tokens).toBe(3);
  });

  test("isSidechain:true の assistant usage はメイン context に採用しない", async () => {
    // サブエージェントの大きい usage が main session の使用率へ混入しない境界を保証する。
    const result = await apply([
      assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }),
      assistantUsage(
        { input: 2, cacheRead: 500_000, cacheCreation: 0 },
        { isSidechain: true, timestamp: END },
      ),
    ]);
    expect(result.context?.tokens).toBe(100);
  });

  test("同じ tokens/model の assistant 行は status 変化なしとして push を抑止する", async () => {
    // timestamp だけ違う再記録は表示値を変えないため foldLine=false とし、不要な snapshot push を出さない。
    const state = createSessionStatusState();
    expect(foldLine(state, assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }))).toBe(
      true,
    );
    expect(
      foldLine(
        state,
        assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }, { timestamp: END }),
      ),
    ).toBe(false);
  });

  test("top-level effort 付き assistant 行の effort を context に透過する", async () => {
    // effort は assistant 行の top-level フィールド (message 配下ではない) を
    // そのまま context へ載せる、という透過契約を保証する (DR-0020 addendum 2026-07-18)。
    const result = await apply([
      assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }, { effort: "low" }),
    ]);
    expect(result.context).toEqual({
      tokens: 100,
      model: "claude-fable-5",
      effort: "low",
      timestamp: START,
    });
  });

  test("effort 無し assistant 行 (旧 CC) では context.effort を absent にする", async () => {
    // CC ≤2.1.211 実測で effort フィールドは存在しない。旧 transcript との互換
    // 境界として、欠落時は undefined を捏造せずフィールド自体を出さない。
    const result = await apply([assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 })]);
    expect(result.context).toEqual({
      tokens: 100,
      model: "claude-fable-5",
      timestamp: START,
    });
    expect("effort" in (result.context ?? {})).toBe(false);
  });

  test("effort だけが変わった後続行も変更として検知し値を更新する", async () => {
    // tokens/model が同一でも effort 切替 (low→high) は表示に効くため、
    // foldLine=true で push を発火させ最新値へ追従する。
    const state = createSessionStatusState();
    expect(
      foldLine(
        state,
        assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }, { effort: "low" }),
      ),
    ).toBe(true);
    expect(
      foldLine(
        state,
        assistantUsage(
          { input: 2, cacheRead: 98, cacheCreation: 0 },
          { effort: "high", timestamp: END },
        ),
      ),
    ).toBe(true);
    expect((await snapshot(state)).context?.effort).toBe("high");
  });

  test("tokens 同一でも model 切替は変更として検知し最新 model が勝つ", async () => {
    // /model 切替直後は usage 合算が同値のまま model だけ変わり得る。切替を
    // push し、context.model は常に「最後に観測した assistant 行」の値になる。
    const state = createSessionStatusState();
    expect(
      foldLine(
        state,
        assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }, { model: "claude-fable-5" }),
      ),
    ).toBe(true);
    expect(
      foldLine(
        state,
        assistantUsage(
          { input: 2, cacheRead: 98, cacheCreation: 0 },
          { model: "claude-opus-4-7", timestamp: END },
        ),
      ),
    ).toBe(true);
    expect((await snapshot(state)).context?.model).toBe("claude-opus-4-7");
  });

  test('effort:"" は書かれたまま保存し、同一行の再出現で push を再発火しない', async () => {
    // 行の値を別の値 (absent) に読み替えない (DR-0038 §6)。保存形と比較値が
    // 同じ値なので、同一行が再び現れても変化なしとして push を出さない。
    const state = createSessionStatusState();
    expect(
      foldLine(
        state,
        assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }, { effort: "" }),
      ),
    ).toBe(true);
    expect((await snapshot(state)).context?.effort).toBe("");
    expect(
      foldLine(
        state,
        assistantUsage(
          { input: 2, cacheRead: 98, cacheCreation: 0 },
          { effort: "", timestamp: END },
        ),
      ),
    ).toBe(false);
  });

  test("name 付き Agent spawn の teammate_spawned result を teammate として記録する", async () => {
    // foreground Agent でも input.name + teammate_spawned result の組が teams spawn である実契約を固定する。
    const result = await apply([
      toolUse("team-spawn", "Agent", {
        subagent_type: "codex-sol-worker",
        name: "m2-fixer",
        description: "fix",
        prompt: "inspect",
      }),
      toolResult("team-spawn", {
        status: "teammate_spawned",
        teammate_id: "m2-fixer@session-a8aebf86",
        agent_id: "m2-fixer@session-a8aebf86",
        agent_type: "codex-sol-worker",
        model: "gpt-5.6-sol",
        name: "m2-fixer",
        color: "cyan",
      }),
    ]);
    expect(result.teammates).toEqual([
      {
        name: "m2-fixer",
        spawned: true,
        agent_type: "codex-sol-worker",
        color: "cyan",
        spawned_at: END,
        state: "spawned",
      },
    ]);
  });

  test("background Agent result は従来の background に入り teammates へ混入しない", async () => {
    // run_in_background + agentId は agent-teams ではないため、既存 background correlation を保つ。
    const result = await apply([
      toolUse("background-agent", "Agent", {
        description: "research",
        prompt: "inspect",
        run_in_background: true,
        subagent_type: "Explore",
      }),
      toolResult("background-agent", {
        agentId: "agent-bg",
        status: "async_launched",
        isAsync: true,
      }),
    ]);
    expect(result.background.map((task) => task.task_id)).toEqual(["agent-bg"]);
    expect(result.background[0]).toMatchObject({
      kind: "agent",
      status: "running",
      agent_type: "Explore",
    });
    expect(result.background[0]?.ended_at).toBeUndefined();
    expect(result.teammates).toEqual([]);
  });

  test("SendMessage 成功 result は宛先 teammate の最終送信時刻を更新する", async () => {
    // spawn を観測していない宛先も名前で突合し、送信成功が確定した result 時刻だけを記録する。
    const result = await apply([
      toolUse("send", "SendMessage", {
        to: "kuu-cli-q8",
        summary: "done",
        message: "result",
      }),
      toolResult("send", {
        success: true,
        message: "Message sent to kuu-cli-q8's inbox",
        msg_id: "msg-1",
        routing: { sender: "team-lead", target: "@kuu-cli-q8", targetColor: "cyan" },
      }),
    ]);
    expect(result.teammates).toEqual([
      {
        name: "kuu-cli-q8",
        spawned: false,
        state: "active",
        last_sent_at: END,
      },
    ]);
  });

  test("SendMessage 失敗 result は teammate 状態を更新しない", async () => {
    // tool_result error または success!==true は送信成功の証拠にならないため両方とも捨てる。
    const result = await apply([
      toolUse("send-error", "SendMessage", { to: "worker-a", message: "x" }),
      toolResult("send-error", { success: true }, END, { is_error: true }),
      toolUse("send-false", "SendMessage", { to: "worker-b", message: "x" }),
      toolResult("send-false", { success: false }),
    ]);
    expect(result.teammates).toEqual([]);
  });

  test("単一 teammate-message relay を spawn 無し teammate の active 受信として記録する", async () => {
    // summary 属性が無い実形でも teammate_id と本文を抽出し、relay 時刻を最終受信にする。
    const result = await apply([
      teammateRelay(
        '<teammate-message teammate_id="kuu-cli-q8" color="cyan">実装完了</teammate-message>',
      ),
    ]);
    expect(result.teammates).toEqual([
      {
        name: "kuu-cli-q8",
        spawned: false,
        color: "cyan",
        state: "active",
        last_received_at: END,
      },
    ]);
  });

  test("1 user 行に連結された複数 teammate-message relay を全件抽出する", async () => {
    // relay は 1 行 1 件とは限らない実観測に合わせ、global regex で両 teammate を更新する。
    const result = await apply([
      teammateRelay(
        '<teammate-message teammate_id="a" color="cyan">A</teammate-message>\n' +
          '<teammate-message teammate_id="b" color="green">B</teammate-message>',
      ),
    ]);
    expect(result.teammates?.map((teammate) => teammate.name)).toEqual(["a", "b"]);
  });

  test("idle_notification relay は teammate の推定状態を idle にする", async () => {
    // idle は TUI 内部状態ではなく teammate 自身から届いた JSON 通知の最後の観測として表示する。
    const result = await apply([
      teammateRelay(
        '<teammate-message teammate_id="worker" color="cyan">' +
          '{"type":"idle_notification","from":"worker","timestamp":"2026-07-17T00:00:00Z","idleReason":"available"}' +
          "</teammate-message>",
      ),
    ]);
    expect(result.teammates?.[0]?.state).toBe("idle");
  });

  test("同名 teammate の re-spawn は 1 entry の metadata を後勝ち更新し送受信時刻を保持する", async () => {
    // Agent tool の name は latest-wins で再利用されるため、Map key は name とし活動履歴を連続扱いする。
    const result = await apply([
      toolUse("spawn-1", "Agent", {
        name: "worker",
        subagent_type: "first-worker",
        description: "first",
        prompt: "first",
      }),
      toolResult("spawn-1", {
        status: "teammate_spawned",
        name: "worker",
        agent_type: "first-worker",
        color: "cyan",
      }),
      toolUse("send-worker", "SendMessage", { to: "worker", message: "ping" }),
      toolResult("send-worker", { success: true, msg_id: "msg-worker" }),
      toolUse(
        "spawn-2",
        "Agent",
        {
          name: "worker",
          subagent_type: "second-worker",
          description: "second",
          prompt: "second",
        },
        "2026-07-17T00:02:00.000Z",
      ),
      toolResult(
        "spawn-2",
        {
          status: "teammate_spawned",
          name: "worker",
          agent_type: "second-worker",
          color: "magenta",
        },
        "2026-07-17T00:03:00.000Z",
      ),
    ]);
    expect(result.teammates).toHaveLength(1);
    expect(result.teammates?.[0]).toMatchObject({
      name: "worker",
      agent_type: "second-worker",
      color: "magenta",
      last_sent_at: END,
      spawned_at: "2026-07-17T00:03:00.000Z",
      state: "spawned",
    });
  });

  test("teammate_id=system の lifecycle relay を teammate として列挙しない", async () => {
    // 実観測: teammate_terminated 等は <teammate-message teammate_id="system"> で届く。
    // system は teammate 名ではなくライフサイクル通知の送り主ラベルなので一覧から除外する。
    const result = await apply([
      teammateRelay(
        '<teammate-message teammate_id="system">' +
          '{"type":"teammate_terminated","message":"worker has shut down."}' +
          "</teammate-message>",
      ),
    ]);
    expect(result.teammates).toEqual([]);
  });

  test("TaskStop の in_process_teammate result は該当 teammate を stopped に遷移させる", async () => {
    // 実観測 (kuu 2026-07-17): TaskStop input.task_id は teammate 名、result は
    // {task_type:"in_process_teammate", task_id:"<内部id>"}。停止後に idle/active の
    // 推定が残り続けると「最後に観測した活動」表示として誤導するため stopped を立てる。
    const result = await apply([
      toolUse("spawn", "Agent", {
        name: "worker",
        subagent_type: "x",
        description: "d",
        prompt: "p",
      }),
      toolResult("spawn", {
        status: "teammate_spawned",
        name: "worker",
        agent_type: "x",
        color: "cyan",
      }),
      toolUse("stop", "TaskStop", { task_id: "worker" }),
      toolResult("stop", {
        message: "Successfully stopped task: t123 (p...)",
        task_id: "t123",
        task_type: "in_process_teammate",
        command: "p...",
      }),
    ]);
    expect(result.teammates?.[0]?.state).toBe("stopped");
    // teammate 名の TaskStop は background/workflow へ entry を作らない。
    expect(result.background).toEqual([]);
    expect(result.workflows).toEqual([]);
  });

  test("未観測 teammate への TaskStop は stopped-only entry を作らない", async () => {
    // spawn が transcript 外 (rotate 等) の場合、存在の証拠が無い名前を一覧へ足さない。
    const result = await apply([
      toolUse("stop", "TaskStop", { task_id: "ghost" }),
      toolResult("stop", { task_id: "t9", task_type: "in_process_teammate", message: "ok" }),
    ]);
    expect(result.teammates).toEqual([]);
  });

  test("ccmsg peer 用 agent-message tag は teams relay として扱わない", async () => {
    // <agent-message> は別プロトコルなので teammate-message と誤突合しないスコープ境界を固定する。
    const result = await apply([
      line(
        userContentRow(
          'Another Claude session sent a message:\n<agent-message from="peer">x</agent-message>',
          { timestamp: END },
        ),
      ),
    ]);
    expect(result.teammates).toEqual([]);
  });

  test("context と teams の実 fixture は全て文字列 prefilter を通過する", async () => {
    // parse 前 grep 相当で落ちると fold テストが直接呼べても実 scan では届かないため、入口を別途保証する。
    const fixtures = [
      assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }),
      toolUse("spawn", "Agent", { name: "worker", subagent_type: "x" }),
      toolResult("spawn", { status: "teammate_spawned", name: "worker" }),
      toolUse("send", "SendMessage", { to: "worker", message: "x" }),
      toolResult("send", { success: true, msg_id: "msg-prefilter" }),
      teammateRelay('<teammate-message teammate_id="worker">x</teammate-message>'),
    ];
    for (const fixture of fixtures) expect(isSessionStatusCandidate(fixture)).toBe(true);
  });

  test("TaskCreate の result id を採用し、TaskUpdate の状態遷移を最終状態まで再生する", async () => {
    // TaskCreate input に id が無い実 transcript 契約を凍結し、result 側 id で TODO を同定する。
    const result = await apply([
      ...todoCreate(),
      ...todoUpdate("tu1", "1", { status: "in_progress" }),
      ...todoUpdate("tu2", "1", { status: "completed" }),
    ]);
    expect(result.todos).toEqual([{ id: "1", subject: "First task", status: "completed" }]);
  });

  test("TaskUpdate は owner/subject を反映し、description だけの update は状態を変えない", async () => {
    // owner/subject は Status 表示対象だが description は表示対象外という境界を保証する。
    // addBlockedBy / addBlocks の fold は下の「addBlockedBy / addBlocks を fold する」test が持つ。
    const result = await apply([
      ...todoCreate(),
      ...todoUpdate("tu1", "1", { status: "in_progress", owner: "worker-a" }),
      ...todoUpdate(
        "tu2",
        "1",
        { subject: "Renamed", description: "new description" },
        {
          success: true,
          taskId: "1",
          updatedFields: ["subject", "description"],
        },
      ),
    ]);
    expect(result.todos).toEqual([
      { id: "1", subject: "Renamed", status: "in_progress", owner: "worker-a" },
    ]);
  });

  test("TaskUpdate は addBlockedBy / addBlocks を merge + dedup + 数値順で fold する", async () => {
    // 実 TaskUpdate input は既存 list に足す形 (`addBlockedBy: ["3","6","5"]`)。fold は
    // 既存 set に merge、重複は無視、表示側の視認性のため数値 ID を数値順に並べる。
    // 空配列 / 重複だけの追加は状態変化なし (= push を発生させない)。
    const state = createSessionStatusState();
    for (const line of [
      ...todoCreate(),
      ...todoUpdate(
        "tu1",
        "1",
        { addBlockedBy: ["3", "6", "5"] },
        { success: true, taskId: "1", updatedFields: ["addBlockedBy"] },
      ),
    ]) {
      if (isSessionStatusCandidate(line)) foldLine(state, line);
    }
    expect((await snapshot(state)).todos).toEqual([
      { id: "1", subject: "First task", status: "pending", blocked_by: ["3", "5", "6"] },
    ]);
    // 既に含まれる ID を追加しても change なし。
    for (const line of todoUpdate(
      "tu2",
      "1",
      { addBlockedBy: ["3"] },
      { success: true, taskId: "1", updatedFields: ["addBlockedBy"] },
    )) {
      if (isSessionStatusCandidate(line)) expect(foldLine(state, line)).toBe(false);
    }
    // addBlocks も対称に fold。
    for (const line of todoUpdate(
      "tu3",
      "1",
      { addBlocks: ["9"] },
      { success: true, taskId: "1", updatedFields: ["addBlocks"] },
    )) {
      if (isSessionStatusCandidate(line)) foldLine(state, line);
    }
    expect((await snapshot(state)).todos).toEqual([
      {
        id: "1",
        subject: "First task",
        status: "pending",
        blocked_by: ["3", "5", "6"],
        blocks: ["9"],
      },
    ]);
    // 空配列 add は状態変化なし。
    for (const line of todoUpdate(
      "tu4",
      "1",
      { addBlockedBy: [] },
      { success: true, taskId: "1", updatedFields: ["addBlockedBy"] },
    )) {
      if (isSessionStatusCandidate(line)) expect(foldLine(state, line)).toBe(false);
    }
  });

  test("TaskUpdate status:deleted は TODO をリストから取り除く", async () => {
    // TUI の todo リストは deleted task を表示しない。folded 現在状態も「deleted のまま
    // 残る」のではなく削除で追随する (DR-0020 § 2.1 の TUI 同等)。実 result 形は
    // {success:true, updatedFields:["deleted"], statusChange:{to:"deleted"}} (実 transcript 観測)。
    const state = createSessionStatusState();
    for (const line of [
      ...todoCreate(),
      ...todoUpdate(
        "tu-del",
        "1",
        { status: "deleted" },
        {
          success: true,
          taskId: "1",
          updatedFields: ["deleted"],
          statusChange: { from: "pending", to: "deleted" },
        },
      ),
    ]) {
      if (isSessionStatusCandidate(line)) foldLine(state, line);
    }
    expect((await snapshot(state)).todos).toEqual([]);
    // 既に存在しない task の deleted は状態変化なし (= push を発生させない)。
    for (const line of todoUpdate(
      "tu-del2",
      "1",
      { status: "deleted" },
      { success: true, taskId: "1", updatedFields: ["deleted"] },
    )) {
      if (isSessionStatusCandidate(line)) expect(foldLine(state, line)).toBe(false);
    }
  });

  test("task_reminder attachment は worker のタスクを upsert し、空 content でも既存を消さない", async () => {
    // 実 transcript 契約 (2026-08-12 実測、Claude Code 2.1.x): worker の TaskCreate は
    // subagents/*.jsonl に書かれ main には出ない。main に届くのはこの attachment だけ。
    // content は「全ストアの snapshot ではない」— 実測ではバッチが全部 completed に
    // なると空になり、それ以前の task は content から消えるが store には残る。よって
    // fold は upsert 専用で、空 content を「タスク無し」と解釈して削除してはならない。
    const state = createSessionStatusState();
    for (const line of todoCreate("1", "Main task")) {
      if (isSessionStatusCandidate(line)) foldLine(state, line);
    }
    const reminder = taskReminder([
      { id: "1", subject: "Main task", status: "in_progress", blocks: [], blockedBy: [] },
      {
        id: "2",
        subject: "Worker task",
        description: "worker が作った",
        activeForm: "作業中",
        status: "pending",
        owner: "w-impl",
        blocks: [],
        blockedBy: ["1"],
      },
    ]);
    expect(isSessionStatusCandidate(reminder)).toBe(true);
    expect(foldLine(state, reminder)).toBe(true);
    expect((await snapshot(state)).todos).toEqual([
      { id: "1", subject: "Main task", status: "in_progress" },
      { id: "2", subject: "Worker task", status: "pending", owner: "w-impl", blocked_by: ["1"] },
    ]);
    // 同内容の再注入は状態変化なし (= push を発生させない)。
    expect(foldLine(state, reminder)).toBe(false);
    // 空 content は「バッチ完了」の合図であって削除指示ではない。
    expect(foldLine(state, taskReminder([]))).toBe(false);
    expect((await snapshot(state)).todos).toHaveLength(2);
  });

  test("task_reminder の blockedBy / blocks は merge でなく置換する", async () => {
    // TaskUpdate は addBlockedBy の「足す」形だが attachment は両方向の完全な list を
    // 持つ (実測: addBlockedBy しか呼ばれていない task に逆向きの blocks が入る)。
    // よって attachment 側は権威として置換し、空配列は field ごと落とす。
    const state = createSessionStatusState();
    for (const line of [
      ...todoCreate("1", "First task"),
      ...todoUpdate(
        "tu1",
        "1",
        { addBlockedBy: ["7", "8"] },
        { success: true, taskId: "1", updatedFields: ["addBlockedBy"] },
      ),
    ]) {
      if (isSessionStatusCandidate(line)) foldLine(state, line);
    }
    foldLine(
      state,
      taskReminder([
        { id: "1", subject: "First task", status: "pending", blocks: ["3"], blockedBy: [] },
      ]),
    );
    expect((await snapshot(state)).todos).toEqual([
      { id: "1", subject: "First task", status: "pending", blocks: ["3"] },
    ]);
  });

  test("task_reminder は TaskUpdate status:'deleted' の削除を取り消さない", async () => {
    // 削除は TaskUpdate の専権。実 attachment に deleted task は現れないので、
    // 「消したのに reminder で復活」は起きてはならない経路。
    const state = createSessionStatusState();
    for (const line of [
      ...todoCreate("1", "First task"),
      ...todoUpdate(
        "tu-del",
        "1",
        { status: "deleted" },
        { success: true, taskId: "1", updatedFields: ["deleted"] },
      ),
    ]) {
      if (isSessionStatusCandidate(line)) foldLine(state, line);
    }
    expect((await snapshot(state)).todos).toEqual([]);
    // 削除後に届いた古い reminder は「まだ生きている」と主張しうるが、実 harness は
    // deleted を content に載せない。載っていない以上、状態は空のまま。
    expect(foldLine(state, taskReminder([]))).toBe(false);
    expect((await snapshot(state)).todos).toEqual([]);
  });

  test("task_reminder の壊れた content / item は無視する", async () => {
    const state = createSessionStatusState();
    expect(foldLine(state, line(attachmentRow({ type: "other" })))).toBe(false);
    expect(foldLine(state, line(attachmentRow({ type: "task_reminder" })))).toBe(false);
    expect(foldLine(state, taskReminder(["x", { subject: "id なし" }]))).toBe(false);
    expect((await snapshot(state)).todos).toEqual([]);
  });

  test("TaskCreate が無い TaskUpdate は unknown placeholder を作って状態を保持する", async () => {
    // 実 transcript にも存在する途中開始 task を落とさず、id/status を可視化する。
    const result = await apply(todoUpdate("tu-orphan", "6", { status: "completed" }));
    expect(result.todos).toEqual([{ id: "6", subject: "(unknown)", status: "completed" }]);
  });

  test("状態遷移の巻き戻り (completed → in_progress) は後勝ちで反映する", async () => {
    // fold は transcript の出現順 = 実際の操作順。completed 後の再オープン
    // (やり直し) は上書きが正で、「completed に一度なったら固定」ではない。
    const result = await apply([
      ...todoCreate(),
      ...todoUpdate("tu1", "1", { status: "completed" }),
      ...todoUpdate("tu2", "1", { status: "in_progress" }),
    ]);
    expect(result.todos).toEqual([{ id: "1", subject: "First task", status: "in_progress" }]);
  });

  test("同一 id の TaskCreate 再出現は後勝ちで subject/status を初期化する", async () => {
    // 実 harness は id を単調採番するので通常起きないが、fold は「最後のイベントが真」
    // の単純規則で防御する (以前の owner/status を引きずらない)。
    const result = await apply([
      ...todoCreate("1", "Old subject"),
      ...todoUpdate("tu1", "1", { status: "in_progress", owner: "worker-a" }),
      ...todoCreate("1", "Recreated"),
    ]);
    expect(result.todos).toEqual([{ id: "1", subject: "Recreated", status: "pending" }]);
  });

  test("起動記録の無い task-id への通知は幽霊エントリを作らない", async () => {
    // subscribe 前の全量 scan が必ず [0, size) を読むため、起動が transcript に無い
    // 通知は「このセッション外のタスク」(例: 別経路の注入)。workflows/background の
    // どちらにも entry を作らない (起動の結果が後から来た時のために上限付きで保持し、
    // 来なければ上限で捨てる。snapshot には出ない)。
    const result = await apply([taskNotification("ghost-task", "completed")]);
    expect(result).toEqual({
      todos: [],
      workflows: [],
      background: [],
      teammates: [],
      touched_files: [],
    });
  });

  test("TaskUpdate は success:true の result と突合できた場合だけ反映する", async () => {
    // 失敗または null result の input を先行反映せず、確定済み状態を保持する。
    const result = await apply([
      ...todoCreate(),
      toolUse("bad1", "TaskUpdate", { taskId: "1", status: "completed" }),
      toolResult("bad1", { success: false, taskId: "1", updatedFields: ["status"], error: "no" }),
      toolUse("bad2", "TaskUpdate", { taskId: "1", status: "completed" }),
      toolResult("bad2", null),
    ]);
    expect(result.todos[0]?.status).toBe("pending");
  });

  test("Workflow は result taskId/name で起動し enqueue terminal 通知で完了する", async () => {
    // Workflow tool_use と task-notification は tool/result 由来 taskId で突合される。
    const result = await apply([
      toolUse("wf-tool", "Workflow", { script: "export const meta = {}" }),
      toolResult("wf-tool", {
        status: "async_launched",
        taskId: "w1",
        taskType: "local_workflow",
        workflowName: "build-flow",
        // DR-0025 §1: only the wf_XXXXXXXX-XXX shape is folded into run_id.
        // "wf_run" is intentionally malformed so this asserts the drop path.
        runId: "wf_run",
        summary: "Build workflow",
        transcriptDir: "/redacted",
        scriptPath: "/redacted/script.ts",
      }),
      taskNotification("w1", "completed"),
    ]);
    expect(result.workflows).toEqual([
      {
        task_id: "w1",
        name: "build-flow",
        summary: "Build workflow",
        status: "completed",
        started_at: START,
        ended_at: END,
      },
    ]);
  });

  test("Workflow の runId は wf_XXXXXXXX-XXX 形式のみ run_id に採用する (DR-0025)", async () => {
    const good = await apply([
      toolUse("wf-tool", "Workflow", { script: "" }),
      toolResult("wf-tool", {
        status: "async_launched",
        taskId: "w-good",
        workflowName: "phase-flow",
        runId: "wf_abcdef01-234",
        summary: "phases",
      }),
    ]);
    expect(good.workflows[0]?.run_id).toBe("wf_abcdef01-234");

    for (const badRunId of [
      "wf_ABCDEF01-234",
      "wf_abcdef01-2345",
      "wf_abcdef01_234",
      "../etc/passwd",
      "",
    ]) {
      const bad = await apply([
        toolUse("wf-tool", "Workflow", { script: "" }),
        toolResult("wf-tool", {
          status: "async_launched",
          taskId: "w-bad",
          workflowName: "phase-flow",
          runId: badRunId,
          summary: "phases",
        }),
      ]);
      expect(bad.workflows[0]?.run_id).toBeUndefined();
    }
  });

  test("queue-operation は enqueue の外側 status だけを terminal として扱う", async () => {
    // remove/dequeue の重複と status 無し途中通知、および event 内の偽タグを全て無視する。
    const base = [
      ...monitorStart(),
      taskNotification("b1", "failed", { operation: "remove" }),
      taskNotification("b1"),
      taskNotification("b1", "running"),
      taskNotification("b1", undefined, {
        bodyTag: "event",
        body: "user data contains <status>failed</status>",
      }),
      taskNotification("b1", undefined, {
        bodyTag: "result",
        body: "user data contains <status>killed</status>",
      }),
      // <summary> は Monitor/Agent の description をそのまま埋め込む (ユーザ制御文字列)。
      // Monitor event 通知は <status> 無しで <summary> が先頭側に来るので、summary 内の
      // 偽 <status> タグを本物と誤認してはならない (harness の実タグ順は task-id →
      // tool-use-id → output-file → status → summary、実 transcript 観測)。
      line(
        queueOperationRow({
          operation: "enqueue",
          timestamp: END,
          content:
            "<task-notification>\n<task-id>b1</task-id>\n" +
            '<summary>Monitor event: "desc with <status>failed</status>"</summary>\n' +
            "<event>line</event>\n</task-notification>",
        }),
      ),
    ];
    expect((await apply(base)).background[0]?.status).toBe("running");
  });

  test("Monitor/Bash/Agent background は実 result id で起動し、同期 Agent は完了扱いで含める", async () => {
    // 3 種の background correlation id が通知 task-id と一致する。
    // 同期 Agent (run_in_background なし) も subagent 可視化のため background に
    // 載せ、tool_result が返った時点で status=completed / ended_at=END を確定する
    // (async のように後続 task-notification は来ないため fold 側で決める)。
    const result = await apply([
      ...monitorStart("b-monitor", "mon"),
      toolUse("bash", "Bash", {
        command: "bun run server",
        description: "server",
        run_in_background: true,
      }),
      toolResult("bash", { backgroundTaskId: "b-bash", stdout: "", stderr: "" }),
      toolUse("agent", "Agent", {
        description: "research",
        prompt: "inspect",
        run_in_background: true,
        subagent_type: "Explore",
      }),
      toolResult("agent", {
        agentId: "a-agent",
        status: "async_launched",
        description: "research",
        isAsync: true,
      }),
      toolUse("sync-agent", "Agent", {
        description: "sync",
        prompt: "inspect",
        subagent_type: "Explore",
      }),
      toolResult("sync-agent", { agentId: "a-sync", status: "completed" }),
      taskNotification("b-monitor", "completed"),
      taskNotification("b-bash", "failed"),
      taskNotification("a-agent", "killed"),
    ]);
    expect(result.background).toEqual([
      {
        task_id: "b-monitor",
        kind: "monitor",
        description: "watch run",
        status: "completed",
        started_at: START,
        ended_at: END,
      },
      {
        task_id: "b-bash",
        kind: "bash",
        description: "server",
        status: "failed",
        started_at: START,
        ended_at: END,
      },
      {
        task_id: "a-agent",
        kind: "agent",
        description: "research",
        status: "killed",
        started_at: START,
        ended_at: END,
        agent_type: "Explore",
      },
      {
        task_id: "a-sync",
        kind: "agent",
        description: "sync",
        status: "completed",
        started_at: START,
        ended_at: END,
        agent_type: "Explore",
      },
    ]);
  });

  describe("起動の結果の行より前に書かれた終了の通知", () => {
    // 実 transcript では、すぐ終わった task の終了の通知 (queue-operation) が、その task を
    // 起動した呼び出しの tool_result の行より前に書かれることがある。その通知は捨てず、
    // 起動の結果で task を加える時に適用する。
    test("Monitor / Bash / Agent は、起動の結果の前に来た通知の status と時刻で終了する", async () => {
      const NOTIFIED = "2026-07-14T16:28:10.000Z";
      const notified = (taskId: string, status: string): string =>
        line(
          queueOperationRow({
            timestamp: NOTIFIED,
            content:
              `<task-notification>\n<task-id>${taskId}</task-id>\n` +
              `<status>${status}</status>\n</task-notification>`,
          }),
        );
      const result = await apply([
        toolUse("mon", "Monitor", {
          command: "tail -f run.log",
          description: "watch run",
          persistent: false,
          timeout_ms: 1000,
        }),
        notified("b-monitor", "completed"),
        toolResult("mon", { taskId: "b-monitor", timeoutMs: 1000, persistent: false }),
        toolUse("bash", "Bash", { command: "true", description: "quick", run_in_background: true }),
        notified("b-bash", "failed"),
        toolResult("bash", { backgroundTaskId: "b-bash", stdout: "", stderr: "" }),
        toolUse("agent", "Agent", {
          description: "research",
          prompt: "inspect",
          run_in_background: true,
          subagent_type: "Explore",
        }),
        notified("a-agent", "killed"),
        toolResult("agent", {
          agentId: "a-agent",
          status: "async_launched",
          description: "research",
          isAsync: true,
        }),
      ]);
      expect(result.background).toEqual([
        {
          task_id: "b-monitor",
          kind: "monitor",
          description: "watch run",
          status: "completed",
          started_at: START,
          ended_at: NOTIFIED,
        },
        {
          task_id: "b-bash",
          kind: "bash",
          description: "quick",
          status: "failed",
          started_at: START,
          ended_at: NOTIFIED,
        },
        {
          task_id: "a-agent",
          kind: "agent",
          description: "research",
          status: "killed",
          started_at: START,
          ended_at: NOTIFIED,
          agent_type: "Explore",
        },
      ]);
    });

    test("Workflow も、起動の結果の前に来た通知で終了する", async () => {
      const result = await apply([
        toolUse("wf-tool", "Workflow", { script: "" }),
        taskNotification("w1", "completed"),
        toolResult("wf-tool", {
          status: "async_launched",
          taskId: "w1",
          workflowName: "build-flow",
          runId: "wf_run",
          summary: "Build workflow",
        }),
      ]);
      expect(result.workflows).toEqual([
        {
          task_id: "w1",
          name: "build-flow",
          summary: "Build workflow",
          status: "completed",
          started_at: START,
          ended_at: END,
        },
      ]);
    });

    test("起動と結び付かない通知は、新しい順に MAX_EARLY_TASK_ENDS 件までしか保持しない", async () => {
      // 起動が transcript に無い task の通知 (幽霊) は起動の結果と結び付かない。保持は
      // 件数で打ち切り、溢れた古い通知は後から起動の結果が来ても適用されない。
      const ghosts = Array.from({ length: MAX_EARLY_TASK_ENDS }, (_, i) =>
        taskNotification(`ghost-${i}`, "completed"),
      );
      const result = await apply([
        ...monitorStart("b-old", "mon-old").slice(0, 1),
        taskNotification("b-old", "completed"),
        ...monitorStart("b-new", "mon-new").slice(0, 1),
        ...ghosts.slice(1),
        taskNotification("b-new", "completed"),
        ...ghosts.slice(0, 1),
        ...monitorStart("b-old", "mon-old").slice(1),
        ...monitorStart("b-new", "mon-new").slice(1),
      ]);
      expect(result.background.map(({ task_id, status }) => ({ task_id, status }))).toEqual([
        { task_id: "b-old", status: "running" },
        { task_id: "b-new", status: "completed" },
      ]);
    });
  });

  describe("transcript の下流に書き直された起動の行", () => {
    // Claude Code は会話の以前の行 (同じ uuid・timestamp の tool_use と tool_result) を
    // transcript の下流に書き直すことがある (実 transcript 観測)。queue-operation の行は
    // 書き直されないため、書き直された起動の結果で終了した task を running に戻さない。
    test("終了した Bash / Agent / Workflow の起動の行が再び現れても、終了のまま残す", async () => {
      const bash = [
        toolUse("bash", "Bash", { command: "make", description: "build", run_in_background: true }),
        toolResult("bash", { backgroundTaskId: "b-bash", stdout: "", stderr: "" }),
      ];
      const agent = [
        toolUse("agent", "Agent", {
          description: "research",
          prompt: "inspect",
          run_in_background: true,
        }),
        toolResult("agent", { agentId: "a-agent", status: "async_launched", isAsync: true }),
      ];
      const workflow = [
        toolUse("wf-tool", "Workflow", { script: "" }),
        toolResult("wf-tool", {
          status: "async_launched",
          taskId: "w1",
          workflowName: "build-flow",
          runId: "wf_run",
          summary: "Build workflow",
        }),
      ];
      const result = await apply([
        ...bash,
        ...agent,
        ...workflow,
        taskNotification("b-bash", "completed"),
        taskNotification("a-agent", "completed"),
        taskNotification("w1", "failed"),
        ...bash,
        ...agent,
        ...workflow,
      ]);
      expect(
        result.background.map(({ task_id, status, ended_at }) => ({ task_id, status, ended_at })),
      ).toEqual([
        { task_id: "b-bash", status: "completed", ended_at: END },
        { task_id: "a-agent", status: "completed", ended_at: END },
      ]);
      expect(result.workflows[0]).toMatchObject({ task_id: "w1", status: "failed", ended_at: END });
    });

    test("同じ task id を別の呼び出しで起動し直した結果は running にする", async () => {
      // 書き直しは元の tool_use と同じ timestamp を持つ。起動の時刻が違う結果は、同じ
      // task id の新しい起動として扱う。
      const LATER = "2026-07-14T16:30:00.000Z";
      const result = await apply([
        toolUse("agent", "Agent", {
          description: "research",
          prompt: "inspect",
          run_in_background: true,
        }),
        toolResult("agent", { agentId: "a-agent", status: "async_launched", isAsync: true }),
        taskNotification("a-agent", "completed"),
        toolUse(
          "agent-again",
          "Agent",
          { description: "resume", prompt: "go on", run_in_background: true },
          LATER,
        ),
        toolResult(
          "agent-again",
          { agentId: "a-agent", status: "async_launched", isAsync: true },
          LATER,
        ),
      ]);
      expect(result.background).toEqual([
        {
          task_id: "a-agent",
          kind: "agent",
          description: "resume",
          status: "running",
          started_at: LATER,
        },
      ]);
    });
  });

  describe("queue-operation 以外の行の終了の通知", () => {
    // Claude Code は終了の通知を queue-operation (enqueue) の行に書かず、印の付いた user の行
    // (origin.kind が task-notification) か queued_command の attachment の行 (commandMode が
    // task-notification) にだけ書くことがある (実 transcript 観測)。印の付いた行も通知として読む。
    const FIRST = "2026-07-14T16:28:10.000Z";
    const SECOND = "2026-07-14T16:28:20.000Z";
    const notificationText = (taskId: string, status: string): string =>
      `<task-notification>\n<task-id>${taskId}</task-id>\n<status>${status}</status>\n` +
      `<summary>task ${taskId} ${status}</summary>\n</task-notification>`;
    const queued = (taskId: string, status: string, timestamp: string): string =>
      line(queueOperationRow({ timestamp, content: notificationText(taskId, status) }));
    const delivered = (taskId: string, status: string, timestamp: string): string =>
      line(
        userContentRow(notificationText(taskId, status), {
          timestamp,
          promptSource: "system",
          origin: { kind: "task-notification" },
        }),
      );
    const attached = (taskId: string, status: string, timestamp: string): string =>
      line(
        attachmentRow(
          {
            type: "queued_command",
            prompt: notificationText(taskId, status),
            commandMode: "task-notification",
          },
          { timestamp },
        ),
      );
    const bashStart = (taskId = "b-bash", toolId = "bash"): string[] => [
      toolUse(toolId, "Bash", { command: "make", description: "build", run_in_background: true }),
      toolResult(toolId, { backgroundTaskId: taskId, stdout: "", stderr: "" }),
    ];
    const agentStart = (taskId = "a-agent", toolId = "agent"): string[] => [
      toolUse(toolId, "Agent", {
        description: "research",
        prompt: "inspect",
        run_in_background: true,
      }),
      toolResult(toolId, { agentId: taskId, status: "async_launched", isAsync: true }),
    ];
    const ends = (result: SessionStatusSnapshot) =>
      result.background.map(({ task_id, status, ended_at }) => ({ task_id, status, ended_at }));

    for (const [name, notify] of [
      ["origin.kind が task-notification の user の行", delivered],
      ["commandMode が task-notification の queued_command の行", attached],
    ] as const) {
      test(`${name}だけで、Monitor / Bash / Agent / Workflow が終了する`, async () => {
        const result = await apply([
          ...monitorStart("b-monitor", "mon"),
          ...bashStart(),
          ...agentStart(),
          toolUse("wf-tool", "Workflow", { script: "" }),
          toolResult("wf-tool", {
            status: "async_launched",
            taskId: "w1",
            workflowName: "build-flow",
            runId: "wf_run",
            summary: "Build workflow",
          }),
          notify("b-monitor", "completed", FIRST),
          notify("b-bash", "failed", FIRST),
          notify("a-agent", "killed", FIRST),
          notify("w1", "completed", FIRST),
        ]);
        expect(ends(result)).toEqual([
          { task_id: "b-monitor", status: "completed", ended_at: FIRST },
          { task_id: "b-bash", status: "failed", ended_at: FIRST },
          { task_id: "a-agent", status: "killed", ended_at: FIRST },
        ]);
        expect(result.workflows[0]).toMatchObject({
          task_id: "w1",
          status: "completed",
          ended_at: FIRST,
        });
      });

      test(`${name}が起動の結果の行より前にあれば、起動の結果で終了する`, async () => {
        const result = await apply([
          toolUse("bash", "Bash", {
            command: "true",
            description: "quick",
            run_in_background: true,
          }),
          notify("b-bash", "completed", FIRST),
          toolResult("bash", { backgroundTaskId: "b-bash", stdout: "", stderr: "" }),
        ]);
        expect(ends(result)).toEqual([{ task_id: "b-bash", status: "completed", ended_at: FIRST }]);
      });

      test(`${name}で終了した task の起動の行が下流に書き直されても、終了のまま残す`, async () => {
        const result = await apply([
          ...bashStart(),
          notify("b-bash", "completed", FIRST),
          ...bashStart(),
        ]);
        expect(ends(result)).toEqual([{ task_id: "b-bash", status: "completed", ended_at: FIRST }]);
      });

      for (const [order, rows] of [
        [
          "queue-operation の行が先",
          [queued("b-bash", "completed", FIRST), notify("b-bash", "completed", SECOND)],
        ],
        [
          "queue-operation の行が後",
          [notify("b-bash", "completed", FIRST), queued("b-bash", "completed", SECOND)],
        ],
      ] as const) {
        test(`queue-operation の行と${name}の両方に同じ通知があれば、最初に読んだ行の時刻を残す (${order})`, async () => {
          const result = await apply([...bashStart(), ...rows]);
          expect(ends(result)).toEqual([
            { task_id: "b-bash", status: "completed", ended_at: FIRST },
          ]);
        });

        test(`起動の結果の行より前に queue-operation の行と${name}の両方があれば、最初に読んだ行の時刻を残す (${order})`, async () => {
          const [launch, result] = bashStart();
          const folded = await apply([
            defined(launch, "launch row"),
            ...rows,
            defined(result, "result row"),
          ]);
          expect(ends(folded)).toEqual([
            { task_id: "b-bash", status: "completed", ended_at: FIRST },
          ]);
        });
      }
    }

    test("印の無い行の通知の文字列では終了しない", async () => {
      // 印の無い user の行と、利用者が入力した行 (origin.kind が human、commandMode が prompt) は、
      // 文字列が通知の形でも、利用者が入力した文字列と区別できないため読まない。
      const result = await apply([
        ...bashStart("b-plain", "bash-plain"),
        ...bashStart("b-human", "bash-human"),
        ...bashStart("b-prompt", "bash-prompt"),
        line(userContentRow(notificationText("b-plain", "completed"), { timestamp: FIRST })),
        line(
          userContentRow(notificationText("b-human", "completed"), {
            timestamp: FIRST,
            promptSource: "typed",
            origin: { kind: "human" },
          }),
        ),
        line(
          attachmentRow(
            {
              type: "queued_command",
              prompt: notificationText("b-prompt", "completed"),
              commandMode: "prompt",
              origin: { kind: "human" },
            },
            { timestamp: FIRST },
          ),
        ),
      ]);
      expect(result.background.map(({ task_id, status }) => ({ task_id, status }))).toEqual([
        { task_id: "b-plain", status: "running" },
        { task_id: "b-human", status: "running" },
        { task_id: "b-prompt", status: "running" },
      ]);
    });

    test("印の付いた行でも、通知の本文の中の偽の status では終了しない", async () => {
      // queue-operation の行と同じく、<summary> / <event> / <result> より後のタグは読まない。
      const fake =
        "<task-notification>\n<task-id>b-bash</task-id>\n" +
        "<summary>desc with <status>failed</status></summary>\n<event>line</event>\n</task-notification>";
      const result = await apply([
        ...bashStart(),
        line(
          userContentRow(fake, {
            timestamp: FIRST,
            promptSource: "system",
            origin: { kind: "task-notification" },
          }),
        ),
        line(
          attachmentRow(
            { type: "queued_command", prompt: fake, commandMode: "task-notification" },
            { timestamp: FIRST },
          ),
        ),
      ]);
      expect(result.background[0]?.status).toBe("running");
    });

    test("文字列の違う通知は同じ task id の別の終了で、後に読んだ方が終了を置き換える", async () => {
      // 1 つの通知は各行に同じ文字列で書かれる。文字列が違えば別の終了 (再開した agent が
      // また終わった、kill の後に stop した等) で、status が同じでも時刻を置き換える。
      const resumed = (status: string): string =>
        `<task-notification>\n<task-id>a-agent</task-id>\n<status>${status}</status>\n` +
        `<summary>resumed</summary>\n<result>second answer</result>\n</task-notification>`;
      const THIRD = "2026-07-14T16:28:30.000Z";
      const FOURTH = "2026-07-14T16:28:40.000Z";
      const result = await apply([
        ...agentStart(),
        ...bashStart(),
        queued("a-agent", "completed", FIRST),
        delivered("a-agent", "completed", SECOND),
        line(queueOperationRow({ timestamp: THIRD, content: resumed("completed") })),
        line(
          attachmentRow(
            {
              type: "queued_command",
              prompt: resumed("completed"),
              commandMode: "task-notification",
            },
            { timestamp: FOURTH },
          ),
        ),
        delivered("b-bash", "killed", FIRST),
        attached("b-bash", "killed", SECOND),
        queued("b-bash", "stopped", THIRD),
        delivered("b-bash", "stopped", FOURTH),
      ]);
      expect(ends(result)).toEqual([
        { task_id: "a-agent", status: "completed", ended_at: THIRD },
        { task_id: "b-bash", status: "stopped", ended_at: THIRD },
      ]);
    });

    test("同じ task id を別の呼び出しで起動し直した後の通知は、新しい起動を終了する", async () => {
      const LATER = "2026-07-14T16:30:00.000Z";
      const LATEST = "2026-07-14T16:31:00.000Z";
      const result = await apply([
        ...agentStart(),
        delivered("a-agent", "completed", FIRST),
        toolUse(
          "agent-again",
          "Agent",
          { description: "resume", prompt: "go on", run_in_background: true },
          LATER,
        ),
        toolResult(
          "agent-again",
          { agentId: "a-agent", status: "async_launched", isAsync: true },
          LATER,
        ),
        attached("a-agent", "failed", LATEST),
      ]);
      expect(ends(result)).toEqual([{ task_id: "a-agent", status: "failed", ended_at: LATEST }]);
    });

    test("その起動で読んだ通知の行が、別の通知の後に再び現れても、終了を変えない", async () => {
      // 通知 A → 別の通知 B → A を書いた別の行、の順。A は既に読んだ通知なので、B の終了が残る。
      // 起動の結果の行より前に同じ順で来た場合も、保持した終了は同じ規則で決まる。
      const THIRD = "2026-07-14T16:28:30.000Z";
      const [launch, launched] = bashStart("b-early", "bash-early");
      const result = await apply([
        ...bashStart(),
        delivered("b-bash", "completed", FIRST),
        queued("b-bash", "stopped", SECOND),
        attached("b-bash", "completed", THIRD),
        defined(launch, "launch row"),
        delivered("b-early", "completed", FIRST),
        queued("b-early", "stopped", SECOND),
        attached("b-early", "completed", THIRD),
        defined(launched, "result row"),
      ]);
      expect(ends(result)).toEqual([
        { task_id: "b-bash", status: "stopped", ended_at: SECOND },
        { task_id: "b-early", status: "stopped", ended_at: SECOND },
      ]);
    });

    test("後に読んだ別の通知の時刻が前の終了の時刻より早くても、終了の時刻は後戻りしない", async () => {
      // queued_command の行は、transcript で後に書かれても timestamp が前の行より早いことがある。
      // status は後に読んだ通知のもの、時刻は前の終了の時刻を保つ。
      const [launch, launched] = bashStart("b-early", "bash-early");
      const result = await apply([
        ...bashStart(),
        queued("b-bash", "killed", SECOND),
        attached("b-bash", "stopped", FIRST),
        defined(launch, "launch row"),
        queued("b-early", "killed", SECOND),
        attached("b-early", "stopped", FIRST),
        defined(launched, "result row"),
      ]);
      expect(ends(result)).toEqual([
        { task_id: "b-bash", status: "stopped", ended_at: SECOND },
        { task_id: "b-early", status: "stopped", ended_at: SECOND },
      ]);
    });

    test("同じ task id の新しい起動は、前の起動と同じ文字列の通知でも終了する", async () => {
      // 通知の重複は起動ごとに判定する。
      const LATER = "2026-07-14T16:30:00.000Z";
      const LATEST = "2026-07-14T16:31:00.000Z";
      const result = await apply([
        ...bashStart(),
        queued("b-bash", "completed", FIRST),
        toolUse(
          "bash-again",
          "Bash",
          { command: "make", description: "build again", run_in_background: true },
          LATER,
        ),
        toolResult("bash-again", { backgroundTaskId: "b-bash", stdout: "", stderr: "" }, LATER),
        delivered("b-bash", "completed", LATEST),
      ]);
      expect(ends(result)).toEqual([{ task_id: "b-bash", status: "completed", ended_at: LATEST }]);
    });

    test("origin.kind が human の queued_command の行は、commandMode が task-notification でも終了にしない", async () => {
      // 分類器 (queuedPersonPrompt) は origin.kind が human の queued_command を人の入力とする。
      // fold も同じ順で判定し、task の終了として読まない。
      const [launch, launched] = bashStart("b-early", "bash-early");
      const human = (taskId: string): string =>
        line(
          attachmentRow(
            {
              type: "queued_command",
              prompt: notificationText(taskId, "completed"),
              commandMode: "task-notification",
              origin: { kind: "human" },
            },
            { timestamp: FIRST },
          ),
        );
      const result = await apply([
        ...bashStart(),
        human("b-bash"),
        defined(launch, "launch row"),
        human("b-early"),
        defined(launched, "result row"),
      ]);
      expect(result.background.map(({ task_id, status }) => ({ task_id, status }))).toEqual([
        { task_id: "b-bash", status: "running" },
        { task_id: "b-early", status: "running" },
      ]);
    });
  });

  test("TaskStop の成功 result は対応する background を stopped にする", async () => {
    // snake_case task_id と実観測 TaskStop result shape の突合を保証する。
    const result = await apply([
      ...monitorStart(),
      toolUse("stop", "TaskStop", { task_id: "b1" }),
      toolResult("stop", {
        task_id: "b1",
        task_type: "local_bash",
        command: "tail -f run.log",
        message: "stopped",
      }),
    ]);
    expect(result.background[0]).toMatchObject({ task_id: "b1", status: "stopped", ended_at: END });
  });

  test("壊れた JSON と strict shape 不一致を飛ばして後続イベントを再生する", async () => {
    // 1 行の破損や content 非配列が全 transcript scan を停止させない。
    const result = await apply([
      "{broken-json",
      line(assistantRow({ message: assistantMessage({ content: "not-array" }) })),
      ...todoCreate(),
      ...todoUpdate("tu", "1", { status: "completed" }),
    ]);
    expect(result.todos[0]?.status).toBe("completed");
  });

  test("プリフィルタは大量の対象外行を parse せず、対象イベントだけを fold する", async () => {
    // 対象外 10k 行を含む大きな transcript でも機能結果が対象 3 行だけで決まる。
    const dir = fixtureDir("session-status");
    try {
      const file = path.join(dir, "large.jsonl");
      const irrelevant = `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "plain" }] } })}\n`;
      fs.writeFileSync(
        file,
        irrelevant.repeat(10_000) +
          [...todoCreate(), ...todoUpdate("tu", "1", { status: "completed" })]
            .map((line) => `${line}\n`)
            .join(""),
      );
      const state = createSessionStatusState();
      await scanTranscript(file, state);
      expect((await snapshot(state)).todos[0]?.status).toBe("completed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("teammate model from meta.json (DR-0020 addendum 2026-07-18)", () => {
  function writeMeta(sidDir: string, file: string, value: unknown, mtimeMs?: number): void {
    const subagentsDir = path.join(sidDir, "subagents");
    fs.mkdirSync(subagentsDir, { recursive: true });
    const p = path.join(subagentsDir, file);
    fs.writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value));
    if (mtimeMs !== undefined) fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
  }

  test("readTeammateModels は in_process_teammate の name→model を引き、対象外を無視する", async () => {
    // 走査の受理・拒否輪郭: taskKind 一致 + name/model 揃いだけを採用し、
    // taskKind 不一致 (通常 subagent) と壊れ JSON は例外なくスキップする。
    const dir = fixtureDir("session-status");
    try {
      writeMeta(dir, "agent-a1-worker.meta.json", {
        taskKind: "in_process_teammate",
        name: "worker",
        model: "claude-fable-5[1m]",
      });
      writeMeta(dir, "agent-a2-other.meta.json", {
        taskKind: "subagent",
        name: "not-a-teammate",
        model: "claude-sonnet-5",
      });
      writeMeta(dir, "agent-a3-broken.meta.json", "{not json");
      const models = await readTeammateModels(dir);
      expect(models.get("worker")).toBe("claude-fable-5[1m]");
      expect(models.size).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("同名 teammate の複数 meta は mtime 最新の model を採用する", async () => {
    // Agent tool の name は latest-wins で再利用されるため、resolveTeammate と
    // 同じ「mtime 最新優先」で現在の spawn に対応する model を返す。
    const dir = fixtureDir("session-status");
    try {
      writeMeta(
        dir,
        "agent-old-worker.meta.json",
        { taskKind: "in_process_teammate", name: "worker", model: "claude-sonnet-5" },
        1_000_000,
      );
      writeMeta(
        dir,
        "agent-new-worker.meta.json",
        { taskKind: "in_process_teammate", name: "worker", model: "claude-fable-5" },
        2_000_000,
      );
      expect((await readTeammateModels(dir)).get("worker")).toBe("claude-fable-5");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("meta.json が書き換わったら次の呼び出しで読み直す", async () => {
    // meta の parse 結果はファイルの mtime で memo 化されている。同名 teammate
    // の再 spawn で meta が上書きされるケースがあるので、内容の変化が次の
    // snapshot に必ず出ることを固定する。
    const dir = fixtureDir("session-status");
    try {
      writeMeta(
        dir,
        "agent-a1-worker.meta.json",
        { taskKind: "in_process_teammate", name: "worker", model: "claude-sonnet-5" },
        1_000_000,
      );
      expect((await readTeammateModels(dir)).get("worker")).toBe("claude-sonnet-5");

      writeMeta(
        dir,
        "agent-a1-worker.meta.json",
        { taskKind: "in_process_teammate", name: "worker", model: "claude-fable-5" },
        2_000_000,
      );
      expect((await readTeammateModels(dir)).get("worker")).toBe("claude-fable-5");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("subagents ディレクトリ不在では空 map を返す", async () => {
    // spawn 前 / teammate 無しセッションの snapshot でも fs エラーで落ちない境界。
    const dir = fixtureDir("session-status");
    try {
      expect((await readTeammateModels(dir)).size).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("snapshot は meta.json のある teammate に model を付与し、無い teammate は absent のまま", async () => {
    // fold 状態には model を持たず snapshot 時 FS read で補完する方針の保証:
    // meta が見つかった teammate だけ model が付き、見つからない teammate は
    // フィールド自体が出ない (undefined を捏造しない)。
    const dir = fixtureDir("session-status");
    try {
      writeMeta(dir, "agent-a1-worker.meta.json", {
        taskKind: "in_process_teammate",
        name: "worker",
        model: "claude-fable-5[1m]",
      });
      const state = createSessionStatusState();
      for (const line of [
        toolUse("s1", "Agent", {
          name: "worker",
          subagent_type: "x",
          description: "d",
          prompt: "p",
        }),
        toolResult("s1", { status: "teammate_spawned", name: "worker", color: "cyan" }),
        toolUse("s2", "Agent", {
          name: "ghost",
          subagent_type: "x",
          description: "d",
          prompt: "p",
        }),
        toolResult("s2", { status: "teammate_spawned", name: "ghost", color: "green" }),
      ]) {
        foldLine(state, line);
      }
      const result = await snapshot(state, dir);
      const worker = result.teammates?.find((t) => t.name === "worker");
      const ghost = result.teammates?.find((t) => t.name === "ghost");
      expect(worker?.model).toBe("claude-fable-5[1m]");
      expect(ghost).toBeDefined();
      expect("model" in (ghost ?? {})).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agent tree from meta.json", () => {
  function writeMeta(sidDir: string, agentId: string, value: Record<string, unknown>): void {
    const subagentsDir = path.join(sidDir, "subagents");
    fs.mkdirSync(subagentsDir, { recursive: true });
    fs.writeFileSync(path.join(subagentsDir, `agent-${agentId}.meta.json`), JSON.stringify(value));
  }
  function writeTranscript(sidDir: string, agentId: string, lines: string[]): void {
    const subagentsDir = path.join(sidDir, "subagents");
    fs.mkdirSync(subagentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(subagentsDir, `agent-${agentId}.jsonl`),
      lines.map((l) => `${l}\n`).join(""),
    );
  }
  function agentUse(id: string): string {
    return line(
      assistantContentRow([toolUseBlock("Agent", { description: "d", prompt: "x" }, id)], {
        timestamp: START,
      }),
    );
  }

  test("depth 0 teammate + depth 0/1/2 subagent の親子関係を toolUseId で解決する", async () => {
    // meta.json 3 世代 (root → depth0 subagent → depth1 grandchild) を並べて、
    // toolUseId 逆引きで親子関係が組み上がることを確認する。teammate は
    // toolUseId 無しで root 直下に付く。
    const dir = fixtureDir("session-status");
    try {
      // teammate (root's direct child, no toolUseId)
      writeMeta(dir, "atm-worker", {
        agentType: "worker",
        name: "worker",
        spawnDepth: 0,
        taskKind: "in_process_teammate",
        model: "claude-fable-5",
      });
      // depth 0 subagent (parent = root)
      writeMeta(dir, "as1", {
        agentType: "general-purpose",
        description: "d0",
        toolUseId: "toolu_d0",
        spawnDepth: 0,
      });
      writeTranscript(dir, "as1", [agentUse("toolu_d1")]);
      // depth 1 subagent (parent = as1)
      writeMeta(dir, "as2", {
        agentType: "Explore",
        description: "d1",
        toolUseId: "toolu_d1",
        spawnDepth: 1,
      });
      writeTranscript(dir, "as2", [agentUse("toolu_d2")]);
      // depth 2 subagent (parent = as2)
      writeMeta(dir, "as3", {
        agentType: "Explore",
        description: "d2",
        toolUseId: "toolu_d2",
        spawnDepth: 2,
      });

      // root transcript emits toolu_d0
      const rootFile = path.join(dir, "root.jsonl");
      const sidDir = rootFile.slice(0, -".jsonl".length);
      // rename: our helpers wrote into `${dir}/subagents/` so sidDir must be dir
      // itself. adjust: use dir as sidDir and dir + ".jsonl" as rootFile.
      const actualRoot = `${dir}.jsonl`;
      fs.writeFileSync(actualRoot, `${agentUse("toolu_d0")}\n`);

      const tree = await readAgentTree(dir, actualRoot);
      expect(tree).toBeDefined();
      // teammate と subagent は同じ agents の配列に並ぶ (並びは
      // last_activity_ms の新しい順で、ここでは書いた時刻の差が無いので集合で見る)。
      expect(tree?.agents.map((n) => n.agent_id).toSorted()).toEqual(["as1", "atm-worker"]);
      const as1 = tree?.agents.find((n) => n.agent_id === "as1");
      expect(as1?.children.map((c) => c.agent_id)).toEqual(["as2"]);
      const as2 = as1?.children[0];
      expect(as2?.children.map((c) => c.agent_id)).toEqual(["as3"]);
      const teammate = tree?.agents.find((n) => n.agent_id === "atm-worker");
      expect(teammate?.kind).toBe("teammate");
      expect(teammate?.teammate_name).toBe("worker");
      expect(teammate?.model).toBe("claude-fable-5");
      expect(tree?.workflows).toEqual([]);
      // 未使用の変数の意図をコンパイラに教える
      void rootFile;
      void sidDir;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  // 何を保証するか (DR-0025 §2): ノードの state は、深さ・種類 (subagent・teammate・
  // workflow の member) によらず、module が turn を実行中と言った agent の記録
  // (stateOf) だけで決まる。transcript の更新時刻 (書いたばかり) も、fold の
  // background (`running`) も、workflow の記録 (journal の `started`) も使わない。
  // stateOf を渡さない snapshot ではすべて inactive。
  test("state はどのノードも stateOf だけで決まり、mtime・fold・workflow の記録は使わない", async () => {
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, `${agentUse("toolu_d0")}\n`);
      writeMeta(dir, "atm-worker", {
        agentType: "worker",
        name: "worker",
        spawnDepth: 0,
        taskKind: "in_process_teammate",
      });
      writeMeta(dir, "as1", { agentType: "Explore", toolUseId: "toolu_d0", spawnDepth: 0 });
      writeTranscript(dir, "as1", [agentUse("toolu_d1")]);
      writeMeta(dir, "as2", { agentType: "Explore", toolUseId: "toolu_d1", spawnDepth: 1 });
      writeTranscript(dir, "as2", [agentUse("toolu_d2")]);
      writeMeta(dir, "as3", { agentType: "Explore", toolUseId: "toolu_d2", spawnDepth: 2 });
      writeTranscript(dir, "as3", []);
      const runId = "wf_00112233-abc";
      const runDir = path.join(dir, "subagents", "workflows", runId);
      fs.mkdirSync(runDir, { recursive: true });
      for (const agentId of ["a0000000001", "a0000000002"]) {
        fs.writeFileSync(
          path.join(runDir, `agent-${agentId}.meta.json`),
          JSON.stringify({ agentType: "workflow-subagent", spawnDepth: 1 }),
        );
        fs.writeFileSync(path.join(runDir, `agent-${agentId}.jsonl`), "");
      }
      fs.writeFileSync(
        path.join(runDir, "journal.jsonl"),
        [
          JSON.stringify({ type: "started", key: "k1", agentId: "a0000000001" }),
          JSON.stringify({ type: "started", key: "k2", agentId: "a0000000002" }),
          "",
        ].join("\n"),
      );
      // The fold says as1 runs in the background.
      const fold = createSessionStatusState();
      for (const row of [
        toolUse("agent", "Agent", { description: "d", prompt: "x", run_in_background: true }),
        toolResult("agent", { agentId: "as1", status: "async_launched", isAsync: true }),
      ]) {
        foldLine(fold, row);
      }
      expect(fold.background.get("as1")?.status).toBe("running");
      const states = (tree: AgentTreeGroups | undefined): Record<string, string> => {
        const out: Record<string, string> = {};
        const walk = (nodes: readonly AgentTreeNode[]): void => {
          for (const n of nodes) {
            out[n.agent_id] = n.state;
            walk(n.children);
          }
        };
        walk(tree?.agents ?? []);
        for (const run of tree?.workflows ?? []) walk(run.unassigned);
        return out;
      };
      const active = new Set(["as2", "atm-worker", "a0000000002"]);
      const withEvents = await snapshot(fold, dir, undefined, (id) =>
        active.has(id) ? "active" : "inactive",
      );
      expect(states(withEvents.agent_tree)).toEqual({
        "atm-worker": "active",
        as1: "inactive",
        as2: "active",
        as3: "inactive",
        a0000000001: "inactive",
        a0000000002: "active",
      });
      const withoutEvents = await snapshot(fold, dir);
      expect(new Set(Object.values(states(withoutEvents.agent_tree)))).toEqual(
        new Set(["inactive"]),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  // 何を保証するか (DR-0025 §2): teammate と subagent を分けずに 1 つの列に並べ、
  // 種類によらず last_activity_ms の新しい順にする (teammate だけ先に固めない)。
  test("teammate と subagent は 1 つの列に last_activity_ms の新しい順で混ざって並ぶ", async () => {
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, `${agentUse("toolu_new")}\n${agentUse("toolu_old")}\n`);
      writeMeta(dir, "as-new", { agentType: "Explore", toolUseId: "toolu_new", spawnDepth: 0 });
      writeMeta(dir, "atm-mid", {
        agentType: "worker",
        name: "mid",
        spawnDepth: 0,
        taskKind: "in_process_teammate",
      });
      writeMeta(dir, "as-old", { agentType: "Explore", toolUseId: "toolu_old", spawnDepth: 0 });
      const base = Date.now() / 1000 - 3600;
      const touch = (id: string, sec: number) =>
        fs.utimesSync(path.join(dir, "subagents", `agent-${id}.meta.json`), sec, sec);
      touch("as-new", base + 20);
      touch("atm-mid", base + 10);
      touch("as-old", base);
      const tree = await readAgentTree(dir, rootFile);
      expect(tree?.agents.map((n) => [n.agent_id, n.kind])).toEqual([
        ["as-new", "subagent"],
        ["atm-mid", "teammate"],
        ["as-old", "subagent"],
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  // 何を保証するか (DR-0060 §2): btw の fork は webui に btw の吹き出しとして出るので、
  // agent の木に載せない。見分けるのは plugin が起こした (`pluginSteered`) fork で
  // description が FORK_DESCRIPTION のもの。model が起こした fork と、同じ description
  // の別の種類の agent は載せる。
  test("a btw's fork is not in the agent tree", async () => {
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, `${agentUse("t0")}\n`);
      const fork = { agentType: "fork", description: "ccmsg btw", spawnDepth: 1 };
      writeMeta(dir, "abtw", { ...fork, toolUseId: "toolu_plugin_1", pluginSteered: true });
      writeMeta(dir, "amodel", { ...fork, toolUseId: "t0" });
      writeMeta(dir, "agp", {
        agentType: "general-purpose",
        description: "ccmsg btw",
        toolUseId: "toolu_plugin_2",
        pluginSteered: true,
      });
      const tree = await readAgentTree(dir, rootFile);
      expect(tree?.agents.map((n) => n.agent_id).toSorted()).toEqual(["agp", "amodel"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  describe("agent の親 (fork と toolUseId の無い agent)", () => {
    // fork の meta.json の形 (DR-0072 の「確かめたこと」)。
    const FORK = { agentType: "fork", isFork: true, model: "inherit" };

    /** 木の各ノードの子の agent id (並びは last_activity_ms の順なので集合で見る)
     * と、最上段の agent id。木に現れない agent はどちらにも出ない。 */
    function shape(tree: Awaited<ReturnType<typeof readAgentTree>>): {
      roots: string[];
      children: Record<string, string[]>;
    } {
      const children: Record<string, string[]> = {};
      type Node = NonNullable<typeof tree>["agents"][number];
      const walk = (nodes: readonly Node[]): void => {
        for (const n of nodes) {
          children[n.agent_id] = n.children.map((c) => c.agent_id).toSorted();
          walk(n.children);
        }
      };
      walk(tree?.agents ?? []);
      return { roots: (tree?.agents ?? []).map((n) => n.agent_id).toSorted(), children };
    }

    // 何を保証するか (DR-0025 §2): fork の transcript は親の会話の複製を持ち、自分を
    // 起動した Agent の tool_use と、それより前に親が起動した agent の tool_use も含む。
    // meta.json に parentAgentId がある agent (subagent が起動した agent) は、その値を
    // 親とし、fork 自身や同じ会話を複製した別の fork を親としない。
    // セッション自身が起動した fork (parentAgentId なし) はセッションの直下に置く。
    // plugin が起動した fork で、起動の tool_use が自分の transcript にのみあるものは、
    // 親が見つからないノードとして最上段に置く。btw の fork (DR-0060) は木に入れず、
    // その transcript の複製は他の agent の親の決定に影響しない。
    test("parentAgentId のある agent は、その値の agent を親とする (深さ 0 と 1 以上の fork、fork の fork、btw の fork)", async () => {
      const dir = fixtureDir("session-status");
      try {
        const rootFile = `${dir}.jsonl`;
        fs.writeFileSync(rootFile, [agentUse("t-s"), agentUse("t-f0")].join("\n") + "\n");
        // セッション自身が起動した subagent。子を 1 つと fork を 2 つ起動した
        writeMeta(dir, "as", { agentType: "general-purpose", toolUseId: "t-s", spawnDepth: 0 });
        writeTranscript(dir, "as", [agentUse("t-c"), agentUse("t-f1"), agentUse("t-f2")]);
        writeMeta(dir, "ac", {
          agentType: "Explore",
          toolUseId: "t-c",
          parentAgentId: "as",
          spawnDepth: 1,
        });
        // セッション自身が起動した fork: セッションの会話の複製を持つ
        writeMeta(dir, "af0", { ...FORK, toolUseId: "t-f0", spawnDepth: 1 });
        writeTranscript(dir, "af0", [agentUse("t-s"), agentUse("t-f0")]);
        // subagent が起動した fork: 親の会話の複製と、自分が起動した fork の tool_use を持つ
        writeMeta(dir, "af1", { ...FORK, toolUseId: "t-f1", parentAgentId: "as", spawnDepth: 1 });
        writeTranscript(dir, "af1", [agentUse("t-c"), agentUse("t-f1"), agentUse("t-f11")]);
        // fork の fork
        writeMeta(dir, "af11", {
          ...FORK,
          toolUseId: "t-f11",
          parentAgentId: "af1",
          spawnDepth: 2,
        });
        writeTranscript(dir, "af11", [agentUse("t-c"), agentUse("t-f1"), agentUse("t-f11")]);
        // af1 の後に起動した fork: af1 の起動の tool_use の複製も持つ
        writeMeta(dir, "af2", { ...FORK, toolUseId: "t-f2", parentAgentId: "as", spawnDepth: 1 });
        writeTranscript(dir, "af2", [agentUse("t-c"), agentUse("t-f1"), agentUse("t-f2")]);
        // btw の fork と、plugin が起動した別の fork
        const plugin = { ...FORK, pluginSteered: true, spawnDepth: 1 };
        writeMeta(dir, "abtw", { ...plugin, description: "ccmsg btw", toolUseId: "toolu_plug_b" });
        writeTranscript(dir, "abtw", [agentUse("t-s"), agentUse("t-f0"), agentUse("toolu_plug_b")]);
        writeMeta(dir, "aprobe", { ...plugin, description: "probe", toolUseId: "toolu_plug_p" });
        writeTranscript(dir, "aprobe", [
          agentUse("t-s"),
          agentUse("t-f0"),
          agentUse("toolu_plug_p"),
        ]);

        const tree = await readAgentTree(dir, rootFile);
        expect(shape(tree)).toEqual({
          roots: ["af0", "aprobe", "as"],
          children: {
            as: ["ac", "af1", "af2"],
            ac: [],
            af1: ["af11"],
            af11: [],
            af2: [],
            af0: [],
            aprobe: [],
          },
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
      }
    });

    // 何を保証するか (DR-0025 §2): parentAgentId の無い meta.json (Claude Code 2.1.202
    // より前の記録) は、toolUseId の Agent の tool_use を持つ transcript から親を決める。
    // 自分の transcript は候補から除き、セッション自身、fork でない agent、fork の順に
    // 優先する (複製を持つのは fork の transcript のみ)。
    // daemon は subagents/ を agent id の順に読むため、fork (aa-sib・af) の id を親 (as) より
    // 前の順にして、fork でない agent を優先する処理が無ければ fork を親とする配置にしている。
    test("parentAgentId の無い agent は、自分を除き、fork でない agent の transcript を fork の transcript より優先して親とする", async () => {
      const dir = fixtureDir("session-status");
      try {
        const rootFile = `${dir}.jsonl`;
        fs.writeFileSync(rootFile, `${agentUse("t-s")}\n`);
        writeMeta(dir, "as", { agentType: "general-purpose", toolUseId: "t-s", spawnDepth: 0 });
        writeTranscript(dir, "as", [agentUse("t-c"), agentUse("t-f"), agentUse("t-sib")]);
        writeMeta(dir, "ac", { agentType: "Explore", toolUseId: "t-c", spawnDepth: 1 });
        // as が起動した fork。自分が起動した fork (ag) の tool_use を持つ
        writeMeta(dir, "af", { ...FORK, toolUseId: "t-f", spawnDepth: 1 });
        writeTranscript(dir, "af", [agentUse("t-c"), agentUse("t-f"), agentUse("t-g")]);
        // fork の fork
        writeMeta(dir, "ag", { ...FORK, toolUseId: "t-g", spawnDepth: 2 });
        writeTranscript(dir, "ag", [agentUse("t-c"), agentUse("t-f"), agentUse("t-g")]);
        // af の後に as が起動した fork: ac と af の起動の tool_use の複製を持つ
        writeMeta(dir, "aa-sib", { ...FORK, toolUseId: "t-sib", spawnDepth: 1 });
        writeTranscript(dir, "aa-sib", [agentUse("t-c"), agentUse("t-f"), agentUse("t-sib")]);

        const tree = await readAgentTree(dir, rootFile);
        expect(shape(tree)).toEqual({
          roots: ["as"],
          children: {
            as: ["aa-sib", "ac", "af"],
            "aa-sib": [],
            ac: [],
            af: ["ag"],
            ag: [],
          },
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
      }
    });

    // 何を保証するか (DR-0025 §2): parentAgentId がある場合は toolUseId の突き合わせより
    // 優先する (セッション自身の transcript に tool_use があっても)。parentAgentId が
    // 自分、存在しない agent、btw の fork (木に入れない) を指す場合は、本当の親が木に
    // 無いため、突き合わせに進まず最上段に置く (残る候補は fork の複製のみ)。
    // btw の fork の transcript は親の候補にしないため、そこにのみ tool_use がある agent も
    // 最上段に置く。
    test("parentAgentId が木の別の agent を指さない場合は最上段に置き、指す場合はセッション自身の tool_use より優先する", async () => {
      const dir = fixtureDir("session-status");
      try {
        const rootFile = `${dir}.jsonl`;
        fs.writeFileSync(
          rootFile,
          [agentUse("t-s"), agentUse("t-x"), agentUse("t-copy")].join("\n") + "\n",
        );
        writeMeta(dir, "as", { agentType: "general-purpose", toolUseId: "t-s", spawnDepth: 0 });
        writeTranscript(dir, "as", [agentUse("t-self"), agentUse("t-x")]);
        // セッション自身の transcript にも tool_use があるが、parentAgentId は as
        writeMeta(dir, "ax", { agentType: "Explore", toolUseId: "t-x", parentAgentId: "as" });
        // 自分を指す parentAgentId
        writeMeta(dir, "aself", { ...FORK, toolUseId: "t-self", parentAgentId: "aself" });
        writeTranscript(dir, "aself", [agentUse("t-self")]);
        // 存在しない agent を指す parentAgentId。起動の tool_use は fork の複製にのみある
        writeMeta(dir, "amissing", { ...FORK, toolUseId: "t-missing", parentAgentId: "agone" });
        writeMeta(dir, "aa-copy", { ...FORK, toolUseId: "t-copy" });
        writeTranscript(dir, "aa-copy", [agentUse("t-copy"), agentUse("t-missing")]);
        // btw の fork を指す parentAgentId と、btw の fork の transcript にのみある tool_use
        writeMeta(dir, "abtw", {
          ...FORK,
          description: "ccmsg btw",
          pluginSteered: true,
          toolUseId: "toolu_plug_b",
        });
        writeTranscript(dir, "abtw", [
          agentUse("toolu_plug_b"),
          agentUse("t-btwchild"),
          agentUse("t-onlybtw"),
        ]);
        writeMeta(dir, "abtwchild", {
          agentType: "Explore",
          toolUseId: "t-btwchild",
          parentAgentId: "abtw",
        });
        writeMeta(dir, "aonlybtw", { agentType: "Explore", toolUseId: "t-onlybtw" });

        const tree = await readAgentTree(dir, rootFile);
        expect(shape(tree)).toEqual({
          roots: ["aa-copy", "abtwchild", "amissing", "aonlybtw", "as", "aself"],
          children: {
            as: ["ax"],
            ax: [],
            "aa-copy": [],
            abtwchild: [],
            amissing: [],
            aonlybtw: [],
            aself: [],
          },
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
      }
    });

    // 何を保証するか (DR-0025 §2 の「親が見つからないノードは消さずに最上段」):
    // 親をたどると循環する agent は根から到達できないため、循環の上の agent を最上段に
    // 置く。循環の外の子は親の下に残す。循環は、parentAgentId の無い fork 同士 (親が木に
    // 無い fork A が fork B を起動すると、A の起動の tool_use は B の複製にのみある) と、
    // parentAgentId 同士の両方で起こりうる。
    test("親をたどると循環する agent は最上段に置き、木から消さない", async () => {
      const dir = fixtureDir("session-status");
      try {
        const rootFile = `${dir}.jsonl`;
        fs.writeFileSync(rootFile, "");
        writeMeta(dir, "aa", { ...FORK, toolUseId: "t-a" });
        writeTranscript(dir, "aa", [agentUse("t-a"), agentUse("t-b")]);
        writeMeta(dir, "ab", { ...FORK, toolUseId: "t-b" });
        writeTranscript(dir, "ab", [agentUse("t-a"), agentUse("t-b")]);
        writeMeta(dir, "ax", { agentType: "Explore", toolUseId: "t-x", parentAgentId: "ay" });
        writeMeta(dir, "ay", { agentType: "Explore", toolUseId: "t-y", parentAgentId: "ax" });
        writeMeta(dir, "az", { agentType: "Explore", toolUseId: "t-z", parentAgentId: "ax" });

        const tree = await readAgentTree(dir, rootFile);
        expect(shape(tree)).toEqual({
          roots: ["aa", "ab", "ax", "ay"],
          children: { aa: [], ab: [], ax: ["az"], ay: [], az: [] },
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
      }
    });

    // 何を保証するか (DR-0025 §2): fork の transcript は親の会話にある Workflow の結果も
    // 複製するため、run の親も fork でない agent の transcript を fork の transcript より
    // 優先して決める。fork (af) の id を親 (as) より前の順にしている (上のテストと同じ理由)。
    test("run の親は、fork の transcript にある Workflow の結果の複製より fork でない agent を優先する", async () => {
      const dir = fixtureDir("session-status");
      try {
        const runId = "wf_00000003-ccc";
        const workflowResult = [
          toolUse("w1", "Workflow", { script: "" }),
          toolResult("w1", {
            status: "async_launched",
            taskId: "w1",
            workflowName: "flow",
            runId,
            summary: "s",
          }),
        ];
        fs.writeFileSync(`${dir}.jsonl`, `${agentUse("t-s")}\n`);
        writeMeta(dir, "as", { agentType: "general-purpose", toolUseId: "t-s" });
        writeTranscript(dir, "as", [...workflowResult, agentUse("t-f")]);
        writeMeta(dir, "af", { ...FORK, toolUseId: "t-f", parentAgentId: "as" });
        writeTranscript(dir, "af", [...workflowResult, agentUse("t-f")]);
        const runDir = path.join(dir, "subagents", "workflows", runId);
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(
          path.join(runDir, "agent-a0000000030.meta.json"),
          JSON.stringify({ agentType: "workflow-subagent", spawnDepth: 1 }),
        );

        const tree = await readAgentTree(dir, `${dir}.jsonl`);
        expect(tree?.workflows.map((w) => [w.workflow_id, w.parent_agent_id])).toEqual([
          [runId, "as"],
        ]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
      }
    });

    // 何を保証するか (DR-0025 §2): Skill の forked execution で起動された subagent は
    // toolUseId を持たず、agent から起動された場合は parentAgentId を持つ。その値が
    // subagents/ 直下のノード (teammate を含む) を指す場合は、そのノードの子に置く
    // (teammate が起動したもの、Agent で起動された subagent が起動したもの、toolUseId の
    // 無い subagent が起動したもの)。teammate は parentAgentId があっても最上段に置く。
    // workflow の member を指すもの、指す先が木に無いもの、循環するもの、parentAgentId も
    // toolUseId も無いもの (main の Skill で起動されたもの) は最上段に置く。
    test("toolUseId の無い subagent は、parentAgentId が subagents/ 直下のノードを指す場合にその子に置く", async () => {
      const dir = fixtureDir("session-status");
      try {
        const rootFile = `${dir}.jsonl`;
        fs.writeFileSync(rootFile, `${agentUse("t-s")}\n`);
        const skill = { agentType: "general-purpose", spawnDepth: 1 };
        writeMeta(dir, "atm", {
          agentType: "worker",
          name: "worker",
          taskKind: "in_process_teammate",
        });
        writeMeta(dir, "as", { agentType: "general-purpose", toolUseId: "t-s", spawnDepth: 0 });
        // teammate が起動したもの
        writeMeta(dir, "a-skill-a", { ...skill, parentAgentId: "atm" });
        // Agent で起動された subagent が起動したもの
        writeMeta(dir, "a-skill-b", { ...skill, parentAgentId: "as" });
        // toolUseId の無い subagent が起動したもの
        writeMeta(dir, "a-skill-c", { ...skill, spawnDepth: 2, parentAgentId: "a-skill-a" });
        // subagent が起動した teammate
        writeMeta(dir, "atm2", {
          agentType: "worker",
          name: "w2",
          taskKind: "in_process_teammate",
          parentAgentId: "as",
        });
        // workflow の member が起動したもの
        const runDir = path.join(dir, "subagents", "workflows", "wf_00000004-ddd");
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(
          path.join(runDir, "agent-am.meta.json"),
          JSON.stringify({ agentType: "workflow-subagent", spawnDepth: 1 }),
        );
        writeMeta(dir, "a-skill-e", { ...skill, parentAgentId: "am" });
        // main の Skill で起動されたもの、木に無い agent を指すもの、循環するもの
        writeMeta(dir, "a-skill-main", { agentType: "general-purpose", spawnDepth: 0 });
        writeMeta(dir, "a-skill-gone", { ...skill, parentAgentId: "agone" });
        writeMeta(dir, "a-loop-1", { ...skill, parentAgentId: "a-loop-2" });
        writeMeta(dir, "a-loop-2", { ...skill, parentAgentId: "a-loop-1" });

        const tree = await readAgentTree(dir, rootFile);
        expect(shape(tree)).toEqual({
          roots: [
            "a-loop-1",
            "a-loop-2",
            "a-skill-e",
            "a-skill-gone",
            "a-skill-main",
            "as",
            "atm",
            "atm2",
          ],
          children: {
            atm: ["a-skill-a"],
            "a-skill-a": ["a-skill-c"],
            "a-skill-c": [],
            as: ["a-skill-b"],
            "a-skill-b": [],
            atm2: [],
            "a-skill-e": [],
            "a-skill-main": [],
            "a-skill-gone": [],
            "a-loop-1": [],
            "a-loop-2": [],
          },
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
      }
    });
  });

  test("depth cap は MAX_AGENT_TREE_DEPTH (5) を超える子孫を切り捨てる", async () => {
    // depth 0..6 の直列に並べて、depth ≤ 5 だけが tree に残ることを確認する。
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, `${agentUse("t0")}\n`);
      // depth 0
      writeMeta(dir, "a0", {
        agentType: "general-purpose",
        toolUseId: "t0",
        spawnDepth: 0,
      });
      // depth 1..6 chain
      for (let i = 1; i <= 6; i++) {
        writeTranscript(dir, `a${i - 1}`, [agentUse(`t${i}`)]);
        writeMeta(dir, `a${i}`, {
          agentType: "general-purpose",
          toolUseId: `t${i}`,
          spawnDepth: i,
        });
      }
      const tree = await readAgentTree(dir, rootFile);
      // walk deepest chain
      let node = tree?.agents.find((n) => n.agent_id === "a0");
      let depth = 0;
      while (node?.children[0]) {
        node = node.children[0];
        depth++;
      }
      // a0(depth0) → a1..a5 = 5 hops (total tree depth 5)
      expect(depth).toBe(5);
      expect(node?.agent_id).toBe("a5");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  test("transcript 追記後の再取得で、既存の親子関係を保ったまま新しい子が現れる", async () => {
    // status push ごとの再構築は transcript を増分読みする。追記分だけを読んでも
    // (a) 以前に見た toolUseId が消えない (b) 追記された toolUseId が拾える。
    // 親を subagent に置くことで、どちらが壊れても子が orphan (root 直下) へ
    // 抜け落ちる形になり、両方向が判定できる。
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, `${agentUse("toolu_parent")}\n`);
      writeMeta(dir, "parent", {
        agentType: "general-purpose",
        toolUseId: "toolu_parent",
        spawnDepth: 0,
      });
      writeTranscript(dir, "parent", [agentUse("toolu_first")]);
      writeMeta(dir, "first", {
        agentType: "general-purpose",
        toolUseId: "toolu_first",
        spawnDepth: 1,
      });
      const before = await readAgentTree(dir, rootFile);
      expect(
        before?.agents.find((n) => n.agent_id === "parent")?.children.map((c) => c.agent_id),
      ).toEqual(["first"]);

      // parent の transcript が 1 行伸び、その子の meta も現れる (= 実セッションの spawn)
      fs.appendFileSync(
        path.join(dir, "subagents", "agent-parent.jsonl"),
        `${agentUse("toolu_second")}\n`,
      );
      writeMeta(dir, "second", {
        agentType: "general-purpose",
        toolUseId: "toolu_second",
        spawnDepth: 1,
      });
      const after = await readAgentTree(dir, rootFile);
      // root 直下は parent だけ = どちらの子も orphan に落ちていない
      expect(after?.agents.map((n) => n.agent_id)).toEqual(["parent"]);
      expect(after?.agents[0]?.children.map((c) => c.agent_id).sort()).toEqual(["first", "second"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  test("ノードは meta の name と、transcript の最新の assistant 行の model / effort を持つ", async () => {
    // spawn の model は alias (sonnet[1m]) のまま meta に残り、実際に答えた
    // model と effort は transcript の assistant 行にしかない。<synthetic> の
    // 行 (CC が自分で書いた行) は飛ばす。
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, `${agentUse("toolu_probe")}\n`);
      writeMeta(dir, "probe", {
        agentType: "general-purpose",
        toolUseId: "toolu_probe",
        spawnDepth: 0,
        name: "probe",
        model: "sonnet[1m]",
      });
      const assistant = (model: string, effort?: string): string =>
        JSON.stringify({
          type: "assistant",
          message: { model, content: [] },
          ...(effort !== undefined ? { effort } : {}),
        });
      writeTranscript(dir, "probe", [
        assistant("claude-haiku-5-5", "low"),
        assistant("claude-sonnet-5-5", "medium"),
        assistant("<synthetic>"),
      ]);
      const tree = await readAgentTree(dir, rootFile);
      const node = tree?.agents.find((n) => n.agent_id === "probe");
      expect(node?.name).toBe("probe");
      expect(node?.model).toBe("sonnet[1m]");
      expect(node?.running_model).toBe("claude-sonnet-5-5");
      expect(node?.effort).toBe("medium");

      // 末尾の窓 (128 KiB) より前にしか assistant 行が無ければ読まない。
      writeTranscript(dir, "probe", [
        assistant("claude-sonnet-5-5", "medium"),
        JSON.stringify({ type: "user", padding: "x".repeat(200 * 1024) }),
      ]);
      const far = await readAgentTree(dir, rootFile);
      const farNode = far?.agents.find((n) => n.agent_id === "probe");
      expect(farNode?.running_model).toBeUndefined();
      expect(farNode?.effort).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  test("transcript が truncate されたら増分状態を捨てて読み直す", async () => {
    // 同じ path が短い内容で書き直された場合、旧内容の toolUseId を持ち越すと
    // 消えたはずの親に子がぶら下がったままになる。親を subagent にすることで
    // 「持ち越し = parent 配下」「読み直し = orphan で root 直下」と木の形が
    // 分かれ、size 縮小の検知を実際に判定できる。
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, `${agentUse("toolu_parent")}\n`);
      writeMeta(dir, "parent", {
        agentType: "general-purpose",
        toolUseId: "toolu_parent",
        spawnDepth: 0,
      });
      writeTranscript(dir, "parent", [agentUse("toolu_long_identifier_aaaa")]);
      writeMeta(dir, "child", {
        agentType: "general-purpose",
        toolUseId: "toolu_long_identifier_aaaa",
        spawnDepth: 1,
      });
      const before = await readAgentTree(dir, rootFile);
      expect(
        before?.agents.find((n) => n.agent_id === "parent")?.children.map((c) => c.agent_id),
      ).toEqual(["child"]);

      // parent の transcript を truncate (旧 id はもうどこにも無い)
      fs.writeFileSync(path.join(dir, "subagents", "agent-parent.jsonl"), "{}\n");
      const after = await readAgentTree(dir, rootFile);
      expect(after?.agents.find((n) => n.agent_id === "parent")?.children).toEqual([]);
      // 親を失った child は orphan fallback で root 直下に出る
      expect(after?.agents.map((n) => n.agent_id).sort()).toEqual(["child", "parent"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  test("末尾に改行の無い書きかけ行も親解決に使え、行が完成しても重複しない", async () => {
    // transcript は追記途中の行を晒す。改行待ちで捨てると spawn 直後の
    // 親子関係が UI から消えるため、未終端行も読んだうえで、改行が付いた
    // 後の再読で二重計上しないことを確認する。親を subagent に置くのは
    // truncate の test と同じ理由 (親解決の成否が木の形に出る)。
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, `${agentUse("toolu_parent")}\n`);
      writeMeta(dir, "parent", {
        agentType: "general-purpose",
        toolUseId: "toolu_parent",
        spawnDepth: 0,
      });
      const parentTranscript = path.join(dir, "subagents", "agent-parent.jsonl");
      fs.writeFileSync(parentTranscript, agentUse("toolu_partial")); // 改行なし
      writeMeta(dir, "kid", {
        agentType: "general-purpose",
        toolUseId: "toolu_partial",
        spawnDepth: 1,
      });
      const partial = await readAgentTree(dir, rootFile);
      expect(
        partial?.agents.find((n) => n.agent_id === "parent")?.children.map((c) => c.agent_id),
      ).toEqual(["kid"]);

      fs.appendFileSync(parentTranscript, "\n");
      const complete = await readAgentTree(dir, rootFile);
      expect(
        complete?.agents.find((n) => n.agent_id === "parent")?.children.map((c) => c.agent_id),
      ).toEqual(["kid"]);
      expect(complete?.agents.map((n) => n.agent_id)).toEqual(["parent"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  test("親 transcript から toolUseId が見つからない孤児は root 直下に fallback する", async () => {
    // 想定外に親が消えた/転記されていない場合でも UI から辿れるように、
    // orphan は root 直下 (depth 0 相当) として surface する。
    const dir = fixtureDir("session-status");
    try {
      const rootFile = `${dir}.jsonl`;
      fs.writeFileSync(rootFile, ""); // no Agent tool_use
      writeMeta(dir, "orphan", {
        agentType: "general-purpose",
        toolUseId: "toolu_unknown",
        spawnDepth: 1,
      });
      const tree = await readAgentTree(dir, rootFile);
      expect(tree?.agents.map((n) => n.agent_id)).toEqual(["orphan"]);
      expect(tree?.workflows).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  test("workflow メンバーは workflows グループに run 単位でネストされ、state.json 由来のフェーズ木で並ぶ", async () => {
    // 2 phase / 3 member の workflow を用意し、state.json (workflowProgress
    // の workflow_phase + workflow_agent) からフェーズ + 進捗が組み上がる
    // ことを確認する。member node は subagents/workflows/<runId>/ の meta.json
    // から拾う。node の state は drilldown の state ではなく、他の agent と同じく
    // stateOf (DR-0025 §2) のもの (記録が running の member も、module が turn を
    // 実行中と言わなければ inactive)。
    const dir = fixtureDir("session-status");
    try {
      fs.writeFileSync(`${dir}.jsonl`, "");
      const runId = "wf_00112233-abc";
      const runDir = path.join(dir, "subagents", "workflows", runId);
      fs.mkdirSync(runDir, { recursive: true });
      for (const agentId of ["a0000000001", "a0000000002", "a0000000003"]) {
        fs.writeFileSync(
          path.join(runDir, `agent-${agentId}.meta.json`),
          JSON.stringify({ agentType: "workflow-subagent", spawnDepth: 1, model: "haiku" }),
        );
        fs.writeFileSync(path.join(runDir, `agent-${agentId}.jsonl`), "");
      }
      // state.json (完了 run) を書く: phase 1 = Scan (2 agents, both done),
      // phase 2 = Report (1 agent, running)
      const workflowsDir = path.join(dir, "workflows");
      fs.mkdirSync(workflowsDir, { recursive: true });
      fs.writeFileSync(
        path.join(workflowsDir, `${runId}.json`),
        JSON.stringify({
          runId,
          phases: [{ title: "Scan" }, { title: "Report" }],
          workflowProgress: [
            { type: "workflow_phase", index: 1, title: "Scan" },
            {
              type: "workflow_agent",
              agentId: "a0000000001",
              state: "done",
              phaseIndex: 1,
              phaseTitle: "Scan",
            },
            {
              type: "workflow_agent",
              agentId: "a0000000002",
              state: "done",
              phaseIndex: 1,
              phaseTitle: "Scan",
            },
            { type: "workflow_phase", index: 2, title: "Report" },
            {
              type: "workflow_agent",
              agentId: "a0000000003",
              state: "running",
              phaseIndex: 2,
              phaseTitle: "Report",
            },
          ],
        }),
      );
      const tree = await readAgentTree(dir, `${dir}.jsonl`, (id) =>
        id === "a0000000001" ? "active" : "inactive",
      );
      expect(tree).toBeDefined();
      expect(tree?.workflows.length).toBe(1);
      const wf = tree?.workflows[0];
      expect(wf?.workflow_id).toBe(runId);
      expect(wf?.done).toBe(2);
      expect(wf?.total).toBe(3);
      expect(wf?.phases.map((p) => p.title)).toEqual(["Scan", "Report"]);
      const scan = wf?.phases[0];
      expect(scan?.done).toBe(2);
      expect(scan?.total).toBe(2);
      expect(scan?.members.map((m) => m.agent_id).sort()).toEqual(["a0000000001", "a0000000002"]);
      const scanMember = defined(scan?.members[0], "the first member of the Scan phase");
      expect(scanMember.kind).toBe("workflow_member");
      expect(scanMember.workflow_id).toBe(runId);
      expect(scan?.members.map((m) => [m.agent_id, m.state]).sort()).toEqual([
        ["a0000000001", "active"],
        ["a0000000002", "inactive"],
      ]);
      const report = wf?.phases[1];
      expect(report?.done).toBe(0);
      expect(report?.total).toBe(1);
      expect(defined(report?.members[0], "the first member of the Report phase").state).toBe(
        "inactive",
      );
      expect(wf?.unassigned).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  // 何を保証するか (DR-0025 §2): member は自分の phase_index と同じ index の
  // phase に入り、phase の index は宣言 (と progress が補った) 元の index。
  // title が空で出ない phase や、宣言に無い index を progress が補った phase
  // があっても、並び順で振り直した番号と突き合わせて別の phase に入れない。
  // run の done / total は phase の値の合計 (title のある phase に入らない
  // agent は数えない) で、この固定の対象は member の行き先と index。
  describe("phase の index と member の行き先", () => {
    const runId = "wf_00112233-abc";
    async function treeOf(
      phases: { title: string }[],
      progress: unknown[],
      agentIds: string[],
    ): Promise<AgentTreeWorkflowGroup> {
      const dir = fixtureDir("session-status");
      try {
        fs.writeFileSync(`${dir}.jsonl`, "");
        const runDir = path.join(dir, "subagents", "workflows", runId);
        fs.mkdirSync(runDir, { recursive: true });
        for (const agentId of agentIds) {
          fs.writeFileSync(
            path.join(runDir, `agent-${agentId}.meta.json`),
            JSON.stringify({ agentType: "workflow-subagent" }),
          );
        }
        fs.mkdirSync(path.join(dir, "workflows"));
        fs.writeFileSync(
          path.join(dir, "workflows", `${runId}.json`),
          JSON.stringify({ phases, workflowProgress: progress }),
        );
        const tree = await readAgentTree(dir, `${dir}.jsonl`);
        return defined(tree?.workflows[0], "the run's group");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
      }
    }
    const agent = (agentId: string, phaseIndex: number) => ({
      type: "workflow_agent",
      agentId,
      state: "done",
      phaseIndex,
    });
    const shape = (group: AgentTreeWorkflowGroup) => ({
      phases: group.phases.map((p) => ({
        index: p.index,
        title: p.title,
        done: p.done,
        total: p.total,
        members: p.members.map((m) => m.agent_id),
      })),
      unassigned: group.unassigned.map((m) => m.agent_id),
      done: group.done,
      total: group.total,
    });

    test("対照: 宣言どおりの 3 phase", async () => {
      const group = await treeOf(
        [{ title: "A" }, { title: "B" }, { title: "C" }],
        [agent("a1111111", 1), agent("a2222222", 2), agent("a3333333", 3)],
        ["a1111111", "a2222222", "a3333333"],
      );
      expect(shape(group)).toEqual({
        phases: [
          { index: 1, title: "A", done: 1, total: 1, members: ["a1111111"] },
          { index: 2, title: "B", done: 1, total: 1, members: ["a2222222"] },
          { index: 3, title: "C", done: 1, total: 1, members: ["a3333333"] },
        ],
        unassigned: [],
        done: 3,
        total: 3,
      });
    });

    test("途中の phase の title が空: その agent は phase 未確定、後の phase は元の index のまま", async () => {
      const group = await treeOf(
        [{ title: "A" }, { title: "" }, { title: "C" }],
        [agent("a1111111", 1), agent("a2222222", 2), agent("a3333333", 3)],
        ["a1111111", "a2222222", "a3333333"],
      );
      expect(shape(group)).toEqual({
        phases: [
          { index: 1, title: "A", done: 1, total: 1, members: ["a1111111"] },
          { index: 3, title: "C", done: 1, total: 1, members: ["a3333333"] },
        ],
        unassigned: ["a2222222"],
        done: 2,
        total: 2,
      });
    });

    test("progress が宣言に無い index を補う: 補った index の phase に入る", async () => {
      const group = await treeOf(
        [{ title: "A" }, { title: "B" }],
        [
          { type: "workflow_phase", index: 4, title: "D" },
          agent("a1111111", 1),
          agent("a4444444", 4),
        ],
        ["a1111111", "a4444444"],
      );
      expect(shape(group)).toEqual({
        phases: [
          { index: 1, title: "A", done: 1, total: 1, members: ["a1111111"] },
          { index: 2, title: "B", done: 0, total: 0, members: [] },
          { index: 4, title: "D", done: 1, total: 1, members: ["a4444444"] },
        ],
        unassigned: [],
        done: 2,
        total: 2,
      });
    });

    test("session_status の workflows[].phases[] は { title, done, total } のまま (index を載せない)", async () => {
      const dir = fixtureDir("session-status");
      try {
        fs.mkdirSync(path.join(dir, "workflows"));
        fs.writeFileSync(
          path.join(dir, "workflows", `${runId}.json`),
          JSON.stringify({
            phases: [{ title: "A" }, { title: "" }, { title: "C" }],
            workflowProgress: [agent("a1111111", 1), agent("a3333333", 3)],
          }),
        );
        const state = createSessionStatusState();
        for (const row of [
          toolUse("wf-tool", "Workflow", { script: "" }),
          toolResult("wf-tool", {
            status: "async_launched",
            taskId: "w1",
            workflowName: "flow",
            runId,
            summary: "s",
          }),
        ]) {
          foldLine(state, row);
        }
        const result = await snapshot(state, dir);
        expect(result.workflows[0]?.phases).toEqual([
          { title: "A", done: 1, total: 1 },
          { title: "C", done: 1, total: 1 },
        ]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    test("宣言が 0 件で progress が 2, 3 を持つ: index 2, 3 の phase に入る", async () => {
      const group = await treeOf(
        [],
        [
          { type: "workflow_phase", index: 2, title: "X" },
          { type: "workflow_phase", index: 3, title: "Y" },
          agent("a2222222", 2),
          agent("a3333333", 3),
        ],
        ["a2222222", "a3333333"],
      );
      expect(shape(group)).toEqual({
        phases: [
          { index: 2, title: "X", done: 1, total: 1, members: ["a2222222"] },
          { index: 3, title: "Y", done: 1, total: 1, members: ["a3333333"] },
        ],
        unassigned: [],
        done: 2,
        total: 2,
      });
    });
  });

  test("state.json 未 landing の run 中 workflow は journal.jsonl から member state を復元し unassigned に落ちる", async () => {
    // state.json (workflows/<runId>.json) 不在 = 現在進行中の run。journal.jsonl
    // の started/result 行から run の done (result 行のある member の数) を数え、
    // フェーズ情報は取れないため unassigned bucket に流す (phases: [])。member の
    // state は journal ではなく stateOf (DR-0025 §2)。
    const dir = fixtureDir("session-status");
    try {
      fs.writeFileSync(`${dir}.jsonl`, "");
      const runId = "wf_44556677-def";
      const runDir = path.join(dir, "subagents", "workflows", runId);
      fs.mkdirSync(runDir, { recursive: true });
      for (const agentId of ["a0000000010", "a0000000011"]) {
        fs.writeFileSync(
          path.join(runDir, `agent-${agentId}.meta.json`),
          JSON.stringify({ agentType: "workflow-subagent", spawnDepth: 1 }),
        );
        fs.writeFileSync(path.join(runDir, `agent-${agentId}.jsonl`), "");
      }
      fs.writeFileSync(
        path.join(runDir, "journal.jsonl"),
        [
          JSON.stringify({ type: "started", key: "k1", agentId: "a0000000010" }),
          JSON.stringify({ type: "started", key: "k2", agentId: "a0000000011" }),
          JSON.stringify({ type: "result", key: "k1", agentId: "a0000000010", result: "ok" }),
          "",
        ].join("\n"),
      );
      const tree = await readAgentTree(dir, `${dir}.jsonl`);
      const wf = tree?.workflows[0];
      expect(wf?.workflow_id).toBe(runId);
      expect(wf?.phases).toEqual([]);
      expect(wf?.total).toBe(2);
      expect(wf?.done).toBe(1);
      const byId = new Map(wf?.unassigned.map((n) => [n.agent_id, n]));
      expect(byId.get("a0000000010")?.state).toBe("inactive");
      expect(byId.get("a0000000011")?.state).toBe("inactive");
      expect(byId.get("a0000000010")?.kind).toBe("workflow_member");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  // DR-0072 の追加の決定 1: run を開始した agent (その transcript に Workflow の
  // 結果がある) の下に run を配置する。main が開始した run には付けない。
  test("run を開始した subagent の agent id を run に付け、main が開始した run には付けない", async () => {
    const dir = fixtureDir("session-status");
    try {
      const fromMain = "wf_00000001-aaa";
      const fromAgent = "wf_00000002-bbb";
      const workflowResult = (id: string, runId: string) => [
        toolUse(id, "Workflow", { script: "" }),
        toolResult(id, {
          status: "async_launched",
          taskId: id,
          workflowName: "flow",
          runId,
          summary: "s",
        }),
      ];
      fs.writeFileSync(
        `${dir}.jsonl`,
        [agentUse("toolu_a1"), ...workflowResult("w1", fromMain)].join("\n") + "\n",
      );
      writeMeta(dir, "as1", { agentType: "general-purpose", toolUseId: "toolu_a1" });
      writeTranscript(dir, "as1", workflowResult("w2", fromAgent));
      for (const runId of [fromMain, fromAgent]) {
        const runDir = path.join(dir, "subagents", "workflows", runId);
        fs.mkdirSync(runDir, { recursive: true });
        fs.writeFileSync(
          path.join(runDir, "agent-a0000000020.meta.json"),
          JSON.stringify({ agentType: "workflow-subagent", spawnDepth: 1 }),
        );
      }
      const tree = await readAgentTree(dir, `${dir}.jsonl`);
      const parents = new Map(tree?.workflows.map((w) => [w.workflow_id, w.parent_agent_id]));
      expect(parents.get(fromMain)).toBeUndefined();
      expect(parents.get(fromAgent)).toBe("as1");
      expect(parents.size).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(`${dir}.jsonl`, { force: true });
    }
  });

  test("subagents ディレクトリ不在では undefined を返す", async () => {
    // spawn 前 / 個人セッションで snapshot に agent_tree フィールドを載せない条件。
    const dir = fixtureDir("session-status");
    try {
      expect(await readAgentTree(dir, `${dir}.jsonl`)).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 何を保証するか (DR-0025 §5): agent tree が読むのも、途中のディレクトリの
  // symlink を解決した実体が <sid> のディレクトリの下にある通常のファイルだけ。
  // 外を指す subagents/ や subagents/workflows/ の meta.json と、外を指す
  // transcript の symlink は読まない (読んだ値が status に載らない)。
  describe("<sid> の外を指す symlink", () => {
    test("subagents/ が外への symlink なら、その先の meta.json を読まない", async () => {
      const dir = fixtureDir("session-status");
      const outside = fixtureDir("outside");
      try {
        fs.writeFileSync(`${dir}.jsonl`, "");
        fs.writeFileSync(
          path.join(outside, "agent-aoutside1.meta.json"),
          JSON.stringify({ taskKind: "in_process_teammate", name: "leak", model: "m" }),
        );
        fs.symlinkSync(outside, path.join(dir, "subagents"));
        expect(await readAgentTree(dir, `${dir}.jsonl`)).toBeUndefined();
        expect((await readTeammateModels(dir)).size).toBe(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    test("subagents/workflows/ が外への symlink なら、その先の run を並べない", async () => {
      const dir = fixtureDir("session-status");
      const outside = fixtureDir("outside");
      try {
        fs.writeFileSync(`${dir}.jsonl`, "");
        const runId = "wf_00112233-abc";
        fs.mkdirSync(path.join(outside, runId));
        fs.writeFileSync(
          path.join(outside, runId, "agent-aoutside1.meta.json"),
          JSON.stringify({ agentType: "leak" }),
        );
        writeMeta(dir, "ainside1", { agentType: "general-purpose" });
        fs.symlinkSync(outside, path.join(dir, "subagents", "workflows"));
        const tree = await readAgentTree(dir, `${dir}.jsonl`);
        expect(tree?.agents.map((n) => n.agent_id)).toEqual(["ainside1"]);
        expect(tree?.workflows).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });

    test("meta.json の隣の transcript が外への symlink なら、その中身を読まない", async () => {
      const dir = fixtureDir("session-status");
      const outside = fixtureDir("outside");
      try {
        fs.writeFileSync(`${dir}.jsonl`, "");
        writeMeta(dir, "aprobe1", { agentType: "general-purpose" });
        const linked = path.join(outside, "x.jsonl");
        fs.writeFileSync(
          linked,
          `${JSON.stringify({ type: "assistant", message: { model: "leaked-model", content: [] } })}\n`,
        );
        fs.symlinkSync(linked, path.join(dir, "subagents", "agent-aprobe1.jsonl"));
        const tree = await readAgentTree(dir, `${dir}.jsonl`);
        const node = tree?.agents.find((n) => n.agent_id === "aprobe1");
        expect(node).toBeDefined();
        expect(node?.running_model).toBeUndefined();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(`${dir}.jsonl`, { force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });
});

describe("session status touched file fold (DR-0024)", () => {
  test("各 file tool の実 input 形から root 外の canonical path を抽出する", async () => {
    // file_path の存在だけを採り、Read の paging keys・Write の実在する余剰 keys・
    // Edit の replace_all を schema 厳密一致で拒否しない。NotebookEdit/MultiEdit は
    // 実 transcript 未観測のためツール定義どおりの path key を固定する。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const files = [
        "read-a",
        "read-b",
        "write-a",
        "write-extra",
        "edit-a",
        "notebook",
        "multi",
      ].map((name) => path.join(outside, name));
      for (const file of files) fs.writeFileSync(file, nameOf(file));
      const result = await apply(
        [
          toolUse("read-a", "Read", { file_path: defined(files[0], "the read-a file") }),
          toolUse("read-b", "Read", {
            file_path: defined(files[1], "the read-b file"),
            offset: 366,
            limit: 10,
          }),
          toolUse("write-a", "Write", {
            content: "x",
            file_path: defined(files[2], "the write-a file"),
          }),
          toolUse("write-extra", "Write", {
            command: "ignored",
            content: "x",
            description: "ignored",
            file_path: defined(files[3], "the write-extra file"),
            new_string: "ignored",
            old_string: "ignored",
            replace_all: false,
          }),
          toolUse("edit-a", "Edit", {
            file_path: defined(files[4], "the edit-a file"),
            old_string: "a",
            new_string: "b",
            replace_all: "false",
          }),
          toolUse("notebook", "NotebookEdit", {
            notebook_path: defined(files[5], "the notebook file"),
            cell_id: "c",
          }),
          toolUse("multi", "MultiEdit", {
            file_path: defined(files[6], "the multi file"),
            edits: [],
          }),
        ],
        root,
      );
      // Read だけが read、書く tool (Write / Edit / NotebookEdit / MultiEdit) は edit。
      const origins = ["read", "read", "edit", "edit", "edit", "edit", "edit"] as const;
      expect(result.touched_files).toEqual(
        files
          .map((file, i) => ({
            path: fs.realpathSync(file),
            origin: defined(origins[i], "origin"),
          }))
          .sort((a, b) => (a.path < b.path ? -1 : 1)),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("offset が配列の Read でも file_path が名指すファイルを allowlist に加える", async () => {
    // 許可は call が名指した path で決まる (DR-0024)。実機には offset を配列で
    // 書いた Read があり (`offset: [820]`、Claude Code は受け付けて読んだ)、
    // path 以外の field の不正で許可から外さない。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const file = path.join(outside, "design.md");
      fs.writeFileSync(file, "x");
      const result = await apply(
        [toolUse("listed-offset", "Read", { file_path: file, offset: [820], limit: 55 })],
        root,
      );
      expect(result.touched_files).toEqual([{ path: fs.realpathSync(file), origin: "read" }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("壊れた input・相対/空/非 string path を黙って skip する", async () => {
    // __unparsedToolInput.raw は不正 JSON の保存形なので再 parse せず、直接 string の
    // absolute path だけを allowlist 候補にする防御境界を保証する。
    const root = fixtureDir("session-status");
    try {
      const result = await apply(
        [
          toolUse("broken", "Read", {
            __unparsedToolInput: { raw: '{"file_path":"/tmp/x", 200}', len: 34 },
          }),
          toolUse("relative", "Read", { file_path: "../secret" }),
          toolUse("empty", "Write", { file_path: "", content: "x" }),
          toolUse("number", "Edit", { file_path: 42, old_string: "a", new_string: "b" }),
          toolUse("wrong-key", "NotebookEdit", { file_path: "/tmp/not-a-notebook-path" }),
        ],
        root,
      );
      expect(result.touched_files).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("root containment は realpath で判定し、root 内は root 相対で返し root 自身は採らない", async () => {
    // lexical 位置ではなく実体を判定する: root 外 link→root 内は root 相対の
    // 実体として採り、root 内 link→root 外は canonical な絶対 path として採る。
    // root 自身はツリーの頂点でファイルではないので一覧に出さない。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const inside = path.join(root, "inside.txt");
      const deep = path.join(root, "deep", "inside.txt");
      const outsideFile = path.join(outside, "outside.txt");
      fs.mkdirSync(path.dirname(deep));
      fs.writeFileSync(inside, "inside");
      fs.writeFileSync(deep, "deep");
      fs.writeFileSync(outsideFile, "outside");
      const outsideLinkToInside = path.join(outside, "link-to-inside");
      const insideLinkToOutside = path.join(root, "link-to-outside");
      fs.symlinkSync(inside, outsideLinkToInside);
      fs.symlinkSync(outsideFile, insideLinkToOutside);

      const result = await apply(
        [
          toolUse("root", "Read", { file_path: root }),
          toolUse("inside", "Read", { file_path: inside }),
          toolUse("deep", "Read", { file_path: deep }),
          toolUse("link-in", "Read", { file_path: outsideLinkToInside }),
          toolUse("link-out", "Read", { file_path: insideLinkToOutside }),
        ],
        root,
      );
      expect(result.touched_files).toEqual([
        { path: fs.realpathSync(outsideFile), origin: "read" },
        { path: path.join("deep", "inside.txt"), origin: "read" },
        { path: "inside.txt", origin: "read" },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("未存在 path は最近傍実在祖先の realpath + 残り lexical で canonical 化し、重複除去して sort する", async () => {
    // Write 前/削除後でも一覧から消さず、同じ target の複数 call は 1 件に畳む。
    // 祖先を realpath してから残りを継ぐのは、symlink 経由の lexical 綴り
    // (macOS の /tmp, /var 等) のまま保持すると、ファイル作成後の
    // fs_read_external 読み出し時 realpath と一致せず、セッション自身の
    // Write 対象を永遠に拒否してしまうため (resolveContained と同じ流儀)。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const realOutside = fs.realpathSync(outside);
      const first = path.join(outside, "z", "..", "a.md");
      const duplicate = path.join(outside, "a.md");
      const second = path.join(outside, "b.md");
      const result = await apply(
        [
          toolUse("missing-a", "Write", { file_path: first, content: "a" }),
          toolUse("missing-a-again", "Read", { file_path: duplicate }),
          toolUse("missing-b", "Edit", {
            file_path: second,
            old_string: "a",
            new_string: "b",
          }),
        ],
        root,
      );
      // a.md は Write の後に Read されても edit のまま。
      expect(result.touched_files).toEqual([
        { path: path.join(realOutside, "a.md"), origin: "edit" },
        { path: path.join(realOutside, "b.md"), origin: "edit" },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("未存在 path が symlink 祖先経由でも、作成後に fs_read_external と一致する canonical 値になる", async () => {
    // 実測 repro (live-symlink-prefix-bug): Write の tool_use は file 作成前に
    // transcript へ載る。lexical link/report.md のまま allowlist に入ると、
    // 作成後の読み出し realpath (real/report.md) と一致せず path_forbidden に
    // なっていた。fold 時点で祖先 realpath を通すことで一致を保証する。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const realDir = path.join(outside, "real");
      fs.mkdirSync(realDir);
      const linkDir = path.join(outside, "link");
      fs.symlinkSync(realDir, linkDir);
      const lexicalTarget = path.join(linkDir, "report.md"); // not created yet
      const result = await apply(
        [toolUse("w1", "Write", { file_path: lexicalTarget, content: "x" })],
        root,
      );
      expect(result.touched_files).toEqual([
        { path: path.join(fs.realpathSync(realDir), "report.md"), origin: "edit" },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("file path fixture は scan の文字列 prefilter を通過する", async () => {
    // foldLine 直呼びだけでなく全量/逐次 scan の JSON.parse 前入口にも届くことを固定する。
    expect(isSessionStatusCandidate(toolUse("read", "Read", { file_path: "/tmp/x" }))).toBe(true);
    expect(
      isSessionStatusCandidate(toolUse("notebook", "NotebookEdit", { notebook_path: "/tmp/x" })),
    ).toBe(true);
  });

  test("`! <cmd>` の persisted-output スタブが名指すサイドカーを allowlist に加える", async () => {
    // fixture は実測 transcript
    // (~/.claude-personal/projects/-private-tmp-bashout-probe, CC 2.1.220) の
    // 行そのままの形: type=user かつ message.content が配列でなく string で、
    // tool 入力を一切持たない。他 fold と違い row の tool_use を経由しない
    // 経路なので、スタブ本文だけから path を採れることを固定する。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const sidecar = path.join(outside, "tool-results", "bv1juwnqq.txt");
      fs.mkdirSync(path.dirname(sidecar));
      fs.writeFileSync(sidecar, "x".repeat(64));
      const result = await apply([persistedOutputRow(sidecar)], root);
      expect(result.touched_files).toEqual([{ path: fs.realpathSync(sidecar), origin: "read" }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("persisted-output fixture は scan の文字列 prefilter を通過する", async () => {
    // これらの行には file_path も notebook_path も無いため、専用の prefilter
    // 項目が無いと全量/逐次 scan の入口で捨てられ fold まで届かない。
    expect(isSessionStatusCandidate(persistedOutputRow("/tmp/x/tool-results/a.txt"))).toBe(true);
  });

  test("スタブ形でない `! <cmd>` 出力からは path を採らない", async () => {
    // 巨大出力でない通常実行の stdout は素通しで載るので、その中に現れた
    // persisted-output らしき断片で任意 path が allowlist に入らないことを固定
    // する。採用条件は「stdout 全体がスタブであること」。
    const root = fixtureDir("session-status");
    try {
      const forged =
        "<bash-stdout>see below\n<persisted-output>\n" +
        "Output too large (1.0MB). Full output saved to: /etc/passwd\n\n" +
        "Preview (first 2KB):\nzz\n</persisted-output>\n</bash-stdout><bash-stderr></bash-stderr>";
      const noPreviewMarker =
        "<bash-stdout><persisted-output>\nFull output saved to: /etc/passwd\n" +
        "</persisted-output></bash-stdout>";
      const noPath =
        "<bash-stdout><persisted-output>\nOutput too large (1.0MB).\n\n" +
        "Preview (first 2KB):\nzz\n</persisted-output></bash-stdout>";
      const relative =
        "<bash-stdout><persisted-output>\n" +
        "Output too large (1.0MB). Full output saved to: tool-results/a.txt\n\n" +
        "Preview (first 2KB):\nzz\n</persisted-output></bash-stdout>";
      const result = await apply(
        [forged, noPreviewMarker, noPath, relative].map(userTextRow),
        root,
      );
      expect(result.touched_files).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// A session's touched files are canonicalized through pins the daemon keeps
// per sid: a path resolves to what it resolved to the first time the daemon
// resolved it for that session, so a symlink swapped in afterwards cannot move
// an fs_read_external grant onto the swap's target (the daemon-level cases are
// in fs-access.test.ts). These cases fix the pins' own boundaries: which
// session a pin belongs to, and how many sessions' pins are kept.
describe("canonical pins of touched files (DR-0024 §3.2)", () => {
  // The pin is the session's, not the path's: another session that names the
  // same path only after the swap really did reach the swap's target through
  // it, so it is granted that target, while the first session stays pinned.
  test("a path pinned for one sid resolves afresh for another", () => {
    const outside = fixtureDir("session-status");
    const replacement = fixtureDir("session-status");
    try {
      const parent = path.join(outside, "x");
      const target = path.join(parent, "t.txt");
      fs.mkdirSync(parent);
      fs.writeFileSync(target, "original");
      fs.writeFileSync(path.join(replacement, "t.txt"), "replacement");
      const store = createSessionStatusStore("/nonexistent-home");
      const original = fs.realpathSync(target);
      const first = pinnedCanonicalizer(store, SID_A);
      expect(first(target)).toBe(original);

      fs.rmSync(parent, { recursive: true, force: true });
      fs.symlinkSync(replacement, parent);
      const exposed = path.join(fs.realpathSync(replacement), "t.txt");
      expect(first(target)).toBe(original);
      expect(pinnedCanonicalizer(store, SID_A)(target)).toBe(original);
      expect(pinnedCanonicalizer(store, SID_B)(target)).toBe(exposed);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(replacement, { recursive: true, force: true });
    }
  });

  // The daemon keeps the pins of at most MAX_PINNED_SESSIONS sessions, so a
  // daemon that has shown many past sessions does not grow without end. The
  // one dropped is the least recently used — a session whose fold still
  // canonicalizes (a live one) or that was read again lately keeps its pins —
  // and it is pinned afresh at its next read, as after a daemon restart.
  test("pins are kept for the most recently used MAX_PINNED_SESSIONS sids", () => {
    const store = createSessionStatusStore("/nonexistent-home");
    const sid = (i: number): string => `sid-${i}`;
    for (let i = 0; i < MAX_PINNED_SESSIONS; i++) pinnedCanonicalizer(store, sid(i))("/a");
    expect(store.canonicalPins.size).toBe(MAX_PINNED_SESSIONS);
    pinnedCanonicalizer(store, sid(0))("/a");
    pinnedCanonicalizer(store, sid(MAX_PINNED_SESSIONS))("/a");
    expect(store.canonicalPins.size).toBe(MAX_PINNED_SESSIONS);
    expect(store.canonicalPins.has(sid(0))).toBe(true);
    expect(store.canonicalPins.has(sid(1))).toBe(false);
    expect(store.canonicalPins.has(sid(MAX_PINNED_SESSIONS))).toBe(true);
  });

  // A canonicalizer only made, never asked to resolve a path, keeps nothing:
  // a session with no containment root folds no touched file, and must not
  // take a place among the kept sessions.
  test("a sid whose fold resolves no path takes no place", () => {
    const store = createSessionStatusStore("/nonexistent-home");
    pinnedCanonicalizer(store, SID_A);
    expect(store.canonicalPins.size).toBe(0);
  });
});

describe("session_status / attachment 由来の touched file", () => {
  test("file 系 attachment が名指すファイルを origin=attachment で allowlist に加える", async () => {
    // fixture は実測 transcript の形: edited_text_file は filename + 行番号付き
    // snippet、file (@ 参照) は filename + content.file.content。どちらも
    // tool_use を経由しないので、attachment 行だけから path を採れることを固定する。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const edited = path.join(outside, "edited.md");
      const mentioned = path.join(outside, "mentioned.md");
      fs.writeFileSync(edited, "a");
      fs.writeFileSync(mentioned, "b");
      const result = await apply([editedTextFileRow(edited), mentionedFileRow(mentioned)], root);
      expect(result.touched_files).toEqual(
        [fs.realpathSync(edited), fs.realpathSync(mentioned)]
          .sort()
          .map((path) => ({ path, origin: "attachment" })),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("同じファイルを複数の由来が名指したら edit > read > attachment で 1 件 (順序不問)", async () => {
    // 由来は表示専用だが、webui はプロジェクト内の read を隠すので、編集した
    // ファイルが読んだことで隠れないよう書く側を優先する。どの順で来ても同じ。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const file = path.join(outside, "both.md");
      fs.writeFileSync(file, "x");
      const canonical = fs.realpathSync(file);
      const read = toolUse("r1", "Read", { file_path: file });
      const edit = toolUse("e1", "Edit", { file_path: file, old_string: "x", new_string: "y" });
      const attachment = editedTextFileRow(file);
      for (const lines of [
        [attachment, read],
        [read, attachment],
      ]) {
        expect((await apply(lines, root)).touched_files).toEqual([
          { path: canonical, origin: "read" },
        ]);
      }
      for (const lines of [
        [attachment, read, edit],
        [edit, read, attachment],
        [read, edit],
      ]) {
        expect((await apply(lines, root)).touched_files).toEqual([
          { path: canonical, origin: "edit" },
        ]);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("containment root 内の attachment も root 相対で採る", async () => {
    // tool 由来と同じ判定を通ることの確認。root 内は fs_read で開くので
    // 絶対 path (= fs_read_external の allowlist) にはしない。
    const root = fixtureDir("session-status");
    try {
      const inside = path.join(root, "inside.md");
      fs.writeFileSync(inside, "x");
      const result = await apply([editedTextFileRow(inside)], root);
      expect(result.touched_files).toEqual([{ path: "inside.md", origin: "attachment" }]);
      expect(externalReadAllowlist({ writtenFiles: new Map() }, "s", result.touched_files)).toEqual(
        new Set(),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("path を持たない / 未知の attachment type からは採らない", async () => {
    // ATTACHMENT_PATH_FIELD は明示テーブル。未知 type の path らしき field を
    // 総なめして認可面を勝手に広げないことを固定する。
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const file = path.join(outside, "hook.md");
      fs.writeFileSync(file, "x");
      const unknownType = line(
        attachmentRow(
          { type: "some_future_type", filename: file, file_path: file },
          { timestamp: START },
        ),
      );
      const noPath = line(
        attachmentRow({ type: "edited_text_file", snippet: "1\tx" }, { timestamp: START }),
      );
      const result = await apply([unknownType, noPath], root);
      expect(result.touched_files).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("attachment fixture は scan の文字列 prefilter を通過する", async () => {
    // これらの行は file_path も notebook_path も持たないため、専用の prefilter
    // 項目が無いと全量/逐次 scan の入口で捨てられ fold まで届かない。
    expect(isSessionStatusCandidate(editedTextFileRow("/tmp/x/a.md"))).toBe(true);
    expect(isSessionStatusCandidate(mentionedFileRow("/tmp/x/b.md"))).toBe(true);
  });
});

/** `type:"attachment"` row for a file the user's editor saved — numbered
 * snippet, as observed in real transcripts. */
function editedTextFileRow(filename: string): string {
  return line(
    attachmentRow(
      { type: "edited_text_file", filename, snippet: "1\tfirst\n2\tsecond" },
      { timestamp: START },
    ),
  );
}

/** `type:"attachment"` row for an @-mentioned file, carrying the same
 * `file.content` shape a Read tool_result does. */
function mentionedFileRow(filename: string): string {
  return line(
    attachmentRow(
      {
        type: "file",
        filename,
        displayPath: path.basename(filename),
        content: {
          type: "text",
          file: { filePath: filename, content: "body\n", numLines: 1, startLine: 1, totalLines: 1 },
        },
      },
      { timestamp: START },
    ),
  );
}

/** A `type: "user"` row whose `message.content` is the plain string Claude Code
 * writes for a `! <cmd>` result (not the tool_result block array). */
function userTextRow(content: string): string {
  return line(userContentRow(content, { timestamp: END }));
}

function persistedOutputRow(sidecar: string): string {
  return userTextRow(
    "<bash-stdout><persisted-output>\n" +
      `Output too large (58.6KB). Full output saved to: ${sidecar}\n\n` +
      "Preview (first 2KB):\n" +
      "yyyyyyyyyyyyyyyyyyyyyyyyyyyyyy\n...\n" +
      "</persisted-output></bash-stdout><bash-stderr></bash-stderr>",
  );
}

function nameOf(file: string): string {
  return path.basename(file);
}

/** Harness API-error row, shaped after a real transcript line (CC 2.1.x): the
 * text lives in a normal content block and the row carries a zeroed `usage`,
 * so nothing but `isApiErrorMessage` distinguishes it from a real turn. */
function apiErrorRow(
  text: string,
  opts: {
    timestamp?: string;
    isSidechain?: boolean;
    isApiErrorMessage?: boolean;
    /** The row's classification; `null` for a row that carries none. */
    error?: string | null;
  } = {},
): string {
  return line(
    assistantRow({
      isSidechain: opts.isSidechain ?? false,
      timestamp: opts.timestamp ?? START,
      message: assistantMessage({
        model: "<synthetic>",
        stop_reason: "stop_sequence",
        content: [textBlock(text)],
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      }),
      ...(opts.error === null ? {} : { error: opts.error ?? "invalid_request" }),
      isApiErrorMessage: opts.isApiErrorMessage ?? true,
    }),
  );
}

describe("api_error fold (最終 turn が harness の API エラーで終わっているか)", () => {
  // 実 transcript から採取したテキストのバリエーション。文言は上流任せなので
  // 分類は文字列マッチではなく isApiErrorMessage で行う — この一覧はその方針が
  // 文言の広がりに耐えることを示すためのもの。
  const OBSERVED_TEXTS = [
    "Prompt is too long",
    "You're out of extra usage · resets 7pm (Asia/Tokyo)",
    "API Error: Unable to connect to API (ConnectionRefused)",
    'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
    "Not logged in · Please run /login",
    "The model's tool call could not be parsed (retry also failed).",
    "API Error: Fable 5's safeguards flagged this message (https://www.anthropic.com/legal/aup).",
  ];

  test("観測済みのエラー文言をすべて api_error として拾う", async () => {
    for (const text of OBSERVED_TEXTS) {
      expect((await apply([apiErrorRow(text)])).api_error).toEqual({
        text,
        timestamp: START,
        kind: "invalid_request",
      });
    }
  });

  // 分類は行の error 欄にしか書かれない (DR-0039 §2)。module のあるセッションも
  // ここから読むので、実 transcript に現れる語をそのまま kind に載せる。語彙は
  // Claude Code が決める open set で、ccmsg の知らない語も落とさない。
  test("行の error 欄を kind として載せる", async () => {
    for (const error of [
      "server_error",
      "rate_limit",
      "invalid_request",
      "authentication_failed",
      "model_not_found",
      "billing_error",
      "unknown",
      "some_future_kind",
    ]) {
      expect((await apply([apiErrorRow("API Error: x", { error })])).api_error).toEqual({
        text: "API Error: x",
        timestamp: START,
        kind: error,
      });
    }
  });

  test("error 欄の無いエラー行は kind 無しで拾う", async () => {
    // 実 transcript に error 欄の無いエラー行がある (例: tool call の parse 失敗)。
    const text = "The model's tool call could not be parsed (retry also failed).";
    const result = await apply([apiErrorRow(text, { error: null })]);
    expect(result.api_error).toEqual({ text, timestamp: START });
    expect(result.api_error).not.toHaveProperty("kind");
  });

  test("エラーが無ければ api_error は snapshot に現れない", async () => {
    expect(
      (await apply([assistantUsage({ input: 1, cacheRead: 1, cacheCreation: 0 })])).api_error,
    ).toBe(undefined);
  });

  test("エラー後に本物の assistant 応答が続けば解除される", async () => {
    // 仕様の核心: 「過去に 1 度でもエラーがあったら error」ではなく
    // 「最後の turn がエラーで終わっているか」。復帰したセッションは通常表示に戻る。
    const result = await apply([
      apiErrorRow("API Error: Unable to connect to API (ConnectionRefused)"),
      assistantUsage({ input: 1, cacheRead: 1, cacheCreation: 0 }, { timestamp: END }),
    ]);
    expect(result.api_error).toBe(undefined);
  });

  test("リトライ連発では最後のエラーが残る", async () => {
    // 実データでは 1 回の停止に対し数行のエラーが連続して書かれる。ユーザが実際に
    // 詰まっている最新のものを表示する。
    const result = await apply([
      apiErrorRow("API Error: Unable to connect to API (FailedToOpenSocket)"),
      apiErrorRow("Prompt is too long", { timestamp: END }),
    ]);
    expect(result.api_error).toEqual({
      text: "Prompt is too long",
      timestamp: END,
      kind: "invalid_request",
    });
  });

  test("isApiErrorMessage:false の synthetic 行はエラーを立ても消しもしない", async () => {
    // harness が書く "No response requested." 等。エージェントの発話ではないので
    // 直前のエラーを解除してはいけない。
    const state = createSessionStatusState();
    expect(foldLine(state, apiErrorRow("Prompt is too long"))).toBe(true);
    expect(
      foldLine(state, apiErrorRow("No response requested.", { isApiErrorMessage: false })),
    ).toBe(false);
    expect((await snapshot(state)).api_error?.text).toBe("Prompt is too long");
  });

  test("sidechain (サブエージェント) のエラーはメインの状態にしない", async () => {
    // subagent の transcript は同じ file に混ざるが、サブエージェントが落ちても
    // メインコンテキストは止まっていない。
    expect(
      (await apply([apiErrorRow("Prompt is too long", { isSidechain: true })])).api_error,
    ).toBe(undefined);
  });

  test("sidechain の正常応答はメインのエラーを解除しない", async () => {
    // 解除側も同じ境界を守らないと、走行中の subagent が親のエラーを消してしまう。
    const result = await apply([
      apiErrorRow("Prompt is too long"),
      assistantUsage({ input: 1, cacheRead: 1, cacheCreation: 0 }, { isSidechain: true }),
    ]);
    expect(result.api_error?.text).toBe("Prompt is too long");
  });

  test("同一エラーの再観測では foldLine=false (無駄な push を出さない)", async () => {
    const state = createSessionStatusState();
    expect(foldLine(state, apiErrorRow("Prompt is too long"))).toBe(true);
    expect(foldLine(state, apiErrorRow("Prompt is too long"))).toBe(false);
  });

  test("解除は状態が立っている時だけ変化として報告する", async () => {
    const state = createSessionStatusState();
    const healthy = assistantUsage({ input: 1, cacheRead: 1, cacheCreation: 0 });
    foldLine(state, healthy);
    // 既に api_error 無し。context も同値なので変化ゼロ。
    expect(foldLine(state, healthy)).toBe(false);
  });

  test("エラー行は context 使用量を汚染しない", async () => {
    // synthetic の usage 全ゼロを main context として採用しない既存境界と共存する。
    const result = await apply([
      assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 }),
      apiErrorRow("Prompt is too long", { timestamp: END }),
    ]);
    expect(result.context?.tokens).toBe(100);
    expect(result.api_error?.text).toBe("Prompt is too long");
  });

  test("prefilter がエラー行と解除行の両方を通す", async () => {
    // fold は候補行しか見ないので、prefilter を抜ける行が両方向とも必要。
    expect(isSessionStatusCandidate(apiErrorRow("Prompt is too long"))).toBe(true);
    expect(
      isSessionStatusCandidate(assistantUsage({ input: 1, cacheRead: 1, cacheCreation: 0 })),
    ).toBe(true);
  });

  test("テキストブロックが無いエラー行は無視する (表示すべき理由が無い)", async () => {
    const row = line(
      assistantRow({
        isApiErrorMessage: true,
        message: assistantMessage({ model: "<synthetic>", content: [] }),
      }),
    );
    expect((await apply([row])).api_error).toBe(undefined);
  });
});

describe("session_status daemon ops (DR-0020 Phase 1)", () => {
  test("one-shot は hello 済み transcript 全量を返し、未接続 sid は session_not_found", async () => {
    // session_status が live subscribe の副作用なしに全量 fold と registry error を返す。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(
        file,
        [...todoCreate(), ...todoUpdate("tu", "1", { status: "completed" })]
          .map((line) => `${line}\n`)
          .join(""),
      );
      await sessionConn(ctx, sid, { transcript_path: file });
      const user = await userConn(ctx);
      const ok = await user.requestOk({ op: "session_status", sid });
      expect(ok.todos[0]?.status).toBe("completed");
      const missing = await user.requestError({ op: "session_status", sid: "missing" });
      expect(missing.error.code).toBe("session_not_found");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("subscribe は初回 snapshot 後に status 変更だけを full snapshot push する", async () => {
    // 追記した TaskUpdate result は module の push で読まれて 1 push になり、
    // push されるまでは読まれない。通常 assistant text では push 無しを保証する。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(file, jsonl(todoCreate()));
      const session = await liveSessionConn(ctx, sid, { transcript_path: file });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      const initial = await user.requestOk({ op: "session_status_subscribe", sid });
      expect(initial.todos[0]?.status).toBe("pending");

      // 書かれただけの行は読まれない: live の fold はまだ pending のまま答える。
      const update = stampRows(jsonl(todoUpdate("tu", "1", { status: "completed" })));
      fs.appendFileSync(file, update.text);
      const unpushed = await user.requestOk({ op: "session_status", sid });
      expect(unpushed.todos[0]?.status).toBe("pending");
      await pushRows(session, update.uuids);
      const { ev } = await user.readEventUntil("session_status");
      expect(ev.todos[0]?.status).toBe("completed");
      expect(ev.workflows).toEqual([]);
      expect(ev.background).toEqual([]);

      await appendPushed(
        session,
        file,
        `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "plain" }] } })}\n`,
      );
      const peer = await sessionConn(ctx, SID_B);
      const seen = await streamMarker(peer, user, "marker");
      expect(seen.some(isKind("session_status"))).toBe(false);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transcript を名乗る前に live になったセッションも、最初の push から Status を push する", async () => {
    // run の名乗りは最初の prompt より前 (jsonl がまだ無い)。fold はファイル無しで
    // 始まり、最初の push でそのファイルの頭から畳み直して、以後の行を push する。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      const session = await liveSessionConn(ctx, sid);
      fs.writeFileSync(file, jsonl(todoCreate()));
      await session.requestOk({
        op: "hello",
        protocol: PROTOCOL_VERSION,
        role: "session",
        sid,
        cwd: "",
        transcript_path: file,
      });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      const initial = await user.requestOk({ op: "session_status_subscribe", sid });
      expect(initial.todos[0]?.status).toBe("pending");

      await appendPushed(session, file, jsonl(todoUpdate("tu", "1", { status: "completed" })));
      const { ev } = await user.readEventUntil(
        "session_status",
        (event) => event.todos[0]?.status === "completed",
      );
      expect(ev.todos).toHaveLength(1);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("module の run が無いセッションは subscribe の答えだけで、追記を push しても status は push されない", async () => {
    // fold を持つのは run が名乗っているセッションだけ (DR-0045 §3)。run の無いセッションの
    // 答えはファイルの 1 回の走査で、その後の行は読まれない。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(file, jsonl(todoCreate()));
      const session = await sessionConn(ctx, sid, { transcript_path: file });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      const initial = await user.requestOk({ op: "session_status_subscribe", sid });
      expect(initial.todos[0]?.status).toBe("pending");

      await appendPushed(session, file, jsonl(todoUpdate("tu", "1", { status: "completed" })));
      const peer = await sessionConn(ctx, SID_B);
      const seen = await streamMarker(peer, user, "marker");
      expect(seen.some(isKind("session_status"))).toBe(false);
      // 1 回の走査で答える one-shot には、書かれた行が入る。
      const now = await user.requestOk({ op: "session_status", sid });
      expect(now.todos[0]?.status).toBe("completed");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("外部 file tool の tail 追記を touched_files full snapshot push で逐次配信する", async () => {
    // DR-0024 は status の fold に相乗りするため、subscribe 後に push された
    // tool_use 1 行で allowlist が増え、tool_result 無しでもその新しい集合を即 push する。
    const ctx = await startInProcessDaemon();
    const root = fixtureDir("session-status");
    const outside = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(root, `${sid}.jsonl`);
      const external = path.join(outside, "tail.md");
      fs.writeFileSync(file, "");
      fs.writeFileSync(external, "tail");
      const session = await liveSessionConn(ctx, sid, { transcript_path: file, cwd: root });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      const initial = await user.requestOk({ op: "session_status_subscribe", sid });
      expect(initial.touched_files).toEqual([]);

      await appendPushed(
        session,
        file,
        `${toolUse("tail-read", "Read", { file_path: external })}\n`,
      );
      const pushed = await user.readEventUntil(
        "session_status",
        (event) => event.touched_files?.length === 1,
      );
      expect(pushed.ev.touched_files).toEqual([
        { path: fs.realpathSync(external), origin: "read" },
      ]);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test("re-hello で containment root が変わると同じ transcript を新 root で再 fold する", async () => {
    // DR-0024 classification depends on root as well as transcript bytes. A
    // cached live fold must be invalidated when the sid/file stay the same but
    // cwd changes, otherwise a path could keep the old root's spelling (and the
    // old root's grant decision).
    const ctx = await startInProcessDaemon();
    const rootA = fixtureDir("session-status");
    const rootB = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(rootA, `${sid}.jsonl`);
      const touched = path.join(rootA, "inside-a.md");
      fs.writeFileSync(touched, "a");
      fs.writeFileSync(file, `${toolUse("read-a", "Read", { file_path: touched })}\n`);
      const session = await liveSessionConn(ctx, sid, { transcript_path: file, cwd: rootA });
      const firstUser = await userConn(ctx);
      const initial = await firstUser.requestOk({ op: "session_status_subscribe", sid });
      expect(initial.touched_files).toEqual([{ path: "inside-a.md", origin: "read" }]);

      await session.request({
        op: "hello",
        protocol: PROTOCOL_VERSION,
        role: "session",
        sid,
        cwd: rootB,
        transcript_path: file,
      });
      const secondUser = await userConn(ctx);
      // The re-fold with the new root has landed (peers waits for it), so the
      // answer is the live fold's.
      await secondUser.requestOk({ op: "peers" });
      const rebuilt = await secondUser.requestOk({
        op: "session_status_subscribe",
        sid,
      });
      expect(rebuilt.touched_files).toEqual([{ path: fs.realpathSync(touched), origin: "read" }]);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  });

  test("context usage と teammate relay の追記を full snapshot push で逐次配信する", async () => {
    // foldLine の変化判定だけでなく、module の push を合図にした読み→fold→session_status push
    // の実経路で新フィールドが届くことを保証する。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(file, `${assistantUsage({ input: 2, cacheRead: 98, cacheCreation: 0 })}\n`);
      const session = await liveSessionConn(ctx, sid, { transcript_path: file });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      const initial = await user.requestOk({ op: "session_status_subscribe", sid });
      expect(initial.context?.tokens).toBe(100);
      expect(initial.teammates).toEqual([]);

      await appendPushed(
        session,
        file,
        `${assistantUsage(
          { input: 2, cacheRead: 517_000, cacheCreation: 2_998 },
          { timestamp: END },
        )}\n`,
      );
      const contextPush = await user.readEventUntil(
        "session_status",
        (event) => event.context?.tokens === 520_000,
      );
      expect(contextPush.ev.context).toEqual({
        tokens: 520_000,
        model: "claude-fable-5",
        timestamp: END,
      });

      await appendPushed(
        session,
        file,
        `${teammateRelay(
          '<teammate-message teammate_id="worker" color="cyan">ready</teammate-message>',
          "2026-07-17T00:05:00.000Z",
        )}\n`,
      );
      const teammatePush = await user.readEventUntil(
        "session_status",
        (event) => event.teammates?.[0]?.name === "worker",
      );
      expect(teammatePush.ev.context?.tokens).toBe(520_000);
      expect(teammatePush.ev.teammates?.[0]).toMatchObject({
        name: "worker",
        state: "active",
        last_received_at: "2026-07-17T00:05:00.000Z",
      });
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transcript/status subscribe は独立し、片方の解除後も他方が生きる", async () => {
    // status は daemon の fold へ、Timeline はタブへ、module の push を合図にした
    // 同じ読み (DR-0045 §4) から届く。片方を解除しても他方は止まらない。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(file, jsonl(todoCreate()));
      const session = await liveSessionConn(ctx, sid, { transcript_path: file });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      await user.request({ op: "transcript_subscribe", sid });
      await user.request({ op: "session_status_subscribe", sid });

      await user.request({ op: "transcript_unsubscribe", sid });
      await appendPushed(session, file, jsonl(todoUpdate("tu", "1", { status: "completed" })));
      const status = await user.readEventUntil("session_status");
      expect(status.ev.todos[0]?.status).toBe("completed");

      await user.request({ op: "transcript_subscribe", sid });
      await user.request({ op: "session_status_unsubscribe", sid });
      await appendPushed(
        session,
        file,
        jsonl(todoUpdate("tu-after-unsubscribe", "1", { status: "in_progress" })),
      );
      const transcript = await user.readEventUntil("transcript");
      expect(transcript.ev.lines).toHaveLength(2);
      expect(transcript.seen.some(isKind("session_status"))).toBe(false);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("transcript の全書き換え (縮小 rewrite) 後は再 fold した snapshot を push する", async () => {
    // /clear 等で transcript が置換・縮小されたら、折り畳み済み状態は存在しない
    // バイト列由来になる。縮小を見つけた push の読みを契機に全再 fold し、
    // 古い TODO を引きずらないことを保証する。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(
        file,
        jsonl([...todoCreate("1", "Old world"), ...todoUpdate("tu", "1", { status: "completed" })]),
      );
      const session = await liveSessionConn(ctx, sid, { transcript_path: file });
      const user = await userConn(ctx);
      await user.request({ op: "subscribe" });
      const initial = await user.requestOk({ op: "session_status_subscribe", sid });
      expect(initial.todos).toEqual([{ id: "1", subject: "Old world", status: "completed" }]);

      // 同一パスへ小さい内容で置換し、その行を push する (truncate 検出経路)。
      const rewritten = stampRows(jsonl(todoCreate("9", "New world")));
      fs.writeFileSync(file, rewritten.text);
      await pushRows(session, rewritten.uuids);
      const { ev } = await user.readEventUntil(
        "session_status",
        (event) => event.todos[0]?.id === "9",
      );
      expect(ev.todos).toEqual([{ id: "9", subject: "New world", status: "pending" }]);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("status subscriber の切断後は dead conn を除去し、同じ sid へ再 subscribe できる", async () => {
    // 接続の close が購読者を外し、全購読者が去った後の同じ sid への再 subscribe にも
    // push が届くことを保証する。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(file, jsonl(todoCreate()));
      const session = await liveSessionConn(ctx, sid, { transcript_path: file });
      const first = await userConn(ctx);
      await first.request({ op: "session_status_subscribe", sid });
      await first.end();

      const second = await userConn(ctx);
      const initial = await second.requestOk({ op: "session_status_subscribe", sid });
      expect(initial.todos[0]?.status).toBe("pending");
      await appendPushed(
        session,
        file,
        jsonl(todoUpdate("tu-after-close", "1", { status: "completed" })),
      );
      const pushed = await second.readEventUntil("session_status");
      expect(pushed.ev.todos[0]?.status).toBe("completed");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("session role は session_status 3 op を呼べない", async () => {
    // Status は webui viewer 専用で、session identity には bad_request を返す。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      fs.writeFileSync(file, "");
      const session = await sessionConn(ctx, sid, { transcript_path: file });
      for (const op of [
        "session_status",
        "session_status_subscribe",
        "session_status_unsubscribe",
      ] as const) {
        const response = await session.requestError({ op, sid });
        expect(response.error.code).toBe("bad_request");
      }
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("session_status event loop yielding (DR-0029)", () => {
  // Self-rescheduling setImmediate: each tick proves the loop completed a turn
  // while the cold scan was in flight. A synchronous scan holds the turn for
  // its whole duration and starves this. The scan runs in-process here on
  // purpose — a daemon spawned as a child process would leave this loop idle
  // and the assertion would pass no matter how the scan is written.
  function startTicker(): { stop: () => number } {
    let ticks = 0;
    let running = true;
    const tick = (): void => {
      if (!running) return;
      ticks += 1;
      setImmediate(tick);
    };
    setImmediate(tick);
    return {
      stop: () => {
        running = false;
        return ticks;
      },
    };
  }

  /** ~9 MiB of filler spans three 4 MiB chunks, with the status-bearing rows
   * last so a dropped chunk carry-over would lose them. */
  function writeLargeTranscript(file: string): void {
    const filler = `${JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "x".repeat(1000) }] },
    })}\n`;
    fs.writeFileSync(
      file,
      filler.repeat(9000) +
        [...todoCreate(), ...todoUpdate("tu", "1", { status: "completed" })]
          .map((line) => `${line}\n`)
          .join(""),
    );
  }

  test("cold scan は chunk ごとに event loop を明け渡し、末尾まで fold する", async () => {
    const dir = fixtureDir("session-status");
    try {
      const file = path.join(dir, "large.jsonl");
      writeLargeTranscript(file);
      const state = createSessionStatusState();

      const ticker = startTicker();
      await scanTranscript(file, state);
      const ticks = ticker.stop();

      // 明け渡していれば chunk 境界ごとに最低 1 turn 回る。
      expect(ticks).toBeGreaterThanOrEqual(3);
      // yield を挟んでも最終行まで読めている。
      expect((await snapshot(state)).todos[0]?.status).toBe("completed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cold scan 中に別接続から届いた session_status も完全な fold を返す", async () => {
    // 2 本目は別 conn から投げる。同一 conn だと per-conn FIFO で直列化され、
    // ready 待ちを消しても素通りする (= 検出力ゼロ) ため。別 conn なら
    // subscribe の scan 中に dispatch が走り、scan 前に store 登録された
    // live を覗くので、ready 待ちが無ければ prefix だけの snapshot が返る。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      writeLargeTranscript(file);
      await sessionConn(ctx, sid, { transcript_path: file });
      const subscriber = await userConn(ctx);
      const observer = await userConn(ctx);

      const subscribed = subscriber.requestOk({ op: "session_status_subscribe", sid });
      const observed = observer.requestOk({ op: "session_status", sid });
      expect((await subscribed).todos[0]?.status).toBe("completed");
      expect((await observed).todos[0]?.status).toBe("completed");
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cold scan 中に切断した接続のキュー済み op はレジストリを汚さない", async () => {
    // 重い scan と並行して走る subscribe 系が切断後に完了しても、daemon は
    // 他の接続に応答し続け、切断側の op がレジストリに余計な行を足さない。
    const ctx = await startInProcessDaemon();
    const dir = fixtureDir("session-status");
    try {
      const sid = SID_A;
      const file = path.join(dir, `${sid}.jsonl`);
      writeLargeTranscript(file);
      await sessionConn(ctx, sid, { transcript_path: file });

      // 重い scan を先頭に積み、その後ろに登録系の op を並べてから切断する。
      const leaving = await userConn(ctx);
      leaving.write({ op: "session_status", sid, request_id: "s1" });
      leaving.write({ op: "subscribe", request_id: "s2" });
      leaving.close();

      const user = await userConn(ctx);
      await user.requestOk({ op: "session_status", sid });
      const peers = await user.requestOk({ op: "peers" });
      expect(peers.peers.map((p) => p.sid)).toEqual([sid]);
    } finally {
      await stopInProcessDaemon(ctx);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
