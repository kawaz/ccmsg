// The tool watch's `owner: "cwd"` registrations on modules' pipes (DR-0077
// §8, §17, §18, §20), against the real pipe (`ccmsg sidecar pipe`). The
// first session's process is this test process; each other session's is a
// shell that runs its pipe. Every session has a `sessions/<pid>.json` of its
// own id, written as Claude Code does, and names the same cwd. A round of
// the agents poll is endWatchesOfEndedProcesses; a process ended is its pid
// listed with another start (this process) or gone (a shell whose pipe
// closed). The waits are `handoff_delay` "0ms" (moved when the session
// names itself) and "1h" (not moved while the test runs); the times between
// are the registry's tests' (watch-cwd.test.ts).
//
// 保証内容:
//   - watch_run は owner が "cwd" の登録を、名乗りの所在 (realpath) を属する cwd として受け、
//     実行している run と共に保存する
//   - 同じ cwd の新しいセッションが名乗った時に期限を過ぎていれば、実行している run に
//     watch.stop (reason "moved") を、新しいセッションの run に watch.start (置き場とセッションは
//     新しいもの、実行の回数は 0) を頼み、新しいセッションには watch.note で一覧を足す。
//     元のセッションからの status にも同じ cwd の登録として出る
//   - 期限の前なら移さず、新しいセッションに一覧 (moves_at 付き) を、最終更新が 5 分以内の
//     実行しているセッションに予告を watch.note で足す。新しいセッションが終わると取り消しを足す
//   - 実行しているプロセスが終わると、次の poll の回で同じ cwd の最も新しいセッションへ待たずに
//     watch.start で渡す
//   - daemon を起こし直しても、属する cwd と見つけたセッションが戻り、一覧と予告を繰り返さない
//   - 名乗りの protocol が 2.46 より前の module (message.match / message.buffer を読めない) の run
//     には、移さず何も足さない。2.46 以上の run が名乗ると、そちらへ移る
//   - extends.after が 1 以上で debounce.wait が 0 の登録は、2.49 より前の run には移さず何も足さない。
//     2.49 以上の run が名乗ると、そちらへ移る
//   - 登録ごとの daemon の仕事 (移動の停止と開始、開始し直し) は順に行う。移動元の watch.stop の
//     返事を待つ間に、(a) その登録が abort されたら移動先で開始しない、(b) 次の移動が決まったら
//     前の移動先では開始せず次の移動先で開始する、(c) 移動先が終わって移動元へ戻ったら、移動元へは
//     その watch.stop の返事の後に watch.start を頼む
//   - 予告の判定は、実行しているセッションの last_activity_at が分かるまで (daemon の起動の後の
//     transcript の読み込みが終わるまで) 保留し、分かった後の poll の回で予告を足す
//   - 書けなかった一覧は、次の poll の回に足し直す
//   - 同じ cwd の他のセッションは、他のセッションが実行している登録を status で見て、abort で
//     止められる (実行しているセッションに watch.stop の reason "abort")。待機の登録も見て消せる
//   - セッションの cwd は、そのセッションの hello のうち cwd を名乗った最後のもの (peers と同じ)。
//     module が cwd なしで名乗り、その後に `ccmsg sidecar begin` の hello が cwd を名乗ると、
//     module が名乗り直さなくても、(a) owner "cwd" の登録を受ける、(b) 同じ cwd の登録が poll の
//     回を待たずに移る、(c) 同じ cwd の登録が status と abort の範囲に入る。hello の前は、
//     登録を断り、移さず、範囲に入れない
//   - 同じセッションの 2 つのプロセスが別の cwd を名乗ったら、後に名乗った cwd が両方の cwd になる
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
import { processStartedAt } from "../src/process-info.ts";
import { endWatchesOfEndedProcesses } from "../src/server.ts";
import {
  type InProcessDaemon,
  startInProcessDaemon,
  stopInProcessDaemon,
  testHomeEnv,
  testProcessEnv,
} from "./helpers.ts";

const CLI = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
const S1 = "0c000000-0000-4000-8000-0000000000c1";
const S2 = "0c000000-0000-4000-8000-0000000000c2";
const S3 = "0c000000-0000-4000-8000-0000000000c3";
const LineSchema = jsonText(JsonObjectSchema);

function specOf(delay: string): WatchSpec {
  return {
    description: "d",
    cmd: "date",
    restart: { every: "5m" },
    owner: "cwd",
    lifetime: { handoff_delay: delay },
  };
}

type Line = Record<string, unknown>;

function lineOf(value: unknown): Line {
  const read = parseWith(LineSchema, JSON.stringify(value));
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value;
}

/** What a module answers the daemon's watch requests with. */
const OUTCOMES: Record<string, string> = {
  "watch.start": "started",
  "watch.stop": "stopped",
  "watch.note": "appended",
};

/** A module's pipe to the daemon at `stateDir`, run by this process or
 * (`viaShell`) by a shell. The daemon's watch requests are answered as a
 * module does and kept, in order, as `{ op, args }`; the answers to the ops
 * of `hold` wait for `release()`. */
function openPipe(stateDir: string, options: { viaShell?: boolean; hold?: string[] } = {}) {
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
  const requests: Line[] = [];
  const held: (() => Promise<Line>)[] = [];
  const watchers: { until: (requests: Line[]) => boolean; done: () => void }[] = [];
  let sent = 0;
  const ask = (request: object): Promise<Line> => {
    sent += 1;
    const id = `m${String(sent)}`;
    const reply = new Promise<Line>((resolve) => waiting.set(id, resolve));
    void proc.stdin.write(`${JSON.stringify({ ...request, request_id: id })}\n`);
    void proc.stdin.flush();
    return reply;
  };
  const took = (request: Line): void => {
    requests.push(request);
    for (const watcher of watchers.splice(0)) {
      if (watcher.until(requests)) watcher.done();
      else watchers.push(watcher);
    }
  };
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
          continue;
        }
        if (line.ev !== "module_request") continue;
        const request = lineOf(line.request);
        const op = String(request.op);
        const outcome = OUTCOMES[op];
        if (outcome === undefined) continue;
        const answer = (): Promise<Line> =>
          ask({ op: "sidecar_reply", reply: { id: request.id, ok: true, result: { outcome } } });
        if (options.hold?.includes(op) === true) held.push(answer);
        else void answer();
        took({ op, args: lineOf(request.args) });
      }
    }
  })();
  return {
    pid: proc.pid,
    ask,
    requests,
    /** Answer what was held, and stop holding. */
    async release(): Promise<void> {
      options.hold?.splice(0);
      for (const answer of held.splice(0)) await answer();
    },
    /** Once the requests kept hold `count` of `op`: those of `op`. */
    async nextOf(op: string, count = 1): Promise<Line[]> {
      const of = (all: Line[]): Line[] => all.filter((r) => r.op === op);
      if (of(requests).length < count) {
        await new Promise<void>((resolve) => {
          watchers.push({ until: (all) => of(all).length >= count, done: resolve });
        });
      }
      return of(requests).map((r) => lineOf(r.args));
    },
    async close(): Promise<void> {
      await proc.stdin.end();
      await proc.exited;
    },
  };
}
type Pipe = ReturnType<typeof openPipe>;

/** The sessions' records in a config dir of `base`, and the cwd they all
 * name (a directory of `base`, and its realpath, as the daemon reads it). */
function sessions(base: string) {
  const configDir = path.join(base, "module-config");
  fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
  const cwd = path.join(base, "work");
  fs.mkdirSync(cwd, { recursive: true });
  /** Write process `pid`'s record of session `sid`, its start no earlier
   * than `after` + 1 ms (as Claude Code writes it, after the process
   * started): the start. */
  const write = (pid: number, sid: string, after = 0): number => {
    const startedAt = Math.max(Date.now(), after + 1);
    fs.writeFileSync(
      path.join(configDir, "sessions", `${String(pid)}.json`),
      JSON.stringify({ pid, sessionId: sid, cwd, startedAt }),
    );
    return startedAt;
  };
  /** This process's record of session `sid`, its start the kernel's (well
   * before the test's registrations): the start. */
  const writeThis = (sid: string): number => {
    const startedAt = processStartedAt(process.pid);
    if (startedAt === undefined) throw new Error("this process's start is not read");
    fs.writeFileSync(
      path.join(configDir, "sessions", `${String(process.pid)}.json`),
      JSON.stringify({ pid: process.pid, sessionId: sid, cwd, startedAt }),
    );
    return startedAt;
  };
  const name = (sid: string, runId: string, protocol: object = PROTOCOL_VERSION): object => ({
    op: "module_hello",
    sid,
    protocol,
    config_dir: configDir,
    cwd,
    run_id: runId,
    started_at: Date.now(),
  });
  /** `name` with no cwd: the name of a module whose session's state file is
   * not written yet. */
  const nameWithoutCwd = (sid: string, runId: string): object => ({
    op: "module_hello",
    sid,
    protocol: PROTOCOL_VERSION,
    config_dir: configDir,
    run_id: runId,
    started_at: Date.now(),
  });
  return { configDir, cwd, place: fs.realpathSync(cwd), write, writeThis, name, nameWithoutCwd };
}

function dirOf(ctx: InProcessDaemon, pid: number, startedAt: number): string {
  return path.join(ctx.daemon.paths.stateDir, "watch", `${String(pid)}-${String(startedAt)}`);
}

function savedOf(ctx: InProcessDaemon): Line {
  return lineOf(
    JSON.parse(
      fs.readFileSync(path.join(ctx.daemon.paths.stateDir, "watch", "registrations.json"), "utf8"),
    ),
  );
}

/** Run `ccmsg sidecar begin` for session `sid` in `cwd`, as its module does
 * at its start beside the pipe: resolves once its hello was served. */
async function begin(ctx: InProcessDaemon, sid: string, cwd: string): Promise<void> {
  const { stateDir, dataDir, configDir } = ctx.daemon.paths;
  const proc = Bun.spawn([process.execPath, CLI, "sidecar", "begin", "--sid", sid, "--cwd", cwd], {
    env: {
      ...testProcessEnv(),
      ...testHomeEnv(dataDir),
      CCMSG_STATE_DIR: stateDir,
      CCMSG_DATA_DIR: dataDir,
      CCMSG_CONFIG_DIR: configDir,
    },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const said = await new Response(proc.stderr).text();
  expect([await proc.exited, said]).toEqual([0, ""]);
}

/** Make session `sid`'s agent one that worked just now (`last_activity_at`). */
function worked(ctx: InProcessDaemon, sid: string): void {
  const entry = ctx.daemon.sessions.get(sid);
  if (entry === undefined) throw new Error(`no session ${sid}`);
  entry.lastActivityAt = new Date().toISOString();
}

async function register(pipe: Pipe, cwd: string, delay: string): Promise<string> {
  const run = await pipe.ask({ op: "watch_run", spec: specOf(delay), cwd });
  expect(run).toMatchObject({ ok: true });
  return String(run.id);
}

describe('owner "cwd"', () => {
  test("moved to a new session of the cwd past its wait: stopped in the old one, started in the new, which is shown the list", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    const firstStart = s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      expect((await first.ask(s.name(S1, "a1"))).ok).toBe(true);
      const id = await register(first, s.cwd, "0ms");
      expect(savedOf(ctx)).toMatchObject({
        watches: [
          {
            record: { id, session_id: S1, dir: dirOf(ctx, process.pid, firstStart) },
            runner: { pid: process.pid, sid: S1, run_id: "a1" },
            handoff: {
              cwd: s.place,
              seen: [{ pid: process.pid, sid: S1, listed: true, told: false }],
            },
          },
        ],
      });

      const secondStart = s.write(second.pid, S2);
      expect((await second.ask(s.name(S2, "b1"))).ok).toBe(true);
      const [stop] = await first.nextOf("watch.stop");
      expect(stop).toEqual({ id, reason: "moved" });
      const [start] = await second.nextOf("watch.start");
      expect(start).toMatchObject({
        record: { id, session_id: S2, runs: 0, dir: dirOf(ctx, second.pid, secondStart) },
      });
      const [list] = await second.nextOf("watch.note");
      expect(String(list?.text)).toStartWith('{"tool":"ccmsg_watch","type":"cwd_list",');
      expect(String(list?.text)).toContain(`"id":"${id}"`);
      expect(first.requests.map((r) => r.op)).toEqual(["watch.stop"]);
      expect(savedOf(ctx)).toMatchObject({
        watches: [{ record: { id }, runner: { pid: second.pid, run_id: "b1" } }],
        stopped: [{ id, pid: process.pid, reason: "moved" }],
      });
      // Both sessions of the cwd see it.
      expect(await second.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id }] });
      expect(await first.ask({ op: "watch_status" })).toMatchObject({
        watches: [{ id, session_id: S2 }],
      });
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("before its wait: the new session is shown when it moves, the one that runs it told ahead, and told it is off when the new session ends", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "1h");
      worked(ctx, S1);
      s.write(second.pid, S2);
      await second.ask(s.name(S2, "b1"));
      const [ahead] = await first.nextOf("watch.note");
      expect(String(ahead?.text)).toStartWith('{"tool":"ccmsg_watch","type":"move_ahead",');
      expect(String(ahead?.text)).toContain(`"to":"${S2}"`);
      const [list] = await second.nextOf("watch.note");
      expect(String(list?.text)).toContain('"moves_at":');
      expect(second.requests.map((r) => r.op)).toEqual(["watch.note"]);
      expect(ctx.daemon.watches.get(id)?.runner.sid).toBe(S1);

      // The new session ends before its time: the move is off.
      await second.close();
      endWatchesOfEndedProcesses(ctx.daemon, []);
      const [, off] = await first.nextOf("watch.note", 2);
      expect(String(off?.text)).toStartWith('{"tool":"ccmsg_watch","type":"move_off",');
      expect(ctx.daemon.watches.get(id)?.runner.sid).toBe(S1);
      expect(first.requests.map((r) => r.op)).toEqual(["watch.note", "watch.note"]);
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("the end of the process that runs it gives it at once to the newest session of the cwd", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    const firstStart = s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    const third = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "1h");
      const secondStart = s.write(second.pid, S2);
      await second.ask(s.name(S2, "b1"));
      const thirdStart = s.write(third.pid, S3, secondStart);
      await third.ask(s.name(S3, "c1"));
      await second.nextOf("watch.note");
      await third.nextOf("watch.note");
      await first.close();
      endWatchesOfEndedProcesses(ctx.daemon, [
        {
          pid: process.pid,
          startedAt: firstStart + 1,
        },
      ]);
      const [start] = await third.nextOf("watch.start");
      expect(start).toMatchObject({
        record: { id, session_id: S3, dir: dirOf(ctx, third.pid, thirdStart) },
      });
      expect(second.requests.map((r) => r.op)).toEqual(["watch.note"]);
    } finally {
      await first.close();
      await second.close();
      await third.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a daemon started again keeps where it belongs and the sessions found, and says nothing again", async () => {
    const before = await startInProcessDaemon();
    const s = sessions(before.base);
    s.writeThis(S1);
    const a = openPipe(before.daemon.paths.stateDir);
    const b = openPipe(before.daemon.paths.stateDir, { viaShell: true });
    let id: string;
    try {
      await a.ask(s.name(S1, "a1"));
      id = await register(a, s.cwd, "1h");
      s.write(b.pid, S2);
      await b.ask(s.name(S2, "b1"));
      await b.nextOf("watch.note");
    } finally {
      await a.close();
      await b.close();
      await stopInProcessDaemon(before, { keepBase: true });
    }
    const ctx = await startInProcessDaemon({ base: before.base });
    const again = openPipe(ctx.daemon.paths.stateDir);
    try {
      const handoff = ctx.daemon.watches.get(id)?.handoff;
      expect(handoff?.cwd).toBe(s.place);
      expect(handoff?.seen.map((seen) => [seen.owner.pid, seen.sid, seen.told])).toEqual([
        [process.pid, S1, false],
        [b.pid, S2, false],
      ]);
      // The first names itself again as the same run: it goes on with it,
      // and is told nothing again.
      await again.ask(s.name(S1, "a1"));
      expect(await again.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id }] });
      expect(ctx.daemon.watches.get(id)?.runner.sid).toBe(S1);
      expect(again.requests).toEqual([]);
    } finally {
      await again.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a run of a module before 2.46 is given nothing and told nothing; one of 2.46 takes it", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    const firstStart = s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const old = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    const third = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "0ms");
      s.write(old.pid, S2);
      expect((await old.ask(s.name(S2, "b1", { major: 2, minor: 45 }))).ok).toBe(true);
      // The first process ends: nothing goes to the older module's run.
      await first.close();
      endWatchesOfEndedProcesses(ctx.daemon, [
        {
          pid: process.pid,
          startedAt: firstStart + 1,
        },
      ]);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      expect(ctx.daemon.watches.ofCwd(s.place)).toMatchObject([{ record: { id } }]);
      const thirdStart = s.write(third.pid, S3);
      await third.ask(s.name(S3, "c1"));
      const [start] = await third.nextOf("watch.start");
      expect(start).toMatchObject({
        record: { id, session_id: S3, dir: dirOf(ctx, third.pid, thirdStart) },
      });
      await third.nextOf("watch.note");
      endWatchesOfEndedProcesses(ctx.daemon, []);
      expect(old.requests).toEqual([]);
    } finally {
      await first.close();
      await old.close();
      await third.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("one with after and no debounce wait is given nothing to a run of 2.48, and moves to one of 2.49", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    const firstStart = s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const old = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    const third = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const spec: WatchSpec = {
        ...specOf("0ms"),
        message: { boundary: "line", match: { patterns: ["E"], extends: { after: 1 } } },
      };
      const run = await first.ask({ op: "watch_run", spec, cwd: s.cwd });
      expect(run).toMatchObject({ ok: true });
      const id = String(run.id);
      s.write(old.pid, S2);
      expect((await old.ask(s.name(S2, "b1", { major: 2, minor: 48 }))).ok).toBe(true);
      await first.close();
      endWatchesOfEndedProcesses(ctx.daemon, [{ pid: process.pid, startedAt: firstStart + 1 }]);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      expect(ctx.daemon.watches.ofCwd(s.place)).toMatchObject([{ record: { id } }]);
      const thirdStart = s.write(third.pid, S3);
      await third.ask(s.name(S3, "c1", { major: 2, minor: 49 }));
      const [start] = await third.nextOf("watch.start");
      expect(start).toMatchObject({
        record: { id, session_id: S3, dir: dirOf(ctx, third.pid, thirdStart) },
      });
      await third.nextOf("watch.note");
      endWatchesOfEndedProcesses(ctx.daemon, []);
      expect(old.requests).toEqual([]);
    } finally {
      await first.close();
      await old.close();
      await third.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("another session of the cwd sees one it does not run, and stops it in the session that runs it", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "1h");
      s.write(second.pid, S2);
      await second.ask(s.name(S2, "b1"));
      expect(await second.ask({ op: "watch_status" })).toMatchObject({
        watches: [{ id, session_id: S1 }],
      });
      expect(await second.ask({ op: "watch_abort", id })).toMatchObject({ ok: true, id });
      const [stop] = await first.nextOf("watch.stop");
      expect(stop).toEqual({ id, reason: "abort" });
      expect(await first.ask({ op: "watch_status" })).toMatchObject({ watches: [] });
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("parked with no session of the cwd, another session of it lists it and stops it", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    const firstStart = s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const other = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "1h");
      await first.close();
      endWatchesOfEndedProcesses(ctx.daemon, [
        {
          pid: process.pid,
          startedAt: firstStart + 1,
        },
      ]);
      expect(savedOf(ctx)).toMatchObject({ watches: [{ record: { id } }] });
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
      expect(ctx.daemon.watches.ofCwd(s.place)).toMatchObject([{ record: { id } }]);
      // A session of the cwd whose module is before 2.46 names itself: it
      // may see and stop the parked one, which no run takes.
      s.write(other.pid, S2);
      expect((await other.ask(s.name(S2, "b1", { major: 2, minor: 45 }))).ok).toBe(true);
      expect(await other.ask({ op: "watch_status" })).toMatchObject({ watches: [{ id }] });
      expect(await other.ask({ op: "watch_abort", id })).toMatchObject({ ok: true, id });
      expect(await other.ask({ op: "watch_status" })).toMatchObject({ watches: [] });
      expect(savedOf(ctx)).toMatchObject({ watches: [] });
    } finally {
      await first.close();
      await other.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("the work on a registration in turn, and the words of its moves", () => {
  test("aborted while the stop of its move waits, it is not started where it moved", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir, { hold: ["watch.stop"] });
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "0ms");
      s.write(second.pid, S2);
      await second.ask(s.name(S2, "b1"));
      expect(await first.nextOf("watch.stop")).toEqual([{ id, reason: "moved" }]);
      expect(await second.ask({ op: "watch_abort", id })).toMatchObject({ ok: true, id });
      await first.release();
      // What the answer let go is written before these are answered.
      await first.ask({ op: "watch_status" });
      expect(await second.ask({ op: "watch_status" })).toMatchObject({ watches: [] });
      expect(second.requests.map((r) => r.op)).not.toContain("watch.start");
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("moved on while the stop of its move waits, it is started only where it moved last", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir, { hold: ["watch.stop"] });
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    const third = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "0ms");
      const secondStart = s.write(second.pid, S2);
      await second.ask(s.name(S2, "b1"));
      await first.nextOf("watch.stop");
      s.write(third.pid, S3, secondStart);
      await third.ask(s.name(S3, "c1"));
      await first.release();
      const [start] = await third.nextOf("watch.start");
      expect(start).toMatchObject({ record: { id, session_id: S3 } });
      await first.ask({ op: "watch_status" });
      await second.ask({ op: "watch_status" });
      expect(second.requests.map((r) => r.op)).not.toContain("watch.start");
    } finally {
      await first.close();
      await second.close();
      await third.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("given back to the process it left while the stop there waits, it is started there after that stop", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir, { hold: ["watch.stop"] });
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "0ms");
      s.write(second.pid, S2);
      await second.ask(s.name(S2, "b1"));
      await first.nextOf("watch.stop");
      // The session it moved to ends: it goes back to the first.
      await second.close();
      endWatchesOfEndedProcesses(ctx.daemon, []);
      await first.ask({ op: "watch_status" });
      expect(first.requests.map((r) => r.op)).toEqual(["watch.stop"]);
      await first.release();
      const [start] = await first.nextOf("watch.start");
      expect(start).toMatchObject({ record: { id, session_id: S1 } });
      expect(first.requests.map((r) => r.op)).toEqual(["watch.stop", "watch.start"]);
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("the word ahead waits for the last activity of the session that runs it to be read", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const project = path.join(s.configDir, "projects", "p");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(
      path.join(project, `${S1}.jsonl`),
      `${JSON.stringify({ type: "user", timestamp: new Date().toISOString() })}\n`,
    );
    // The reads of transcripts wait, as after the daemon started again.
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    void ctx.daemon.transcriptFactsReads(() => gate);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      await register(first, s.cwd, "1h");
      s.write(second.pid, S2);
      await second.ask(s.name(S2, "b1"));
      await second.nextOf("watch.note");
      await first.ask({ op: "watch_status" });
      expect(first.requests).toEqual([]);
      open();
      await ctx.daemon.transcriptFactsReads(async () => {});
      endWatchesOfEndedProcesses(ctx.daemon, []);
      const [ahead] = await first.nextOf("watch.note");
      expect(String(ahead?.text)).toStartWith('{"tool":"ccmsg_watch","type":"move_ahead",');
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a list not written is added at the next round of the poll", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "1h");
      let drop = true;
      ctx.daemon.dropPipeWrite = (line) => {
        if (!drop || !line.includes('"watch.note"')) return false;
        drop = false;
        return true;
      };
      s.write(second.pid, S2);
      await second.ask(s.name(S2, "b1"));
      expect(drop).toBe(false);
      endWatchesOfEndedProcesses(ctx.daemon, []);
      const notes = await second.nextOf("watch.note");
      expect(notes).toHaveLength(1);
      expect(String(notes[0]?.text)).toContain(`"id":"${id}"`);
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

// A new session's module names itself before `ccmsg sidecar begin`, which runs
// beside it, wrote the session's state file: the name says no cwd, and the
// begin's hello, on a connection of its own, says it (DR-0071 Q4).
describe("a session whose module named itself without a cwd, and whose begin says it after", () => {
  test('registers an owner "cwd" one once the begin said the cwd, and is refused before', async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    try {
      expect(await first.ask(s.nameWithoutCwd(S1, "a1"))).toMatchObject({ ok: true });
      expect(await first.ask({ op: "watch_run", spec: specOf("1h"), cwd: s.cwd })).toMatchObject({
        ok: false,
        error: { code: "invalid_args" },
      });
      expect(ctx.daemon.watches.ofCwd(s.place)).toEqual([]);

      await begin(ctx, S1, s.cwd);
      const id = await register(first, s.cwd, "1h");
      expect(savedOf(ctx)).toMatchObject({
        watches: [
          {
            record: { id, session_id: S1 },
            runner: { pid: process.pid, sid: S1, run_id: "a1" },
            handoff: { cwd: s.place, seen: [{ pid: process.pid, sid: S1 }] },
          },
        ],
      });
    } finally {
      await first.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("is moved the cwd's registration by the begin's hello, with no round of the poll", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "0ms");
      s.write(second.pid, S2);
      expect(await second.ask(s.nameWithoutCwd(S2, "b1"))).toMatchObject({ ok: true });
      expect(ctx.daemon.watches.get(id)?.runner.sid).toBe(S1);

      await begin(ctx, S2, s.cwd);
      expect(ctx.daemon.watches.get(id)?.runner).toMatchObject({ sid: S2, runId: "b1" });
      expect(await first.nextOf("watch.stop")).toEqual([{ id, reason: "moved" }]);
      const [start] = await second.nextOf("watch.start");
      expect(start).toMatchObject({ record: { id, session_id: S2, runs: 0 } });
      const [list] = await second.nextOf("watch.note");
      expect(String(list?.text)).toStartWith('{"tool":"ccmsg_watch","type":"cwd_list",');
      expect(String(list?.text)).toContain(`"id":"${id}"`);
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("sees and stops the cwd's registrations once the begin said the cwd, and neither before", async () => {
    const ctx = await startInProcessDaemon();
    const s = sessions(ctx.base);
    s.writeThis(S1);
    const first = openPipe(ctx.daemon.paths.stateDir);
    const second = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
    try {
      await first.ask(s.name(S1, "a1"));
      const id = await register(first, s.cwd, "1h");
      s.write(second.pid, S2);
      await second.ask(s.nameWithoutCwd(S2, "b1"));
      expect(await second.ask({ op: "watch_status" })).toMatchObject({ ok: true, watches: [] });
      expect(await second.ask({ op: "watch_abort", id })).toMatchObject({
        ok: false,
        error: { code: "not_found" },
      });

      await begin(ctx, S2, s.cwd);
      expect(await second.ask({ op: "watch_status" })).toMatchObject({
        watches: [{ id, session_id: S1 }],
      });
      expect(await second.ask({ op: "watch_abort", id })).toMatchObject({ ok: true, id });
      expect(await first.nextOf("watch.stop")).toEqual([{ id, reason: "abort" }]);
      expect(ctx.daemon.watches.get(id)).toBeUndefined();
    } finally {
      await first.close();
      await second.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

test("two processes of one session that name different cwds are both at the one named last", async () => {
  const ctx = await startInProcessDaemon();
  const s = sessions(ctx.base);
  const other = path.join(ctx.base, "other");
  fs.mkdirSync(other);
  s.writeThis(S1);
  const first = openPipe(ctx.daemon.paths.stateDir);
  const later = openPipe(ctx.daemon.paths.stateDir, { viaShell: true });
  try {
    await first.ask(s.name(S1, "a1"));
    s.write(later.pid, S1);
    expect(await later.ask({ ...s.name(S1, "b1"), cwd: other })).toMatchObject({ ok: true });
    const id = await register(first, s.cwd, "1h");
    const place = fs.realpathSync(other);
    expect(ctx.daemon.sessions.get(S1)?.meta.cwd).toBe(place);
    expect(ctx.daemon.watches.get(id)?.handoff?.cwd).toBe(place);
  } finally {
    await first.close();
    await later.close();
    await stopInProcessDaemon(ctx);
  }
});
