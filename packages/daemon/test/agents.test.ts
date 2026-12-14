// The agents rows (DR-0034 §5): the live sessions read from Claude Code's
// state files (`<config dir>/sessions/<pid>.json`) across the config dirs the
// daemon serves, detected under a fake $HOME — read on a watch of each
// `sessions/` and on the poll interval — the session registry derived from
// them, what the session's hooks module says laid over them (DR-0035 §3), and
// the user-only permission gate. Each test spawns a real daemon over UDS with
// state files naming live processes (this test process and children it
// starts), so no real ~/.claude* dir is ever read.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  asJjCheckout,
  connect,
  spawnDaemonProc,
  testConfigDir,
  waitConnectable,
  type DaemonCtx,
  type ItemOf,
  type TestClient,
  isKind,
  streamMarker,
  sessionConn,
  userConn,
} from "./helpers.ts";
import { perTestLivePid } from "../../testkit/src/live-pid.ts";
import { type ModuleRun, startModuleRun } from "./module-run.ts";

// Short poll period so tests don't wait a real 5s per cycle; still exercised
// via event-driven waits (readEventUntil), never a blind sleep for the "did
// something happen" assertions.
const POLL_MS = 150;
// Session ids that say hello must be session-id shaped (lowercase UUID).
const SID_A = "aaaaaaaa-0000-4000-8000-000000000001";
const SID_S = "55555555-0000-4000-8000-000000000005";
const SID_HELLO = "4e110000-0000-4000-8000-000000000001";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f();
});

/** A fake $HOME (and a bin dir for PATH), as realpaths: the daemon reads each
 * config dir by its realpath. */
function mkHome(): { base: string; home: string; binDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-agents-")));
  cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, "home");
  const binDir = path.join(base, "bin");
  fs.mkdirSync(home);
  fs.mkdirSync(binDir);
  return { base, home, binDir };
}

/** A process that runs until the test ends, for a state file to name. */
const livePid = perTestLivePid();

interface Row {
  sessionId: string;
  cwd: string;
  pid?: number;
  [field: string]: unknown;
}

function row(sessionId: string, cwd: string, extra: Partial<Row> = {}): Row {
  return { sessionId, cwd, ...extra };
}

/** Make `dir`'s `sessions/` hold exactly `rows`, each as Claude Code writes
 * it, and nothing else. A row without a pid is the process `pidOf` gives its
 * session. `"FAIL"` adds a record that does not read beside the records
 * already there, which keeps the dir from being read whole. It does not
 * remove them: a round that listed the dir before the bad record was written
 * and read a record after it was removed would read the dir whole without
 * that session, and end it. */
function writeRows(
  dir: string,
  rows: readonly Row[] | "FAIL",
  pidOf: (sid: string) => number,
): void {
  const sessionsDir = path.join(dir, "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  const files = new Map<string, string>();
  if (rows === "FAIL") files.set("0.json", "not json");
  else {
    for (const r of rows) {
      const pid = r.pid ?? pidOf(r.sessionId);
      files.set(
        `${String(pid)}.json`,
        JSON.stringify({ kind: "interactive", startedAt: 1, ...r, pid }),
      );
    }
  }
  for (const [name, text] of files) {
    fs.writeFileSync(path.join(sessionsDir, `${name}.tmp`), text);
    fs.renameSync(path.join(sessionsDir, `${name}.tmp`), path.join(sessionsDir, name));
  }
  if (rows === "FAIL") return;
  for (const name of fs.readdirSync(sessionsDir)) {
    if (!files.has(name)) fs.rmSync(path.join(sessionsDir, name));
  }
}

/** The start time of process `pid` as Claude Code writes it into the
 * record (`procStart`): ps's lstart in the C locale and UTC. */
function lstartOf(pid: number): string {
  const ps = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  const text = ps.stdout.toString().trim();
  if (text === "") throw new Error(`no start time for pid ${String(pid)}`);
  return text;
}

/** For rows that each name their pid. */
function namedPid(sid: string): number {
  throw new Error(`the row of ${sid} names no pid`);
}

async function startAgentsTestDaemon(
  home: string,
  binDir: string,
  extraEnv: Record<string, string> = {},
): Promise<DaemonCtx> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-agents-daemon-"));
  // The default state dir of this environment (XDG_STATE_HOME/ccmsg): the
  // daemon there serves the `$HOME/.claude*` dirs (servedConfigDirs).
  const stateDir = path.join(base, "ccmsg");
  const dataDir = path.join(base, "d");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(dataDir);
  const env: Record<string, string> = {
    XDG_STATE_HOME: base,
    CCMSG_STATE_DIR: stateDir,
    CCMSG_CONFIG_DIR: testConfigDir(dataDir),
    CCMSG_DATA_DIR: dataDir,
    CCMSG_HTTP_BIND: "off",
    CCMSG_AGENTS_POLL: "on",
    CCMSG_AGENTS_POLL_MS: String(POLL_MS),
    HOME: home,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    ...extraEnv,
  };
  const proc = spawnDaemonProc(stateDir, dataDir, env);
  const sock = path.join(stateDir, "daemon.sock");
  await waitConnectable(sock);
  const ctx: DaemonCtx = {
    base,
    stateDir,
    configDir: testConfigDir(dataDir),
    dataDir,
    sock,
    proc,
    env,
  };
  cleanups.push(() => stopAgentsTestDaemon(ctx));
  return ctx;
}

async function stopAgentsTestDaemon(ctx: DaemonCtx): Promise<void> {
  try {
    const c = await connect(ctx.sock);
    await c.request({ op: "shutdown" });
    c.close();
  } catch {
    // fall back to signal
  }
  try {
    ctx.proc.kill();
  } catch {
    // already gone
  }
  await ctx.proc.exited;
  fs.rmSync(ctx.base, { recursive: true, force: true });
}

/** The agents rows once a round has run. */
async function afterARound(u: TestClient): Promise<readonly { sessionId: string }[]> {
  for (;;) {
    const res = await u.requestOk({ op: "agents" });
    if (res.polled_at !== null) return res.agents;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

describe("agents: config dir detection", () => {
  test("$HOME/.claude* のうちディレクトリのみ読み、regular file の ~/.claude は除外される", async () => {
    const { home, binDir } = mkHome();
    // ~/.claude is a regular FILE (kawaz's real environment shape, see
    // claude-config-dir-isolation rule) — must be excluded, unlike the
    // directory candidates below.
    fs.writeFileSync(path.join(home, ".claude"), "not a directory");
    const dirA = path.join(home, ".claude-a");
    const dirB = path.join(home, ".claude-b");
    // a dir NOT prefixed ".claude" must never be read.
    const other = path.join(home, "not-claude-dir");
    writeRows(
      dirA,
      [
        row("sA", "/a", {
          pid: process.pid,
          status: "waiting",
          waitingFor: "dialog open",
          version: "2.1.310",
        }),
      ],
      namedPid,
    );
    writeRows(dirB, [row("sB", "/b", { pid: livePid() })], namedPid);
    writeRows(other, [row("sX", "/x")], () => livePid());

    const ctx = await startAgentsTestDaemon(home, binDir);
    const u = await userConn(ctx);
    await u.request({ op: "subscribe" });
    const { ev } = await u.readEventUntil("agents");
    const agents = ev.agents;
    expect(agents.map((a) => a.sessionId).sort()).toEqual(["sA", "sB"]);
    expect(agents.map((a) => a.config_dir).sort()).toEqual([dirA, dirB].sort());
    expect(agents.find((a) => a.sessionId === "sA")).toMatchObject({
      pid: process.pid,
      cwd: "/a",
      kind: "interactive",
      startedAt: 1,
      status: "waiting",
      waitingFor: "dialog open",
      version: "2.1.310",
    });
    // A record that names no version carries none rather than a placeholder.
    expect(agents.find((a) => a.sessionId === "sB")).not.toHaveProperty("version");
  });

  // What started the process rides on its row as the record says it, in
  // Claude Code's spelling: a value ccmsg has not seen is passed through (an
  // open set), and a record that names none carries none.
  test("記録の entrypoint をそのまま行に載せ、無い記録の行には載せない", async () => {
    const { home, binDir } = mkHome();
    const dir = path.join(home, ".claude-a");
    writeRows(
      dir,
      [
        row("sDesktop", "/d", { entrypoint: "claude-desktop" }),
        row("sNew", "/n", { entrypoint: "some-future-launcher" }),
        row("sNone", "/x"),
      ],
      () => livePid(),
    );
    const ctx = await startAgentsTestDaemon(home, binDir);
    const u = await userConn(ctx);
    await u.request({ op: "subscribe" });
    const { ev } = await u.readEventUntil("agents");
    const bySid = new Map(ev.agents.map((a) => [a.sessionId, a]));
    expect(bySid.get("sDesktop")?.entrypoint).toBe("claude-desktop");
    expect(bySid.get("sNew")?.entrypoint).toBe("some-future-launcher");
    expect(bySid.get("sNone")).toBeDefined();
    expect(bySid.get("sNone")).not.toHaveProperty("entrypoint");
  });

  // DR-0034 §2: the sessions on the machine talk to the daemon at the default
  // state dir; one at another state dir lists none of them.
  test("既定でない state dir の daemon は $HOME/.claude* を読まない", async () => {
    const { base, home, binDir } = mkHome();
    writeRows(path.join(home, ".claude-a"), [row("sA", "/a", { pid: process.pid })], namedPid);
    const ctx = await startAgentsTestDaemon(home, binDir, {
      XDG_STATE_HOME: path.join(base, "elsewhere"),
    });
    expect(await afterARound(await userConn(ctx))).toEqual([]);
  });

  test("config dir が1つも無い場合、agents は空のまま", async () => {
    const { home, binDir } = mkHome();
    const ctx = await startAgentsTestDaemon(home, binDir);
    expect(await afterARound(await userConn(ctx))).toEqual([]);
  });
});

describe("agents: permission (user role only)", () => {
  test("session role からの op:'agents' は bad_request", async () => {
    const { home, binDir } = mkHome();
    const ctx = await startAgentsTestDaemon(home, binDir);
    const s = await sessionConn(ctx, SID_A);
    const res = await s.requestError({ op: "agents" });
    expect(res.ok).toBe(false);
    expect(res.error.code).toBe("bad_request");
  });
});

describe("agents: reading the state files", () => {
  test("webui が一度も繋がらなくても daemon 起動直後から読む", async () => {
    const { home, binDir } = mkHome();
    writeRows(path.join(home, ".claude-a"), [row("sA", "/a", { pid: process.pid })], namedPid);
    const ctx = await startAgentsTestDaemon(home, binDir);
    // A session-role conn only asks for peers; nothing here starts a round.
    const s = await sessionConn(ctx, SID_S);
    for (;;) {
      const res = await s.requestOk({ op: "peers" });
      if (res.peers.some((p) => p.sid === "sA")) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
  });

  test("user subscribe で ev:'agents' が届き、op:'agents' で同じ結果が読める", async () => {
    const { home, binDir } = mkHome();
    writeRows(path.join(home, ".claude-a"), [row("sA", "/a", { pid: process.pid })], namedPid);
    const ctx = await startAgentsTestDaemon(home, binDir);
    const u = await userConn(ctx);
    await u.request({ op: "subscribe" });
    const { ev } = await u.readEventUntil("agents");
    expect(ev.agents.map((a) => a.sessionId)).toEqual(["sA"]);
    expect(ev.polled_at).not.toBeNull();

    const cached = await u.requestOk({ op: "agents" });
    expect(cached.agents.map((a) => a.sessionId)).toEqual(["sA"]);
    // >= rather than === : rounds keep running in the background, so one can
    // land between the ev above and this request — the result is unchanged
    // (still just sA) but polled_at may have advanced.
    expect(cached.polled_at).not.toBeNull();
    expect(new Date(cached.polled_at ?? "").getTime()).toBeGreaterThanOrEqual(
      new Date(ev.polled_at).getTime(),
    );
  });

  test("state file が変わらない限り、2 回目以降の round では ev:'agents' が再配信されない", async () => {
    const { home, binDir } = mkHome();
    writeRows(path.join(home, ".claude-a"), [row("sA", "/a", { pid: process.pid })], namedPid);
    const ctx = await startAgentsTestDaemon(home, binDir);
    const u = await userConn(ctx);
    await u.request({ op: "subscribe" });
    const first = await u.readEventUntil("agents");
    // Several more rounds run underneath (proves this isn't just "the second
    // round hasn't happened yet").
    for (;;) {
      const res = await u.requestOk({ op: "agents" });
      if (res.polled_at !== null && res.polled_at > first.ev.polled_at) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    // Drive a distinguishable event through the same subscribe stream (a
    // say from a fresh session) and confirm no "agents" event snuck in
    // among the events collected while waiting for it.
    const s = await sessionConn(ctx, SID_S);
    const seen = await streamMarker(s, u, "marker");
    expect(seen.some(isKind("agents"))).toBe(false);
  });

  // The interval is out of reach here, so only the watch on `sessions/` can
  // be what reads a session starting and ending.
  test("sessions/ の変化は poll の間隔を待たずに読まれる", async () => {
    const { home, binDir } = mkHome();
    const dirA = path.join(home, ".claude-a");
    writeRows(dirA, [], namedPid);
    const ctx = await startAgentsTestDaemon(home, binDir, { CCMSG_AGENTS_POLL_MS: "600000" });
    const u = await userConn(ctx);
    await u.request({ op: "subscribe" });
    await afterARound(u);
    writeRows(dirA, [row("sA", "/a", { pid: process.pid })], namedPid);
    const listed = await u.readEventUntil("agents", (e) => e.agents.length === 1);
    expect(listed.ev.agents.map((a) => a.sessionId)).toEqual(["sA"]);
    writeRows(dirA, [], namedPid);
    await u.readEventUntil("agents", (e) => e.agents.length === 0);
  });

  // A session that ended without removing its file (a crash) has no process.
  test("process の無い state file は読まない", async () => {
    const { home, binDir } = mkHome();
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    writeRows(
      path.join(home, ".claude-a"),
      [row("sGone", "/a", { pid: gone.pid }), row("sA", "/a", { pid: process.pid })],
      namedPid,
    );
    const ctx = await startAgentsTestDaemon(home, binDir);
    const u = await userConn(ctx);
    await u.request({ op: "subscribe" });
    const { ev } = await u.readEventUntil("agents");
    expect(ev.agents.map((a) => a.sessionId)).toEqual(["sA"]);
  });
});

describe("session registry derived from the agents rows (DR-0034)", () => {
  async function withRegistryFixture(
    body: (f: {
      ctx: DaemonCtx;
      dirA: string;
      setRows: (dir: string, rows: Row[] | "FAIL") => void;
      cwd: string;
      base: string;
      binDir: string;
    }) => Promise<void>,
  ): Promise<void> {
    const { base, home, binDir } = mkHome();
    const dirA = path.join(home, ".claude-a");
    fs.mkdirSync(dirA);
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-agents-cwd-")));
    cleanups.push(() => fs.rmSync(cwd, { recursive: true, force: true }));
    // A session is one process for as long as the test runs, as on a real
    // machine: its record keeps its pid from one setRows to the next.
    const pids = new Map<string, number>();
    const pidOf = (sid: string): number => {
      const pid = pids.get(sid) ?? livePid();
      pids.set(sid, pid);
      return pid;
    };
    const setRows = (dir: string, rows: Row[] | "FAIL"): void => writeRows(dir, rows, pidOf);
    const ctx = await startAgentsTestDaemon(home, binDir);
    await body({ ctx, dirA, setRows, cwd, base, binDir });
  }

  async function watcher(ctx: DaemonCtx): Promise<TestClient> {
    const u = await userConn(ctx);
    await u.request({ op: "subscribe" });
    return u;
  }

  function hasPeer(sid: string): (e: ItemOf<"peers">) => boolean {
    return (e) => e.peers.some((p) => p.sid === sid);
  }
  function lacksPeer(sid: string): (e: ItemOf<"peers">) => boolean {
    return (e) => !e.peers.some((p) => p.sid === sid);
  }

  test("agents に出た sid が hello なしで peers に載る (cwd から vcs / repository を導出)", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      for (const args of [
        ["init", "-q", "-b", "feat"],
        ["remote", "add", "origin", "https://github.com/someone/somerepo.git"],
      ]) {
        expect(Bun.spawnSync(["git", ...args], { cwd }).exitCode).toBe(0);
      }
      const u = await watcher(ctx);
      setRows(dirA, [row("sA", cwd)]);
      const { ev } = await u.readEventUntil("peers", hasPeer("sA"));
      const peer = ev.peers.find((p) => p.sid === "sA");
      expect(peer).toMatchObject({ cwd, vcs: { type: "git", branch: "feat" } });
      expect(peer?.repository).toMatchObject({ owner: "someone", name: "somerepo" });
    });
  });

  test("peers は agents の行の名前を name に載せ、名前が変われば ev:'peers' を流す", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      setRows(dirA, [row("sA", cwd, { name: "first" }), row("sB", cwd)]);
      const named = (sid: string, name: string) => (e: ItemOf<"peers">) =>
        e.peers.some((p) => p.sid === sid && p.name === name);
      const first = await u.readEventUntil(
        "peers",
        (e) => named("sA", "first")(e) && hasPeer("sB")(e),
      );
      expect(first.ev.peers.find((p) => p.sid === "sB")?.name).toBeUndefined();
      setRows(dirA, [row("sA", cwd, { name: "renamed" }), row("sB", cwd)]);
      await u.readEventUntil("peers", named("sA", "renamed"));
      // The CLI's `ccmsg peers` asks the op, not the push: both carry it.
      const c = await userConn(ctx);
      const { peers } = await c.requestOk({ op: "peers" });
      expect(peers.find((p) => p.sid === "sA")?.name).toBe("renamed");
    });
  });

  // kawaz 2026-12-04 (DR-0003 §3): the peers row carries Claude Code's kind and status of the session's process, as its record says them, and the time the status was written as ISO. A session in two processes takes the record whose status was written last; a record that says no status gives the kind alone. The values follow the records (read through the `peers` reply, since they are not compared for a push).
  test("peers は agents の行の kind / status / status_updated_at を載せ、複数プロセスなら status の新しい行を採る", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      const older = Date.parse("2026-12-04T01:00:00.000Z");
      const newer = Date.parse("2026-12-04T02:00:00.000Z");
      const [p1, p2] = [livePid(), livePid()];
      const statusOf = (e: ItemOf<"agents">, pid: number) =>
        e.agents.find((a) => a.pid === pid)?.status;
      setRows(dirA, [
        row("sA", cwd, { pid: p1, status: "idle", statusUpdatedAt: older }),
        row("sA", cwd, { pid: p2, kind: "background", status: "busy", statusUpdatedAt: newer }),
        row("sB", cwd),
      ]);
      await u.readEventUntil("agents", (e) => statusOf(e, p2) === "busy");
      const c = await userConn(ctx);
      const first = (await c.requestOk({ op: "peers" })).peers;
      expect(first.find((p) => p.sid === "sA")).toMatchObject({
        kind: "background",
        status: "busy",
        status_updated_at: "2026-12-04T02:00:00.000Z",
      });
      const sB = first.find((p) => p.sid === "sB");
      expect(sB?.kind).toBe("interactive");
      expect(sB && "status" in sB).toBe(false);
      expect(sB && "status_updated_at" in sB).toBe(false);

      setRows(dirA, [
        row("sA", cwd, { pid: p1, status: "waiting", statusUpdatedAt: newer + 1000 }),
        row("sA", cwd, { pid: p2, kind: "background", status: "busy", statusUpdatedAt: newer }),
        row("sB", cwd),
      ]);
      await u.readEventUntil("agents", (e) => statusOf(e, p1) === "waiting");
      const second = (await c.requestOk({ op: "peers" })).peers;
      expect(second.find((p) => p.sid === "sA")).toMatchObject({
        kind: "interactive",
        status: "waiting",
        status_updated_at: "2026-12-04T02:00:01.000Z",
      });
    });
  });

  // A session with no record read (here: registered by its hello while its config dir does not read whole) has no kind, status or status_updated_at on its peers row, rather than a value made up.
  test("agents の行が無いセッションの peers の行は kind / status / status_updated_at を持たない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      setRows(dirA, "FAIL");
      await sessionConn(ctx, SID_A, { cwd });
      await u.readEventUntil("peers", hasPeer(SID_A));
      const c = await userConn(ctx);
      const peer = (await c.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID_A);
      expect(peer).toBeDefined();
      for (const field of ["kind", "status", "status_updated_at"]) {
        expect(peer && field in peer).toBe(false);
      }
    });
  });

  // kawaz 2026-12-04 (DR-0003 §3): context_used is the facts' tokens over the window, to 2 decimals, and absent while the facts say no tokens (before the first reply, right after a compaction).
  test("peers の context_used は module の facts の tokens / window を小数 2 桁で、tokens が無ければ持たない", async () => {
    await withRegistryFixture(async ({ ctx, cwd }) => {
      const module = await sessionConn(ctx, SID_A, { cwd });
      const c = await userConn(ctx);
      const rowOfA = async () =>
        (await c.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID_A);
      const before = await rowOfA();
      expect(before && "context_used" in before).toBe(false);

      await module.requestOk({
        op: "session_facts",
        facts: { at: 1, context: { window: 200_000, tokens: 106_789, at: 1 } },
      });
      expect((await rowOfA())?.context_used).toBe(0.53);

      await module.requestOk({
        op: "session_facts",
        facts: { at: 2, context: { window: 200_000, at: 2 } },
      });
      const compacted = await rowOfA();
      expect(compacted && "context_used" in compacted).toBe(false);
      module.close();
    });
  });

  test("hello で登録された sid も agents の行の名前を name に持つ", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      setRows(dirA, "FAIL");
      await sessionConn(ctx, SID_A, { branch: "hello-branch", cwd: asJjCheckout(cwd) });
      await u.readEventUntil("peers", hasPeer(SID_A));
      setRows(dirA, [row(SID_A, cwd, { name: "from-rows" })]);
      const { ev } = await u.readEventUntil("peers", (e) =>
        e.peers.some((p) => p.sid === SID_A && p.name === "from-rows"),
      );
      expect(ev.peers.find((p) => p.sid === SID_A)).toMatchObject({
        vcs: { branch: "hello-branch" },
        name: "from-rows",
      });
    });
  });

  test("agents から消えた sid は peers から消える", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      setRows(dirA, [row("sA", cwd), row("sB", cwd)]);
      await u.readEventUntil("peers", (e) => hasPeer("sA")(e) && hasPeer("sB")(e));
      setRows(dirA, [row("sB", cwd)]);
      const { ev } = await u.readEventUntil("peers", lacksPeer("sA"));
      expect(ev.peers.map((p) => p.sid)).toEqual(["sB"]);
    });
  });

  // A process that ended without removing its record, whose pid another
  // process got since: the record's procStart is not the start time ps lists
  // for the pid.
  test("procStart が pid のプロセスの起動時刻と合う行は peers に載り、合わなくなれば消え、初めから合わない行は載らない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      const pidA = livePid();
      const pidB = livePid();
      const pidC = livePid();
      const started = lstartOf(pidA);
      setRows(dirA, [
        row("sA", cwd, { pid: pidA, procStart: started }),
        row("sB", cwd, { pid: pidB, procStart: lstartOf(pidB) }),
        row("sC", cwd, { pid: pidC, procStart: "Sat Dec 12 09:17:56 2026" }),
      ]);
      const listed = await u.readEventUntil("peers", (e) => hasPeer("sA")(e) && hasPeer("sB")(e));
      expect(listed.ev.peers.map((p) => p.sid).sort()).toEqual(["sA", "sB"]);
      setRows(dirA, [
        row("sA", cwd, { pid: pidA, procStart: "Sat Dec 12 09:17:56 2026" }),
        row("sB", cwd, { pid: pidB, procStart: lstartOf(pidB) }),
        row("sC", cwd, { pid: pidC, procStart: "Sat Dec 12 09:17:56 2026" }),
      ]);
      const { ev } = await u.readEventUntil("peers", lacksPeer("sA"));
      expect(ev.peers.map((p) => p.sid)).toEqual(["sB"]);
    });
  });

  test("hello 済みの sid は agents 由来の値で上書きされない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      // No dir is read whole until the row is there, so no round in between
      // forgets the hello for not listing it.
      setRows(dirA, "FAIL");
      await sessionConn(ctx, SID_A, { branch: "hello-branch", cwd: asJjCheckout(cwd) });
      await u.readEventUntil("peers", hasPeer(SID_A));
      setRows(dirA, [row(SID_A, os.tmpdir()), row("sMarker", cwd)]);
      const { ev } = await u.readEventUntil("peers", hasPeer("sMarker"));
      expect(ev.peers.find((p) => p.sid === SID_A)).toMatchObject({
        vcs: { branch: "hello-branch" },
        cwd,
      });
    });
  });

  // A hello alone is not the harness's word that the session runs: a sid the
  // state files never list (one the harness does not know, or one whose
  // harness is gone) is forgotten by the first round begun after the hello.
  test("hello だけで登録された sid は、hello の後に始まった round に載らなければ peers から消える", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      setRows(dirA, [row("sA", cwd)]);
      await u.readEventUntil("peers", hasPeer("sA"));
      await sessionConn(ctx, SID_HELLO, { cwd });
      await u.readEventUntil("peers", hasPeer(SID_HELLO));
      const { ev } = await u.readEventUntil("peers", lacksPeer(SID_HELLO));
      expect(ev.peers.map((p) => p.sid)).toEqual(["sA"]);
    });
  });

  test("hello の後に round に載った sid は、round から消えるまで peers に残る", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      // Rounds in which no dir is read whole forget nothing: the hello waits
      // for the row.
      setRows(dirA, "FAIL");
      await sessionConn(ctx, SID_HELLO, { cwd });
      setRows(dirA, [row(SID_HELLO, cwd)]);
      await u.readEventUntil("agents", (e) => e.agents.some((a) => a.sessionId === SID_HELLO));
      // Rounds go on listing it: still there once a later round registered
      // a marker.
      setRows(dirA, [row(SID_HELLO, cwd), row("sMarker", cwd)]);
      const marked = await u.readEventUntil("peers", hasPeer("sMarker"));
      expect(marked.ev.peers.map((p) => p.sid).toSorted()).toEqual(
        [SID_HELLO, "sMarker"].toSorted(),
      );
      setRows(dirA, [row("sMarker", cwd)]);
      const { ev } = await u.readEventUntil("peers", lacksPeer(SID_HELLO));
      expect(ev.peers.map((p) => p.sid)).toEqual(["sMarker"]);
    });
  });

  test("hello だけで登録された sid は、名乗った config dir が読めない間は消えない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      const dirB = path.join(path.dirname(dirA), ".claude-b");
      setRows(dirB, "FAIL");
      await sessionConn(ctx, SID_HELLO, { cwd, config_dir: dirB });
      // Each marker is registered by a later round than the one before it:
      // the second's round began after the first's ended, so after the hello,
      // and the third's push comes once that round has run its forgetting.
      // A marker's round is the one that also no longer lists the one before.
      let previous: string | undefined;
      for (const marker of ["sM1", "sM2", "sM3"]) {
        setRows(dirA, [row(marker, cwd)]);
        const gone = previous;
        await u.readEventUntil(
          "peers",
          (e) => hasPeer(marker)(e) && (gone === undefined || lacksPeer(gone)(e)),
        );
        previous = marker;
      }
      const res = await u.requestOk({ op: "peers" });
      expect(res.peers.map((p) => p.sid).toSorted()).toEqual([SID_HELLO, "sM3"].toSorted());
      // Its dir read whole without it is what forgets it.
      setRows(dirB, []);
      await u.readEventUntil("peers", lacksPeer(SID_HELLO));
    });
  });

  test("読めない config dir のセッションは消さない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      const dirB = path.join(path.dirname(dirA), ".claude-b");
      setRows(dirA, [row("sA", cwd)]);
      setRows(dirB, [row("sB", cwd)]);
      await u.readEventUntil("peers", (e) => hasPeer("sA")(e) && hasPeer("sB")(e));
      // dirA does not read while dirB drops sB: only the read dir's loss
      // counts.
      setRows(dirA, "FAIL");
      setRows(dirB, []);
      // The push that follows the registry update for a round in which dirA
      // did not read and dirB listed nothing.
      await u.readEventUntil("agents", (e) => e.agents.length === 0);
      const res = await u.requestOk({ op: "peers" });
      expect(res.peers.map((p) => p.sid)).toEqual(["sA"]);
    });
  });

  /** The pipe of a run (module-run.ts) whose stand-in process is recorded
   * in `dir`, with the terminal hy-1, not named yet: its process's row is
   * written first, or the name (run.name) writes it. Closing the pipe is the
   * run going. */
  async function runIn(ctx: DaemonCtx, dir: string, cwd: string): Promise<ModuleRun> {
    const run = await startModuleRun(ctx, { configDir: dir, cwd, hyouiSessionId: "hy-1" });
    cleanups.push(() => run.close());
    return run;
  }

  async function named(run: ModuleRun, sid: string): Promise<void> {
    expect((await run.name(sid)).ok).toBe(true);
  }

  const SID_RUN = "7e000000-0000-4000-8000-000000000001";
  /** The terminal the agents rows of `sid` carry, row by row in pid order. */
  function terminalsOf(
    agents: readonly { sessionId: string; pid: number; hyoui_session_id?: string }[],
    sid: string,
  ): { pid: number; terminal: string | undefined }[] {
    return agents
      .filter((a) => a.sessionId === sid)
      .map((a) => ({ pid: a.pid, terminal: a.hyoui_session_id }))
      .toSorted((a, b) => a.pid - b.pid);
  }

  // DR-0035 §3: the terminal is what the session's hooks module names. A row
  // carries it from the run named from its process (the process the run's
  // pipe is a child of), which has to be alive for that.
  test("行は名乗った run の端末 (hyoui_session_id) を持ち、名乗る前は持たない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      const run = await runIn(ctx, dirA, cwd);
      const pid = run.harnessPid;
      setRows(dirA, [row(SID_RUN, cwd, { pid, startedAt: Date.now() })]);
      const before = await u.readEventUntil("agents", (e) =>
        e.agents.some((a) => a.sessionId === SID_RUN),
      );
      expect(terminalsOf(before.ev.agents, SID_RUN)).toEqual([{ pid, terminal: undefined }]);

      await named(run, SID_RUN);
      const shown = await u.readEventUntil(
        "agents",
        (e) => terminalsOf(e.agents, SID_RUN)[0]?.terminal !== undefined,
      );
      expect(terminalsOf(shown.ev.agents, SID_RUN)).toEqual([{ pid, terminal: "hy-1" }]);
      const reply = await u.requestOk({ op: "agents" });
      expect(terminalsOf(reply.agents, SID_RUN)).toEqual([{ pid, terminal: "hy-1" }]);
      // A tab that subscribes now is handed the rows with the terminal.
      const late = await watcher(ctx);
      const caught = await late.readEventUntil("agents");
      expect(terminalsOf(caught.ev.agents, SID_RUN)).toEqual([{ pid, terminal: "hy-1" }]);
    });
  });

  // The name writes the process's record (as Claude Code has by then) and is
  // taken before a poll lists the row.
  test("名乗りが行より先でも、行が出た poll で行が端末を持つ", async () => {
    await withRegistryFixture(async ({ ctx, dirA, cwd }) => {
      const u = await watcher(ctx);
      const run = await runIn(ctx, dirA, cwd);
      await named(run, SID_RUN);
      const { ev } = await u.readEventUntil(
        "agents",
        (e) => terminalsOf(e.agents, SID_RUN)[0]?.terminal !== undefined,
      );
      expect(terminalsOf(ev.agents, SID_RUN)).toEqual([{ pid: run.harnessPid, terminal: "hy-1" }]);
    });
  });

  // A session listed in two processes: the run is tied to the process it was
  // named from, and only that process's row is its terminal.
  test("同じ sid の別 process の行は、run の端末を持たない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      const run = await runIn(ctx, dirA, cwd);
      const pid = run.harnessPid;
      const other = livePid();
      setRows(dirA, [
        row(SID_RUN, cwd, { pid, startedAt: Date.now() }),
        row(SID_RUN, cwd, { pid: other, startedAt: 1 }),
      ]);
      await u.readEventUntil("agents", (e) => terminalsOf(e.agents, SID_RUN).length === 2);
      await named(run, SID_RUN);
      const { ev } = await u.readEventUntil("agents", (e) =>
        terminalsOf(e.agents, SID_RUN).some((r) => r.terminal !== undefined),
      );
      expect(terminalsOf(ev.agents, SID_RUN)).toEqual(
        [
          { pid, terminal: "hy-1" },
          { pid: other, terminal: undefined },
        ].toSorted((a, b) => a.pid - b.pid),
      );
    });
  });

  // The terminal is the live run's: a session whose run went has none.
  test("run が去ると行は端末を持たない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      const run = await runIn(ctx, dirA, cwd);
      const pid = run.harnessPid;
      setRows(dirA, [row(SID_RUN, cwd, { pid, startedAt: Date.now() })]);
      await named(run, SID_RUN);
      await u.readEventUntil(
        "agents",
        (e) => terminalsOf(e.agents, SID_RUN)[0]?.terminal !== undefined,
      );
      // The run's pipe goes, its process lives on.
      await run.leave();
      const { ev } = await u.readEventUntil("agents", (e) =>
        terminalsOf(e.agents, SID_RUN).every((r) => r.terminal === undefined),
      );
      expect(terminalsOf(ev.agents, SID_RUN)).toEqual([{ pid, terminal: undefined }]);
    });
  });

  // DR-0035 §3: whether a session answers a turn is its hooks module's word,
  // laid over the session's rows as the module says it, between polls.
  test("行は module が言った turn を持ち、言う前は持たない", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const u = await watcher(ctx);
      setRows(dirA, [row(SID_RUN, cwd)]);
      const turnOf = (e: ItemOf<"agents">) => e.agents.find((a) => a.sessionId === SID_RUN)?.turn;
      const listed = await u.readEventUntil("agents", (e) =>
        e.agents.some((a) => a.sessionId === SID_RUN),
      );
      expect(turnOf(listed.ev)).toBeUndefined();

      const module = await sessionConn(ctx, SID_RUN);
      const since = Date.parse("2026-10-18T01:00:00.000Z");
      await module.requestOk({
        op: "session_facts",
        facts: { at: 1, turn: { state: "responding", since } },
      });
      const responding = await u.readEventUntil("agents", (e) => turnOf(e) !== undefined);
      expect(turnOf(responding.ev)).toEqual({
        state: "responding",
        since: "2026-10-18T01:00:00.000Z",
      });
      await module.requestOk({
        op: "session_facts",
        facts: { at: 2, turn: { state: "idle", since: since + 1000 } },
      });
      const idle = await u.readEventUntil("agents", (e) => turnOf(e)?.state === "idle");
      expect(turnOf(idle.ev)).toEqual({ state: "idle", since: "2026-10-18T01:00:01.000Z" });
      expect((await u.requestOk({ op: "agents" })).agents[0]?.turn?.state).toBe("idle");
      module.close();
    });
  });

  test("登録時に無かった transcript が後で書かれたら次の poll で peers に載る", async () => {
    await withRegistryFixture(async ({ ctx, dirA, setRows, cwd }) => {
      const sid = "231e3d3d-1aed-4050-be17-7e5cdf2f7402";
      const u = await watcher(ctx);
      setRows(dirA, [row(sid, cwd)]);
      const first = await u.readEventUntil("peers", hasPeer(sid));
      expect(first.ev.peers.find((p) => p.sid === sid)?.transcript_path).toBeUndefined();
      const projectDir = path.join(dirA, "projects", "-some-project");
      fs.mkdirSync(projectDir, { recursive: true });
      const file = path.join(projectDir, `${sid}.jsonl`);
      fs.writeFileSync(file, "");
      const { ev } = await u.readEventUntil("peers", (e) =>
        e.peers.some((p) => p.sid === sid && p.transcript_path !== undefined),
      );
      expect(ev.peers.find((p) => p.sid === sid)?.transcript_path).toBe(file);
    });
  });
});
