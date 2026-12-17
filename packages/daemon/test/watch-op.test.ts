// The tool watch's ops on a module's pipe (DR-0077 §17–§19), against the
// real pipe (`ccmsg sidecar pipe`), a child of this test process, whose
// `sessions/<pid>.json` the test writes as Claude Code does.
//
// 保証内容:
//   - watch_run は id を採番し、このプロセスの出力のファイルの置き場 (`watch/<pid>-<開始時刻>`、
//     持ち主の記録付き) と登録の時刻を返す。cwd を名乗っていない run の owner が "cwd" の
//     登録と、登録の時点のエラー (until が過去) は invalid_args で断る
//   - watch_status は、このプロセスが実行している登録を種類と段階付きで返し、無い id は
//     not_found
//   - watch_report の写しが status に出て、終わりの報告で消える
//   - watch_abort は登録を消し、実行している run に watch.stop (reason "abort") を頼む
//   - 同じプロセスの別の run (module の読み込み直し) が名乗ると、その run に watch.start で
//     登録の写しを渡す
//   - module の pipe で名乗っていない接続からは使えない
//   - module_hello のレスポンスは daemon の protocol を含む (module は、agent の登録を送れる daemon
//     かをこれで判断する)
//   - subagent / teammate の watch_run (agent_id 付き) は、record と status に agent_id を持ち、
//     レスポンスにも agent_id を含める。その owner が "session_id" / "cwd" の登録は invalid_args で
//     拒否する
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonObjectSchema, jsonText, parseWith, PROTOCOL_VERSION } from "@ccmsg/protocol";
import {
  type InProcessDaemon,
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
} from "./helpers.ts";

const CLI = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
const SID = "0c000000-0000-4000-8000-0000000000aa";
const LineSchema = jsonText(JsonObjectSchema);
const SPEC = { description: "d", cmd: "date", restart: { every: "5m" } };

type Line = Record<string, unknown>;

/** A module's pipe to `ctx`'s daemon: replies by request_id, and pushes in
 * the order they came, read by one reader. */
function openPipe(ctx: InProcessDaemon) {
  const proc = Bun.spawn([process.execPath, CLI, "sidecar", "pipe"], {
    env: { ...process.env, CCMSG_STATE_DIR: ctx.daemon.paths.stateDir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const waiting = new Map<string, (line: Line) => void>();
  const pushes: Line[] = [];
  const pushWaiters: ((line: Line) => void)[] = [];
  let sent = 0;
  void (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of proc.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      for (;;) {
        const at = buffered.indexOf("\n");
        if (at < 0) break;
        const read = parseWith(LineSchema, buffered.slice(0, at));
        buffered = buffered.slice(at + 1);
        if (!read.ok) continue;
        const line: Line = read.value;
        const id = line.request_id;
        if (typeof id === "string" && waiting.has(id)) {
          waiting.get(id)?.(line);
          waiting.delete(id);
        } else if (line.ev !== undefined) {
          const waiter = pushWaiters.shift();
          if (waiter !== undefined) waiter(line);
          else pushes.push(line);
        }
      }
    }
  })();
  return {
    ask(request: object): Promise<Line> {
      sent += 1;
      const id = `m${String(sent)}`;
      const reply = new Promise<Line>((resolve) => waiting.set(id, resolve));
      void proc.stdin.write(`${JSON.stringify({ ...request, request_id: id })}\n`);
      void proc.stdin.flush();
      return reply;
    },
    nextPush(): Promise<Line> {
      const pushed = pushes.shift();
      if (pushed !== undefined) return Promise.resolve(pushed);
      return new Promise((resolve) => pushWaiters.push(resolve));
    },
    async close(): Promise<void> {
      await proc.stdin.end();
      await proc.exited;
    },
  };
}

async function started() {
  const ctx = await startInProcessDaemon();
  const configDir = path.join(ctx.base, "module-config");
  const startedAt = Date.now();
  fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "sessions", `${String(process.pid)}.json`),
    JSON.stringify({ pid: process.pid, sessionId: SID, cwd: "/tmp", startedAt }),
  );
  const name = (runId: string): object => ({
    op: "module_hello",
    sid: SID,
    protocol: PROTOCOL_VERSION,
    config_dir: configDir,
    run_id: runId,
    started_at: Date.now(),
  });
  return { ctx, startedAt, name };
}

/** The module request inside a `module_request` push. */
const RequestSchema = jsonText(JsonObjectSchema);
function requestOf(push: Line): Line {
  const read = parseWith(RequestSchema, JSON.stringify(push.request));
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value;
}

/** The next `module_request` push of `op`, the daemon's others (the
 * session's facts asked at the name) passed over. */
async function nextRequest(
  pipe: ReturnType<typeof openPipe>,
  op: string,
): Promise<{ push: Line; request: Line }> {
  for (;;) {
    const push = await pipe.nextPush();
    if (push.ev !== "module_request") continue;
    const request = requestOf(push);
    if (request.op === op) return { push, request };
  }
}

describe("the watch's ops", () => {
  test("run, status, report and abort, as the run the pipe named", async () => {
    const { ctx, startedAt, name } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(name("run1"))).ok).toBe(true);
      const run = await pipe.ask({ op: "watch_run", spec: SPEC, cwd: "/w" });
      expect(run).toMatchObject({ ok: true });
      const id = String(run.id);
      const dir = path.join(
        ctx.daemon.paths.stateDir,
        "watch",
        `${String(process.pid)}-${String(startedAt)}`,
      );
      expect(run.dir).toBe(dir);
      expect(JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8"))).toEqual({
        pid: process.pid,
        started_at: startedAt,
      });

      const status = await pipe.ask({ op: "watch_status" });
      expect(status).toMatchObject({
        ok: true,
        watches: [{ id, kind: "every", every: "5m", phase: "waiting", runs: 0, cwd: "/w" }],
      });
      expect(await pipe.ask({ op: "watch_status", id: "nope" })).toMatchObject({
        ok: false,
        error: { code: "not_found" },
      });

      const record = {
        id,
        spec: SPEC,
        registered_at: Number(run.registered_at),
        cwd: "/w",
        dir,
        session_id: SID,
        runs: 2,
        failures: 0,
        fail_noticed: 0,
        last_run: { started_at: 5, ended_at: 6, code: 0, signal: null },
      };
      expect(await pipe.ask({ op: "watch_report", running: [record], ended: [] })).toMatchObject({
        ok: true,
      });
      expect(await pipe.ask({ op: "watch_status", id })).toMatchObject({
        watches: [{ runs: 2, last_run: { exit_code: 0 } }],
      });

      const aborted = pipe.ask({ op: "watch_abort", id });
      const { push, request: stop } = await nextRequest(pipe, "watch.stop");
      expect([push.sid, stop.args]).toEqual([SID, { id, reason: "abort" }]);
      await pipe.ask({
        op: "sidecar_reply",
        reply: { id: stop.id, ok: true, result: { outcome: "stopped" } },
      });
      expect(await aborted).toMatchObject({ ok: true, id });
      expect(await pipe.ask({ op: "watch_status" })).toMatchObject({ watches: [] });
      // The module's report of it, sent before the stop reached it, does not
      // bring it back, and says it was stopped.
      expect(await pipe.ask({ op: "watch_report", running: [record], ended: [] })).toEqual({
        ok: true,
        stopped: [{ id, reason: "abort" }],
        request_id: expect.any(String),
      });
      expect(await pipe.ask({ op: "watch_status" })).toMatchObject({ watches: [] });
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test('an owner "cwd" of a run that named no cwd, and an until passed, are refused', async () => {
    const { ctx, name } = await started();
    const pipe = openPipe(ctx);
    try {
      await pipe.ask(name("run1"));
      expect(
        await pipe.ask({
          op: "watch_run",
          spec: { ...SPEC, owner: "cwd" },
          cwd: "/w",
        }),
      ).toMatchObject({
        ok: false,
        error: {
          code: "invalid_args",
          msg: 'このセッションの cwd を ccmsg が知らないので、owner "cwd" では登録できない',
        },
      });
      expect(
        await pipe.ask({
          op: "watch_run",
          spec: { ...SPEC, lifetime: { until: "2020-01-01T00:00:00Z" } },
          cwd: "/w",
        }),
      ).toMatchObject({ ok: false, error: { code: "invalid_args" } });
      expect(
        await pipe.ask({ op: "watch_report", running: [], ended: [{ id: "w1", reason: "done" }] }),
      ).toMatchObject({ ok: true });
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a run of the same process named after a reload is asked to start each registration", async () => {
    const { ctx, name } = await started();
    const first = openPipe(ctx);
    const second = openPipe(ctx);
    try {
      await first.ask(name("run1"));
      const run = await first.ask({ op: "watch_run", spec: SPEC, cwd: "/w" });
      await first.close();
      expect((await second.ask(name("run2"))).ok).toBe(true);
      const { request: start } = await nextRequest(second, "watch.start");
      expect(start.args).toMatchObject({ record: { id: run.id, spec: SPEC, cwd: "/w" } });
    } finally {
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("the replaced load's report, on its way as the new load named itself, is not taken", async () => {
    const { ctx, name } = await started();
    const old = openPipe(ctx);
    const fresh = openPipe(ctx);
    try {
      await old.ask(name("run1"));
      const run = await old.ask({ op: "watch_run", spec: SPEC, cwd: "/w" });
      expect((await fresh.ask(name("run2"))).ok).toBe(true);
      await nextRequest(fresh, "watch.start");
      const stale = {
        id: run.id,
        spec: SPEC,
        registered_at: Number(run.registered_at),
        cwd: "/w",
        dir: run.dir,
        session_id: SID,
        runs: 7,
        failures: 0,
        fail_noticed: 0,
      };
      expect(await old.ask({ op: "watch_report", running: [stale], ended: [] })).toMatchObject({
        ok: true,
        stopped: [],
      });
      expect(
        await old.ask({ op: "watch_report", running: [], ended: [{ id: run.id, reason: "done" }] }),
      ).toMatchObject({ ok: true });
      expect(await fresh.ask({ op: "watch_status" })).toMatchObject({
        watches: [{ id: run.id, runs: 0 }],
      });
    } finally {
      await old.close();
      await fresh.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("an agent's registration keeps its agent_id; its owner kept past the process is refused", async () => {
    const { ctx, name } = await started();
    const pipe = openPipe(ctx);
    try {
      expect(await pipe.ask(name("run1"))).toMatchObject({ ok: true, protocol: PROTOCOL_VERSION });
      const run = await pipe.ask({ op: "watch_run", spec: SPEC, cwd: "/w", agent_id: "a1" });
      expect(run).toMatchObject({ ok: true, agent_id: "a1" });
      expect(await pipe.ask({ op: "watch_status", id: String(run.id) })).toMatchObject({
        watches: [{ id: run.id, agent_id: "a1", session_id: SID }],
      });
      const main = await pipe.ask({ op: "watch_run", spec: SPEC, cwd: "/w" });
      expect(main).toMatchObject({ ok: true });
      expect(main).not.toHaveProperty("agent_id");
      for (const owner of ["session_id", "cwd"]) {
        expect(
          await pipe.ask({
            op: "watch_run",
            spec: { ...SPEC, owner },
            cwd: "/w",
            agent_id: "a1",
          }),
        ).toMatchObject({
          ok: false,
          error: {
            code: "invalid_args",
            msg: `subagent / teammate の登録の owner に指定できるのは "session_proc" (default) だけ (指定値: "${owner}")。"session_id" と "cwd" はメインセッションだけが指定できる`,
          },
        });
      }
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a connection that is not a module's named pipe cannot use them", async () => {
    const { ctx } = await started();
    const c = await sessionConn(ctx, SID);
    try {
      expect(await c.requestError({ op: "watch_status" })).toMatchObject({
        ok: false,
        error: { code: "bad_request" },
      });
    } finally {
      c.close();
      await stopInProcessDaemon(ctx);
    }
  });
});
