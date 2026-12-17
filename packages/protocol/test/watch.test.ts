// The tool watch's input, plan, status and texts (DR-0077 §1, §3–§6, §10,
// 統括の判断, WT-Q14).
//
// 保証内容:
//   - 期間は整数と単位 ms / s / m / h / d。時刻は ISO 8601 のオフセット付き
//   - op ごとの strict な読み取り: run は restart 必須、op が取らない field は名前付きで拒否
//   - 登録の時点でのエラー: every が 1 秒未満、until が登録の時刻以前または since 以前、
//     owner が cwd でない handoff_delay、new RegExp(s, "v") にできない正規表現 (項目と何番目かを
//     文に出す)。extends.after が 1 以上で buffer.debounce.wait が 0 の登録は断らない
//   - message の項目は boundary・match・buffer・fail_after だけで、それ以外 (notify 等) は名前付きで拒否
//   - 省いた項目の default (owner "session_proc"、boundary "run"、match は scopes も patterns も
//     無ければ patterns ["."]・changed true・extends 0、buffer は wait 0・max_wait と max_count 無し・
//     throttle 0・queue 1、fail_after 3)、最初の起動は since か登録の時刻
//   - 子に渡す match の after_in_read は、debounce.wait が 0 の時 true (after は選ばれた message と
//     同じ読み込みの分だけ)、0 より大きい時 false
//   - status の種類 (restart の値と every の間隔) と段階 (実行中・失敗中・起動待ち) は
//     record から導く
//   - daemon の停止の理由には、同じ cwd の他のセッションへの移動 ("moved") がある
//   - subagent / teammate の登録の owner に指定できるのは "session_proc" (省略を含む) だけで、
//     "session_id" と "cwd" は拒否する。登録した agent (agent_id) は record と status に含まれ、
//     メインセッションの登録には無い
import { describe, expect, test } from "bun:test";
import { parseWith } from "../src/parse.ts";
import {
  DurationSchema,
  durationMs,
  readWatchCall,
  WatchFieldsSchema,
  type WatchRecord,
  type WatchSpec,
  WatchStopArgsSchema,
  watchPlanOf,
  takesAgentWatches,
  WATCH_AGENT_DAEMON_OUTDATED_END,
  watchAgentSpecProblem,
  watchEndText,
  WatchRecordSchema,
  WatchRunRequestSchema,
  watchSpecProblem,
  WatchStatusSchema,
  watchStatusOf,
} from "../src/watch.ts";
import { readWatchNotice } from "../src/watch-notice.ts";

const T0 = Date.parse("2026-12-11T00:00:00Z");

function call(input: object) {
  const fields = parseWith(WatchFieldsSchema, input);
  if (!fields.ok) return fields;
  return readWatchCall(fields.value);
}

describe("durations", () => {
  test.each([
    ["500ms", 500],
    ["0ms", 0],
    ["5s", 5_000],
    ["5m", 300_000],
    ["24h", 86_400_000],
    ["1d", 86_400_000],
  ])("%s is %d ms", (text, ms) => {
    expect(parseWith(DurationSchema, text).ok).toBe(true);
    expect(durationMs(text)).toBe(ms);
  });

  test.each(["5", "5 m", "1.5s", "-1s", "05s", "5min", ""])("%p is refused", (text) => {
    expect(parseWith(DurationSchema, text).ok).toBe(false);
  });
});

describe("readWatchCall", () => {
  test("run takes the spec; restart is required", () => {
    expect(call({ op: "run", description: "d", cmd: "c", restart: "never" })).toEqual({
      ok: true,
      value: { op: "run", spec: { description: "d", cmd: "c", restart: "never" } },
    });
    expect(call({ op: "run", description: "d", cmd: "c" }).ok).toBe(false);
  });

  test("a field the op does not take is refused by its name", () => {
    const read = call({ op: "abort", id: "w1", cmd: "c" });
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.failure.summary).toContain("cmd");
    expect(call({ op: "status" })).toEqual({ ok: true, value: { op: "status" } });
    expect(call({ op: "status", id: "w1" })).toEqual({
      ok: true,
      value: { op: "status", id: "w1" },
    });
  });

  test("message takes boundary, match, buffer and fail_after, and refuses notify by its name", () => {
    const run = { op: "run", description: "d", cmd: "c", restart: "never" };
    const message: NonNullable<WatchSpec["message"]> = {
      boundary: "line",
      match: {
        ignores: ["^#"],
        masks: ["\\d{2}:\\d{2}"],
        scopes: ["state: \\w+"],
        patterns: ["FAIL"],
        changed: false,
        extends: { before: 2, after: 3 },
      },
      buffer: { debounce: { wait: "2s", max_wait: "1m", max_count: 5 }, throttle: "10s", queue: 4 },
      fail_after: 2,
    };
    expect(call({ ...run, message })).toEqual({
      ok: true,
      value: { op: "run", spec: { description: "d", cmd: "c", restart: "never", message } },
    });
    for (const old of [{ notify: "nonempty" }, { debounce: "2s" }, { queue: 2 }]) {
      const read = call({ ...run, message: old });
      expect(read.ok).toBe(false);
      if (!read.ok) expect(read.failure.summary).toContain(Object.keys(old)[0] ?? "");
    }
    expect(call({ ...run, message: { match: { extends: { after: -1 } } } }).ok).toBe(false);
    expect(call({ ...run, message: { buffer: { debounce: { max_count: 0 } } } }).ok).toBe(false);
  });

  test("a time without its offset is refused", () => {
    const read = call({
      op: "run",
      description: "d",
      cmd: "c",
      restart: "never",
      lifetime: { until: "2026-12-11T10:00:00" },
    });
    expect(read.ok).toBe(false);
  });
});

describe("watchSpecProblem", () => {
  const base: WatchSpec = { description: "d", cmd: "c", restart: "never" };
  test("every under 1 s", () => {
    expect(watchSpecProblem({ ...base, restart: { every: "999ms" } }, T0)).toContain("1s");
    expect(watchSpecProblem({ ...base, restart: { every: "1s" } }, T0)).toBeUndefined();
  });
  test("until not after the registration, or not after since", () => {
    expect(
      watchSpecProblem({ ...base, lifetime: { until: "2026-12-11T00:00:00Z" } }, T0),
    ).toContain("登録の時刻");
    expect(
      watchSpecProblem(
        {
          ...base,
          lifetime: { since: "2026-12-12T00:00:00+09:00", until: "2026-12-11T15:00:00Z" },
        },
        T0,
      ),
    ).toContain("since");
  });
  test("handoff_delay without owner cwd", () => {
    expect(watchSpecProblem({ ...base, lifetime: { handoff_delay: "1m" } }, T0)).toContain(
      "handoff_delay",
    );
  });
  test("extends.after of 1 or more without a debounce wait is not refused", () => {
    const after = { match: { extends: { after: 1 } } };
    for (const buffer of [
      undefined,
      { debounce: {} },
      { debounce: { wait: "0ms" } },
      { debounce: { wait: "1ms" } },
    ]) {
      expect(
        watchSpecProblem(
          { ...base, message: { ...after, ...(buffer !== undefined ? { buffer } : {}) } },
          T0,
        ),
      ).toBeUndefined();
    }
  });
  test('a regular expression that new RegExp(s, "v") refuses, named by its field and place', () => {
    for (const field of ["ignores", "masks", "scopes", "patterns"] as const) {
      const problem = watchSpecProblem(
        { ...base, message: { match: { [field]: ["ok", "(?i:fine)", "(unclosed"] } } },
        T0,
      );
      expect(problem).toContain(`message.match.${field}[2]`);
      expect(problem).toContain("(unclosed");
    }
    // Valid without "v" but not with it.
    expect(watchSpecProblem({ ...base, message: { match: { patterns: ["[(]"] } } }, T0)).toContain(
      "message.match.patterns[0]",
    );
    expect(
      watchSpecProblem({ ...base, message: { match: { patterns: ["(?i:ok)", "\\p{L}+"] } } }, T0),
    ).toBeUndefined();
  });
});

describe("watchAgentSpecProblem", () => {
  const base: WatchSpec = { description: "d", cmd: "c", restart: "never" };
  test("an agent's registration is the process's alone: \"session_proc\", written or left out", () => {
    expect(watchAgentSpecProblem(base)).toBeUndefined();
    expect(watchAgentSpecProblem({ ...base, owner: "session_proc" })).toBeUndefined();
    for (const owner of ["session_id", "cwd"] as const) {
      expect(watchAgentSpecProblem({ ...base, owner })).toBe(
        `subagent / teammate の登録の owner に指定できるのは "session_proc" (default) だけ (指定値: "${owner}")。"session_id" と "cwd" はメインセッションだけが指定できる`,
      );
    }
  });
});

describe("takesAgentWatches and the end of an agent's registration", () => {
  test("2.53 and later of major 2 take them; an earlier one, another major and none do not", () => {
    expect(takesAgentWatches({ major: 2, minor: 53 })).toBe(true);
    expect(takesAgentWatches({ major: 2, minor: 60 })).toBe(true);
    expect(takesAgentWatches({ major: 2, minor: 52 })).toBe(false);
    expect(takesAgentWatches({ major: 3, minor: 0 })).toBe(false);
    expect(takesAgentWatches(undefined)).toBe(false);
  });

  test("the end of daemon_outdated carries its detail, and reads back", () => {
    const text = watchEndText("w1", "daemon_outdated", WATCH_AGENT_DAEMON_OUTDATED_END);
    expect(JSON.parse(text)).toEqual({
      tool: "ccmsg_watch",
      type: "end",
      id: "w1",
      reason: "daemon_outdated",
      detail:
        "ccmsg の daemon がこの plugin より古く、subagent / teammate の登録に対応していないため、この登録を継続できなかった。daemon を更新した後 (`ccmsg daemon restart`) に再登録できる",
    });
    expect(readWatchNotice(text)).toMatchObject({
      id: "w1",
      kind: "end",
      reason: "daemon_outdated",
    });
  });
});

describe("watchPlanOf", () => {
  test("the defaults", () => {
    expect(watchPlanOf({ description: "d", cmd: "c", restart: "on_error" }, T0)).toEqual({
      restart: { kind: "on_error" },
      owner: "session_proc",
      firstAt: T0,
      boundary: "run",
      match: {
        ignores: [],
        masks: [],
        scopes: [],
        patterns: ["."],
        changed: true,
        before: 0,
        after: 0,
        after_in_read: true,
      },
      waitMs: 0,
      throttleMs: 0,
      queue: 1,
      failAfter: 3,
    });
  });
  test('patterns ["."] only when there are neither scopes nor patterns', () => {
    const planOf = (match: NonNullable<WatchSpec["message"]>["match"]) =>
      watchPlanOf({ description: "d", cmd: "c", restart: "never", message: { match } }, T0).match;
    expect(planOf({ scopes: ["a"] })).toMatchObject({ scopes: ["a"], patterns: [] });
    expect(planOf({ patterns: ["b"] })).toMatchObject({ scopes: [], patterns: ["b"] });
    expect(planOf({ masks: ["c"], changed: false, extends: { before: 1 } })).toEqual({
      ignores: [],
      masks: ["c"],
      scopes: [],
      patterns: ["."],
      changed: false,
      before: 1,
      after: 0,
      after_in_read: true,
    });
  });
  test("after_in_read: true without a debounce wait, false with one", () => {
    const planOf = (buffer: NonNullable<WatchSpec["message"]>["buffer"]) =>
      watchPlanOf(
        {
          description: "d",
          cmd: "c",
          restart: "never",
          message: {
            match: { extends: { after: 2 } },
            ...(buffer !== undefined ? { buffer } : {}),
          },
        },
        T0,
      ).match.after_in_read;
    expect(planOf(undefined)).toBe(true);
    expect(planOf({ debounce: { wait: "0ms", max_wait: "5s" } })).toBe(true);
    expect(planOf({ debounce: { wait: "1ms" } })).toBe(false);
  });
  test("the buffer in ms", () => {
    expect(
      watchPlanOf(
        {
          description: "d",
          cmd: "c",
          restart: "never",
          message: {
            buffer: {
              debounce: { wait: "2s", max_wait: "1m", max_count: 7 },
              throttle: "5s",
              queue: 3,
            },
          },
        },
        T0,
      ),
    ).toMatchObject({ waitMs: 2_000, maxWaitMs: 60_000, maxCount: 7, throttleMs: 5_000, queue: 3 });
  });
  test("every, since, until and idle in ms", () => {
    const plan = watchPlanOf(
      {
        description: "d",
        cmd: "c",
        restart: { every: "5m" },
        run_timeout: "30s",
        lifetime: { since: "2026-12-11T09:00:00+09:00", until: "2026-12-11T01:00:00Z" },
        message: { boundary: { idle: "2s" } },
      },
      T0 - 1,
    );
    expect(plan).toMatchObject({
      restart: { kind: "every", everyMs: 300_000 },
      runTimeoutMs: 30_000,
      firstAt: T0,
      untilAt: T0 + 3_600_000,
      boundary: { idle_ms: 2_000 },
    });
  });
});

describe("watchStatusOf", () => {
  const record: WatchRecord = {
    id: "w1",
    spec: { description: "d", cmd: "c", restart: { every: "5m" } },
    registered_at: T0,
    cwd: "/w",
    dir: "/s",
    session_id: "s1",
    runs: 0,
    failures: 0,
    fail_noticed: 0,
    hash: "a".repeat(64),
  };
  test("kind and phase, times in ISO, nothing of the module's own", () => {
    expect(watchStatusOf(record)).toEqual({
      id: "w1",
      description: "d",
      kind: "every",
      every: "5m",
      phase: "waiting",
      registration: record.spec,
      registered_at: "2026-12-11T00:00:00.000Z",
      cwd: "/w",
      session_id: "s1",
      runs: 0,
      failures: 0,
    });
    expect(watchStatusOf({ ...record, last_run: { started_at: T0 } })).toMatchObject({
      phase: "running",
    });
    expect(
      watchStatusOf({
        ...record,
        last_run: { started_at: T0, ended_at: T0 + 1, code: null, signal: "SIGTERM" },
      }),
    ).toMatchObject({ phase: "failing", last_run: { signal: "SIGTERM" } });
    expect(
      watchStatusOf({
        ...record,
        last_run: { started_at: T0, ended_at: T0 + 1, code: 0, signal: null },
      }),
    ).toMatchObject({ phase: "waiting", last_run: { exit_code: 0 } });
  });

  test("an agent's registration carries its agent_id into the record, the status and watch_run", () => {
    const agents = { ...record, agent_id: "a1" };
    expect(parseWith(WatchRecordSchema, agents)).toMatchObject({
      ok: true,
      value: { agent_id: "a1" },
    });
    expect(parseWith(WatchRecordSchema, { ...record, agent_id: "" }).ok).toBe(false);
    expect(watchStatusOf(agents)).toMatchObject({ agent_id: "a1" });
    expect(parseWith(WatchStatusSchema, watchStatusOf(agents))).toMatchObject({
      ok: true,
      value: { agent_id: "a1" },
    });
    expect(watchStatusOf(record)).not.toHaveProperty("agent_id");
    expect(
      parseWith(WatchRunRequestSchema, {
        op: "watch_run",
        spec: record.spec,
        cwd: "/w",
        agent_id: "a1",
      }),
    ).toMatchObject({ ok: true, value: { agent_id: "a1" } });
  });
});

describe("watch.stop", () => {
  test('stops for an abort, the Web UI, and a move to another session of the cwd ("moved")', () => {
    for (const reason of ["abort", "user_abort", "moved"]) {
      expect(parseWith(WatchStopArgsSchema, { id: "wabc123456", reason }).ok).toBe(true);
    }
    expect(parseWith(WatchStopArgsSchema, { id: "wabc123456", reason: "until" }).ok).toBe(false);
  });
});
