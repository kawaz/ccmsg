// A hooks module's name of its run on its pipe (module_hello, DR-0071 §3–§4):
// the daemon reads the process at the other end of the connection, takes its
// parent as the Claude Code process, and checks the name against that
// process's `sessions/<pid>.json`. A name it takes makes the connection the
// session's, and the run live until the connection closes. Its reply says
// the daemon's protocol, by which the module knows what the daemon takes
// (DR-0077 §14).
//
// The pipe here is the real one (`ccmsg sidecar pipe`), started by this test
// process: the pipe's parent is this process, whose `sessions/<pid>.json` the
// tests write as Claude Code writes one.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ErrorResponseSchema,
  CCMSG_PLUGIN,
  jsonText,
  JsonObjectSchema,
  parseWith,
  ModuleRequestEventSchema,
  PeerListResponseSchema,
  peersText,
  PROTOCOL_VERSION,
  type SidecarReply,
  type SidecarRequest,
} from "@ccmsg/protocol";
import { ownLogin } from "../src/login-identity.ts";
import { processStartedAt } from "../src/process-info.ts";
import { createLoginWatch } from "../src/server.ts";
import {
  connect,
  type InProcessDaemon,
  refusedReply,
  sessionConn,
  startInProcessDaemon,
  stopInProcessDaemon,
  userConn,
} from "./helpers.ts";

const CLI = fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url));
const SID = "0c000000-0000-4000-8000-000000000001";
const NEXT = "0c000000-0000-4000-8000-000000000002";
const RUN = "mgq1k2x3abcd1234";

const LineSchema = jsonText(JsonObjectSchema);

/** Write `<configDir>/sessions/<pid>.json` naming `sid`, as Claude Code
 * writes one for its process (and rewrites when /clear starts a new id):
 * `startedAt` after the process started, as Claude Code's is. */
function recordSession(
  configDir: string,
  pid: number,
  sid: string,
  startedAt: number = Date.now(),
): void {
  fs.mkdirSync(path.join(configDir, "sessions"), { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "sessions", `${String(pid)}.json`),
    JSON.stringify({ pid, sessionId: sid, cwd: "/tmp", startedAt, kind: "interactive" }),
  );
}

/** A module's name of its run as session `sid`. */
function nameOf(sid: string, configDir: string, extra: object = {}): object {
  return {
    op: "module_hello",
    sid,
    protocol: PROTOCOL_VERSION,
    ccmsg_version: "9.9.9",
    config_dir: configDir,
    run_id: RUN,
    started_at: 1_791_955_713_123,
    hyoui_session_id: "hy-1",
    ...extra,
  };
}

/** `ccmsg sidecar pipe` to `ctx`'s daemon, a child of this process, with the
 * lines it passes back read one at a time: the reply to each request asked,
 * and the pushes (`nextPush`) in the order they came. */
function openPipe(ctx: InProcessDaemon) {
  const proc = Bun.spawn([process.execPath, CLI, "sidecar", "pipe"], {
    env: { ...process.env, CCMSG_STATE_DIR: ctx.daemon.paths.stateDir },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let sent = 0;
  const pushes: Record<string, unknown>[] = [];
  async function line(): Promise<string> {
    for (;;) {
      const at = buffered.indexOf("\n");
      if (at >= 0) {
        const next = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        return next;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error(`the pipe ended: ${await new Response(proc.stderr).text()}`);
      buffered += decoder.decode(value, { stream: true });
    }
  }
  return {
    proc,
    /** Send `request` and read the reply that names it. */
    async ask(request: object): Promise<Record<string, unknown>> {
      sent += 1;
      const id = `m${String(sent)}`;
      void proc.stdin.write(`${JSON.stringify({ ...request, request_id: id })}\n`);
      await proc.stdin.flush();
      for (;;) {
        const read = parseWith(LineSchema, await line());
        if (!read.ok) throw new Error(read.failure.summary);
        if (read.value.request_id === id) return read.value;
        if (read.value.ev !== undefined) pushes.push(read.value);
      }
    },
    /** The next push the daemon wrote on the pipe. */
    async nextPush(): Promise<Record<string, unknown>> {
      for (;;) {
        const pushed = pushes.shift();
        if (pushed !== undefined) return pushed;
        const read = parseWith(LineSchema, await line());
        if (!read.ok) throw new Error(read.failure.summary);
        if (read.value.ev !== undefined) pushes.push(read.value);
      }
    },
    async close(): Promise<void> {
      await proc.stdin.end();
      await proc.exited;
    },
  };
}

async function started(): Promise<{ ctx: InProcessDaemon; configDir: string }> {
  const ctx = await startInProcessDaemon();
  const configDir = path.join(ctx.base, "module-config");
  recordSession(configDir, process.pid, SID);
  return { ctx, configDir };
}

/** Wait until `done` holds, reading the daemon's state after each turn. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(done()).toBe(true);
}

describe("module_hello on a pipe", () => {
  test("taken: the connection is the session's, and the run is live with the checked pid", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      // The reply carries the logins (DR-0074 §18): the pipe's process is a
      // child of this one, so its login is this process's. The daemon's read
      // of the current login is let end first, so the reply's is the one held.
      await ctx.daemon.login.refresh();
      const reply = await pipe.ask(nameOf(SID, configDir, { cwd: ctx.base, branch: "b" }));
      const own = ctx.daemon.login.own;
      const current = ctx.daemon.login.current;
      const peer = ownLogin();
      expect(reply).toEqual({
        ok: true,
        request_id: "m1",
        protocol: PROTOCOL_VERSION,
        ...(own !== undefined && peer !== undefined
          ? { session_login: { bootsessionuuid: own.bootsessionuuid, asid: peer.asid } }
          : {}),
        ...(own !== undefined ? { login: own } : {}),
        ...(current !== undefined ? { current_login: current } : {}),
      });
      const runs = ctx.daemon.sidecarRuns.liveOf(SID);
      expect(runs.map((r) => [r.runId, r.pid, r.hyouiSessionId])).toEqual([
        [RUN, process.pid, "hy-1"],
      ]);
      const user = await userConn(ctx);
      const row = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect([row?.cwd, row?.ccmsg_version]).toEqual([fs.realpathSync(ctx.base), "9.9.9"]);
      user.close();
      // Session-role ops are served on the connection from here on.
      expect((await pipe.ask({ op: "peer_list" })).ok).toBe(true);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // 何を保証するか: run の記録は名乗りの ccmsg_version を持ち、同じ sid の CLI の
  // hello (セッションの Bash から実行した、別の版の CLI) では変わらない (DR-0079 §7、A4)。
  // peers の行の ccmsg_version (最後の hello の版) はその hello で変わる
  test("the run keeps the version its name said; a CLI's hello for the session does not move it", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      await pipe.ask(nameOf(SID, configDir));
      const cli = await sessionConn(ctx, SID, { ccmsg_version: "9.9.10" });
      cli.close();
      expect(ctx.daemon.sidecarRuns.liveOf(SID).map((r) => r.ccmsgVersion)).toEqual(["9.9.9"]);
      const user = await userConn(ctx);
      const row = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(row?.ccmsg_version).toBe("9.9.10");
      user.close();
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // 何を保証するか: run の記録は名乗りの plugin 名を持つ。daemon 自身の plugin 名と
  // 違う名前もそのまま持ち、名前の無い名乗りは ccmsg-v1 とし、受け付けない名前の
  // 名乗りは断る (DR-0079 §7)
  test("the run keeps the plugin its name said, ccmsg-v1 when it said none", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const plugins = () => ctx.daemon.sidecarRuns.liveOf(SID).map((r) => r.ccmsgPlugin);
    try {
      expect((await pipe.ask(nameOf(SID, configDir, { ccmsg_plugin: "ccmsg-v2" }))).ok).toBe(false);
      expect(plugins()).toEqual([]);
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      expect(plugins()).toEqual(["ccmsg-v1"]);
      expect((await pipe.ask(nameOf(SID, configDir, { ccmsg_plugin: "ccmsg" }))).ok).toBe(true);
      expect(plugins()).toEqual(["ccmsg"]);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // 何を保証するか: run が名乗った hyoui の端末は、人の `peers` の行には
  // hyoui_session_id として載り、エージェントの `peers` tool が読む
  // peer_list の応答とその tool の文には載らない。run が去れば行からも消える。
  test("the terminal a run names is on the person's peers row, not in peer_list", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      const row = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(row?.hyoui_session_id).toBe("hy-1");

      const listed = parseWith(PeerListResponseSchema, await pipe.ask({ op: "peer_list" }));
      if (!listed.ok) throw new Error(listed.failure.summary);
      expect(listed.value.peers.map((p) => p.sid)).toContain(SID);
      expect(JSON.stringify(listed.value)).not.toContain("hy-1");
      expect(peersText(listed.value.peers)).not.toContain("hy-1");

      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(SID).length === 0);
      const gone = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(gone?.hyoui_session_id).toBeUndefined();
    } finally {
      user.close();
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  // 何を保証するか: セッションのログイン (DR-0074 §7) は、run を名乗った接続
  // の相手 (ここでは試験のプロセスの子の中継プロセス) の `asid` をカーネルから
  // 読んだ値と daemon 自身の `bootsessionuuid` であり、人の `peers` の行には
  // login として載る。エージェントの `peers` tool が読む peer_list の応答には
  // 載らない (エージェントのコンテキストに入れないため)。run が去れば行から
  // も消える。中継プロセスは試験のプロセスの子のため、値は試験のプロセスの
  // ログインと一致する。macOS 以外では読み取れないため載らない。peer_list に
  // 載らないことは OS によらず確認するため、その前に daemon 自身のログインと
  // run の asid を注入し、行に login が載った状態で確認する。
  test("the login of the process that names a run is on the person's peers row, not in peer_list", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      const row = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(row?.login).toEqual(ownLogin());

      const injected = { bootsessionuuid: "F43D1F64-B0CE-4F28-B399-0D881D03E2F0", asid: 4_242_424 };
      ctx.daemon.login = createLoginWatch(
        () => ctx.daemon,
        injected,
        async () => ({
          state: "known",
          asid: injected.asid,
        }),
      );
      for (const run of ctx.daemon.sidecarRuns.liveOf(SID)) run.asid = injected.asid;
      const injectedRow = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(injectedRow?.login).toEqual(injected);
      const listed = await pipe.ask({ op: "peer_list" });
      expect(listed.ok).toBe(true);
      expect(JSON.stringify(listed)).toContain(SID);
      expect(JSON.stringify(listed)).not.toContain(injected.bootsessionuuid);
      expect(JSON.stringify(listed)).not.toContain("4242424");

      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(SID).length === 0);
      const gone = (await user.requestOk({ op: "peers" })).peers.find((p) => p.sid === SID);
      expect(gone?.login).toBeUndefined();
    } finally {
      user.close();
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  test("the run goes when the pipe's connection closes", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(SID).length === 0);
    } finally {
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 §4: the process that names a session is the one whose record
  // names it. Another session's id is refused, and nothing is registered.
  test("a name the parent process does not run is refused as unknown_peer", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      const reply = await pipe.ask(nameOf(NEXT, configDir));
      expect(reply.ok).toBe(false);
      const refusal = refusedReply("module_hello", JSON.stringify(reply)).error;
      expect(refusal.code).toBe("unknown_peer");
      expect(refusal.msg).toBe(
        `process ${String(process.pid)} runs session ${SID}, not ${NEXT} (its id may have just changed: /clear, /resume)`,
      );
      expect(ctx.daemon.sidecarRuns.liveOf(NEXT)).toEqual([]);
      expect(ctx.daemon.sessions.has(NEXT)).toBe(false);
      // Nothing of a session is served on a connection whose name was refused.
      expect((await pipe.ask({ op: "peer_list" })).ok).toBe(false);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a parent that is not a session in a dir the daemon reaches is refused", async () => {
    const { ctx } = await started();
    const pipe = openPipe(ctx);
    try {
      const elsewhere = path.join(ctx.base, "no-such-config");
      const reply = await pipe.ask(nameOf(SID, elsewhere));
      const refusal = refusedReply("module_hello", JSON.stringify(reply)).error;
      expect([refusal.code, refusal.msg]).toEqual([
        "unknown_peer",
        `process ${String(process.pid)} is not a Claude Code session in a config dir this daemon reaches`,
      ]);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // The parent's pid was an ended session's, whose record is still there:
  // the record was written before the parent started, and is not used.
  test("a parent that started after its record was written is refused", async () => {
    const { ctx, configDir } = await started();
    const ownStart = processStartedAt(process.pid);
    if (ownStart === undefined) throw new Error("this process's start cannot be read");
    recordSession(configDir, process.pid, SID, ownStart - 60_000);
    const pipe = openPipe(ctx);
    try {
      const reply = await pipe.ask(nameOf(SID, configDir));
      const refusal = refusedReply("module_hello", JSON.stringify(reply)).error;
      expect([refusal.code, refusal.msg]).toEqual([
        "unknown_peer",
        `process ${String(process.pid)} started after its sessions/${String(process.pid)}.json was written: the record is of an earlier process that had the pid`,
      ]);
      expect(ctx.daemon.sidecarRuns.liveOf(SID)).toEqual([]);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // A connection that is not a module's pipe: this process connects itself,
  // so the parent the daemon reads is the test runner's, which runs no
  // session. Naming this process's session from here is refused.
  test("a process that is not the session's child cannot name it", async () => {
    const { ctx, configDir } = await started();
    const client = await connect(ctx.sock);
    try {
      const refusal = await client.requestError({
        op: "module_hello",
        sid: SID,
        protocol: PROTOCOL_VERSION,
        ccmsg_plugin: CCMSG_PLUGIN,
        config_dir: configDir,
        run_id: RUN,
        started_at: 1,
      });
      expect(refusal.error.code).toBe("unknown_peer");
      expect(ctx.daemon.sidecarRuns.liveOf(SID)).toEqual([]);
    } finally {
      client.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 Q3: /clear and /resume name the run again on the same pipe. The
  // daemon reads the same process's record again for each name.
  test("named again under a new id on the same pipe: the record is read again", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      // Before Claude Code has rewritten its record, the new id is refused.
      expect((await pipe.ask(nameOf(NEXT, configDir))).ok).toBe(false);
      recordSession(configDir, process.pid, NEXT);
      expect((await pipe.ask(nameOf(NEXT, configDir))).ok).toBe(true);
      expect(ctx.daemon.sidecarRuns.liveOf(SID)).toEqual([]);
      expect(ctx.daemon.sidecarRuns.liveOf(NEXT).map((r) => r.runId)).toEqual([RUN]);
      // The old id is the process's no more.
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(false);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

// DR-0071 §6 stage 2: the rows that go into the conversation and the
// replies to the daemon's requests come on the pipe, as the run named there.
describe("requests on a pipe", () => {
  const ROW = { uuid: "u-1", door: "prompt", message: { type: "user" } };

  test("transcript_push is the named session's; before the name it is refused", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      const early = await pipe.ask({ op: "transcript_push", rows: [ROW] });
      const refusal = refusedReply("transcript_push", JSON.stringify(early)).error;
      expect(refusal.code).toBe("hello_required");
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      expect(await pipe.ask({ op: "transcript_push", rows: [ROW] })).toEqual({
        ok: true,
        request_id: "m3",
      });
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 §6 stage 5: the module's permit tool asks permit_request on its
  // pipe, as the session the run is named as (the op takes a session alone,
  // DR-0040 §2); before the name it is refused, and nothing is asked.
  test("permit_request is the named session's; before the name it is refused", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const permit = { blocked: "x", commands: [{ command: "git push" }], voice: "push の許可を" };
    try {
      const early = await pipe.ask({ op: "permit_request", permit });
      expect(refusedReply("permit_request", JSON.stringify(early)).error.code).toBe(
        "hello_required",
      );
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      expect(await pipe.ask({ op: "permit_request", permit })).toEqual({
        ok: true,
        request_id: "m3",
      });
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

// DR-0071 §6 stage 4: a run is asked on its pipe, each request inside a
// `module_request` push, and its reply is taken from that pipe alone.
describe("the daemon's requests on a pipe", () => {
  /** The request in a push the daemon wrote on a pipe, read as the
   * `module_request` it must be, to session `sid`. */
  function requestOn(pushed: Record<string, unknown>, sid: string): SidecarRequest {
    const read = parseWith(ModuleRequestEventSchema, pushed);
    if (!read.ok) throw new Error(`not a module_request: ${read.failure.summary}`);
    expect(read.value.sid).toBe(sid);
    return read.value.request;
  }

  /** The next push on `pipe` that asks `op`, past the others (the facts
   * the name asks for). */
  async function nextAsking(
    pipe: ReturnType<typeof openPipe>,
    sid: string,
    op: SidecarRequest["op"],
  ): Promise<SidecarRequest> {
    for (;;) {
      const request = requestOn(await pipe.nextPush(), sid);
      if (request.op === op) return request;
    }
  }

  test("the name asks the run for its facts on the pipe, and the reply there is taken", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      expect(ctx.daemon.sidecarRuns.liveOf(SID).map((r) => r.to.name)).toEqual([
        `${SID}.${RUN} pipe`,
      ]);
      const facts = requestOn(await pipe.nextPush(), SID);
      expect(facts).toEqual({ v: 1, op: "session.facts", id: facts.id, args: {} });
      const result = { model: "claude-opus-5-5", at: 1_791_955_713_123 };
      const taken = await pipe.ask({
        op: "sidecar_reply",
        reply: { id: facts.id, ok: true, result },
      });
      expect(taken.ok).toBe(true);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  test("a person's input, a subagent's text, a turn's stop and a rename go on the pipe, and each reply is the answer", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      const answer = async (request: SidecarRequest, result: object): Promise<void> => {
        const taken = await pipe.ask({
          op: "sidecar_reply",
          reply: { id: request.id, ok: true, result },
        });
        expect(taken.ok).toBe(true);
      };

      const prompted = user.request({
        op: "user_prompt",
        session_id: SID,
        text: "ls -la",
        mode: "bash",
      });
      const send = await nextAsking(pipe, SID, "prompt.send");
      expect(send.args).toEqual({ text: "ls -la", mode: "bash" });
      await answer(send, { outcome: "accepted" });
      expect(await prompted).toEqual({ ok: true, outcome: "accepted" });

      const appended = user.request({
        op: "user_message",
        session_id: SID,
        agent_id: "a1",
        text: "その方針で",
      });
      const append = await nextAsking(pipe, SID, "agent.append");
      expect(append.args).toEqual({ agentId: "a1", text: "その方針で" });
      await answer(append, { outcome: "appended" });
      expect(await appended).toEqual({ ok: true, outcome: "appended" });

      const aborted = user.request({ op: "turn_abort", session_id: SID });
      await answer(await nextAsking(pipe, SID, "turn.abort"), { outcome: "aborted" });
      expect(await aborted).toEqual({ ok: true });

      const renamed = user.request({ op: "session_rename", session_id: SID, title: "新しい名前" });
      const rename = await nextAsking(pipe, SID, "session.rename");
      expect(rename.args).toEqual({ name: "新しい名前" });
      await answer(rename, { outcome: "renamed" });
      expect(await renamed).toMatchObject({ ok: true, outcome: "renamed" });
    } finally {
      user.close();
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0071 Q3, Q6: the reply to a request written on a pipe is that pipe's
  // to give, under whatever id the run is named by then; no other
  // connection of the session can give it.
  test("a reply is taken from the pipe the request went on, after /clear too, and from no other", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    const user = await userConn(ctx);
    const other = await sessionConn(ctx, SID, { config_dir: configDir });
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      const prompted = user.request({ op: "user_prompt", session_id: SID, text: "hi" });
      const send = await nextAsking(pipe, SID, "prompt.send");
      const reply: SidecarReply = { id: send.id, ok: true, result: { outcome: "accepted" } };
      // The session's other connection is not the one the request went on.
      const refused = await other.request({ op: "sidecar_reply", reply });
      expect(refusedReply("sidecar_reply", JSON.stringify(refused)).error.code).toBe("not_found");
      recordSession(configDir, process.pid, NEXT);
      expect((await pipe.ask(nameOf(NEXT, configDir))).ok).toBe(true);
      expect((await pipe.ask({ op: "sidecar_reply", reply })).ok).toBe(true);
      expect(await prompted).toEqual({ ok: true, outcome: "accepted" });
    } finally {
      user.close();
      other.close();
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // no_module and session_changed come from the runs the pipes name: the
  // run goes with its pipe's connection, and a run named under the
  // session's next id tells a session that changed its id.
  test("no pipe: no_module; the run named under the next id: session_changed", async () => {
    const { ctx, configDir } = await started();
    const user = await userConn(ctx);
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      recordSession(configDir, process.pid, NEXT);
      expect((await pipe.ask(nameOf(NEXT, configDir))).ok).toBe(true);
      expect(await user.request({ op: "user_prompt", session_id: SID, text: "x" })).toEqual({
        ok: true,
        outcome: "not_delivered",
        reason: "session_changed",
      });
      await pipe.close();
      await until(() => ctx.daemon.sidecarRuns.liveOf(NEXT).length === 0);
      expect(await user.request({ op: "user_prompt", session_id: NEXT, text: "x" })).toEqual({
        ok: true,
        outcome: "not_delivered",
        reason: "no_module",
      });
    } finally {
      user.close();
      pipe.proc.kill();
      await stopInProcessDaemon(ctx);
    }
  });

  // DR-0035 §3: the runs of a session are asked one at a time, oldest
  // first, and a run that cannot take input passes the text to the next.
  test("two runs: the older is asked first, and its no_terminal passes the text to the next", async () => {
    const { ctx, configDir } = await started();
    const older = openPipe(ctx);
    const newer = openPipe(ctx);
    const user = await userConn(ctx);
    try {
      expect(
        (await newer.ask(nameOf(SID, configDir, { run_id: "mgq1k2x3newer999", started_at: 2_000 })))
          .ok,
      ).toBe(true);
      expect(
        (await older.ask(nameOf(SID, configDir, { run_id: "mgq1k2x3older999", started_at: 1_000 })))
          .ok,
      ).toBe(true);
      const prompted = user.request({ op: "user_prompt", session_id: SID, text: "hi" });
      const first = await nextAsking(older, SID, "prompt.send");
      expect(
        (
          await older.ask({
            op: "sidecar_reply",
            reply: {
              id: first.id,
              ok: true,
              result: { outcome: "not_delivered", reason: "no_terminal" },
            },
          })
        ).ok,
      ).toBe(true);
      const second = await nextAsking(newer, SID, "prompt.send");
      expect(second.id).not.toBe(first.id);
      expect(
        (
          await newer.ask({
            op: "sidecar_reply",
            reply: { id: second.id, ok: true, result: { outcome: "accepted" } },
          })
        ).ok,
      ).toBe(true);
      expect(await prompted).toEqual({ ok: true, outcome: "accepted" });
    } finally {
      user.close();
      await older.close();
      await newer.close();
      await stopInProcessDaemon(ctx);
    }
  });
});

// DR-0002 §4: a session whose connection named an older minor of the
// daemon's major is served, and an op of it whose arguments the daemon's
// schema refuses is told that its module is older than the daemon, and what
// makes it new. A refusal for another reason, and one to a connection that
// named the daemon's own protocol, is the text it is without that.
describe("the refusal of an op's arguments to a session of an older protocol", () => {
  const OLDER = { major: PROTOCOL_VERSION.major, minor: PROTOCOL_VERSION.minor - 1 };
  const NOTE = `この module は daemon より古い版 (protocol ${String(OLDER.major)}.${String(OLDER.minor)}、daemon は ${String(PROTOCOL_VERSION.major)}.${String(PROTOCOL_VERSION.minor)}) なので、引数の形が合わない。/reload-plugins かセッションの再起動で module を新しくする`;
  /** A call of the tool `session` in a shape the daemon's schema refuses:
   * the target named by a field the op does not have. */
  const UNREADABLE = { op: "session_tool", call: { op: "restart", sid: NEXT } };

  /** The refusal `reply` carries. */
  function refusalOf(reply: Record<string, unknown>): { code: string; msg: string } {
    const read = parseWith(ErrorResponseSchema, reply);
    if (!read.ok) throw new Error(`not a refusal: ${JSON.stringify(reply)}`);
    return read.value.error;
  }

  // 何を保証するか: 古い minor を名乗った module の pipe で、引数の検査で断られた
  // op の断りの文には、module が古いことと新しくする方法が添えられる
  test("a module that named an older minor is told its module is older", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir, { protocol: OLDER }))).ok).toBe(true);
      const refused = refusalOf(await pipe.ask(UNREADABLE));
      expect(refused.code).toBe("invalid_args");
      expect(refused.msg).toContain("call.session_id: Invalid key");
      expect(refused.msg).toContain(NOTE);
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // 何を保証するか: daemon と同じ版を名乗った module には、同じ断りに案内を添えない
  test("a module of the daemon's protocol is not told so", async () => {
    const { ctx, configDir } = await started();
    const pipe = openPipe(ctx);
    try {
      expect((await pipe.ask(nameOf(SID, configDir))).ok).toBe(true);
      const refused = refusalOf(await pipe.ask(UNREADABLE));
      expect(refused.code).toBe("invalid_args");
      expect(refused.msg).toContain("call.session_id: Invalid key");
      expect(refused.msg).not.toContain("module は daemon より古い版");
    } finally {
      await pipe.close();
      await stopInProcessDaemon(ctx);
    }
  });

  // 何を保証するか: daemon.sock の session role の hello で古い minor を名乗った
  // 接続にも、引数の検査の断りに案内を添える。引数は読めて別の理由で断る op
  // (invalid_args であっても) には添えない
  test("a session's hello of an older minor: told on an unreadable op, not on another refusal", async () => {
    const root = fs.realpathSync(os.tmpdir());
    const ctx = await startInProcessDaemon({
      config: { session_launcher: { launch_command: ["/usr/bin/true"], root_dirs: [root] } },
    });
    const c = await connect(ctx.sock);
    try {
      await c.requestOk({
        op: "hello",
        protocol: OLDER,
        role: "session",
        sid: SID,
        cwd: "/tmp",
      });
      const unreadable = await c.requestRefusal(UNREADABLE);
      expect(unreadable.error.code).toBe("invalid_args");
      expect(unreadable.error.msg).toContain(NOTE);
      const other = await c.requestError({
        op: "session_tool",
        call: {
          op: "continue",
          cwd: path.join(root, `ccmsg-no-such-dir-${String(process.pid)}`),
          prompt: "p",
        },
      });
      expect(other.error.code).toBe("invalid_args");
      expect(other.error.msg).not.toContain("module は daemon より古い版");
    } finally {
      c.close();
      await stopInProcessDaemon(ctx);
    }
  });
});
