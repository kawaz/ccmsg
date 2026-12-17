// The tool watch's `owner: "session_id"` registrations on modules' pipes
// (DR-0077 §9, §17, §18), against the real pipe (`ccmsg sidecar pipe`). The
// first process of the session is this test process; the second is a shell
// that runs its pipe, so the pipe's parent is another process. Both have a
// `sessions/<pid>.json` of the same session, written as Claude Code does.
// That a process ended is told the daemon as one round of the agents poll
// does (endWatchesOfEndedProcesses): its pid listed with another start.
//
// 保証内容:
//   - watch_run は owner が "session_id" の登録を受け、実行している run と共に state dir に保存する
//   - 同じ session id の 2 つ目のプロセスからの watch_run / watch_abort / watch_status は、
//     別のプロセスが実行している旨の conflict で断る
//   - 1 つ目のプロセスの中継プロセスの接続が切れても、生きている間は登録は 2 つ目へ移らない
//   - 1 つ目のプロセスが終わると、2 つ目のプロセスの run に watch.start で登録を渡し (出力の
//     ファイルの置き場は 2 つ目のプロセスのもの)、2 つ目からの呼び出しを受ける
//   - daemon を起こし直しても保存した登録が戻る: 同じ run の名乗り直しでは移らず、2 つ目の
//     プロセスは断られ、1 つ目が終わったら 2 つ目へ渡る
//   - 実行していたプロセスが終わった後に resume したプロセスは、名乗った時に登録を受け取る
//   - 読み込み直しの run に watch.start を書けなかった "session_proc" の登録 (待機に戻したもの) は、
//     次の poll の回でそのプロセスの今の run に watch.start で渡し直される
//   - watch.start を書けなかった "session_id" の登録 (daemon の dropPipeWrite で書き込みを失敗させる) は、
//     そのプロセスが生きている間は他のプロセスに渡らず (他のプロセスは断られ続ける)、次の poll で
//     同じプロセスの今の run に渡り、そのプロセスが終わったら他のプロセスに渡る
//   - daemon を起こし直した後、"session_proc" の登録だけを持つプロセスより先に名乗った同じセッションの
//     他のプロセスの watch_run は断られ、持つプロセスが終わったら受ける
//   - module の読み込み直しで置き換えられた run の watch_run / watch_status は断られる
//   - 名乗りの protocol が 2.46 より前の module (message.match / message.buffer を読めない) の run
//     には、セッションの待機の登録を渡さない。2.46 以上の run が名乗ると、そちらへ渡す
//   - 同じプロセスの module が 2.46 より前の版に読み込み直されても、前の run の登録をその run に
//     渡さず (watch.start を書かない)、2.46 以上の run が名乗ると watch.start で渡す
//   - subagent / teammate の登録 (agent_id) は、同じプロセスで 2.53 より前の版にリロードされた
//     run に渡さず、2.53 以上の run が module_hello を送ると agent_id を含めて watch.start で渡す
//   - extends.after が 1 以上で debounce.wait が 0 の登録は、2.49 より前の run には (他のプロセスでも
//     同じプロセスの読み込み直しでも) 渡さず、2.49 以上の run が名乗ると渡す
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  JsonObjectSchema,
  jsonText,
  parseWith,
  PROTOCOL_VERSION,
  type WatchSpec,
} from "@ccmsg/protocol";
import { endWatchesOfEndedProcesses } from "../src/server.ts";
import { type InProcessDaemon, startInProcessDaemon, stopInProcessDaemon } from "./helpers.ts";

const CLI = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
const SID = "0c000000-0000-4000-8000-0000000000bb";
const LineSchema = jsonText(JsonObjectSchema);
const SPEC: WatchSpec = {
  description: "d",
  cmd: "date",
  restart: { every: "5m" },
  owner: "session_id",
};

type Line = Record<string, unknown>;

/** A module's pipe to the daemon at `stateDir`: run by this process, or
 * (`viaShell`) by a shell, which is then the pipe's parent process. */
function openPipe(stateDir: string, options: { viaShell?: boolean } = {}) {
  const argv = [process.execPath, CLI, "sidecar", "pipe"];
  const proc = Bun.spawn(
    options.viaShell === true ? ["/bin/sh", "-c", '"$@"; exit 0', "sh", ...argv] : argv,
    {
      env: { ...process.env, CCMSG_STATE_DIR: stateDir },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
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
    pid: proc.pid,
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
type Pipe = ReturnType<typeof openPipe>;

/** The session's two processes' records in a config dir of `base`: this
 * process's now, a shell's when its pipe is opened. */
function sessionFiles(base: string) {
  const configDir = path.join(base, "module-config");
  fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
  const write = (pid: number): number => {
    const startedAt = Date.now();
    fs.writeFileSync(
      path.join(configDir, "sessions", `${String(pid)}.json`),
      JSON.stringify({ pid, sessionId: SID, cwd: "/tmp", startedAt }),
    );
    return startedAt;
  };
  const name = (runId: string, protocol: object = PROTOCOL_VERSION): object => ({
    op: "module_hello",
    sid: SID,
    protocol,
    config_dir: configDir,
    run_id: runId,
    started_at: Date.now(),
  });
  return { configDir, write, name };
}

/** The `module_request` push of `op` next on `pipe`, answered `outcome`. */
async function answerNext(pipe: Pipe, op: string, outcome: string): Promise<Line> {
  for (;;) {
    const push = await pipe.nextPush();
    if (push.ev !== "module_request") continue;
    const read = parseWith(LineSchema, JSON.stringify(push.request));
    if (!read.ok || read.value.op !== op) continue;
    const request = read.value;
    await pipe.ask({
      op: "sidecar_reply",
      reply: { id: request.id, ok: true, result: { outcome } },
    });
    const args = parseWith(LineSchema, JSON.stringify(request.args));
    if (!args.ok) throw new Error(args.failure.summary);
    return args.value;
  }
}

/** One round of the agents poll that finds this process (the first of the
 * session) ended: its pid listed with another start. */
function firstEnded(ctx: InProcessDaemon, startedAt: number): void {
  endWatchesOfEndedProcesses(ctx.daemon, [{ pid: process.pid, startedAt: startedAt + 1 }]);
}

function dirOf(ctx: InProcessDaemon, pid: number, startedAt: number): string {
  return path.join(ctx.daemon.paths.stateDir, "watch", `${String(pid)}-${String(startedAt)}`);
}

function savedOf(ctx: InProcessDaemon): Line {
  const read = parseWith(
    LineSchema,
    fs.readFileSync(path.join(ctx.daemon.paths.stateDir, "watch", "registrations.json"), "utf8"),
  );
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value;
}

const CONFLICT = { ok: false, error: { code: "conflict" } };

describe('owner "session_id"', () => {
  test("saved, refused to the second process, moved to it when the first ends", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    const firstStart = files.write(process.pid);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      expect((await first.ask(files.name("a1"))).ok).toBe(true);
      const run = await first.ask({ op: "watch_run", spec: SPEC, cwd: "/w" });
      expect(run).toMatchObject({ ok: true, dir: dirOf(ctx, process.pid, firstStart) });
      const id = String(run.id);
      expect(savedOf(ctx)).toMatchObject({
        watches: [
          {
            record: { id, spec: SPEC, session_id: SID },
            runner: { pid: process.pid, started_at: firstStart, sid: SID, run_id: "a1" },
          },
        ],
        stopped: [],
      });

      const secondStart = files.write(second.pid);
      expect((await second.ask(files.name("b1"))).ok).toBe(true);
      const refused = await second.ask({ op: "watch_run", spec: SPEC, cwd: "/w" });
      expect(refused).toMatchObject(CONFLICT);
      expect(JSON.stringify(refused)).toContain(
        `同じセッションの watch の登録を別のプロセス (pid ${String(process.pid)}) が実行している`,
      );
      expect(await second.ask({ op: "watch_status" })).toMatchObject(CONFLICT);
      expect(await second.ask({ op: "watch_abort", id })).toMatchObject(CONFLICT);
      expect(await first.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id }] });

      // The first process's pipe closes (its pipe opened again, the
      // daemon stopping): the process lives, so nothing moves.
      await first.close();
      endWatchesOfEndedProcesses(ctx.daemon, [{ pid: process.pid, startedAt: firstStart }]);
      expect(ctx.daemon.watches.get(id)?.runner.owner.pid).toBe(process.pid);
      expect(await second.ask({ op: "watch_status" })).toMatchObject(CONFLICT);

      // The first process ends: the second is asked to start it.
      firstEnded(ctx, firstStart);
      const start = await answerNext(second, "watch.start", "started");
      expect(start).toMatchObject({
        record: { id, spec: SPEC, session_id: SID, dir: dirOf(ctx, second.pid, secondStart) },
      });
      expect(fs.existsSync(dirOf(ctx, second.pid, secondStart))).toBe(true);
      expect(await second.ask({ op: "watch_status" })).toMatchObject({
        ok: true,
        watches: [{ id }],
      });
      expect(savedOf(ctx)).toMatchObject({
        watches: [{ record: { id }, runner: { pid: second.pid, run_id: "b1" } }],
      });
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a daemon started again holds what was saved", async () => {
    const first = await startInProcessDaemon();
    const files = sessionFiles(first.base);
    const firstStart = files.write(process.pid);
    const before = openPipe(first.daemon.paths.stateDir);
    let id: string;
    try {
      await before.ask(files.name("a1"));
      id = String((await before.ask({ op: "watch_run", spec: SPEC, cwd: "/w" })).id);
    } finally {
      await before.close();
      await stopInProcessDaemon(first, { keepBase: true });
    }
    const ctx = await startInProcessDaemon({ base: first.base });
    const again = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      expect(ctx.daemon.watches.get(id)?.record.spec).toEqual(SPEC);
      // The second process names itself before the first: it is refused.
      const secondStart = files.write(second.pid);
      expect((await second.ask(files.name("b1"))).ok).toBe(true);
      expect(await second.ask({ op: "watch_status" })).toMatchObject(CONFLICT);
      // The first names itself again as the same run: it goes on with it.
      expect((await again.ask(files.name("a1"))).ok).toBe(true);
      expect(await again.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id }] });
      expect(ctx.daemon.watches.get(id)?.runner.runId).toBe("a1");
      // It ends: the second takes it.
      firstEnded(ctx, firstStart);
      const start = await answerNext(second, "watch.start", "started");
      expect(start).toMatchObject({ record: { id, dir: dirOf(ctx, second.pid, secondStart) } });
    } finally {
      await again.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a process that resumes the session after its process ended takes it when it names itself", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    const firstStart = files.write(process.pid);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const resumed = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(files.name("a1"));
      const id = String((await first.ask({ op: "watch_run", spec: SPEC, cwd: "/w" })).id);
      await first.close();
      firstEnded(ctx, firstStart);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      expect(savedOf(ctx)).toMatchObject({ watches: [{ record: { id } }] });
      const resumedStart = files.write(resumed.pid);
      expect((await resumed.ask(files.name("r1"))).ok).toBe(true);
      const start = await answerNext(resumed, "watch.start", "started");
      expect(start).toMatchObject({ record: { id, dir: dirOf(ctx, resumed.pid, resumedStart) } });
      expect(await resumed.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id }] });
    } finally {
      await first.close();
      await resumed.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("modules of an earlier protocol", () => {
  test("a run of a module before 2.46 is not given the session's parked registration; one of 2.46 is", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    const firstStart = files.write(process.pid);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const old = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    const fresh = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(files.name("a1"));
      const id = String((await first.ask({ op: "watch_run", spec: SPEC, cwd: "/w" })).id);
      await first.close();
      firstEnded(ctx, firstStart);
      files.write(old.pid);
      expect((await old.ask(files.name("o1", { major: 2, minor: 45 }))).ok).toBe(true);
      // A round of the poll: the parked one is still not given to it.
      endWatchesOfEndedProcesses(ctx.daemon, []);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      const saved = savedOf(ctx);
      expect(saved).toMatchObject({ watches: [{ record: { id } }] });
      expect(JSON.stringify(saved)).not.toContain('"runner"');
      const freshStart = files.write(fresh.pid);
      expect((await fresh.ask(files.name("f1"))).ok).toBe(true);
      const start = await answerNext(fresh, "watch.start", "started");
      expect(start).toMatchObject({ record: { id, dir: dirOf(ctx, fresh.pid, freshStart) } });
    } finally {
      await first.close();
      await old.close();
      await fresh.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("a registration with after and no debounce wait, and modules before 2.49", () => {
  const AFTER: WatchSpec = {
    ...SPEC,
    message: { boundary: "line", match: { patterns: ["E"], extends: { after: 2 } } },
  };

  test("the session's parked one is not given to a run of 2.48; one of 2.49 takes it", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    const firstStart = files.write(process.pid);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const old = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    const fresh = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(files.name("a1"));
      const id = String((await first.ask({ op: "watch_run", spec: AFTER, cwd: "/w" })).id);
      await first.close();
      firstEnded(ctx, firstStart);
      files.write(old.pid);
      expect((await old.ask(files.name("o1", { major: 2, minor: 48 }))).ok).toBe(true);
      endWatchesOfEndedProcesses(ctx.daemon, []);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      const saved = savedOf(ctx);
      expect(saved).toMatchObject({ watches: [{ record: { id } }] });
      expect(JSON.stringify(saved)).not.toContain('"runner"');
      const freshStart = files.write(fresh.pid);
      expect((await fresh.ask(files.name("f1", { major: 2, minor: 49 }))).ok).toBe(true);
      const start = await answerNext(fresh, "watch.start", "started");
      expect(start).toMatchObject({ record: { id, dir: dirOf(ctx, fresh.pid, freshStart) } });
    } finally {
      await first.close();
      await old.close();
      await fresh.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a load of the module again at 2.48 is not given the process's one; a later load of 2.49 is, and 2.48 takes one without after", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    files.write(process.pid);
    const a1 = openPipe(ctx.daemon.paths.stateDir);
    const a2 = openPipe(ctx.daemon.paths.stateDir);
    const a3 = openPipe(ctx.daemon.paths.stateDir);
    try {
      await a1.ask(files.name("a1"));
      const spec: WatchSpec = { ...AFTER, owner: "session_proc" };
      const id = String((await a1.ask({ op: "watch_run", spec, cwd: "/w" })).id);
      const plain: WatchSpec = { description: "p", cmd: "date", restart: { every: "5m" } };
      const plainId = String((await a1.ask({ op: "watch_run", spec: plain, cwd: "/w" })).id);
      expect((await a2.ask(files.name("a2", { major: 2, minor: 48 }))).ok).toBe(true);
      expect(await answerNext(a2, "watch.start", "started")).toMatchObject({
        record: { id: plainId },
      });
      endWatchesOfEndedProcesses(ctx.daemon, []);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      expect(ctx.daemon.watches.get(plainId)?.runner.runId).toBe("a2");
      expect((await a3.ask(files.name("a3", { major: 2, minor: 49 }))).ok).toBe(true);
      const starts = [
        await answerNext(a3, "watch.start", "started"),
        await answerNext(a3, "watch.start", "started"),
      ];
      const started = starts.map((start) =>
        typeof start.record === "object" && start.record !== null && "id" in start.record
          ? start.record.id
          : undefined,
      );
      expect(started).toHaveLength(2);
      expect(started).toContain(id);
      expect(started).toContain(plainId);
      expect(ctx.daemon.watches.get(id)?.runner.runId).toBe("a3");
    } finally {
      await a1.close();
      await a2.close();
      await a3.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("modules of an earlier protocol in the same process", () => {
  test("a load of the module again at a version before 2.46 is not given the process's registrations; a later load of 2.46 is", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    files.write(process.pid);
    const a1 = openPipe(ctx.daemon.paths.stateDir);
    const a2 = openPipe(ctx.daemon.paths.stateDir);
    const a3 = openPipe(ctx.daemon.paths.stateDir);
    try {
      await a1.ask(files.name("a1"));
      const spec: WatchSpec = {
        description: "p",
        cmd: "date",
        restart: { every: "5m" },
        message: { match: { patterns: ["x"] } },
      };
      const id = String((await a1.ask({ op: "watch_run", spec, cwd: "/w" })).id);
      expect((await a2.ask(files.name("a2", { major: 2, minor: 45 }))).ok).toBe(true);
      // A round of the poll changes nothing while the older load is the process's.
      endWatchesOfEndedProcesses(ctx.daemon, []);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      expect(savedOf(ctx)).toMatchObject({
        watches: [{ record: { id }, held_for: { pid: process.pid } }],
      });
      expect((await a3.ask(files.name("a3"))).ok).toBe(true);
      const start = await answerNext(a3, "watch.start", "started");
      expect(start).toMatchObject({ record: { id, spec } });
      expect(ctx.daemon.watches.get(id)?.runner.runId).toBe("a3");
    } finally {
      await a1.close();
      await a2.close();
      await a3.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("an agent's registration and modules before 2.53", () => {
  test("a load again at 2.52 is not given it; a later load of 2.53 is, with its agent_id", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    files.write(process.pid);
    const a1 = openPipe(ctx.daemon.paths.stateDir);
    const a2 = openPipe(ctx.daemon.paths.stateDir);
    const a3 = openPipe(ctx.daemon.paths.stateDir);
    try {
      await a1.ask(files.name("a1"));
      const spec: WatchSpec = { description: "p", cmd: "date", restart: { every: "5m" } };
      const id = String(
        (await a1.ask({ op: "watch_run", spec, cwd: "/w", agent_id: "agent-1" })).id,
      );
      expect((await a2.ask(files.name("a2", { major: 2, minor: 52 }))).ok).toBe(true);
      endWatchesOfEndedProcesses(ctx.daemon, []);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      expect(savedOf(ctx)).toMatchObject({
        watches: [{ record: { id, agent_id: "agent-1" }, held_for: { pid: process.pid } }],
      });
      expect((await a3.ask(files.name("a3"))).ok).toBe(true);
      const start = await answerNext(a3, "watch.start", "started");
      expect(start).toMatchObject({ record: { id, agent_id: "agent-1" } });
      expect(ctx.daemon.watches.get(id)?.runner.runId).toBe("a3");
    } finally {
      await a1.close();
      await a2.close();
      await a3.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

describe('owner "session_proc"', () => {
  test("one whose watch.start could not be written is given again at the next round of the poll", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    const start = files.write(process.pid);
    const before = openPipe(ctx.daemon.paths.stateDir);
    const reloaded = openPipe(ctx.daemon.paths.stateDir);
    try {
      await before.ask(files.name("a1"));
      const spec: WatchSpec = { description: "p", cmd: "date", restart: { every: "5m" } };
      const id = String((await before.ask({ op: "watch_run", spec, cwd: "/w" })).id);
      await before.close();
      expect((await reloaded.ask(files.name("a2"))).ok).toBe(true);
      expect(await answerNext(reloaded, "watch.start", "started")).toMatchObject({
        record: { id },
      });
      // As startMovedWatches does when the request is not written: parked
      // for the process.
      const runner = ctx.daemon.watches.get(id)?.runner;
      if (runner === undefined) throw new Error("not held");
      ctx.daemon.watches.release(runner, id);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      // A round of the poll that finds the process alive gives it again.
      endWatchesOfEndedProcesses(ctx.daemon, [{ pid: process.pid, startedAt: start }]);
      expect(await answerNext(reloaded, "watch.start", "running")).toMatchObject({
        record: { id },
      });
      expect(ctx.daemon.watches.get(id)?.runner.runId).toBe("a2");
      expect(await reloaded.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id }] });
    } finally {
      await before.close();
      await reloaded.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("held for a process, holders after a restart, the current run, and saving again", () => {
  test("a session_id registration whose watch.start was not written waits for its process, then goes on in it, and to the other process only once it ended", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    const firstStart = files.write(process.pid);
    const a1 = openPipe(ctx.daemon.paths.stateDir);
    const a2 = openPipe(ctx.daemon.paths.stateDir);
    const other = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await a1.ask(files.name("a1"));
      const id = String((await a1.ask({ op: "watch_run", spec: SPEC, cwd: "/w" })).id);
      // The next watch.start is not written, as on a pipe that is gone.
      let drop = true;
      ctx.daemon.dropPipeWrite = (line) => {
        if (!drop || !line.includes('"watch.start"')) return false;
        drop = false;
        return true;
      };
      expect((await a2.ask(files.name("a2"))).ok).toBe(true);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      const otherStart = files.write(other.pid);
      expect((await other.ask(files.name("b1"))).ok).toBe(true);
      expect(await other.ask({ op: "watch_status" })).toMatchObject(CONFLICT);
      // A round of the poll with both alive: it goes to this process's run.
      endWatchesOfEndedProcesses(ctx.daemon, [{ pid: process.pid, startedAt: firstStart }]);
      expect(await answerNext(a2, "watch.start", "started")).toMatchObject({
        record: { id, dir: dirOf(ctx, process.pid, firstStart) },
      });
      expect(ctx.daemon.watches.get(id)?.runner.runId).toBe("a2");
      expect(await other.ask({ op: "watch_status" })).toMatchObject(CONFLICT);
      // This process ends: the other takes it.
      firstEnded(ctx, firstStart);
      expect(await answerNext(other, "watch.start", "started")).toMatchObject({
        record: { id, dir: dirOf(ctx, other.pid, otherStart) },
      });
    } finally {
      await a1.close();
      await a2.close();
      await other.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("after a restart, a process with only session_proc registrations holds the session against one that names itself first", async () => {
    const first = await startInProcessDaemon();
    const files = sessionFiles(first.base);
    const firstStart = files.write(process.pid);
    const before = openPipe(first.daemon.paths.stateDir);
    const spec: WatchSpec = { description: "p", cmd: "date", restart: { every: "5m" } };
    let run: Line;
    try {
      await before.ask(files.name("a1"));
      run = await before.ask({ op: "watch_run", spec, cwd: "/w" });
    } finally {
      await before.close();
      await stopInProcessDaemon(first, { keepBase: true });
    }
    const ctx = await startInProcessDaemon({ base: first.base });
    const again = openPipe(ctx.daemon.paths.stateDir);
    const other = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      files.write(other.pid);
      expect((await other.ask(files.name("b1"))).ok).toBe(true);
      expect(await other.ask({ op: "watch_run", spec, cwd: "/w" })).toMatchObject(CONFLICT);
      expect((await again.ask(files.name("a1"))).ok).toBe(true);
      const record = {
        id: run.id,
        spec,
        registered_at: Number(run.registered_at),
        cwd: "/w",
        dir: run.dir,
        session_id: SID,
        runs: 1,
        failures: 0,
        fail_noticed: 0,
      };
      expect(await again.ask({ op: "watch_report", running: [record], ended: [] })).toMatchObject({
        ok: true,
      });
      expect(await again.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id: run.id }] });
      expect(await other.ask({ op: "watch_status" })).toMatchObject(CONFLICT);
      // This process ends: the other may register.
      firstEnded(ctx, firstStart);
      expect(await other.ask({ op: "watch_run", spec, cwd: "/w" })).toMatchObject({ ok: true });
    } finally {
      await again.close();
      await other.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a run replaced by a load of the module again is refused the tool's ops", async () => {
    const ctx = await startInProcessDaemon();
    const files = sessionFiles(ctx.base);
    files.write(process.pid);
    const a1 = openPipe(ctx.daemon.paths.stateDir);
    const a2 = openPipe(ctx.daemon.paths.stateDir);
    try {
      await a1.ask(files.name("a1"));
      await a2.ask(files.name("a2"));
      const spec: WatchSpec = { description: "p", cmd: "date", restart: { every: "5m" } };
      expect(await a1.ask({ op: "watch_run", spec, cwd: "/w" })).toMatchObject(CONFLICT);
      expect(await a1.ask({ op: "watch_status" })).toMatchObject(CONFLICT);
      expect(await a2.ask({ op: "watch_run", spec, cwd: "/w" })).toMatchObject({ ok: true });
    } finally {
      await a1.close();
      await a2.close();
      await stopInProcessDaemon(ctx);
    }
  });
});
