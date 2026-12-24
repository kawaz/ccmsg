// The daemon's own restart of the sessions left idle on an older version
// (DR-0079), judged and patrolled apart from the daemon: the versions (§7),
// the idle time (§8), the exclusions (§9), the patrol's clock, choice and
// records (§6, §11, A6). The clock is the test's: nothing here sleeps.
//
// 何を保証するか (各 test の doc comment 参照):
//   - 版は module・Claude Code のどちらかが入っている版より古い時に古い。読めない軸は古くない
//   - module の入っている版は、そのセッションの module の plugin 名のインストール記録で読む
//   - 本体の turn が 6 時間以上 idle のセッションだけが対象。facts の無いもの・turn 中のものは対象外
//   - 除外: interactive 以外・2 つのプロセス・background の shell・turn を実行中の agent
//     (subagent・teammate)・watch・別のログイン・今のプロセスが始めた background の task・
//     生きている Cron。turn を実行していない teammate では外さない (A14)
//   - 見回りは起動から 60 分後に始まり、60 分ごと。1 回に 1 つ、止まっている時間の長い順
//   - 選んだセッションは直前に読み直し、外れていればその回は再起動しない
//   - 自動の再起動の後も古い軸は、入っている版が変わるまで対象にしない (A6)
//   - 記録: daemon.log の auto_restart: の行と、最後の自動の再起動 (時刻・理由・版・失敗)
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  CCMSG_PLUGIN,
  CCMSG_PLUGIN_KEY,
  type CcmsgPluginName,
  parseWith,
  TranscriptRowLineSchema,
  type JsonObject,
  type JsonValue,
} from "@ccmsg/protocol";
import {
  assistantContentRow,
  line,
  systemRow,
  toolResultBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import {
  AUTO_RESTART_IDLE_MS,
  AUTO_RESTART_PATROL_MS,
  AutoRestartPatrol,
  claudeVersionOfOutput,
  foldHoldsWork,
  judgeSession,
  readInstalledModuleVersion,
  readVersion,
  transcriptHoldsWork,
  type AutoRestartPatrolDeps,
  type PatrolSession,
  type StartedAutoRestart,
} from "../src/auto-restart.ts";
import { CronSchedules } from "../src/cron-schedules.ts";
import { createSessionStatusState } from "../src/session-status.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";

const tmp = perTestTmpDir();

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** The test's "now", epoch ms. */
const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const SID_A = "aaaaaaaa-0000-4000-8000-00000000000a";
const SID_B = "bbbbbbbb-0000-4000-8000-00000000000b";
const SID_C = "cccccccc-0000-4000-8000-00000000000c";

/** A session the patrol may restart unless a test says otherwise: idle 7
 * hours, its module and Claude Code older than INSTALLED. */
function session(fields: Partial<PatrolSession> = {}): PatrolSession {
  return {
    sid: SID_A,
    pid: 4242,
    kind: "interactive",
    startedAt: NOW - 2 * DAY,
    status: "idle",
    configDir: "/config/a",
    claudeVersion: "2.1.334",
    module: { plugin: CCMSG_PLUGIN, version: "0.516.0" },
    turn: { state: "idle", since: NOW - 7 * HOUR },
    subagents: 0,
    processes: 1,
    watches: false,
    otherLogin: false,
    ...fields,
  };
}

const INSTALLED = { module: "0.518.0", claude: "2.1.345" };

describe("versions (DR-0079 §7)", () => {
  // 何を保証するか: 版は x.y.z (接尾辞可) のみを読み、それ以外は読めない
  test("a version reads as x.y.z, with or without a suffix; anything else does not", () => {
    expect(readVersion("0.518.0")).toBe("0.518.0");
    expect(readVersion("2.1.345-beta.1")).toBe("2.1.345-beta.1");
    expect(readVersion("2.1")).toBeUndefined();
    expect(readVersion("latest")).toBeUndefined();
    expect(readVersion(undefined)).toBeUndefined();
  });

  // 何を保証するか: claude --version の出力の先頭の語を版として読む (A5)
  test("claude --version is read for the version it starts with", () => {
    expect(claudeVersionOfOutput("2.1.345 (Claude Code)\n")).toBe("2.1.345");
    expect(claudeVersionOfOutput("command not found")).toBeUndefined();
    expect(claudeVersionOfOutput("")).toBeUndefined();
  });

  // 何を保証するか: 入っている module の版は config dir の installed_plugins.json の
  // ccmsg の plugin の user scope の version。読めない・無い時は undefined (A3)
  test("the installed module is the user scope's version in installed_plugins.json", async () => {
    const dir = tmp("ccmsg-auto-restart-");
    const write = (record: JsonValue | string): void => {
      fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "plugins", "installed_plugins.json"),
        typeof record === "string" ? record : JSON.stringify(record),
      );
    };
    expect(await readInstalledModuleVersion(dir, CCMSG_PLUGIN)).toBeUndefined();
    write({
      version: 2,
      plugins: {
        "other@other": [{ scope: "user", version: "9.9.9" }],
        [CCMSG_PLUGIN_KEY]: [
          { scope: "project", version: "0.600.0" },
          { scope: "user", version: "0.518.0", installPath: "/cache/0.518.0" },
        ],
      },
    });
    expect(await readInstalledModuleVersion(dir, CCMSG_PLUGIN)).toBe("0.518.0");
    write({ plugins: { [CCMSG_PLUGIN_KEY]: [{ scope: "project", version: "0.600.0" }] } });
    expect(await readInstalledModuleVersion(dir, CCMSG_PLUGIN)).toBeUndefined();
    write("{ not json");
    expect(await readInstalledModuleVersion(dir, CCMSG_PLUGIN)).toBeUndefined();
    write({ plugins: { [CCMSG_PLUGIN_KEY]: [{ scope: "user", version: "next" }] } });
    expect(await readInstalledModuleVersion(dir, CCMSG_PLUGIN)).toBeUndefined();
  });

  // 何を保証するか: 2 つの plugin 名の両方が入っている config dir では、指定した名前の
  // 記録の版を読み、記録の無い名前は undefined (もう一方の版で代えない)
  test("each plugin name is read for its own install", async () => {
    const dir = tmp("ccmsg-auto-restart-");
    fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
    const write = (plugins: JsonObject): void => {
      fs.writeFileSync(
        path.join(dir, "plugins", "installed_plugins.json"),
        JSON.stringify({ version: 2, plugins }),
      );
    };
    const v1 = { "ccmsg-v1@ccmsg-v1": [{ scope: "user", version: "0.557.0" }] };
    const renamed = { "ccmsg@ccmsg": [{ scope: "user", version: "0.600.0" }] };
    write({ ...v1, ...renamed });
    expect(await readInstalledModuleVersion(dir, "ccmsg-v1")).toBe("0.557.0");
    expect(await readInstalledModuleVersion(dir, "ccmsg")).toBe("0.600.0");
    write(renamed);
    expect(await readInstalledModuleVersion(dir, "ccmsg-v1")).toBeUndefined();
  });

  // 何を保証するか: module か Claude Code のどちらかが古ければ対象で、理由はその軸。
  // 同じ版・新しい版は古くない
  test("either axis older makes the session stale, and names the reason", () => {
    expect(judgeSession(session(), INSTALLED, undefined, NOW)).toMatchObject({
      reason: "both",
      module: { from: "0.516.0", to: "0.518.0" },
      claude: { from: "2.1.334", to: "2.1.345" },
    });
    expect(
      judgeSession(session({ claudeVersion: "2.1.345" }), INSTALLED, undefined, NOW),
    ).toMatchObject({ reason: "module" });
    expect(
      judgeSession(
        session({ module: { plugin: CCMSG_PLUGIN, version: "0.518.0" } }),
        INSTALLED,
        undefined,
        NOW,
      ),
    ).toMatchObject({ reason: "claude" });
    expect(
      judgeSession(
        session({ module: { plugin: CCMSG_PLUGIN, version: "0.519.0" }, claudeVersion: "2.1.345" }),
        INSTALLED,
        undefined,
        NOW,
      ),
    ).toBeUndefined();
  });

  // 何を保証するか: 片方の軸が読めない時 (名乗りが版を持たない、installed_plugins.json が
  // 読めない、claude --version が読めない) は、その軸を古いとしない
  test("an axis whose either side does not read is not older", () => {
    const claudeCurrent = { claudeVersion: "2.1.345" };
    const { module: _m, ...noModule } = session(claudeCurrent);
    expect(judgeSession(noModule, INSTALLED, undefined, NOW)).toBeUndefined();
    expect(
      judgeSession(session(claudeCurrent), { claude: "2.1.345" }, undefined, NOW),
    ).toBeUndefined();
    expect(
      judgeSession(
        session({ module: { plugin: CCMSG_PLUGIN, version: "dev" }, ...claudeCurrent }),
        INSTALLED,
        undefined,
        NOW,
      ),
    ).toBeUndefined();
    expect(
      judgeSession(
        session({ module: { plugin: CCMSG_PLUGIN, version: "0.518.0" } }),
        { module: "0.518.0" },
        undefined,
        NOW,
      ),
    ).toBeUndefined();
  });
});

describe("idle time (DR-0079 §8)", () => {
  // 何を保証するか: facts の turn が idle で since から 6 時間以上の時だけ対象 (境界は 6 時間ちょうどを含む)
  test("the main thread idle 6 hours or more, by the facts' since", () => {
    const at = (since: number) =>
      judgeSession(session({ turn: { state: "idle", since } }), INSTALLED, undefined, NOW);
    expect(at(NOW - AUTO_RESTART_IDLE_MS)).toMatchObject({ idleSince: NOW - AUTO_RESTART_IDLE_MS });
    expect(at(NOW - AUTO_RESTART_IDLE_MS + 1)).toBeUndefined();
  });

  // 何を保証するか: turn 中のセッションと、facts の無いセッションは対象にしない
  test("a session answering a turn, or with no facts, is not stale", () => {
    expect(
      judgeSession(
        session({ turn: { state: "responding", since: NOW - DAY } }),
        INSTALLED,
        undefined,
        NOW,
      ),
    ).toBeUndefined();
    const { turn: _t, ...noFacts } = session();
    expect(judgeSession(noFacts, INSTALLED, undefined, NOW)).toBeUndefined();
  });
});

describe("exclusions held by the daemon (DR-0079 §9)", () => {
  // 何を保証するか: 除外の条件ごとに、ほかが対象の条件を満たしていても外す
  test.each<[string, Partial<PatrolSession>]>([
    ["a process not interactive (A20)", { kind: "background" }],
    ["two processes of the session (A19)", { processes: 2 }],
    ["a background shell running (status shell, A9)", { status: "shell" }],
    ["a subagent or a teammate running a turn (A13, A14)", { subagents: 1 }],
    ["a registration of the tool watch", { watches: true }],
    ["another login (A18)", { otherLogin: true }],
  ])("%s holds the session out", (_name, fields) => {
    expect(judgeSession(session(), INSTALLED, undefined, NOW)).toBeDefined();
    expect(judgeSession(session(fields), INSTALLED, undefined, NOW)).toBeUndefined();
  });

  // 何を保証するか: ダイアログ待ち (status waiting) だけでは外さない (A10)
  test("a dialog waiting alone does not hold the session out", () => {
    expect(judgeSession(session({ status: "waiting" }), INSTALLED, undefined, NOW)).toBeDefined();
  });
});

const PROCESS_START = "2026-12-10T00:00:00.000Z";
const BEFORE = "2026-12-09T23:00:00.000Z";
const AFTER = "2026-12-10T01:00:00.000Z";

function toolUse(id: string, name: string, input: JsonObject, timestamp: string): string {
  return line(assistantContentRow([toolUseBlock(name, input, id)], { timestamp }));
}

function toolResult(
  id: string,
  result: JsonValue,
  timestamp: string,
  content: JsonValue = "observed result",
  extra: JsonObject = {},
): string {
  return line(
    userContentRow([toolResultBlock(content, { tool_use_id: id, ...extra })], {
      timestamp,
      toolUseResult: result,
    }),
  );
}

function monitorStart(taskId: string, at: string): string[] {
  return [
    toolUse(`mon-${taskId}`, "Monitor", { command: "tail -f run.log", description: "watch" }, at),
    toolResult(`mon-${taskId}`, { taskId, timeoutMs: 0, persistent: true }, at),
  ];
}

function teammateSpawn(name: string, at: string): string[] {
  return [
    toolUse(`spawn-${name}`, "Agent", { name, description: "d", prompt: "p" }, at),
    toolResult(
      `spawn-${name}`,
      { status: "teammate_spawned", teammate_id: `${name}@t`, agent_id: `${name}@t`, name },
      at,
    ),
  ];
}

async function holdsWork(lines: readonly string[], now = NOW): Promise<boolean> {
  const file = path.join(tmp("ccmsg-auto-restart-"), "t.jsonl");
  fs.writeFileSync(file, lines.map((row) => `${row}\n`).join(""));
  return transcriptHoldsWork(file, Date.parse(PROCESS_START), now);
}

describe("exclusions read off the transcript (DR-0079 §9)", () => {
  // 何を保証するか: 今のプロセスが始めた Monitor が running なら外し、前のプロセスが
  // 始めたもの (fold が終わりを読まず running に残ったもの) は数えない (A9)
  test("a Monitor the process started holds it out; one of the process before does not", async () => {
    expect(await holdsWork(monitorStart("b1", AFTER))).toBe(true);
    expect(await holdsWork(monitorStart("b1", BEFORE))).toBe(false);
  });

  // 何を保証するか: teammate は agent と同じ扱いで、transcript に spawn があるだけでは
  // 外さない (turn を実行中なら facts の subagents で外れる、A14)
  test("a teammate spawned by the process does not hold it out by itself", async () => {
    expect(await holdsWork(teammateSpawn("m1", AFTER))).toBe(false);
  });

  // 何を保証するか: fold の状態が終わった task は数えない。始まりの時刻が読めないものも数えない
  test("ended tasks and starts that do not read are not counted", () => {
    const startedAt = Date.parse(PROCESS_START);
    const state = createSessionStatusState();
    state.background.set("b1", {
      task_id: "b1",
      kind: "bash",
      description: "d",
      status: "completed",
      started_at: AFTER,
    });
    state.background.set("b2", {
      task_id: "b2",
      kind: "agent",
      description: "d",
      status: "running",
      started_at: "not a time",
    });
    expect(foldHoldsWork(state, startedAt)).toBe(false);
    state.background.set("b3", {
      task_id: "b3",
      kind: "agent",
      description: "d",
      status: "running",
      started_at: AFTER,
    });
    expect(foldHoldsWork(state, startedAt)).toBe(true);
  });
});

/** The rows of a CronCreate call and its result, as Claude Code writes them. */
function cronCreate(
  id: string,
  opts: { recurring: boolean; at?: string; text?: string; isError?: boolean },
): string[] {
  const at = opts.at ?? AFTER;
  const text =
    opts.text ??
    (opts.recurring
      ? `Scheduled recurring job ${id} (Every 5 minutes). Session-only (not written to disk, dies when Claude exits). Auto-expires after 3 days. Use CronDelete to cancel sooner.`
      : `Scheduled one-shot task ${id} (33 0 16 8 *). Session-only (not written to disk, dies when Claude exits). It will fire once then auto-delete.`);
  return [
    toolUse(
      `cc-${id}`,
      "CronCreate",
      { cron: "*/5 * * * *", prompt: "p", recurring: opts.recurring },
      at,
    ),
    toolResult(
      `cc-${id}`,
      opts.isError === true
        ? "Error: invalid cron"
        : { id, humanSchedule: "Every 5 minutes", recurring: opts.recurring, durable: false },
      at,
      text,
      opts.isError === true ? { is_error: true } : {},
    ),
  ];
}

function cronDelete(id: string): string[] {
  return [
    toolUse(`cd-${id}`, "CronDelete", { id }, AFTER),
    toolResult(`cd-${id}`, { id }, AFTER, `Cancelled job ${id}.`),
  ];
}

function cronFire(taskId: string): string {
  return line(
    systemRow({ subtype: "scheduled_task_fire", content: "Running scheduled task", taskId }),
  );
}

function cronsLive(lines: readonly string[], now: number): boolean {
  const crons = new CronSchedules();
  for (const text of lines) {
    const read = parseWith(TranscriptRowLineSchema, text);
    if (!read.ok) throw new Error(read.failure.summary);
    crons.take(read.value);
  }
  return crons.live(now);
}

describe("Cron schedules (DR-0079 §9, A11)", () => {
  // 何を保証するか: one-shot は作成から発火の行まで生きている。前のプロセスで作ったものも
  // resume で復元されるので数える
  test("a one-shot lives from its creation to its fire row", () => {
    const created = cronCreate("424929bf", { recurring: false, at: BEFORE });
    expect(cronsLive(created, NOW)).toBe(true);
    expect(cronsLive([...created, cronFire("424929bf")], NOW)).toBe(false);
    expect(cronsLive([...created, cronFire("other")], NOW)).toBe(true);
  });

  // 何を保証するか: recurring は結果の文の Auto-expires after N days の期限まで生きている
  // (3 日と 7 日)。発火では消えない
  test("a recurring schedule lives until the expiry its result names", () => {
    const at = Date.parse(AFTER);
    const three = [...cronCreate("0a1fd349", { recurring: true }), cronFire("0a1fd349")];
    expect(cronsLive(three, at + 3 * DAY - 1)).toBe(true);
    expect(cronsLive(three, at + 3 * DAY)).toBe(false);
    const seven = cronCreate("0a1fd34a", {
      recurring: true,
      text: "Scheduled recurring job 0a1fd34a (Every hour). Auto-expires after 7 days. Use CronDelete to cancel sooner.",
    });
    expect(cronsLive(seven, at + 6 * DAY)).toBe(true);
    expect(cronsLive(seven, at + 7 * DAY)).toBe(false);
  });

  // 何を保証するか: 期限が読めない recurring は CronDelete まで生きている
  test("a recurring schedule with no expiry lives until CronDelete", () => {
    const created = cronCreate("02fefb8f", {
      recurring: true,
      text: "Scheduled recurring job 02fefb8f.",
    });
    expect(cronsLive(created, NOW + 365 * DAY)).toBe(true);
    expect(cronsLive([...created, ...cronDelete("02fefb8f")], NOW)).toBe(false);
  });

  // 何を保証するか: 失敗した CronCreate は予定を作らない
  test("a CronCreate that failed makes no schedule", () => {
    expect(cronsLive(cronCreate("x1", { recurring: false, isError: true }), NOW)).toBe(false);
  });

  // 何を保証するか: transcript の読み取りでも、生きている予定があれば外す
  test("a live schedule in the transcript holds the session out", async () => {
    expect(await holdsWork(cronCreate("424929bf", { recurring: false, at: BEFORE }))).toBe(true);
  });
});

/** A patrol on the test's clock: a timer's `fire()` runs its round, and
 * settles when the round ends. */
function patrolHarness(opts: {
  sessions: () => PatrolSession[];
  /** Whether `sid`'s transcript holds work; `read` counts the reads of it
   * (1 at the choice, 2 right before the stop). */
  holdsWork?: (sid: string, read: number) => boolean;
  /** The processes `sessions/<pid>.json` records for `sid`, read right
   * before the stop; those of `sessions()` unless given. */
  freshProcesses?: (sid: string) => { pid: number; status?: string }[];
  /** The pid the restart is about to stop; the chosen session's unless
   * given. */
  stoppingPid?: number;
  installed?: { module?: string; claude?: string };
  /** The version installed of each plugin name in each config dir;
   * `installed.module` for every one unless given. */
  installedModule?: (configDir: string, plugin: CcmsgPluginName) => string | undefined;
  canStart?: () => boolean;
  restartResult?: { failure?: string };
  /** The restart's work rejects with this, past the stop. */
  restartThrows?: Error;
}) {
  let now = NOW;
  const timers: { ms: number; fire: () => Promise<void>; cancelled: boolean }[] = [];
  /** The sessions whose process the restart stopped (past the check right
   * before the stop). */
  const restarts: string[] = [];
  const reads = new Map<string, number>();
  /** What `sessions()` answered last: what the records and the stop are
   * read from, so that they do not count as the daemon's reads. */
  let known: PatrolSession[] = [];
  const recorded: string[] = [];
  const logs: string[] = [];
  let installed = opts.installed ?? INSTALLED;
  const deps: AutoRestartPatrolDeps = {
    now: () => now,
    after: (ms, fire) => {
      const timer = { ms, fire, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    canStart: opts.canStart ?? (() => true),
    sessions: async () => (known = opts.sessions()),
    installedModule: async (configDir, plugin) =>
      opts.installedModule === undefined
        ? installed.module
        : opts.installedModule(configDir, plugin),
    installedClaude: async () => installed.claude,
    holdsWork: async (sid) => {
      const read = (reads.get(sid) ?? 0) + 1;
      reads.set(sid, read);
      return opts.holdsWork?.(sid, read) ?? false;
    },
    freshProcesses: async (sid) =>
      opts.freshProcesses?.(sid) ??
      known
        .filter((s) => s.sid === sid)
        .map((s) => ({ pid: s.pid, ...(s.status !== undefined ? { status: s.status } : {}) })),
    restart: (sid, beforeStop): StartedAutoRestart => ({
      ok: true,
      running: (async () => {
        const pid = opts.stoppingPid ?? known.find((s) => s.sid === sid)?.pid ?? 0;
        const declined = await beforeStop(pid);
        if (declined !== undefined) return {};
        restarts.push(sid);
        if (opts.restartThrows !== undefined) throw opts.restartThrows;
        return opts.restartResult ?? {};
      })(),
    }),
    recorded: (sid) => recorded.push(sid),
    log: { info: (msg) => logs.push(msg), error: (msg) => logs.push(`error: ${msg}`) },
  };
  const patrol = new AutoRestartPatrol(deps);
  return {
    patrol,
    timers,
    restarts,
    recorded,
    logs,
    advance: (ms: number) => {
      now += ms;
    },
    setInstalled: (next: { module?: string; claude?: string }) => {
      installed = next;
    },
  };
}

describe("the patrol (DR-0079 §6, §11, A6)", () => {
  // 何を保証するか: 最初の見回りは start から 60 分後。見回りが終わると次を 60 分後に置く。
  // stop の後は置かない
  test("the first round is 60 minutes after start, and each next 60 minutes after", async () => {
    const h = patrolHarness({ sessions: () => [] });
    h.patrol.start();
    expect(h.timers.map((t) => t.ms)).toEqual([AUTO_RESTART_PATROL_MS]);
    await h.timers[0]?.fire();
    expect(h.timers.map((t) => t.ms)).toEqual([AUTO_RESTART_PATROL_MS, AUTO_RESTART_PATROL_MS]);
    h.patrol.stop();
    expect(h.timers[1]?.cancelled).toBe(true);
  });

  // 何を保証するか: 1 回の見回りで再起動するのは 1 つで、止まっている時間が最も長いもの
  test("a round restarts one session, the one idle the longest", async () => {
    const sessions = [
      session({ sid: SID_A, pid: 1, turn: { state: "idle", since: NOW - 7 * HOUR } }),
      session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 30 * HOUR } }),
      session({ sid: SID_C, pid: 3, turn: { state: "idle", since: NOW - 9 * HOUR } }),
    ];
    const h = patrolHarness({ sessions: () => sessions });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_B]);
  });

  // 何を保証するか: transcript に作業があるものは飛ばし、次に長いものを再起動する
  test("a session whose transcript holds work is passed over for the next", async () => {
    const sessions = [
      session({ sid: SID_A, pid: 1, turn: { state: "idle", since: NOW - 7 * HOUR } }),
      session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 30 * HOUR } }),
    ];
    const h = patrolHarness({ sessions: () => sessions, holdsWork: (sid) => sid === SID_B });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A]);
  });

  // 何を保証するか: 起動できない時 (終了中・起動コマンドの設定なし・同時の起動の上限) は
  // その回は見送る
  test("a round that cannot start a restart restarts nothing", async () => {
    const h = patrolHarness({ sessions: () => [session()], canStart: () => false });
    await h.patrol.round();
    expect(h.restarts).toEqual([]);
  });

  // 何を保証するか: 選んでから再起動の直前までに turn が始まったら、その回は再起動しない
  // (次の候補にも移らない)
  test("a turn begun after the choice ends the round with no restart", async () => {
    let reads = 0;
    const h = patrolHarness({
      sessions: () => {
        reads += 1;
        return [
          session({
            sid: SID_A,
            pid: 1,
            turn:
              reads === 1
                ? { state: "idle", since: NOW - 8 * HOUR }
                : { state: "responding", since: NOW },
          }),
          session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 7 * HOUR } }),
        ];
      },
    });
    await h.patrol.round();
    expect(reads).toBe(2);
    expect(h.restarts).toEqual([]);
  });

  // 何を保証するか: daemon.log の行 (理由・両方の軸の版・止まっていた時間) と、
  // 最後の自動の再起動の記録 (時刻・理由・古かった軸の版) が残り、Status へ知らせる
  test("a restart is logged and recorded, and the Status is told", async () => {
    const h = patrolHarness({
      sessions: () => [
        session({ claudeVersion: "2.1.345", turn: { state: "idle", since: NOW - 7.5 * HOUR } }),
      ],
    });
    await h.patrol.round();
    expect(h.logs).toEqual([
      `auto_restart: session_id=${SID_A} reason=module module=0.516.0->0.518.0 claude=2.1.345->2.1.345 idle_hours=7`,
    ]);
    expect(h.patrol.lastOf(SID_A)).toEqual({
      at: new Date(NOW).toISOString(),
      reason: "module",
      module: { from: "0.516.0", to: "0.518.0" },
    });
    expect(h.recorded).toEqual([SID_A]);
    expect(h.patrol.lastOf(SID_B)).toBeUndefined();
  });

  // 何を保証するか: 読めない版は daemon.log で - と書く
  test("a version that does not read is logged as -", async () => {
    const { module: _m, ...noModule } = session();
    const h = patrolHarness({ sessions: () => [noModule], installed: { claude: "2.1.345" } });
    await h.patrol.round();
    expect(h.logs[0]).toContain("reason=claude module=-->- claude=2.1.334->2.1.345");
  });

  // 何を保証するか: resume しなかった再起動は、その理由を記録する
  test("a restart that did not resume records why", async () => {
    const h = patrolHarness({
      sessions: () => [session()],
      restartResult: { failure: "the launch command exited 2" },
    });
    await h.patrol.round();
    expect(h.patrol.lastOf(SID_A)?.failure).toBe("the launch command exited 2");
  });

  // 何を保証するか: 自動の再起動の後も同じ軸で古いままなら、その軸の入っている版が
  // 変わるまで対象にしない。別の軸が古くなれば対象になる (A6)
  test("a session still older after its restart waits for the installed version to move", async () => {
    const h = patrolHarness({ sessions: () => [session({ claudeVersion: "2.1.345" })] });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A]);
    h.advance(7 * HOUR);
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A]);
    h.setInstalled({ module: "0.519.0", claude: "2.1.345" });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A, SID_A]);
    h.setInstalled({ module: "0.519.0", claude: "2.1.346" });
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A, SID_A, SID_A]);
    expect(h.patrol.lastOf(SID_A)?.reason).toBe("claude");
  });

  // 何を保証するか: 起動に失敗した再起動も記録し、同じ版の間は繰り返さない
  // (長く止まっている 1 つが毎回選ばれて他を止めないため)
  test("a failed restart is not retried while the installed version stays", async () => {
    const sessions = [
      session({ sid: SID_A, pid: 1, turn: { state: "idle", since: NOW - 30 * HOUR } }),
      session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 7 * HOUR } }),
    ];
    const h = patrolHarness({
      sessions: () => sessions,
      restartResult: { failure: "not_found: gone" },
    });
    await h.patrol.round();
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A, SID_B]);
  });
});

describe("two plugin names on one daemon (DR-0079 §7)", () => {
  const claudeVersion = INSTALLED.claude;
  /** Every session is on its plugin's installed version but the one of
   * `older`, idle the shortest. */
  const sessionsWithOlder = (older: CcmsgPluginName): PatrolSession[] => [
    session({
      sid: SID_A,
      pid: 1,
      claudeVersion,
      module: { plugin: "ccmsg-v1", version: older === "ccmsg-v1" ? "0.556.0" : "0.557.0" },
      turn: { state: "idle", since: NOW - (older === "ccmsg-v1" ? 7 : 30) * HOUR },
    }),
    session({
      sid: SID_B,
      pid: 2,
      claudeVersion,
      module: { plugin: "ccmsg", version: older === "ccmsg" ? "0.599.0" : "0.600.0" },
      turn: { state: "idle", since: NOW - (older === "ccmsg" ? 7 : 30) * HOUR },
    }),
  ];

  // 何を保証するか: 同じ config dir の 2 つの plugin 名のセッションを、それぞれの plugin の
  // インストール記録と比べる。もう一方の plugin の版が新しくても、自分の plugin の版と
  // 同じセッションは (より長く止まっていても) 再起動しない。どちらの名前も daemon の
  // plugin 名と違う側になるので、両方の向きで確かめる
  test.each<[CcmsgPluginName, string, string]>([
    ["ccmsg-v1", SID_A, "0.556.0->0.557.0"],
    ["ccmsg", SID_B, "0.599.0->0.600.0"],
  ])("a session of %s is judged by its own plugin's install", async (older, sid, step) => {
    const h = patrolHarness({
      sessions: () => sessionsWithOlder(older),
      installedModule: (_dir, plugin) => (plugin === "ccmsg-v1" ? "0.557.0" : "0.600.0"),
    });
    await h.patrol.round();
    await h.patrol.round();
    expect(h.restarts).toEqual([sid]);
    expect(h.logs[0]).toContain(`reason=module module=${step} `);
  });

  // 何を保証するか: plugin の記録が無い (外した) セッションは、もう一方の plugin が
  // 入っていても module の軸では古くない
  test("a session whose plugin is no longer installed is not older by the other's", async () => {
    const h = patrolHarness({
      sessions: () => [
        session({ claudeVersion, module: { plugin: "ccmsg-v1", version: "0.557.0" } }),
      ],
      installedModule: (_dir, plugin) => (plugin === "ccmsg" ? "0.600.0" : undefined),
    });
    await h.patrol.round();
    expect(h.restarts).toEqual([]);
  });

  // 何を保証するか: 再起動の後にもう一方の plugin で戻ったセッションには、前の plugin の
  // 版での繰り返しの防止 (A6) を当てない。版の番号が同じでも別の plugin の版のため
  test("a restart held at one plugin's version does not hold the other's", async () => {
    let module: PatrolSession["module"] = { plugin: "ccmsg-v1", version: "0.557.0" };
    const h = patrolHarness({
      sessions: () => [session({ claudeVersion, module })],
      installedModule: () => "0.558.0",
    });
    await h.patrol.round();
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A]);
    module = { plugin: "ccmsg", version: "0.557.5" };
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A, SID_A]);
  });
});

describe("review fixes (DR-0079 §6, §9, §10, A23)", () => {
  // 何を保証するか: CronCreate の結果が toolUseResult を持たず、tool_result の文
  // (Scheduled one-shot task <id> / Scheduled recurring job <id>) だけでも予定を読む
  test("a CronCreate whose result is its text alone is read", () => {
    const at = AFTER;
    const textOnly = (id: string, recurring: boolean, text: string): string[] => [
      toolUse(`cc-${id}`, "CronCreate", { cron: "*/5 * * * *", prompt: "p", recurring }, at),
      line(userContentRow([toolResultBlock(text, { tool_use_id: `cc-${id}` })], { timestamp: at })),
    ];
    const oneShot = textOnly(
      "dkeep123",
      false,
      "Scheduled one-shot task dkeep123 (33 4 20 7 *). Session-only (not written to disk, dies when Claude exits).",
    );
    expect(cronsLive(oneShot, NOW)).toBe(true);
    expect(cronsLive([...oneShot, cronFire("dkeep123")], NOW)).toBe(false);
    const recurring = textOnly(
      "0a1fd349",
      true,
      "Scheduled recurring job 0a1fd349 (Every 10 minutes). Auto-expires after 3 days. Use CronDelete to cancel sooner.",
    );
    expect(cronsLive(recurring, Date.parse(at) + 3 * DAY - 1)).toBe(true);
    expect(cronsLive(recurring, Date.parse(at) + 3 * DAY)).toBe(false);
  });

  // 何を保証するか: 成功した CronCreate なのに id が読めない時は、予定がある側に倒す
  test("a CronCreate that succeeded with no id to read holds the session out", () => {
    const rows = [
      toolUse("cc-x", "CronCreate", { cron: "*/5 * * * *", prompt: "p" }, AFTER),
      line(
        userContentRow([toolResultBlock("Scheduled.", { tool_use_id: "cc-x" })], {
          timestamp: AFTER,
        }),
      ),
    ];
    expect(cronsLive(rows, NOW + 365 * DAY)).toBe(true);
  });

  // 何を保証するか: Claude Code の記録の status は idle と waiting だけを通す。busy・shell・
  // 読めない値 (無い) は facts が idle でも外す
  test("only a record status of idle or waiting lets the session through", () => {
    for (const status of ["idle", "waiting"]) {
      expect(judgeSession(session({ status }), INSTALLED, undefined, NOW)).toBeDefined();
    }
    for (const status of ["busy", "shell", "starting"]) {
      expect(judgeSession(session({ status }), INSTALLED, undefined, NOW)).toBeUndefined();
    }
    const { status: _s, ...noStatus } = session();
    expect(judgeSession(noStatus, INSTALLED, undefined, NOW)).toBeUndefined();
  });

  // 何を保証するか: facts の turn.since がプロセスの startedAt より前なら、そのプロセスの
  // facts ではない (前のプロセスの idle が残っている) とみなして外す
  test("facts older than the process are not its own", () => {
    const startedAt = NOW - 2 * HOUR;
    expect(
      judgeSession(
        session({ startedAt, turn: { state: "idle", since: NOW - 7 * HOUR } }),
        INSTALLED,
        undefined,
        NOW,
      ),
    ).toBeUndefined();
  });

  // 何を保証するか: 再起動の直前 (停止の前) に transcript を読み直し、作業が始まっていれば
  // 止めない。その回は次の候補にも移らず、記録も残さない
  test("work found on the transcript's read right before the stop keeps the process", async () => {
    const h = patrolHarness({
      sessions: () => [session()],
      holdsWork: (_sid, read) => read >= 2,
    });
    await h.patrol.round();
    expect(h.restarts).toEqual([]);
    expect(h.patrol.lastOf(SID_A)).toBeUndefined();
    expect(h.logs).toEqual([]);
  });

  // 何を保証するか: 直前に読み直した記録の status が idle / waiting でなければ止めない
  test("a record status that turned busy right before the stop keeps the process", async () => {
    const h = patrolHarness({
      sessions: () => [session()],
      freshProcesses: () => [{ pid: 4242, status: "busy" }],
    });
    await h.patrol.round();
    expect(h.restarts).toEqual([]);
  });

  // 何を保証するか: 停止の前に読み直した記録で、その sid のプロセスがちょうど 1 つで、
  // 止める pid が選んだ時と同じでなければ止めない
  test("two processes, or another pid than the chosen one, right before the stop keep the process", async () => {
    const two = patrolHarness({
      sessions: () => [session()],
      freshProcesses: () => [
        { pid: 4242, status: "idle" },
        { pid: 4343, status: "idle" },
      ],
    });
    await two.patrol.round();
    expect(two.restarts).toEqual([]);
    const other = patrolHarness({ sessions: () => [session()], stoppingPid: 5555 });
    await other.patrol.round();
    expect(other.restarts).toEqual([]);
    const none = patrolHarness({ sessions: () => [session()], freshProcesses: () => [] });
    await none.patrol.round();
    expect(none.restarts).toEqual([]);
  });

  // 何を保証するか: 再起動の手順が例外で終わっても失敗として記録し、入っている版が
  // 変わるまで同じセッションを繰り返さない (A23)
  test("a restart whose work threw is recorded as failed and not retried", async () => {
    const sessions = [
      session({ sid: SID_A, pid: 1, turn: { state: "idle", since: NOW - 30 * HOUR } }),
      session({ sid: SID_B, pid: 2, turn: { state: "idle", since: NOW - 7 * HOUR } }),
    ];
    const h = patrolHarness({ sessions: () => sessions, restartThrows: new Error("EPERM") });
    await h.patrol.round();
    expect(h.patrol.lastOf(SID_A)?.failure).toContain("EPERM");
    expect(h.recorded).toEqual([SID_A]);
    await h.patrol.round();
    expect(h.restarts).toEqual([SID_A, SID_B]);
  });
});
