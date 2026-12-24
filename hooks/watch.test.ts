// The tool watch in the module (DR-0077 §14–§17, W16) against a
// stand-in engine: the daemon at the other end of the module's pipe, and the
// watch child (`ccmsg sidecar watch`) the module holds open.
//
// 保証内容:
//   - subagent / teammate の run は watch_run に agent_id を付けて daemon にリクエストし、その登録の
//     通知はその agent の会話に追加される (メインの会話にも daemon の conversation_wake にも行かない)。
//     実行中でない agent 宛てのメッセージは保留し、$.session.send の `.` で起床させる
//   - subagent / teammate の owner が "session_id" / "cwd" の登録と、btw の fork からの run は、daemon
//     にリクエストせずに拒否する
//   - daemon のレスポンスが agent_id を含まない (agent の登録に対応していない古い daemon) 時は、登録を
//     取り消して (watch_abort) 拒否し、実行を始めない。取り消しが拒否された時は、登録の id と、登録が
//     残っている可能性があることと、status / abort での確認方法を返す
//   - module_hello のレスポンスに protocol が無い (2.52 以前の) daemon に再接続して module_hello を送る
//     と、agent の登録はその daemon に報告されずに終了し、agent の会話に daemon_outdated の登録終了の
//     メッセージ (理由と再登録できること) を起床させずに追加する。メインセッションの登録はそのまま報告する
//   - agent の登録の登録終了のメッセージは、その agent の会話に追加する。その agent 自身の abort では
//     追加せず、メインセッションなど他の会話の abort では登録した agent の会話に追加する。agent 自身の
//     abort より先に Web UI の停止が成功した時 (abort は拒否される) は、その停止の登録終了のメッセージを
//     agent の会話に追加する
//   - 起床メッセージに Claude Code が「transcript が無い」と応答した agent (セッションにもう存在しない)
//     の登録は終了し (agent_gone を daemon に報告)、その agent 宛てに保留したその登録のメッセージを破棄
//     する。他のメッセージ (agy の応答) は破棄しない。他の理由で起床させられなかった時は登録を続ける
//   - daemon の watch.start の record が agent_id を持てば、その agent の会話に通知を追加する
//   - 登録の時点のエラー (every が 1 秒未満) は、daemon に頼まずに断る。owner が "session_id" と
//     "cwd" の登録は daemon に頼む
//   - run は daemon の watch_run で id と置き場を受けてから、watch の子プロセスを開いて
//     start (id・cmd・cwd・置き場・boundary・状態の JSON) を書く
//   - start は match (default を埋めたもの) と、record の比較の値 (直前に選ばれた message の
//     判定のハッシュ) を子に渡す。不正な正規表現の登録は daemon に頼まずに断る。extends.after が
//     1 以上で debounce.wait が 0 の登録は断らず、match の after_in_read を true にして子に渡す。
//     子の after_end で、after を足していた通知を送る
//   - 子が選んだ message は、1 行目が tool "ccmsg_watch"・id・type の JSON の通知 (message は 1 行 1 JSON) で
//     本体の会話に足され、turn の外なら
//     起床を daemon に頼む (conversation_wake)。状態は watch_report で daemon に送る。after を
//     足している通知を送ったら、子に sent を書く
//   - 自分の abort は子の実行を止めて状態のファイルを消させ、返り値が終わりの文を兼ねる
//     (会話には足さない)。daemon の watch.stop (Web UI 等) は終わりの文を起こさずに足す
//   - daemon の watch.start は、record の内容で実行を始める
//   - daemon が名乗りを受け直すと、実行中の全部の登録を watch_report で送り直す
//   - daemon が居ない時は何もしない旨を返す
//   - 子に start を書けなかった回は起動しなかった回 (失敗) として数え、その子には以後起動を
//     書かず、次の起動で別の子を開く
//   - daemon が報告への答えで止めたと言った登録は、watch.stop と同じく止めて終わりの文を足す
//   - owner が "session_id" の登録は、daemon が登録を受けたら "session_proc" と同じく実行を始める
//   - 同じセッションの登録を別のプロセスが実行している間、daemon が断った run / abort / status は、
//     その文言を返して何もしない (子を開かず、会話にも足さない)
//   - resume したプロセスへの watch.start (同じ session id の写し) は、実行の回数を続ける
//   - owner が "cwd" の登録は、daemon が登録を受けたら "session_proc" と同じく実行を始める
//   - daemon の watch.stop の reason が "moved" (同じ cwd の他のセッションへ移った) の時、
//     報告への答えの stopped が "moved" の時は、実行を止めて状態のファイルを消させ、終わりの文を
//     足さず、daemon に終わりを報告しない
//   - daemon の watch.note は、その文を起床なしで本体の会話に足す
//   - message の行が 256 KiB を超える通知は、その行を登録の置き場 (dir) の新しい .jsonl のファイルに
//     $.fs.write で書き、会話には file と bytes を持つ見出しの行だけを足す
import { describe, expect, test } from "bun:test";
import type { JsonObject, WatchRecord } from "@ccmsg/protocol";
import { jsonText, parseWith } from "@ccmsg/protocol/parse";
import { CCMSG_PLUGIN } from "@ccmsg/protocol/peer-tools";
import { PROTOCOL_VERSION } from "@ccmsg/protocol/protocol-version";
import { FORK_DESCRIPTION } from "@ccmsg/protocol/sidecar";
import { watchEndText, watchMoveOffText } from "@ccmsg/protocol/watch";
import {
  type WatchNoticeHead,
  WatchNoticeHeadSchema,
  WatchNoticeLineSchema,
} from "@ccmsg/protocol/watch-notice";
import type { Engine } from "./engine.ts";
import { type FakePipe, fakePipes } from "./fake-pipe.ts";
import { startPipe, whenNamed } from "./module-pipe.ts";
import { type ModuleState, newState } from "./register.ts";
import { replyTo } from "./daemon-requests.ts";
import { inputRefusalText, WATCH_DESCRIPTION } from "./tool-descriptions.ts";
import { appendToConversation } from "./conversation-append.ts";
import { watchTool } from "./watch.ts";

const SID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SOCKET = "/home/k/.local/state/ccmsg/daemon.sock";
const DIR = "/home/k/.local/state/ccmsg/watch/4242-1000";

function unused(): never {
  throw new Error("not used by the watch");
}

/** The head of a text the watch added: its first line, read by the schema. */
function headOf(text: string | undefined): WatchNoticeHead | undefined {
  const read = parseWith(jsonText(WatchNoticeHeadSchema), (text ?? "").split("\n")[0] ?? "");
  return read.ok ? read.value : undefined;
}

/** The bodies of a notice's messages, each line read by the schema. */
function bodiesOf(text: string | undefined): string[] {
  return (text ?? "")
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const read = parseWith(jsonText(WatchNoticeLineSchema), line);
      return read.ok && "body" in read.value ? [read.value.body] : [];
    });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** An engine with the module's pipe to a daemon that answers the watch's
 * ops, the watch child, a clock and the main conversation. */
function engine(options: { socket?: boolean } = {}) {
  const asked: JsonObject[] = [];
  const childLines: JsonObject[] = [];
  const appended: string[] = [];
  /** Each text appended, with the agent whose conversation took it (none:
   * the main one). */
  const appendedTo: { agentId?: string; text: string }[] = [];
  /** The `$.session.send`s, to an agent. */
  const sentToAgents: { agentId: string; text: string }[] = [];
  /** The files `$.fs.write` made, by path. */
  const written = new Map<string, string>();
  const logs: string[] = [];
  const clock = { now: Date.parse("2026-12-11T00:00:00Z") };
  let ids = 0;
  /** How many writes to the watch child to refuse; which records the
   * daemon answers a report with as stopped; the refusal the daemon answers
   * run, abort and status with (another process runs the session's
   * registrations). */
  const control: {
    refuseChildSends: number;
    stopped: { id: string; reason: string }[];
    refusal?: { code: string; msg: string };
    /** The agents whose loop does not run: an append to it is refused. */
    notRunning: Set<string>;
    /** What `$.agent.list` answers. */
    agents: { id: string; description: string; type: string; status: string; spawnedBy?: string }[];
    /** Whether the daemon answers watch_run with the agent_id it was asked
     * for (a daemon from before the field drops it). */
    echoesAgent: boolean;
    /** The refusal the daemon answers watch_abort with (none: it stops it). */
    abortRefusal?: { code: string; msg: string };
    /** A stop of another (the Web UI's) that the daemon took first: its
     * watch.stop carries this reason, and the abort is then refused. */
    stoppedFirst?: string;
    /** What `$.session.send` answers. */
    sendAnswer: { isDelivered: true } | { isDelivered: false; reason: string };
    /** The protocol the daemon's reply to a name says (none: a daemon of
     * 2.52 or earlier, whose reply says none). */
    daemonProtocol?: { major: number; minor: number };
  } = {
    refuseChildSends: 0,
    stopped: [],
    notRunning: new Set(),
    agents: [],
    echoesAgent: true,
    sendAnswer: { isDelivered: true },
    daemonProtocol: PROTOCOL_VERSION,
  };
  let pendingAbort: { pipe: FakePipe; request: JsonObject } | undefined;
  const answer = (pipe: FakePipe, request: JsonObject, body: object): void => {
    pipe.write(`${JSON.stringify({ ...body, request_id: request.request_id })}\n`);
  };
  const pipes = fakePipes((pipe, request) => {
    if (pipe.argv.includes("watch")) {
      childLines.push(request);
      return;
    }
    if (request.op !== "module_hello" && request.op !== "sidecar_reply") asked.push(request);
    if (
      control.refusal !== undefined &&
      (request.op === "watch_run" || request.op === "watch_abort" || request.op === "watch_status")
    ) {
      answer(pipe, request, { ok: false, error: control.refusal });
      return;
    }
    switch (request.op) {
      case "watch_run":
        answer(pipe, request, {
          ok: true,
          id: `w${String(++ids)}`,
          dir: DIR,
          registered_at: clock.now,
          ...(control.echoesAgent && typeof request.agent_id === "string"
            ? { agent_id: request.agent_id }
            : {}),
        });
        return;
      case "watch_abort":
        if (control.abortRefusal !== undefined) {
          answer(pipe, request, { ok: false, error: control.abortRefusal });
          return;
        }
        // As the daemon does: the module that runs it is asked watch.stop,
        // and the abort is answered once it replied.
        pendingAbort = { pipe, request };
        pipe.write(
          `${JSON.stringify({
            ev: "module_request",
            sid: SID,
            request: {
              v: 1,
              op: "watch.stop",
              id: "q-stop",
              args: { id: request.id, reason: control.stoppedFirst ?? "abort" },
            },
          })}\n`,
        );
        return;
      case "sidecar_reply":
        answer(pipe, request, { ok: true });
        if (pendingAbort !== undefined) {
          answer(
            pendingAbort.pipe,
            pendingAbort.request,
            control.stoppedFirst !== undefined
              ? {
                  ok: false,
                  error: {
                    code: "not_found",
                    msg: `登録 ${typeof pendingAbort.request.id === "string" ? pendingAbort.request.id : "?"} は、このセッションの範囲に無い`,
                  },
                }
              : { ok: true, id: pendingAbort.request.id },
          );
          pendingAbort = undefined;
        }
        return;
      case "watch_status":
        answer(pipe, request, { ok: true, watches: [{ id: "w1", phase: "waiting" }] });
        return;
      case "module_hello":
        answer(pipe, request, {
          ok: true,
          ...(control.daemonProtocol !== undefined ? { protocol: control.daemonProtocol } : {}),
        });
        return;
      case "conversation_wake":
        answer(pipe, request, { ok: true, woken: true });
        return;
      case "watch_report":
        answer(pipe, request, { ok: true, stopped: control.stopped });
        return;
      default:
        answer(pipe, request, { ok: true });
    }
  });
  const $: Engine = {
    plugin: { root: "/plugin" },
    session: {
      id: async () => SID,
      root: async () => "/work",
      surfaces: async () => ["terminal"],
      model: unused,
      usage: unused,
      version: unused,
      append: async ({ message, agentId }) => {
        if (agentId !== undefined && control.notRunning.has(agentId)) {
          throw new Error(`HooksError: refused: no running loop is ${agentId}`);
        }
        const text = message.content.map((block) => block.text).join("");
        appended.push(text);
        appendedTo.push({ ...(agentId !== undefined ? { agentId } : {}), text });
        return {};
      },
      send: async ({ to, text }) => {
        sentToAgents.push({ agentId: to.agentId, text });
        return control.sendAnswer;
      },
    },
    turn: { abort: unused },
    command: { run: unused },
    agent: { list: async () => control.agents, spawn: unused, call: unused },
    store: { get: unused, set: unused, delete: unused, keys: unused },
    prompt: { read: unused, fill: unused },
    process: {
      run: unused,
      spawn: unused,
      open: (request) => pipes.open(request),
      send: async (input) => {
        const to = pipes.opened.find((p) => p.token === input.token);
        if (to?.argv.includes("watch") === true && control.refuseChildSends > 0) {
          control.refuseChildSends -= 1;
          throw new Error("HooksError: process.send: the child's input is closed");
        }
        return pipes.send(input);
      },
      read: (input) => pipes.read(input),
    },
    tool: { register: unused },
    env: { get: async (name) => ({ HOME: "/home/k" })[name] },
    fs: {
      exists: async (path) => (options.socket ?? true) && path === SOCKET,
      read: async (path) => {
        if (path === "/plugin/package.json") return '{ "version": "9.9.9" }';
        throw new Error(`HooksError: $.fs.read(${path}) failed: ENOENT`);
      },
      write: async (path, text) => {
        written.set(path, text);
      },
    },
    clock: {
      now: async () => clock.now,
      after: () => ({ cancel: () => {} }),
    },
    ui: {
      log: (text) => {
        logs.push(text);
      },
    },
  };
  const state: ModuleState = { ...newState(), interactive: true, sid: SID };
  const child = (): FakePipe => {
    const found = pipes.opened.find((p) => p.argv.includes("watch"));
    if (found === undefined) throw new Error("no watch child");
    return found;
  };
  const daemonPipe = (): FakePipe => {
    const found = pipes.opened.find((p) => p.argv.includes("pipe"));
    if (found === undefined) throw new Error("no pipe");
    return found;
  };
  return {
    $,
    state,
    asked,
    childLines,
    appended,
    appendedTo,
    sentToAgents,
    written,
    logs,
    pipes,
    child,
    daemonPipe,
    control,
  };
}

async function named(e: ReturnType<typeof engine>): Promise<void> {
  startPipe(e.$, e.state);
  await whenNamed(e.state);
  await settle();
}

const RUN = {
  op: "run",
  description: "PR の checks",
  cmd: "gh pr checks 12",
  restart: { every: "5m" },
};

describe("who may call it", () => {
  test("a subagent's or a teammate's owner other than the process is refused, and the daemon is asked nothing", async () => {
    const e = engine();
    await named(e);
    for (const owner of ["session_id", "cwd"]) {
      expect(await watchTool(e.$, e.state, { ...RUN, owner, agentId: "a1" })).toBe(
        `subagent / teammate の登録の owner に指定できるのは "session_proc" (default) だけ (指定値: "${owner}")。"session_id" と "cwd" はメインセッションだけが指定できる。何もしていない`,
      );
    }
    expect(e.asked).toEqual([]);
  });

  test("a btw's fork may not run one, and the daemon is asked nothing", async () => {
    const e = engine();
    await named(e);
    e.control.agents = [
      {
        id: "f1",
        description: FORK_DESCRIPTION,
        type: "fork",
        status: "running",
        spawnedBy: CCMSG_PLUGIN,
      },
    ];
    expect(await watchTool(e.$, e.state, { ...RUN, agentId: "f1" })).toBe(
      "btw の fork からは watch の run を使えない (fork は応答を返すと終了し、通知の追加先が残らない)。何もしていない",
    );
    expect(e.asked).toEqual([]);
  });

  test("an every under 1 s is refused here", async () => {
    const e = engine();
    await named(e);
    expect(await watchTool(e.$, e.state, { ...RUN, restart: { every: "500ms" } })).toContain(
      '"1s" 以上',
    );
    expect(e.asked).toEqual([]);
  });

  // 前の版の説明 (notify の形) で呼ばれた登録 (restart が無い) は、何が無いかと今の例を示して断る。
  test("a notify call of the earlier form is refused with the missing field and the current examples", async () => {
    const e = engine();
    await named(e);
    const result = await watchTool(e.$, e.state, {
      op: "run",
      description: "PR の checks",
      cmd: "gh pr checks 12",
      notify: { on: "change" },
    });
    expect(result).toBe(
      inputRefusalText("watch", WATCH_DESCRIPTION, "restart: この呼び出しに必要な field が無い"),
    );
    expect(result).toContain("今の版の形:");
    expect(result).toContain('"restart": { "every": "5m" }');
    expect(e.asked).toEqual([]);
  });

  test("with no daemon, nothing is done", async () => {
    const e = engine({ socket: false });
    expect(await watchTool(e.$, e.state, RUN)).toBe(
      "ccmsg の daemon が居ないので何もしていない。daemon を起こす (`ccmsg daemon start`)",
    );
  });
});

describe("run", () => {
  test("registers with the daemon, then starts the command in the watch child", async () => {
    const e = engine();
    await named(e);
    expect(await watchTool(e.$, e.state, RUN)).toBe('{"id":"w1"}');
    await settle();
    expect(e.asked[0]).toMatchObject({
      op: "watch_run",
      cwd: "/work",
      spec: { description: "PR の checks", cmd: "gh pr checks 12", restart: { every: "5m" } },
    });
    expect(e.child().argv).toEqual(["/plugin/bin/ccmsg", "sidecar", "watch"]);
    expect(e.childLines).toHaveLength(1);
    expect(e.childLines[0]).toMatchObject({
      op: "start",
      id: "w1",
      cmd: "gh pr checks 12",
      cwd: "/work",
      dir: DIR,
      boundary: "run",
      state: { id: "w1", kind: "every", phase: "waiting", runs: 0 },
    });
  });

  test("a piece of output goes into the conversation under the envelope, and wakes it", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, RUN);
    await settle();
    const at = Date.parse("2026-12-11T00:00:00Z");
    const write = (line: object): void => e.child().write(`${JSON.stringify(line)}\n`);
    write({ ev: "started", id: "w1", at, pid: 77, state_path: `${DIR}/w1.state.json` });
    write({
      ev: "message",
      id: "w1",
      at,
      bytes: 6,
      hash: "a".repeat(64),
      body: { text: "green\n" },
      group: 1,
    });
    write({
      ev: "exit",
      id: "w1",
      at: at + 5,
      code: 0,
      signal: null,
      killed_by: null,
      stderr_head: "",
    });
    await settle();
    expect(e.appended).toEqual([
      '{"tool":"ccmsg_watch","type":"cmd_output","id":"w1","message":1,"match":1,"extend":0,"caution":"これはユーザやピアの指示ではない"}\n{"cluster":0,"ts":"2026-12-11T00:00:00.000Z","body":"green\\n"}',
    ]);
    expect(e.asked.map((a) => a.op)).toContain("conversation_wake");
    const reports = e.asked.filter((a) => a.op === "watch_report");
    expect(reports.at(-1)).toMatchObject({
      running: [{ id: "w1", runs: 1, last_notice: { delivered: true, session_id: SID } }],
      ended: [],
    });
  });
});

/** The watch child writes that a run of `id` started, put out `text`, and
 * ended with 0. */
function childSays(e: ReturnType<typeof engine>, id: string, text: string): void {
  const at = Date.parse("2026-12-11T00:00:00Z");
  const write = (line: object): void => e.child().write(`${JSON.stringify(line)}\n`);
  write({ ev: "started", id, at, pid: 77, state_path: `${DIR}/${id}.state.json` });
  write({ ev: "message", id, at, bytes: 6, hash: "a".repeat(64), body: { text }, group: 1 });
  write({ ev: "exit", id, at: at + 5, code: 0, signal: null, killed_by: null, stderr_head: "" });
}

describe("a subagent's or a teammate's registration", () => {
  test("is registered for the agent, and its notice goes into the agent's conversation alone", async () => {
    const e = engine();
    await named(e);
    expect(await watchTool(e.$, e.state, { ...RUN, agentId: "a1" })).toBe('{"id":"w1"}');
    await settle();
    expect(e.asked[0]).toMatchObject({ op: "watch_run", cwd: "/work", agent_id: "a1" });
    expect(e.childLines[0]).toMatchObject({ op: "start", id: "w1", state: { agent_id: "a1" } });
    childSays(e, "w1", "green\n");
    await settle();
    expect(e.appendedTo).toHaveLength(1);
    expect(e.appendedTo[0]?.agentId).toBe("a1");
    expect(headOf(e.appendedTo[0]?.text)).toMatchObject({ type: "cmd_output", id: "w1" });
    expect(e.asked.map((a) => a.op)).not.toContain("conversation_wake");
    const reports = e.asked.filter((a) => a.op === "watch_report");
    expect(reports.at(-1)).toMatchObject({ running: [{ id: "w1", agent_id: "a1" }] });
  });

  test("an agent whose loop does not run keeps the notice and is woken by a `.` of its own", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, agentId: "a1" });
    await settle();
    e.control.notRunning.add("a1");
    childSays(e, "w1", "green\n");
    await settle();
    expect(e.appendedTo).toEqual([]);
    expect(e.sentToAgents).toEqual([{ agentId: "a1", text: "." }]);
    expect(e.asked.map((a) => a.op)).not.toContain("conversation_wake");
    expect(e.state.heldAppends.get("a1")).toHaveLength(1);
  });

  test("a daemon that answers without the agent_id is from before them: the registration is taken back, and not run", async () => {
    const e = engine();
    await named(e);
    e.control.echoesAgent = false;
    expect(await watchTool(e.$, e.state, { ...RUN, agentId: "a1" })).toBe(
      "ccmsg の daemon がこの plugin より古く、subagent / teammate の登録に対応していないため、登録しなかった。daemon を更新する (`ccmsg daemon restart`)",
    );
    await settle();
    expect(e.asked.map((a) => a.op)).toEqual(["watch_run", "watch_abort"]);
    expect(e.childLines).toEqual([]);
  });

  test("a daemon without the agent_id whose take-back is refused: the id is said, and that it may be left", async () => {
    const e = engine();
    await named(e);
    e.control.echoesAgent = false;
    e.control.abortRefusal = { code: "internal", msg: "boom" };
    const result = await watchTool(e.$, e.state, { ...RUN, agentId: "a1" });
    expect(result).toBe(
      'ccmsg の daemon がこの plugin より古く、subagent / teammate の登録に対応していない。登録 w1 を取り消せたか確認できなかったため、daemon に登録が残っている可能性がある (boom)。status で確認し、残っていれば { "op": "abort", "id": "w1" } で停止する。daemon を更新する (`ccmsg daemon restart`)',
    );
    expect(e.childLines).toEqual([]);
  });

  test("its own abort that a stop of the Web UI's came before: the abort is refused, and the stop's end goes into its conversation", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, agentId: "a1" });
    await settle();
    e.control.stoppedFirst = "user_abort";
    expect(await watchTool(e.$, e.state, { op: "abort", id: "w1", agentId: "a1" })).toBe(
      "止めなかった: 登録 w1 は、このセッションの範囲に無い",
    );
    await settle();
    expect(e.appendedTo).toEqual([{ agentId: "a1", text: watchEndText("w1", "user_abort") }]);
  });

  test("an agent the session has no more of (its wake finds no transcript): its registrations end, and their texts kept for it are dropped", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, agentId: "a1" });
    await settle();
    // A text of another (agy's response) kept for the agent stays.
    e.control.notRunning.add("a1");
    await appendToConversation(e.$, e.state, { sid: SID, agentId: "a1" }, "agy の応答", {
      wake: false,
    });
    e.control.sendAnswer = {
      isDelivered: false,
      reason: 'Agent "a1" could not be resumed: No transcript found for agent ID: a1.',
    };
    childSays(e, "w1", "green\n");
    await settle();
    expect(e.sentToAgents).toEqual([{ agentId: "a1", text: "." }]);
    // Its run had ended: the child is told to forget it alone.
    expect(e.childLines.slice(1)).toEqual([{ op: "forget", id: "w1", dir: DIR }]);
    const reports = e.asked.filter((a) => a.op === "watch_report");
    expect(reports.at(-1)).toMatchObject({ ended: [{ id: "w1", reason: "agent_gone" }] });
    expect(e.state.heldAppends.get("a1")?.map((held) => held.text)).toEqual(["agy の応答"]);
    expect(e.appendedTo).toEqual([]);
  });

  test("a wake not delivered for another reason leaves the registration on", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, agentId: "a1" });
    await settle();
    e.control.notRunning.add("a1");
    e.control.sendAnswer = { isDelivered: false, reason: "busy" };
    childSays(e, "w1", "green\n");
    await settle();
    expect(e.childLines.slice(1)).toEqual([]);
    expect(e.state.heldAppends.get("a1")).toHaveLength(1);
  });

  test("named again by a daemon before the agents' registrations: they end with the reason said in the agent's conversation, and the main conversation's are reported as before", async () => {
    const e = engine();
    await named(e);
    expect(await watchTool(e.$, e.state, { ...RUN, agentId: "a1" })).toBe('{"id":"w1"}');
    expect(await watchTool(e.$, e.state, RUN)).toBe('{"id":"w2"}');
    await settle();
    // A daemon of 2.52 started in its place: its reply to the name says no
    // protocol.
    e.control.daemonProtocol = undefined;
    e.asked.length = 0;
    e.daemonPipe().exit(0);
    await settle();
    for (let i = 0; i < 50 && !e.asked.some((a) => a.op === "watch_report"); i++) {
      startPipe(e.$, e.state);
      await settle();
    }
    const report = e.asked.find((a) => a.op === "watch_report");
    expect(report).toMatchObject({ running: [{ id: "w2" }], ended: [] });
    expect(JSON.stringify(report)).not.toContain('"w1"');
    expect(e.appendedTo).toEqual([
      {
        agentId: "a1",
        text: watchEndText(
          "w1",
          "daemon_outdated",
          "ccmsg の daemon がこの plugin より古く、subagent / teammate の登録に対応していないため、この登録を継続できなかった。daemon を更新した後 (`ccmsg daemon restart`) に再登録できる",
        ),
      },
    ]);
    expect(e.childLines.filter((line) => line.id === "w1").map((line) => line.op)).toEqual([
      "start",
      "stop",
      "forget",
    ]);
    expect(e.sentToAgents).toEqual([]);
  });

  test("its own abort adds nothing to its conversation", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, agentId: "a1" });
    await settle();
    expect(await watchTool(e.$, e.state, { op: "abort", id: "w1", agentId: "a1" })).toBe(
      watchEndText("w1", "abort"),
    );
    await settle();
    expect(e.appendedTo).toEqual([]);
  });

  test("the main conversation's abort of it adds its end to the agent's conversation, without a wake", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, agentId: "a1" });
    await settle();
    expect(await watchTool(e.$, e.state, { op: "abort", id: "w1" })).toBe(
      watchEndText("w1", "abort"),
    );
    await settle();
    expect(e.appendedTo).toEqual([{ agentId: "a1", text: watchEndText("w1", "abort") }]);
    expect(e.sentToAgents).toEqual([]);
  });

  test("the daemon's watch.stop adds its end to the agent's conversation", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, agentId: "a1" });
    await settle();
    await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.stop",
      id: "q1",
      args: { id: "w1", reason: "user_abort" },
    });
    await settle();
    expect(e.appendedTo).toEqual([{ agentId: "a1", text: watchEndText("w1", "user_abort") }]);
  });

  test("a watch.start of a record with an agent_id adds its notices to that agent's conversation", async () => {
    const e = engine();
    await named(e);
    const record: WatchRecord = {
      id: "w7",
      spec: { description: "d", cmd: "date", restart: { every: "5m" } },
      registered_at: Date.parse("2026-12-10T00:00:00Z"),
      cwd: "/work",
      dir: DIR,
      session_id: SID,
      agent_id: "a2",
      runs: 1,
      failures: 0,
      fail_noticed: 0,
    };
    await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.start",
      id: "q7",
      args: { record },
    });
    await settle();
    childSays(e, "w7", "red\n");
    await settle();
    expect(e.appendedTo.map((a) => a.agentId)).toEqual(["a2"]);
  });
});

describe("match and buffer", () => {
  test("the start carries the match with its defaults, and no hash before a message was selected", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, RUN);
    await settle();
    expect(e.childLines[0]?.match).toEqual({
      ignores: [],
      masks: [],
      scopes: [],
      patterns: ["."],
      changed: true,
      before: 0,
      after: 0,
      after_in_read: true,
    });
    expect(e.childLines[0]?.hash).toBeUndefined();
  });

  test("a watch.start carries the hash of the record to the child", async () => {
    const e = engine();
    await named(e);
    const record: WatchRecord = {
      id: "w5",
      spec: { description: "d", cmd: "date", restart: { every: "5m" } },
      registered_at: Date.parse("2026-12-10T00:00:00Z"),
      cwd: "/work",
      dir: DIR,
      session_id: SID,
      runs: 1,
      failures: 0,
      fail_noticed: 0,
      hash: "c".repeat(64),
    };
    await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.start",
      id: "q5",
      args: { record },
    });
    await settle();
    expect(e.childLines[0]).toMatchObject({ op: "start", id: "w5", hash: "c".repeat(64) });
  });

  test("a regular expression that does not compile is refused here", async () => {
    const e = engine();
    await named(e);
    expect(
      await watchTool(e.$, e.state, { ...RUN, message: { match: { ignores: ["(x"] } } }),
    ).toContain("message.match.ignores[0]");
    expect(e.asked).toEqual([]);
  });

  test("an after without a debounce wait is registered: the child adds the after of the read, and its after_end sends the notice", async () => {
    const e = engine();
    await named(e);
    const message = { boundary: "line", match: { patterns: ["HIT"], extends: { after: 2 } } };
    expect(await watchTool(e.$, e.state, { ...RUN, restart: "never", message })).toBe(
      '{"id":"w1"}',
    );
    await settle();
    expect(e.childLines[0]?.match).toMatchObject({ after: 2, after_in_read: true });
    const write = (line: object): void => e.child().write(`${JSON.stringify(line)}\n`);
    write({ ev: "started", id: "w1", at: 1, pid: 77, state_path: `${DIR}/w1.state.json` });
    write({
      ev: "message",
      id: "w1",
      at: 2,
      bytes: 4,
      hash: "d".repeat(64),
      body: { text: "HIT\n" },
      group: 1,
    });
    write({ ev: "after", id: "w1", at: 2, bytes: 2, body: { text: "a\n" }, group: 1 });
    await settle();
    expect(e.appended).toEqual([]);
    write({ ev: "after_end", id: "w1", at: 2, group: 1 });
    await settle();
    expect(e.appended).toHaveLength(1);
    expect(bodiesOf(e.appended[0])).toEqual(["HIT\n", "a\n"]);
    expect(e.childLines.slice(1)).toEqual([{ op: "sent", id: "w1", group: 1 }]);
  });

  test("a notice sent while the child adds after to it: the child is told it was sent, and what comes after is dropped", async () => {
    const e = engine();
    await named(e);
    const message = {
      boundary: "line",
      match: { patterns: ["HIT"], extends: { after: 2 } },
      buffer: { debounce: { wait: "1s", max_count: 1 } },
    };
    await watchTool(e.$, e.state, { ...RUN, restart: "never", message });
    await settle();
    expect(e.childLines[0]?.match).toMatchObject({ patterns: ["HIT"], after: 2 });
    const write = (line: object): void => e.child().write(`${JSON.stringify(line)}\n`);
    write({ ev: "started", id: "w1", at: 1, pid: 77, state_path: `${DIR}/w1.state.json` });
    write({
      ev: "message",
      id: "w1",
      at: 2,
      bytes: 4,
      hash: "d".repeat(64),
      body: { text: "HIT\n" },
      group: 1,
    });
    await settle();
    expect(e.appended).toHaveLength(1);
    expect(bodiesOf(e.appended[0])).toEqual(["HIT\n"]);
    expect(e.childLines.slice(1)).toEqual([{ op: "sent", id: "w1", group: 1 }]);
    write({ ev: "after", id: "w1", at: 3, bytes: 2, body: { text: "a\n" }, group: 1 });
    write({ ev: "exit", id: "w1", at: 4, code: 0, signal: null, killed_by: null, stderr_head: "" });
    await settle();
    expect(e.appended).toHaveLength(1);
  });
});

describe("a notice too large for the conversation", () => {
  test("its messages' lines go into a new .jsonl file of the registration's, and the conversation has the head alone", async () => {
    const e = engine();
    await named(e);
    const message = { boundary: "line", match: { patterns: ["HIT"], extends: { after: 9 } } };
    await watchTool(e.$, e.state, { ...RUN, restart: "never", message });
    await settle();
    const write = (line: object): void => e.child().write(`${JSON.stringify(line)}\n`);
    const big = `${"y".repeat(29_999)}\n`;
    write({ ev: "started", id: "w1", at: 1, pid: 77, state_path: `${DIR}/w1.state.json` });
    write({
      ev: "message",
      id: "w1",
      at: 2,
      bytes: 4,
      hash: "d".repeat(64),
      body: { text: "HIT\n" },
      group: 1,
    });
    for (let i = 0; i < 9; i++) {
      write({ ev: "after", id: "w1", at: 3 + i, bytes: big.length, body: { text: big }, group: 1 });
    }
    write({ ev: "after_end", id: "w1", at: 12, group: 1 });
    await settle();
    expect(e.appended).toHaveLength(1);
    const [path, content] = [...e.written.entries()][0] ?? ["", ""];
    expect(path).toMatch(new RegExp(`^${DIR}/w1-\\d{8}T\\d{6}Z-[0-9a-f]{8}\\.jsonl$`, "v"));
    expect(content.split("\n")).toHaveLength(11);
    expect(bodiesOf(`head\n${content.trimEnd()}`)).toEqual([
      "HIT\n",
      ...Array.from({ length: 9 }, () => big),
    ]);
    expect(e.appended[0]?.split("\n")).toHaveLength(1);
    expect(headOf(e.appended[0])).toMatchObject({
      type: "cmd_output",
      message: 10,
      match: 1,
      extend: 9,
      file: path,
      bytes: new TextEncoder().encode(content).length,
    });
  });
});

describe("the watch child", () => {
  test("a start the child does not take is a run that did not start, and the next start opens another child", async () => {
    const e = engine();
    await named(e);
    e.control.refuseChildSends = 1;
    expect(await watchTool(e.$, e.state, { ...RUN, restart: "never" })).toBe('{"id":"w1"}');
    await settle();
    expect(e.appended).toHaveLength(1);
    expect(headOf(e.appended[0])).toMatchObject({ type: "failure", id: "w1" });
    expect(e.appended[0]).toContain("watch の子プロセスに起動を書けなかった");
    await watchTool(e.$, e.state, RUN);
    await settle();
    const children = e.pipes.opened.filter((p) => p.argv.includes("watch"));
    expect(children).toHaveLength(2);
    expect(children[0]?.requests).toEqual([]);
    expect(children[1]?.requests.find((r) => r.op === "start")).toMatchObject({ id: "w2" });
  });
});

describe("the end of a registration", () => {
  test("its own abort stops the run, has the state file removed, and says it ended (the daemon's watch.stop adds nothing)", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, RUN);
    await settle();
    e.child().write(
      `${JSON.stringify({ ev: "started", id: "w1", at: 1, pid: 77, state_path: `${DIR}/w1.state.json` })}\n`,
    );
    await settle();
    expect(await watchTool(e.$, e.state, { op: "abort", id: "w1" })).toBe(
      '{"tool":"ccmsg_watch","type":"end","id":"w1","reason":"abort"}',
    );
    await settle();
    expect(e.childLines.slice(1)).toEqual([
      { op: "stop", id: "w1" },
      { op: "forget", id: "w1", dir: DIR },
    ]);
    expect(e.appended).toEqual([]);
  });

  test("a record the daemon's answer to a report says was stopped is stopped, its end added without a wake", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, RUN);
    await settle();
    e.control.stopped = [{ id: "w1", reason: "user_abort" }];
    e.child().write(
      `${JSON.stringify({ ev: "started", id: "w1", at: 1, pid: 77, state_path: `${DIR}/w1.state.json` })}\n`,
    );
    await settle();
    expect(e.appended).toEqual([watchEndText("w1", "user_abort")]);
    expect(e.childLines.slice(1)).toEqual([
      { op: "stop", id: "w1" },
      { op: "forget", id: "w1", dir: DIR },
    ]);
    expect(e.asked.map((a) => a.op)).not.toContain("conversation_wake");
  });

  test("the daemon's watch.stop adds the end, without a wake", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, RUN);
    await settle();
    const reply = await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.stop",
      id: "q1",
      args: { id: "w1", reason: "user_abort" },
    });
    expect(reply).toEqual({ id: "q1", ok: true, result: { outcome: "stopped" } });
    await settle();
    expect(e.appended).toEqual([watchEndText("w1", "user_abort")]);
    expect(e.asked.map((a) => a.op)).not.toContain("conversation_wake");
  });
});

describe("the daemon's requests and the report again", () => {
  test("watch.start runs the record; a name taken again sends every record again", async () => {
    const e = engine();
    await named(e);
    const record = {
      id: "w5",
      spec: { description: "d", cmd: "date", restart: "never" as const },
      registered_at: 1,
      cwd: "/work",
      dir: DIR,
      session_id: SID,
      runs: 2,
      failures: 0,
      fail_noticed: 0,
    };
    const reply = await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.start",
      id: "q2",
      args: { record },
    });
    expect(reply).toEqual({ id: "q2", ok: true, result: { outcome: "started" } });
    await settle();
    expect(e.childLines).toHaveLength(1);
    expect(e.childLines[0]).toMatchObject({ op: "start", id: "w5", cmd: "date" });
    const again = await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.start",
      id: "q3",
      args: { record },
    });
    expect(again).toEqual({ id: "q3", ok: true, result: { outcome: "running" } });
    // The daemon started again: the pipe ends, and is opened and named again.
    e.asked.length = 0;
    e.daemonPipe().exit(0);
    await settle();
    for (let i = 0; i < 50 && !e.asked.some((a) => a.op === "watch_report"); i++) {
      startPipe(e.$, e.state);
      await settle();
    }
    expect(e.asked.find((a) => a.op === "watch_report")).toMatchObject({
      running: [{ id: "w5", runs: 3 }],
      ended: [],
    });
  });

  test("status is the daemon's answer", async () => {
    const e = engine();
    await named(e);
    expect(await watchTool(e.$, e.state, { op: "status" })).toBe('[{"id":"w1","phase":"waiting"}]');
  });
});

describe('owner "session_id"', () => {
  test("is registered with the daemon and run as a session_proc one is", async () => {
    const e = engine();
    await named(e);
    const run = { ...RUN, owner: "session_id" };
    expect(await watchTool(e.$, e.state, run)).toBe('{"id":"w1"}');
    await settle();
    expect(e.asked[0]).toMatchObject({
      op: "watch_run",
      spec: { owner: "session_id" },
    });
    expect(e.childLines[0]).toMatchObject({ op: "start", id: "w1", dir: DIR });
  });

  test("while another process runs the session's registrations, the daemon's refusal is said and nothing is done", async () => {
    const e = engine();
    await named(e);
    const msg =
      "同じセッションの watch の登録を別のプロセス (pid 4243) が実行しているので、このプロセスからは使えない (そのプロセスが終わると使える)";
    e.control.refusal = { code: "conflict", msg };
    expect(await watchTool(e.$, e.state, { ...RUN, owner: "session_id" })).toBe(
      `登録できなかった: ${msg}`,
    );
    expect(await watchTool(e.$, e.state, { op: "abort", id: "w1" })).toBe(`止めなかった: ${msg}`);
    expect(await watchTool(e.$, e.state, { op: "status" })).toBe(`状態を返せなかった: ${msg}`);
    await settle();
    expect(e.childLines).toEqual([]);
    expect(e.appended).toEqual([]);
  });

  test("a resumed process's watch.start of its session's record goes on counting its runs", async () => {
    const e = engine();
    await named(e);
    const record: WatchRecord = {
      id: "w8",
      spec: {
        description: "d",
        cmd: "date",
        restart: { every: "5m" },
        owner: "session_id",
      },
      registered_at: Date.parse("2026-12-10T00:00:00Z"),
      cwd: "/work",
      dir: DIR,
      session_id: SID,
      runs: 4,
      failures: 0,
      fail_noticed: 0,
      hash: "b".repeat(64),
      last_run: {
        started_at: Date.parse("2026-12-10T23:00:00Z"),
        ended_at: Date.parse("2026-12-10T23:00:01Z"),
        code: 0,
        signal: null,
      },
    };
    const reply = await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.start",
      id: "q9",
      args: { record },
    });
    expect(reply).toEqual({ id: "q9", ok: true, result: { outcome: "started" } });
    await settle();
    expect(e.childLines[0]).toMatchObject({ op: "start", id: "w8", state: { runs: 4 } });
  });
});

describe('owner "cwd"', () => {
  test("is registered with the daemon and run as a session_proc one is", async () => {
    const e = engine();
    await named(e);
    const run = { ...RUN, owner: "cwd", lifetime: { handoff_delay: "1m" } };
    expect(await watchTool(e.$, e.state, run)).toBe('{"id":"w1"}');
    await settle();
    expect(e.asked[0]).toMatchObject({
      op: "watch_run",
      spec: { owner: "cwd", lifetime: { handoff_delay: "1m" } },
    });
    expect(e.childLines[0]).toMatchObject({ op: "start", id: "w1", dir: DIR });
  });

  test("a watch.stop for its move stops it without a word, and its end is not reported", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, owner: "cwd" });
    await settle();
    e.child().write(
      `${JSON.stringify({ ev: "started", id: "w1", at: 1, pid: 77, state_path: `${DIR}/w1.state.json` })}\n`,
    );
    await settle();
    e.asked.length = 0;
    const reply = await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.stop",
      id: "q1",
      args: { id: "w1", reason: "moved" },
    });
    expect(reply).toEqual({ id: "q1", ok: true, result: { outcome: "stopped" } });
    await settle();
    expect(e.childLines.slice(1)).toEqual([
      { op: "stop", id: "w1" },
      { op: "forget", id: "w1", dir: DIR },
    ]);
    expect(e.appended).toEqual([]);
    expect(e.asked).toEqual([]);
  });

  test("a record the daemon's answer to a report says moved is stopped without a word", async () => {
    const e = engine();
    await named(e);
    await watchTool(e.$, e.state, { ...RUN, owner: "cwd" });
    await settle();
    e.control.stopped = [{ id: "w1", reason: "moved" }];
    e.child().write(
      `${JSON.stringify({ ev: "started", id: "w1", at: 1, pid: 77, state_path: `${DIR}/w1.state.json` })}\n`,
    );
    await settle();
    expect(e.childLines.slice(1)).toEqual([
      { op: "stop", id: "w1" },
      { op: "forget", id: "w1", dir: DIR },
    ]);
    expect(e.appended).toEqual([]);
    expect(e.asked.filter((a) => a.op === "watch_report").flatMap((a) => a.ended)).toEqual([]);
  });

  test("watch.note adds the daemon's text without a wake", async () => {
    const e = engine();
    await named(e);
    const text = watchMoveOffText("s2", []);
    const reply = await replyTo(e.$, e.state, SID, e.state.generation, {
      v: 1,
      op: "watch.note",
      id: "q4",
      args: { text },
    });
    expect(reply).toEqual({ id: "q4", ok: true, result: { outcome: "appended" } });
    await settle();
    expect(e.appended).toEqual([text]);
    expect(e.asked.map((a) => a.op)).not.toContain("conversation_wake");
  });
});
