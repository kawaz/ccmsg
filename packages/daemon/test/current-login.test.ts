// daemon 自身のログインと「現在のログイン」の wire 上の扱い (DR-0074 §8・§9・§12・§16)。
//
// - hello と ping の応答は、daemon 自身のログイン (`login`) と現在のログイン
//   (`current_login`: 既知ならログイン、GUI のログインが無ければ null、不明なら
//   項目なし) を含む
// - 利用者の hello は、現在のログインを読み直してから応答する
// - 読み取りの結果が前回と異なる場合は、user role の購読者と、module_hello を受けた
//   hooks module の pipe に `ev:"current_login"` を push する。module 以外の
//   セッションの接続には送らない
// - module_hello の応答は、セッションのプロセスのログイン (`session_login`、pipe の
//   接続の相手の asid)・daemon 自身のログイン・現在のログインを含む (§18)
// - daemon と別のログインのプロセスの接続と、セッションの起動の直前は、現在の
//   ログインを読み直す契機になる
//
// launchctl の読み取りは差し替え (createLoginWatch)、daemon 自身のログインも
// 試験の値にする。そのため OS によらず同じ結果になる。ただし接続の相手の
// `asid` を読む試験は macOS でのみ行う (LOCAL_PEERTOKEN は macOS のみ)。
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CCMSG_PLUGIN, type LoginIdentity } from "@ccmsg/protocol";
import { PROTOCOL_VERSION } from "@ccmsg/protocol/protocol-version";
import { type GuiAsidRead, ownLogin } from "../src/login-identity.ts";
import { createLoginWatch } from "../src/server.ts";
import { writeMockBin } from "../../testkit/src/mock-bin.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { handingConn, namedHandingRun } from "./drive-request.ts";
import { recordProcess, type StandIn, startStandIn } from "./module-run.ts";
import { fakeHarness, sessionWithConfig } from "./peer-harness.ts";
import {
  connect,
  isKind,
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
  type InProcessDaemon,
} from "./helpers.ts";

const tmp = perTestTmpDir();

/** The stand-in processes of the runs a test named, stopped once it ends. */
const standIns: StandIn[] = [];
afterEach(async () => {
  for (const standIn of standIns.splice(0)) await standIn.stop();
});
const UUID = "F43D1F64-B0CE-4F28-B399-0D881D03E2F0";
/** 試験の daemon 自身のログイン。`asid` は試験のプロセスの値とし、試験の
 * プロセスからの接続が「別のログインの接続」として読み直しの契機にならない
 * ようにする (macOS 以外では接続の相手の `asid` を読まないため任意の値)。 */
const OWN: LoginIdentity = { bootsessionuuid: UUID, asid: ownLogin()?.asid ?? 100023 };
const SID = "0d000000-0000-4000-8000-000000000001";

/** `ctx` の daemon の LoginWatch を、`own` (無い場合は macOS 以外と同じ) を自身のログインとし、`reads` を
 * 順に返す (尽きた後は最後の値を返し続ける) 読み取りのものに差し替える。
 * 読み取りの回数を返す関数を返す。 */
function fakeLogin(
  ctx: InProcessDaemon,
  reads: GuiAsidRead[],
  own: LoginIdentity | undefined,
): () => number {
  let count = 0;
  let last: GuiAsidRead = { state: "unknown", why: "no read given" };
  ctx.daemon.login = createLoginWatch(
    () => ctx.daemon,
    own,
    async () => {
      count += 1;
      last = reads.shift() ?? last;
      return last;
    },
  );
  return () => count;
}

describe("the daemon's login and the current login on hello and ping", () => {
  // 利用者の hello は読み直した結果で応答し、ping は最後の読み取りの結果を
  // 返す。既知の現在のログインの `bootsessionuuid` は daemon 自身の値
  // (同じ起動の間のプロセスはすべて同じ値を読むため)。
  test("a user's hello is answered with a fresh read, and ping carries the last one", async () => {
    const ctx = await startInProcessDaemon();
    try {
      const reads = fakeLogin(ctx, [{ state: "known", asid: 100500 }], OWN);
      const c = await connect(ctx.sock);
      const hello = await c.hello({ role: "user" });
      expect([hello.login, hello.current_login]).toEqual([
        OWN,
        { bootsessionuuid: UUID, asid: 100500 },
      ]);
      const ping = await c.requestOk({ op: "ping" });
      expect([ping.login, ping.current_login]).toEqual([
        OWN,
        { bootsessionuuid: UUID, asid: 100500 },
      ]);
      expect(reads()).toBe(1);
      c.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });

  // GUI のログインが無い読み取りは null、解釈できない読み取りは項目なし。
  // 2 つは別の状態であり、どちらも警告の対象にしない (Web UI が判定する)。
  test("no GUI login is null, and a read that cannot tell leaves the field out", async () => {
    const ctx = await startInProcessDaemon();
    try {
      fakeLogin(ctx, [{ state: "none" }, { state: "unknown", why: "test" }], OWN);
      const first = await (await connect(ctx.sock)).hello({ role: "user" });
      expect(first.current_login).toBeNull();
      const second = await (await connect(ctx.sock)).hello({ role: "user" });
      expect("current_login" in second).toBe(false);
      expect(second.login).toEqual(OWN);
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });

  // daemon 自身のログインが無い場合 (macOS 以外) は、2 つの項目をどちらも
  // 含めず、読み取りも行わない。
  test("with no own login neither field is sent and nothing is read", async () => {
    const ctx = await startInProcessDaemon();
    try {
      const reads = fakeLogin(ctx, [{ state: "known", asid: 100500 }], undefined);
      const c = await connect(ctx.sock);
      const hello = await c.hello({ role: "user" });
      const ping = await c.requestOk({ op: "ping" });
      expect(["login" in hello, "current_login" in hello]).toEqual([false, false]);
      expect(["login" in ping, "current_login" in ping]).toEqual([false, false]);
      expect(reads()).toBe(0);
      c.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });

  // セッションの hello は読み直しを待たない (セッションの名乗りを launchctl
  // の起動で遅らせない)。応答の値は最後の読み取りの結果。
  test("a session's hello does not read again", async () => {
    const ctx = await startInProcessDaemon();
    try {
      const reads = fakeLogin(ctx, [{ state: "known", asid: 100023 }], OWN);
      const c = await connect(ctx.sock);
      const hello = await c.hello({ role: "session", sid: SID, cwd: "/tmp" });
      expect("current_login" in hello).toBe(false);
      expect(reads()).toBe(0);
      c.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("a user's hello waits for the read", () => {
  // 利用者の hello は、現在のログインの読み取りが完了するまで応答しない。
  // Web UI は hello の応答の後に購読するため、読み取りの結果を push のみで
  // 伝えると購読の前の変化を受け取れない。読み取りを保留させ、別の接続の
  // 往復の後も hello が未応答であること、完了させた後の応答が読み取った値を
  // 含むことを確認する。
  test("the reply comes once the read has ended, with what it read", async () => {
    const ctx = await startInProcessDaemon();
    try {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<GuiAsidRead>();
      ctx.daemon.login = createLoginWatch(
        () => ctx.daemon,
        OWN,
        () => {
          started.resolve();
          return release.promise;
        },
      );
      const c = await connect(ctx.sock);
      let answered = false;
      const hello = c.hello({ role: "user" }).then((reply) => {
        answered = true;
        return reply;
      });
      await started.promise;
      const other = await connect(ctx.sock);
      await other.requestOk({ op: "ping" });
      expect(answered).toBe(false);
      release.resolve({ state: "known", asid: 100900 });
      expect((await hello).current_login).toEqual({ bootsessionuuid: UUID, asid: 100900 });
      other.close();
      c.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("peer_list does not carry a session's login", () => {
  // セッションのログインは人の peers の行に載り、エージェントの tool `peers`
  // が読む peer_list の応答には載らない (エージェントのコンテキストに入れない)。
  // OS によらず確認するため、run を名乗る接続の asid と daemon 自身のログインを
  // 注入する (接続の相手の asid をカーネルから読めるのは macOS のみ)。
  test("the person's peers row has it, peer_list does not", async () => {
    const ctx = await startInProcessDaemon();
    try {
      fakeLogin(ctx, [{ state: "known", asid: 100023 }], OWN);
      // peer_list は Claude Code の記録 (sessions/<pid>.json) の生存中のセッションを
      // 列挙するため、偽の harness の記録を置く。その harness が run を名乗る
      // プロセスの親 (セッションのプロセス) になる。
      const standIn = await startStandIn();
      standIns.push(standIn);
      const harness = fakeHarness(SID, { pid: standIn.harnessPid });
      const session = await sessionWithConfig(ctx, SID, harness.configDir);
      await namedHandingRun(ctx.daemon, SID, standIn, {
        configDir: harness.configDir,
        asid: 4_242_424,
      });
      const user = await userConn(ctx);
      const row = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(row?.login).toEqual({ bootsessionuuid: UUID, asid: 4_242_424 });
      const listed = await session.requestOk({ op: "peer_list" });
      expect(listed.peers.map((p) => p.sid)).toContain(SID);
      const text = JSON.stringify(listed);
      expect(text).not.toContain(UUID);
      expect(text).not.toContain("4242424");
      expect(text).not.toContain("login");
      user.close();
      session.close();
      harness.dispose();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("ev:current_login", () => {
  // 読み取りの結果が変化した時のみ、user role の購読者に push する。結果が
  // 同じ読み取りは push しない。セッションの接続には送らない。
  test("a read that differs is pushed to the webui, and to no session", async () => {
    const ctx = await startInProcessDaemon();
    try {
      fakeLogin(
        ctx,
        [
          { state: "known", asid: 100023 },
          { state: "known", asid: 100023 },
          { state: "known", asid: 100700 },
          { state: "none" },
          { state: "unknown", why: "test" },
        ],
        OWN,
      );
      await ctx.daemon.login.refresh();
      const user = await userConn(ctx);
      await user.requestOk({ op: "subscribe" });
      // セッションは購読できない。push の宛先にならないことを、同じ接続の
      // 応答の後に届いていた push で確認する。
      const session = await sessionConn(ctx, SID);
      // userConn の hello が 2 回目の読み取り (変化なし) を行った。
      await ctx.daemon.login.refresh();
      await ctx.daemon.login.refresh();
      await ctx.daemon.login.refresh();
      const pushed = [];
      for (let i = 0; i < 3; i++) {
        pushed.push((await user.readEventUntil("current_login")).ev);
      }
      expect(pushed).toEqual([
        { ev: "current_login", current_login: { bootsessionuuid: UUID, asid: 100700 } },
        { ev: "current_login", current_login: null },
        { ev: "current_login" },
      ]);
      await session.requestOk({ op: "ping" });
      expect((await session.pendingEvents()).filter(isKind("current_login"))).toEqual([]);
      user.close();
      session.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("the logins a module is told (DR-0074 §18)", () => {
  // module_hello の応答は、pipe の接続の相手の asid (セッションのプロセスの
  // ログイン) を daemon の bootsessionuuid と組にした session_login と、daemon
  // 自身のログイン・現在のログインを含む。接続の相手の asid を読めない場合と
  // daemon 自身のログインが無い場合 (macOS 以外) は session_login を含めない。
  test("the reply to a module's name carries the session's login, the daemon's and the current one", async () => {
    const ctx = await startInProcessDaemon();
    try {
      fakeLogin(ctx, [{ state: "known", asid: 100500 }], OWN);
      await ctx.daemon.login.refresh();
      const standIn = await startStandIn();
      standIns.push(standIn);
      const harness = fakeHarness(SID, { pid: standIn.harnessPid });
      const session = await sessionWithConfig(ctx, SID, harness.configDir);
      const name = async (peerAsid: number | undefined) => {
        recordProcess(harness.configDir, standIn.harnessPid, SID);
        const run = handingConn(ctx.daemon, null, {
          peerPid: () => standIn.childPid,
          ...(peerAsid !== undefined ? { peerAsid } : {}),
        });
        return run.handAwaited({
          op: "module_hello",
          sid: SID,
          protocol: PROTOCOL_VERSION,
          ccmsg_plugin: CCMSG_PLUGIN,
          config_dir: harness.configDir,
          cwd: "/tmp",
          run_id: `run${String(peerAsid ?? 0)}`,
          started_at: Date.now(),
        });
      };
      expect(await name(100023)).toEqual({
        ok: true,
        protocol: PROTOCOL_VERSION,
        session_login: { bootsessionuuid: UUID, asid: 100023 },
        login: OWN,
        current_login: { bootsessionuuid: UUID, asid: 100500 },
      });
      expect(await name(undefined)).toEqual({
        ok: true,
        protocol: PROTOCOL_VERSION,
        login: OWN,
        current_login: { bootsessionuuid: UUID, asid: 100500 },
      });
      fakeLogin(ctx, [], undefined);
      expect(await name(100023)).toEqual({ ok: true, protocol: PROTOCOL_VERSION });
      session.close();
      harness.dispose();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });

  // 現在のログインの読み取りが変化した時は、module_hello を受けた module の pipe
  // にも push する (module が turn の途中で判定するため)。module_hello を送って
  // いない接続には送らない。
  test("a read that differs is pushed on every named module's pipe", async () => {
    const ctx = await startInProcessDaemon();
    try {
      fakeLogin(
        ctx,
        [
          { state: "known", asid: 100023 },
          { state: "known", asid: 100700 },
          { state: "unknown", why: "test" },
        ],
        OWN,
      );
      await ctx.daemon.login.refresh();
      const standIn = await startStandIn();
      standIns.push(standIn);
      const harness = fakeHarness(SID, { pid: standIn.harnessPid });
      const run = await namedHandingRun(ctx.daemon, SID, standIn, {
        configDir: harness.configDir,
        asid: 100023,
      });
      const pushed: string[] = [];
      const write = run.conn.write.bind(run.conn);
      run.conn.write = (line) => {
        pushed.push(line.trimEnd());
        write(line);
      };
      const unnamed: string[] = [];
      handingConn(ctx.daemon, null).conn.write = (line) => {
        unnamed.push(line);
      };
      await ctx.daemon.login.refresh();
      await ctx.daemon.login.refresh();
      expect(pushed).toEqual([
        JSON.stringify({
          ev: "current_login",
          current_login: { bootsessionuuid: UUID, asid: 100700 },
        }),
        JSON.stringify({ ev: "current_login" }),
      ]);
      expect(unnamed).toEqual([]);
      harness.dispose();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

describe.skipIf(process.platform !== "darwin")("what makes the daemon read again", () => {
  // daemon と別のログインのプロセス (新しいログインで起動した CLI やセッション)
  // の接続は、現在のログインを読み直す契機になる。daemon 自身と同じログインの
  // 接続は契機にならない。ここでは試験のプロセスの `asid` を「別のログイン」と
  // するため、daemon 自身の `asid` を試験のプロセスと異なる値にする。
  test("a connection of another login than the daemon's reads again; one of its own does not", async () => {
    const ctx = await startInProcessDaemon();
    try {
      const own = ownLogin();
      if (own === undefined) throw new Error("no own login on macOS");
      const same = fakeLogin(ctx, [{ state: "known", asid: own.asid }], own);
      const c = await connect(ctx.sock);
      await c.requestOk({ op: "ping" });
      expect(same()).toBe(0);
      c.close();

      const other = fakeLogin(ctx, [{ state: "known", asid: own.asid }], {
        ...own,
        asid: own.asid + 1,
      });
      const d = await connect(ctx.sock);
      await d.requestOk({ op: "ping" });
      expect(other()).toBe(1);
      d.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});

describe("a launch reads again", () => {
  // daemon がセッションを起動する直前 (Session Launcher の起動) は、現在の
  // ログインを読み直す契機になる。
  test("session_launch reads the current login again", async () => {
    const dir = tmp("ccmsg-login-launch-");
    const command = writeMockBin(path.join(dir, "launch"), "#!/bin/sh\ncat >/dev/null\n");
    const ctx = await startInProcessDaemon({
      config: { session_launcher: { launch_command: [command], root_dirs: [dir] } },
    });
    try {
      const c = await connect(ctx.sock);
      await c.hello({ role: "user" });
      const reads = fakeLogin(ctx, [{ state: "known", asid: 100023 }], OWN);
      await c.requestOk({
        op: "session_launch",
        launch: { cwd: fs.realpathSync(dir), model: "opus", effort: "high" },
      });
      expect(reads()).toBe(1);
      c.close();
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});
