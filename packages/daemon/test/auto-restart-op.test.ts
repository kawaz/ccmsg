// The daemon's own restart of a session left idle on an older version
// (DR-0079), one round of the patrol in a daemon hosted in this process: what
// the daemon hands the patrol (the agents row, the module's facts, the PATH's
// claude), the restart through session_restart's steps, the log, and the last
// restart on the session's status.
//
// The process the restart signals is fakeClaude's, never this test's: the
// daemon signals only a pid whose argv[0] reads as claude's. The round is run
// by the test (`autoRestart.round()`), not by the patrol's timer.
//
// 何を保証するか (各 test の doc comment 参照):
//   - 古く長く止まっているセッションを、prompt を付けず DR-0028 の手順で再起動する。
//     起動コマンドへの依頼者は daemon、model / effort / 名前は今のもの
//   - daemon.log に auto_restart: の行、続いて session_restart: の行が出る
//   - session_status に最後の自動の再起動 (時刻・理由・版) が載る
//   - 起動コマンドの設定が無ければ見送る
//   - module の版は、run が名乗った plugin 名のインストール記録と比べる
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  LaunchCommandInputSchema,
  jsonText,
  parseWith,
  type AgentInfo,
  type CcmsgPluginName,
} from "@ccmsg/protocol";
import {
  assistantMessage,
  assistantRow,
  line,
  userRow,
} from "../../protocol/test/transcript-rows.ts";
import type { CcmsgConfig } from "../src/config.ts";
import { createLoginWatch } from "../src/server.ts";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import {
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
  type InProcessDaemon,
} from "./helpers.ts";

const tmp = perTestTmpDir();
const TARGET = "bbbbbbbb-4444-4333-8444-777777777777";
const HOUR = 60 * 60 * 1000;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

/** A launch command that writes its standard input to `<dir>/input.json`
 * and who asked for the launch (CCMSG_LAUNCH_REQUESTED_BY) to
 * `<dir>/requested-by`, then exits 0. */
function recordingCommand(dir: string): string {
  return writeMockBin(
    path.join(dir, "record-launch"),
    `#!/bin/sh\ncat > ${JSON.stringify(path.join(dir, "input.json"))}\n` +
      `printf '%s' "$CCMSG_LAUNCH_REQUESTED_BY" > ${JSON.stringify(path.join(dir, "requested-by"))}\n`,
  );
}

/** What the daemon has written to its log so far ("" before its first line). */
function daemonLog(ctx: InProcessDaemon): string {
  try {
    return fs.readFileSync(ctx.daemon.paths.log, "utf8");
  } catch {
    return "";
  }
}

/** A process whose argv[0] reads as claude's, standing in for a session's
 * (as session-tool.test.ts's). */
function fakeClaude(): Bun.Subprocess {
  const bin = path.join(tmp("fake-claude-"), "claude");
  fs.symlinkSync(process.execPath, bin);
  const proc = Bun.spawn([bin, "-e", "setTimeout(() => {}, 600_000)"]);
  cleanups.push(() => {
    proc.kill("SIGKILL");
  });
  return proc;
}

/** The config dir of TARGET under the daemon's HOME. */
function targetDir(home: string): string {
  return path.join(home, ".claude-auto-restart");
}

/** Write `sessions/<pid>.json` of TARGET's process `pid` in `dir`, as
 * Claude Code writes it, its status `status`. */
function recordProcess(dir: string, cwd: string, pid: number, status = "idle"): void {
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "sessions", `${String(pid)}.json`),
    JSON.stringify({ pid, sessionId: TARGET, cwd, kind: "interactive", name: "idle-one", status }),
  );
}

/** TARGET's config dir under the daemon's HOME (where a session that is not
 * connected is looked up): its process state file for `pid`, idle, run by
 * Claude Code 2.1.334, and its transcript, started in `cwd`, answering as
 * opus at high. */
function targetConfigDir(home: string, cwd: string, pid: number): string {
  const dir = targetDir(home);
  recordProcess(dir, cwd, pid);
  const project = path.join(dir, "projects", "-w");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(
    path.join(project, `${TARGET}.jsonl`),
    [
      line(userRow({ cwd })),
      line(
        assistantRow({
          cwd,
          effort: "high",
          message: assistantMessage({ model: "claude-opus-5-5" }),
        }),
      ),
    ].join("\n") + "\n",
  );
  return fs.realpathSync(dir);
}

/** A daemon with `config`, whose PATH's claude says 2.1.345 and whose login
 * is none to tell (off macOS, as DR-0074 §6 reads it). */
async function daemon(config: CcmsgConfig): Promise<InProcessDaemon> {
  const ctx = await startInProcessDaemon({ config });
  cleanups.push(() => stopInProcessDaemon(ctx));
  ctx.daemon.claudeUpdateDeps = {
    which: () => "/claude-on-path",
    run: async () => ({ kind: "exited", code: 0, stdout: "2.1.345 (Claude Code)\n", stderr: "" }),
    now: () => Date.now(),
  };
  ctx.daemon.login = createLoginWatch(
    () => ctx.daemon,
    undefined,
    async () => ({ state: "none" }),
  );
  return ctx;
}

/** TARGET live in `ctx`'s daemon as the agents poll and its module would
 * have it: its row (Claude Code 2.1.334, started a day ago), connected with
 * its transcript, and its facts saying the main thread has been idle 7
 * hours. */
async function idleTarget(ctx: InProcessDaemon, pid: number, cwd: string): Promise<void> {
  const config = targetConfigDir(ctx.daemon.home, cwd, pid);
  const row: AgentInfo = {
    pid,
    cwd,
    kind: "interactive",
    startedAt: Date.now() - 24 * HOUR,
    version: "2.1.334",
    sessionId: TARGET,
    name: "idle-one",
    status: "idle",
    config_dir: config,
  };
  ctx.daemon.agentsPoller.cache = { agents: [row], polledAt: new Date().toISOString() };
  const running = await sessionConn(ctx, TARGET, {
    cwd,
    config_dir: config,
    transcript_path: path.join(config, "projects", "-w", `${TARGET}.jsonl`),
  });
  cleanups.push(() => running.close());
  ctx.daemon.sessionFacts.take(TARGET, {
    at: Date.now(),
    turn: { state: "idle", since: Date.now() - 7 * HOUR },
  });
}

function launcherConfig(command: string, root: string): CcmsgConfig {
  return { session_launcher: { launch_command: [command], root_dirs: [root] } };
}

describe("the daemon's own restart (DR-0079)", () => {
  // 何を保証するか: Claude Code が古く 6 時間以上止まっているセッションを、prompt を
  // 付けずに DR-0028 の手順で再起動する (止めてから同じ id で resume)。起動コマンドの
  // 入力は今の model / effort / 名前で prompt を持たず、依頼者は daemon。daemon.log に
  // auto_restart: の行と session_restart: の行が出て、session_status に最後の自動の
  // 再起動が載る。
  test("a stale idle session is restarted with no prompt, logged and shown on its status", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-auto-restart-cwd-"));
    const dir = fs.realpathSync(tmp("ccmsg-auto-restart-"));
    const target = fakeClaude();
    const ctx = await daemon(launcherConfig(recordingCommand(dir), cwd));
    await idleTarget(ctx, target.pid, cwd);
    const before = Date.now();

    await ctx.daemon.autoRestart.round();
    await target.exited;

    const log = daemonLog(ctx);
    const auto = log.indexOf(
      `auto_restart: session_id=${TARGET} reason=claude module=-->- claude=2.1.334->2.1.345 idle_hours=7`,
    );
    const restart = log.indexOf(`session_restart: session_id=${TARGET} pid=${String(target.pid)}`);
    expect(auto).toBeGreaterThanOrEqual(0);
    expect(restart).toBeGreaterThan(auto);

    const input = parseWith(
      jsonText(LaunchCommandInputSchema),
      fs.readFileSync(path.join(dir, "input.json"), "utf8"),
    );
    expect(input).toEqual({
      ok: true,
      value: { cwd, resume: TARGET, model: "opus", effort: "high", name: "idle-one" },
    });
    expect(fs.readFileSync(path.join(dir, "requested-by"), "utf8")).toBe("daemon");

    const user = await userConn(ctx);
    cleanups.push(() => user.close());
    const status = await user.requestOk({ op: "session_status", sid: TARGET });
    const { at, ...shown } = status.auto_restart ?? { at: "" };
    expect(shown).toEqual({ reason: "claude", claude: { from: "2.1.334", to: "2.1.345" } });
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
  });

  // 何を保証するか: 2 つの plugin 名の両方が入っている面で、run が名乗った plugin の
  // 記録の版 (ccmsg-v1 は 0.557.0、ccmsg は 0.500.0) とだけ比べる。同じ版なら、もう一方の
  // 版が新しくても再起動せず、古ければ自分の plugin の版に向けて再起動する。daemon の
  // plugin 名はどちらか一方なので、この表の片側は必ず daemon と違う名前になる
  test.each<[CcmsgPluginName, string, string | undefined]>([
    ["ccmsg-v1", "0.557.0", undefined],
    ["ccmsg-v1", "0.556.0", "0.556.0->0.557.0"],
    ["ccmsg", "0.500.0", undefined],
    ["ccmsg", "0.499.0", "0.499.0->0.500.0"],
  ])("a module of %s at %s: its own plugin's install decides", async (plugin, version, step) => {
    const cwd = fs.realpathSync(tmp("ccmsg-auto-restart-cwd-"));
    const dir = fs.realpathSync(tmp("ccmsg-auto-restart-"));
    const target = fakeClaude();
    const ctx = await daemon(launcherConfig(recordingCommand(dir), cwd));
    // The Claude Code axis is up to date: the module's alone decides.
    ctx.daemon.claudeUpdateDeps = {
      ...ctx.daemon.claudeUpdateDeps,
      run: async () => ({ kind: "exited", code: 0, stdout: "2.1.334 (Claude Code)\n", stderr: "" }),
    };
    await idleTarget(ctx, target.pid, cwd);
    const plugins = path.join(targetDir(ctx.daemon.home), "plugins");
    fs.mkdirSync(plugins, { recursive: true });
    fs.writeFileSync(
      path.join(plugins, "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "ccmsg-v1@ccmsg-v1": [{ scope: "user", version: "0.557.0" }],
          "ccmsg@ccmsg": [{ scope: "user", version: "0.500.0" }],
        },
      }),
    );
    ctx.daemon.sidecarRuns.announce(
      {},
      { sid: TARGET, runId: "run1", startedAt: 1, ccmsgPlugin: plugin, ccmsgVersion: version },
      { pid: target.pid, write: () => true },
    );

    await ctx.daemon.autoRestart.round();
    await Promise.all(ctx.daemon.launches);

    const log = daemonLog(ctx);
    if (step === undefined) {
      expect(log).not.toContain("auto_restart:");
      expect(target.exitCode).toBeNull();
    } else {
      expect(log).toContain(`auto_restart: session_id=${TARGET} reason=module module=${step} `);
      await target.exited;
    }
  });

  // 何を保証するか: 起動コマンドの設定 (session_launcher) が無ければ、その回は見送る
  test("with no launcher the round restarts nothing", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-auto-restart-cwd-"));
    const target = fakeClaude();
    const ctx = await daemon({});
    await idleTarget(ctx, target.pid, cwd);
    await ctx.daemon.autoRestart.round();
    expect(daemonLog(ctx)).not.toContain("auto_restart:");
    expect(target.exitCode).toBeNull();
  });

  // 何を保証するか: 停止の直前に sessions/<pid>.json を読み直し、その sid のプロセスが
  // 2 つあれば (agents の cache が 1 つしか知らなくても) どちらも止めない
  test("a second process of the session found right before the stop stops neither", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-auto-restart-cwd-"));
    const dir = fs.realpathSync(tmp("ccmsg-auto-restart-"));
    const target = fakeClaude();
    const second = fakeClaude();
    const ctx = await daemon(launcherConfig(recordingCommand(dir), cwd));
    await idleTarget(ctx, target.pid, cwd);
    recordProcess(targetDir(ctx.daemon.home), cwd, second.pid);
    await ctx.daemon.autoRestart.round();
    await Promise.all(ctx.daemon.launches);
    expect(daemonLog(ctx)).not.toContain("auto_restart:");
    expect([target.exitCode, second.exitCode]).toEqual([null, null]);
    expect(fs.existsSync(path.join(dir, "input.json"))).toBe(false);
  });

  // 何を保証するか: 停止の直前に読み直した記録の status が busy なら止めない
  test("a record turned busy right before the stop keeps the process", async () => {
    const cwd = fs.realpathSync(tmp("ccmsg-auto-restart-cwd-"));
    const dir = fs.realpathSync(tmp("ccmsg-auto-restart-"));
    const target = fakeClaude();
    const ctx = await daemon(launcherConfig(recordingCommand(dir), cwd));
    await idleTarget(ctx, target.pid, cwd);
    recordProcess(targetDir(ctx.daemon.home), cwd, target.pid, "busy");
    await ctx.daemon.autoRestart.round();
    await Promise.all(ctx.daemon.launches);
    expect(daemonLog(ctx)).not.toContain("auto_restart:");
    expect(target.exitCode).toBeNull();
  });
});
