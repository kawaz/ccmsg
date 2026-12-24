// The module's pipe to the daemon (DR-0071): one child the module holds open
// with `$.process.open` (`ccmsg sidecar pipe`), which passes what the module
// sends to the daemon's socket and what the daemon writes back. Everything
// that needs judgement is here, not in the pipe: the run's name, which reply
// answers which request, and opening the pipe again.
//
// - The name: once the pipe is open, and again whenever the session changes
//   its id (/clear, /resume, on the same pipe: DR-0071 Q3), the module writes
//   `module_hello`: the session id, the build, the plugin it is of and the
//   wire's version, where the session is (from the state file
//   `ccmsg sidecar begin` writes, Q4), the run (an id drawn when the module
//   was loaded, kept across pipes and session ids), the terminal checked to
//   be this claude's, and that the run takes the daemon's requests on this
//   pipe. The daemon checks the session
//   against the pipe's parent process; a name refused as `unknown_peer` is
//   tried again a few times, since the process's record of its session may
//   be written just after the module asked (`sessions/<pid>.json` after
//   /clear) — see NAME_RETRY_MS. A check made later that finds the terminal
//   the name did not carry names the run again, with it.
// - Requests and replies: each request goes out with a `request_id` drawn on
//   this pipe, and the reply naming it settles the call waiting for it
//   (askOverPipe). A pipe that ends settles what is still waiting as
//   unanswered (Q6). Every request the module asks of the daemon is asked as
//   the run (pipeOp): the rows that went into the conversation, the
//   session's facts, the tools' requests (`permit` among them) and the
//   guidance's URL (DR-0071 §6, stages 2, 3 and 5). One goes out only once the daemon
//   took the name, waits for its reply as long as its op's bound
//   (PIPE_REPLY_WAIT_MS, Q12), and is not sent again: what does not arrive is
//   the daemon's to find again, or the caller's to say (Q6).
// - The daemon's requests (DR-0071 §6 stage 4): the daemon writes each as a
//   `module_request` push naming the session it is to, once it took the
//   run's name on the pipe. Each is run (daemon-requests.ts) and answered on
//   the pipe it came on, as `sidecar_reply`; a pipe that ended first drops
//   the reply, and the daemon takes its request as unconfirmed (Q6).
// - The logins (DR-0074 §18): the daemon's reply to a name it took carries
//   the login of the session's process, its own and the current one, and it
//   pushes each new read of the current login on the pipe. They are held for
//   the pipe while it is named (pipeLogins), and told to what listens for
//   them (login-note.ts).
// - A daemon from before the pipe's name refuses it as an op it does not
//   know: the pipe is then outdated, and asks nothing of it (Q5).
// - Opening again: a pipe that ends (the daemon stopped, the pipe was
//   killed) is opened again after a wait that doubles while pipes keep dying
//   young, and named again. Neither the module nor the pipe starts a daemon
//   (DR-0002 §2): while the daemon's socket is not there no pipe is opened.
//
// A session without a composer gets no pipe (DR-0071 §7). A Claude Code
// without `$.process.open` (before 2.1.336) gets none either, and one line in
// the debug log says so (DR-0071 §8): the daemon then has no way to the
// module, as for a session without one.
import * as v from "valibot";
import type { RequestInput } from "@ccmsg/protocol";
import {
  DAEMON_SOCKET,
  stateDirOf,
  TOOL_REPLY_WAIT_MS,
  unknownOpRefusalMsg,
} from "@ccmsg/protocol/module-op";
import {
  type CurrentLogin,
  CurrentLoginStreamEventSchema,
  type RunLogins,
  RunLoginsSchema,
} from "@ccmsg/protocol/login-identity";
import { errorText, jsonText, parseWith } from "@ccmsg/protocol/parse";
import { CCMSG_PLUGIN, RefusalTextSchema } from "@ccmsg/protocol/peer-tools";
import {
  PROTOCOL_VERSION,
  type ProtocolVersion,
  ProtocolVersionSchema,
} from "@ccmsg/protocol/protocol-version";
import { SessionStateFileTextSchema } from "@ccmsg/protocol/session-files";
import {
  MODULE_REQUEST_EVENT,
  ModuleRequestEnvelopeSchema,
  sidecarRunId,
} from "@ccmsg/protocol/sidecar";
import { readRequest, type Reply, replyTo, type RequestsHost } from "./daemon-requests.ts";
import type { Engine } from "./engine.ts";
import { ownTerminal } from "./own-terminal.ts";
import { followSessionId, hasComposer } from "./session-lifecycle.ts";

/** Waits before opening the pipe again: doubled per pipe that dies young (or
 * per look that finds no daemon's socket), from the first value up to the
 * last, and back to the first once a pipe has lived PIPE_STABLE_MS. The last
 * is the longest a daemon that started waits for the session's name.
 *
 * Design rationale: waiting on a timer rather than on an event. Nothing tells
 * the module that a daemon started listening (the sidecar's naming retries
 * the same way, packages/cli/src/sidecar.ts), and a look for the socket costs
 * one `$.fs.exists`, a pipe that cannot connect one short process. */
export const PIPE_REOPEN_MIN_MS = 250;
export const PIPE_REOPEN_MAX_MS = 5_000;
export const PIPE_STABLE_MS = 10_000;

/** Waits before naming the run again after the daemon refused the name as
 * `unknown_peer`, one per try: about 20 s in all, then the name waits for the
 * next change of id or the next pipe. */
export const NAME_RETRY_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000];

/** A request the module asks of the daemon as the run named on its pipe
 * (pipeOp). */
export type PipeRequest = Extract<RequestInput, { op: keyof typeof PIPE_REPLY_WAIT_MS }>;

/** How long a request asked as the run (pipeOp) waits for its reply, by op:
 * past it the request is unanswered, and a reply that comes later is
 * dropped. Each is longer than the daemon takes to answer the op at worst, so
 * a request the daemon is still working on is not given up on (DR-0071 Q12):
 *
 * - the ops a tool's hook waits on (`send_message`, `peer_list`,
 *   `session_tool`, `permit_request`, `comment_reply`, `agy_run`,
 *   `agy_status`, `agy_abort`, `watch_run`, `watch_abort`,
 *   `watch_status`): the daemon answers each within
 *   TOOL_REPLY_WAIT_MS (8 s), as `running` or unconfirmed when its work goes
 *   on past it. The hook's wait counts against
 *   its 10 s budget (the read loop that settles it runs on another hook's
 *   `$`), so the module waits 1 s over the daemon's and still answers before
 *   the budget runs out
 * - `agy_models`: the list may wait for `agy models` (15 s); 5 s over it. No
 *   hook waits on it (the tool is registered once the run is named, and
 *   again after a main turn's start without holding it)
 * - `ping`: the prompt waits for it before it goes in (the guidance's URL),
 *   so 3 s whatever the daemon takes (DR-0046 §6)
 * - the rest no hook waits on, and the daemon answers on reading, with no
 *   wait of its own: 10 s
 *
 * Design rationale: the module bounds the wait itself, as the host bounds a
 * fetch: nothing ends a request on the pipe that is never answered, and the
 * facts and the rows wait behind the one out. */
const TOOL_OP_WAIT_MS = TOOL_REPLY_WAIT_MS + 1_000;
export const PIPE_REPLY_WAIT_MS = {
  transcript_push: 10_000,
  sidecar_reply: 10_000,
  session_facts: 10_000,
  send_message: TOOL_OP_WAIT_MS,
  peer_list: TOOL_OP_WAIT_MS,
  session_tool: TOOL_OP_WAIT_MS,
  permit_request: TOOL_OP_WAIT_MS,
  comment_reply: TOOL_OP_WAIT_MS,
  agy_models: 20_000,
  agy_run: TOOL_OP_WAIT_MS,
  agy_status: TOOL_OP_WAIT_MS,
  agy_abort: TOOL_OP_WAIT_MS,
  conversation_wake: 10_000,
  watch_run: TOOL_OP_WAIT_MS,
  watch_abort: TOOL_OP_WAIT_MS,
  watch_status: TOOL_OP_WAIT_MS,
  watch_report: 10_000,
  ping: 3_000,
} as const;

/** The most of a request one `$.process.send` carries, in UTF-16 code units:
 * each is at most 3 bytes in UTF-8, so a piece stays under the 4 MiB a send
 * takes. A longer request goes in pieces, which the pipe passes on as bytes
 * and the daemon reads as the one line they make. */
export const PIPE_SEND_MAX_UNITS = 1 << 20;

/** What came of asking the daemon over the pipe:
 *
 * - `answered`: the daemon's reply, as text, for the caller to read with its
 *   op's reply schema (a refusal reads as ErrorResponse)
 * - `not_sent`: nothing went out (no pipe, or the send was refused)
 * - `unanswered`: the request went out and no reply came back, for the
 *   `cause` (UnansweredCause) */
export type PipeAskOutcome =
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "not_sent"; readonly reason: string }
  | Unanswered;

/** Why a request that went out has no reply:
 *
 * - `pipe_ended`: the request went out whole, and no reply can come on this
 *   pipe any more: its read ended or failed before the reply (the relay
 *   process exited, as when the daemon closed the connection, the daemon
 *   restarted or the session's shutdown ended it; or `$.process.read`
 *   threw)
 * - `timeout`: the pipe is still open, and no reply came within the wait
 * - `send_failed`: part of the request went out, and the daemon read a
 *   broken line it answers nothing under */
export type UnansweredCause = "pipe_ended" | "timeout" | "send_failed";

/** A request that went out with no reply: why (`cause`), and the reason in
 * words for a log or the tool's answer. */
export interface Unanswered {
  readonly kind: "unanswered";
  readonly cause: UnansweredCause;
  readonly reason: string;
}

/** What came of asking the daemon as the run named on the pipe (pipeOp), as
 * DR-0046 §6 told the outcomes apart:
 *
 * - `answered`: the daemon's reply, as text, for the caller to read with its
 *   op's reply schema (a refusal reads as ErrorResponse)
 * - `no_daemon`: nothing went out: no pipe is open (no daemon runs, or the
 *   pipe is being opened again), the run is not named on it (yet, or not as
 *   the session asked as), or the send was refused. `daemonSocket` is
 *   whether the daemon's socket is in the state dir: a daemon is there for
 *   the module to reach (it may have just started, or the pipe is being
 *   opened or named again)
 * - `outdated`: the daemon is from before the pipe's name; nothing went out
 * - `unanswered`: the request went out, and the pipe ended before the reply,
 *   none came within the op's PIPE_REPLY_WAIT_MS, or it went out in part
 *   (`cause`, UnansweredCause) */
export type PipeOpOutcome =
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "no_daemon"; readonly reason: string; readonly daemonSocket: boolean }
  | { readonly kind: "outdated" }
  | Unanswered;

/** One pipe the module holds. */
interface OpenPipe {
  readonly token: string;
  /** The engine's id of the pipe's child, as the `process.spawn` of its open
   * named it: what each send to the pipe is raised under (seenOnPipe). */
  readonly child: string | undefined;
  /** The calls waiting for a reply, by the request_id their request went
   * under. */
  readonly waiting: Map<string, (outcome: PipeAskOutcome) => void>;
  /** How many requests went out on this pipe: the next request_id. */
  sent: number;
  /** The session id the run was last named under on this pipe. */
  named?: string;
  /** The session id the daemon last took the run's name under: what the
   * connection is to the daemon until it takes another. */
  taken?: string;
  /** The terminal the run was last named with on this pipe (undefined: it
   * named none). */
  terminal?: string | undefined;
  /** The daemon refused the name as an op it does not know. */
  outdated: boolean;
  ended: boolean;
  /** The logins the daemon's reply to the last name it took said
   * (DR-0074 §18). */
  logins?: RunLogins;
  /** The protocol the daemon's reply to the last name it took said; none
   * when it said none (a daemon of 2.52 or earlier, DR-0077 §14). */
  daemonProtocol?: ProtocolVersion;
  /** The current login the daemon last pushed on this pipe, as new as any
   * reply's: the daemon pushes every read that changed it on a pipe it took
   * a name on, so a push read before a reply says what the reply says, and
   * one read after it is newer. */
  pushedCurrent?: { readonly current_login?: CurrentLogin };
}

export interface PipeState {
  /** This run, as every pipe of this load names it: drawn when the first of
   * them is named, which is about when the harness started, and kept across
   * pipes and session ids, so the daemon sees one run (DR-0071 Q9). */
  run?: { id: string; startedAt: number };
  modulePipe: {
    /** The pipe open now. */
    open?: OpenPipe;
    /** The open under way: the argv it starts, and the child the engine
     * named for it once its `process.spawn` was seen.
     *
     * Design rationale: `$.process.open` answers the token and the pid, and
     * a send is raised as a `process.spawn` naming neither, only the child's
     * id (`hch_<uuid>`). The open is raised the same way before it answers,
     * so its child is learned from it while it is under way. */
    opening?: { readonly argv: readonly string[]; child?: string };
    delay: number;
    /** Opening and naming run one at a time, so a session.start and a
     * command.run arriving together cannot each open a pipe. */
    starting: Promise<void>;
    /** This Claude Code has no `$.process.open`: no pipe for this load. */
    unavailable: boolean;
    /** The calls waiting for the daemon to take the run's name (whenNamed),
     * each settled at the next name it takes. */
    namedWaiters: (() => void)[];
    /** What runs at every name the daemon takes, for the load's life: a
     * daemon started again, or a pipe opened again, knows nothing of what
     * the module told the one before (the watch's registrations, DR-0077
     * §17). */
    namedListeners: (() => void)[];
    /** What runs whenever the daemon tells the logins anew (pipeLogins):
     * at every name it takes, and at every current login it pushes. */
    loginListeners: (() => void)[];
  };
}

export function newPipeState(): PipeState {
  return {
    modulePipe: {
      delay: PIPE_REOPEN_MIN_MS,
      starting: Promise.resolve(),
      unavailable: false,
      namedWaiters: [],
      namedListeners: [],
      loginListeners: [],
    },
  };
}

/** Whether the daemon has the run's name on the pipe open now. */
function isNamed(state: PipeState): boolean {
  const open = state.modulePipe.open;
  return open !== undefined && !open.ended && !open.outdated && open.taken !== undefined;
}

/** Settles once the daemon has the run's name on a pipe: now, if it has. A
 * session whose daemon never takes it leaves this unsettled. */
export function whenNamed(state: PipeState): Promise<void> {
  if (isNamed(state)) return Promise.resolve();
  return new Promise((resolve) => {
    state.modulePipe.namedWaiters.push(resolve);
  });
}

/** Wait for the daemon to take the run's name for `ms` at most, and not at
 * all while no daemon's socket is there to take it: what asks the daemon
 * once, right after the session's start (the guidance's URL), would
 * otherwise come before the pipe is named and find no daemon. Never rejects. */
export async function namedWithin($: Engine, state: PipeState, ms: number): Promise<void> {
  if (isNamed(state)) return;
  if (state.modulePipe.open === undefined && !(await daemonSocketThere($))) return;
  let timer: { cancel(): void } | undefined;
  const late = new Promise<void>((resolve) => {
    timer = $.clock.after(ms, resolve);
  });
  await Promise.race([whenNamed(state), late]).finally(() => timer?.cancel());
}

/** What the pipe reads and writes: its own state, the session it serves
 * (whether it has a composer, its id and generation), its terminal, and what
 * the daemon's requests run on. */
type PipeHost = PipeState & RequestsHost;

/** This run, as the pipes of this load name it: drawn by the first that asks,
 * which is about when the harness started. */
export async function runOf(
  $: Engine,
  state: Pick<PipeState, "run">,
): Promise<{ id: string; startedAt: number }> {
  if (state.run !== undefined) return state.run;
  const startedAt = await $.clock.now();
  state.run ??= { id: sidecarRunId(startedAt, Math.random()), startedAt };
  return state.run;
}

/** Split a stream of text pieces into lines; a piece may end mid-line. */
export function lineSplitter(onLine: (line: string) => void): (piece: string) => void {
  let rest = "";
  return (piece) => {
    const parts = (rest + piece).split("\n");
    rest = parts.pop() ?? "";
    for (const part of parts) if (part.trim() !== "") onLine(part);
  };
}

/** A line the daemon wrote, as far as the module tells it apart: a reply has
 * `ok` and names the request it answers; a push has `ev`. */
const ReplyLineSchema = jsonText(
  v.looseObject({ ok: v.boolean(), request_id: v.optional(v.string()) }),
);
const PushLineSchema = jsonText(v.looseObject({ ev: v.string() }));
const ModuleRequestLineSchema = jsonText(ModuleRequestEnvelopeSchema);

/** The daemon's reply to a name it took. */
const NamedTextSchema = jsonText(v.looseObject({ ok: v.literal(true) }));
/** The logins that reply carries (DR-0074 §18); a daemon from before them
 * carries none. */
const NamedLoginsTextSchema = jsonText(RunLoginsSchema);
/** The daemon's protocol that reply carries; a daemon of 2.52 or earlier
 * carries none. */
const NamedProtocolTextSchema = jsonText(
  v.looseObject({ protocol: v.optional(ProtocolVersionSchema) }),
);
const CurrentLoginLineSchema = jsonText(CurrentLoginStreamEventSchema);

/** The logins the daemon told on the pipe open now, while it has the run's
 * name there (DR-0074 §18): those of its reply to the name, with the current
 * login it pushed since. Undefined while no pipe is named: the daemon of a
 * pipe opened again tells them anew. */
export function pipeLogins(state: PipeState): RunLogins | undefined {
  const open = state.modulePipe.open;
  if (open === undefined || !isNamed(state) || open.logins === undefined) return undefined;
  const pushed = open.pushedCurrent;
  if (pushed === undefined) return open.logins;
  const { current_login: _told, ...held } = open.logins;
  return pushed.current_login === undefined
    ? held
    : { ...held, current_login: pushed.current_login };
}

/** The protocol of the daemon that has the run's name on the pipe open now,
 * as its reply to the name said it (DR-0077 §14). Undefined while no pipe is
 * named, and when the daemon said none (2.52 or earlier). */
export function pipeDaemonProtocol(state: PipeState): ProtocolVersion | undefined {
  const open = state.modulePipe.open;
  return open !== undefined && isNamed(state) ? open.daemonProtocol : undefined;
}

/** The part of the plugin's package.json the name reads: the version the
 * plugin's `ccmsg version` prints. */
const PackageVersionTextSchema = jsonText(v.object({ version: v.string() }));

/** The plugin's version, or undefined when package.json does not say it.
 *
 * Design rationale: the build's version is read from package.json rather
 * than bundled, so a release's bump leaves the bundle as it is. */
export async function pluginVersion($: Engine): Promise<string | undefined> {
  try {
    const read = parseWith(
      PackageVersionTextSchema,
      await $.fs.read(`${$.plugin.root}/package.json`),
    );
    if (read.ok) return read.value.version;
    $.ui.log(`ccmsg: the plugin's version is not read: ${read.failure.summary}`, { to: "debug" });
  } catch (e) {
    $.ui.log(`ccmsg: the plugin's version is not read: ${errorText(e)}`, { to: "debug" });
  }
  return undefined;
}

/** The daemon's state dir, as the session's environment names it: from
 * `HOME` unless CCMSG_STATE_DIR or XDG_STATE_HOME names it. */
export async function moduleStateDir($: Engine): Promise<string> {
  const [stateHome, xdgStateHome, home] = await Promise.all([
    $.env.get("CCMSG_STATE_DIR"),
    $.env.get("XDG_STATE_HOME"),
    $.env.get("HOME"),
  ]);
  return stateDirOf({ CCMSG_STATE_DIR: stateHome, XDG_STATE_HOME: xdgStateHome }, home ?? "");
}

/** Whether `path` is there; a check that fails says nothing either way. */
async function exists($: Engine, path: string): Promise<boolean | undefined> {
  try {
    return await $.fs.exists(path);
  } catch {
    return undefined;
  }
}

/** `ccmsg sidecar pipe`, beside this module. */
function pipeArgv(root: string): string[] {
  return [`${root}/bin/ccmsg`, "sidecar", "pipe"];
}

/** Keep one pipe, its run named under the session's current id: open one
 * when none is, name the run again on the one there when the id changed.
 * The session's id is the one the module serves from here (followSessionId):
 * the daemon writes a request under it only once the run is named so. */
export function startPipe($: Engine, state: PipeHost): void {
  const pipe = state.modulePipe;
  pipe.starting = pipe.starting
    .then(() => keepPipe($, state))
    .catch((e: unknown) => {
      $.ui.log(`ccmsg pipe: start failed: ${errorText(e)}`, { to: "debug" });
    });
}

async function keepPipe($: Engine, state: PipeHost): Promise<void> {
  const pipe = state.modulePipe;
  if (!(await hasComposer($, state))) return;
  const sid = await $.session.id();
  followSessionId(state, sid);
  if (pipe.unavailable) return;
  const open = pipe.open;
  if (open !== undefined) {
    if (open.named !== sid) void nameRun($, state, open, sid, 0);
    return;
  }
  const stateDir = await moduleStateDir($);
  if ((await exists($, `${stateDir}/${DAEMON_SOCKET}`)) === false) {
    reopenLater($, state);
    return;
  }
  const argv = pipeArgv($.plugin.root);
  const opening: NonNullable<PipeState["modulePipe"]["opening"]> = { argv };
  pipe.opening = opening;
  let opened: { token: string; pid: number };
  try {
    opened = await $.process.open({ argv });
  } catch (e) {
    pipe.opening = undefined;
    if (e instanceof TypeError) {
      pipe.unavailable = true;
      $.ui.log(
        `ccmsg pipe: this Claude Code cannot hold a child open ($.process.open, 2.1.336 or later): no pipe to the daemon (${errorText(e)})`,
        { to: "debug" },
      );
      return;
    }
    $.ui.log(`ccmsg pipe: not opened: ${errorText(e)}`, { to: "debug" });
    reopenLater($, state);
    return;
  }
  pipe.opening = undefined;
  const mine: OpenPipe = {
    token: opened.token,
    child: opening.child,
    waiting: new Map(),
    sent: 0,
    outdated: false,
    ended: false,
  };
  pipe.open = mine;
  void readPipe($, state, mine, await $.clock.now());
  void nameRun($, state, mine, sid, 0);
}

/** Open a pipe again after the current wait, which doubles for the next.
 * The wait goes through `$.clock.after`, which a module unload cancels: the
 * unload ends the pipe, and this keeps that end from being answered with a
 * new one. */
function reopenLater($: Engine, state: PipeHost): void {
  const pipe = state.modulePipe;
  const wait = pipe.delay;
  pipe.delay = Math.min(pipe.delay * 2, PIPE_REOPEN_MAX_MS);
  $.clock.after(wait, () => {
    if (pipe.open === undefined) startPipe($, state);
  });
}

/** Read `open` until it ends, each line of the daemon's to the call waiting
 * for it; then settle what still waits, and open the next pipe. */
async function readPipe(
  $: Engine,
  state: PipeHost,
  open: OpenPipe,
  openedAt: number,
): Promise<void> {
  const onLine = lineSplitter((line) => {
    takeLine($, state, open, line);
  });
  try {
    for (;;) {
      const piece = await $.process.read({ token: open.token });
      if ("exit" in piece) {
        const { code, signal } = piece.exit;
        $.ui.log(`ccmsg pipe: ended (code ${String(code)}, signal ${String(signal)})`, {
          to: "debug",
        });
        break;
      }
      if (piece.stream === "stdout") onLine(piece.text);
      else $.ui.log(`ccmsg pipe: ${piece.text.trimEnd()}`, { to: "debug" });
    }
  } catch (e) {
    $.ui.log(`ccmsg pipe: ${errorText(e)}`, { to: "debug" });
  }
  open.ended = true;
  for (const settle of open.waiting.values()) {
    settle({ kind: "unanswered", cause: "pipe_ended", reason: "the pipe ended before the reply" });
  }
  open.waiting.clear();
  const pipe = state.modulePipe;
  if (pipe.open !== open) return;
  pipe.open = undefined;
  if ((await $.clock.now()) - openedAt >= PIPE_STABLE_MS) pipe.delay = PIPE_REOPEN_MIN_MS;
  reopenLater($, state);
}

/** One line the daemon wrote: a reply settles the call waiting under its
 * request_id; a request of the daemon's (`module_request`) is run and
 * answered on this pipe; the daemon's `restarting`, before it closes the
 * connection (which ends the pipe), is read past. */
function takeLine($: Engine, state: PipeHost, open: OpenPipe, line: string): void {
  const reply = parseWith(ReplyLineSchema, line);
  if (reply.ok) {
    const id = reply.value.request_id;
    const settle = id === undefined ? undefined : open.waiting.get(id);
    if (id === undefined || settle === undefined) {
      $.ui.log(`ccmsg pipe: a reply no request waits for: ${line.slice(0, 200)}`, {
        to: "debug",
      });
      return;
    }
    open.waiting.delete(id);
    settle({ kind: "answered", text: line });
    return;
  }
  const push = parseWith(PushLineSchema, line);
  if (push.ok && push.value.ev === "restarting") return;
  if (push.ok && push.value.ev === "current_login") {
    takeCurrentLogin($, state, open, line);
    return;
  }
  if (push.ok && push.value.ev === MODULE_REQUEST_EVENT) {
    takeRequest($, state, open, line);
    return;
  }
  $.ui.log(`ccmsg pipe: dropped a line: ${line.slice(0, 200)}`, { to: "debug" });
}

/** The current login the daemon pushed on `open` (DR-0074 §18): held over
 * what its replies said, and told to what listens for the logins. */
function takeCurrentLogin($: Engine, state: PipeState, open: OpenPipe, line: string): void {
  const read = parseWith(CurrentLoginLineSchema, line);
  if (!read.ok) {
    $.ui.log(`ccmsg pipe: dropped a current login that does not read: ${read.failure.summary}`, {
      to: "debug",
    });
    return;
  }
  const { current_login } = read.value;
  open.pushedCurrent = current_login === undefined ? {} : { current_login };
  if (state.modulePipe.open === open) tellLogins($, state);
}

/** Run what listens for the logins, each caught on its own. */
function tellLogins($: Engine, state: PipeState): void {
  for (const listener of state.modulePipe.loginListeners) {
    try {
      listener();
    } catch (e) {
      $.ui.log(`ccmsg pipe: a listener of the logins failed: ${errorText(e)}`, { to: "debug" });
    }
  }
}

/** A request of the daemon's, which came on `open` as the `module_request`
 * push `line`: run it under the session it is to, in the generation the
 * module is in as it arrives (a request to an id the session has left is
 * the old one's: prompt.send keeps its text out), and answer it on `open`.
 * One that is not a request this module runs is logged and not answered. */
function takeRequest($: Engine, state: PipeHost, open: OpenPipe, line: string): void {
  const envelope = parseWith(ModuleRequestLineSchema, line);
  const read = envelope.ok ? readRequest(envelope.value.request) : envelope;
  if (!envelope.ok || !read.ok) {
    const why = read.ok ? "" : read.failure.summary;
    $.ui.log(
      `ccmsg pipe: dropped what is not a request this module runs (${why}): ${line.slice(0, 200)}`,
      { to: "debug" },
    );
    return;
  }
  const { sid } = envelope.value;
  const request = read.value;
  void replyTo($, state, sid, state.generation, request)
    .then((reply) => replyOn($, open, reply))
    .then(() => nameFoundTerminal($, state, open))
    .catch((e: unknown) => {
      $.ui.log(`ccmsg: request ${request.id} not answered: ${errorText(e)}`, { to: "debug" });
    });
}

/** sidecar_reply's reply, as far as the module reads it: whether the daemon
 * took the reply. */
const TakenTextSchema = jsonText(v.object({ ok: v.literal(true) }));

/** Hand `reply` to the daemon on `open`, the pipe its request came on. The
 * daemon takes a reply to a request it wrote on a pipe from that pipe alone,
 * under whatever id the run is named by then (/clear, /resume: DR-0071 Q3),
 * so it goes there even when another pipe is open now; a pipe that ended
 * drops it (Q6), and the daemon takes its request as unconfirmed at its
 * deadline. Never rejects, and never sends again: what does not land is
 * logged.
 *
 * Design rationale: not pipeOp, which asks as the run named on the pipe open
 * now. The daemon wrote the request only once it took a name on `open`, so
 * the connection is the session's whether or not this module has read the
 * name's reply yet. */
async function replyOn($: Engine, open: OpenPipe, reply: Reply): Promise<void> {
  const asked = await askOn(
    $,
    open,
    { op: "sidecar_reply", reply },
    { timeoutMs: PIPE_REPLY_WAIT_MS.sidecar_reply },
  );
  if (asked.kind !== "answered") {
    $.ui.log(`ccmsg: reply ${reply.id} not sent (${asked.kind}): ${asked.reason}`, {
      to: "debug",
    });
    return;
  }
  if (!parseWith(TakenTextSchema, asked.text).ok) {
    $.ui.log(`ccmsg: reply ${reply.id} refused: ${asked.text}`, { to: "debug" });
  }
}

/** When a check made after the run was named (a prompt.send's, after one
 * that could not read) found the terminal the name did not carry, name the
 * run again on `open`, so the daemon knows the run has one. Only after the
 * reply is sent, so the request that found it is answered first. */
function nameFoundTerminal($: Engine, state: PipeHost, open: OpenPipe): void {
  const found = state.checked?.terminal;
  const sid = open.named;
  if (found === undefined || sid === undefined || open.terminal === found) return;
  if (open.ended || state.modulePipe.open !== open) return;
  void nameRun($, state, open, sid, 0);
}

/** Ask the daemon `request` over the pipe open now, and the outcome. Never
 * rejects. `timeoutMs` bounds the wait for the reply: past it the outcome
 * is `unanswered`, and a reply that comes later is dropped. */
export function askOverPipe(
  $: Engine,
  state: PipeState,
  request: RequestInput,
  options: { readonly timeoutMs?: number } = {},
): Promise<PipeAskOutcome> {
  const open = state.modulePipe.open;
  if (open === undefined) return Promise.resolve({ kind: "not_sent", reason: "no pipe is open" });
  return askOn($, open, request, options);
}

/** Ask the daemon `request` as the run named on the pipe, and the outcome.
 * Never rejects, and never sends again (DR-0071 Q6). With `asSession`, the
 * request goes out only while the daemon has the run's name as that session:
 * the daemon takes a request on the pipe as the session the run is named as
 * (the rows of the session's conversation, its facts, the sender of its
 * tools' requests), and under an id the session has left it would be
 * another's. The reply is waited for as long as the op's PIPE_REPLY_WAIT_MS. */
export async function pipeOp(
  $: Engine,
  state: PipeState,
  request: PipeRequest,
  options: { readonly asSession?: string } = {},
): Promise<PipeOpOutcome> {
  const open = state.modulePipe.open;
  if (open === undefined || open.ended) {
    return {
      kind: "no_daemon",
      reason: "no pipe is open",
      daemonSocket: await daemonSocketThere($),
    };
  }
  if (open.outdated) return { kind: "outdated" };
  const { taken } = open;
  if (taken === undefined) {
    return { kind: "no_daemon", reason: "the run is not named yet", daemonSocket: true };
  }
  const { asSession } = options;
  if (asSession !== undefined && taken !== asSession) {
    return {
      kind: "no_daemon",
      reason: `the run is named as ${taken}, not ${asSession}`,
      daemonSocket: true,
    };
  }
  const asked = await askOn($, open, request, { timeoutMs: PIPE_REPLY_WAIT_MS[request.op] });
  return asked.kind === "not_sent"
    ? { kind: "no_daemon", reason: asked.reason, daemonSocket: true }
    : asked;
}

/** Whether the daemon's socket is in the state dir: a check that fails
 * counts as there, so a daemon that may run is not said to be absent. */
async function daemonSocketThere($: Engine): Promise<boolean> {
  return (await exists($, `${await moduleStateDir($)}/${DAEMON_SOCKET}`)) !== false;
}

/** The parts of a `process.spawn` the samples are told the pipe's apart by:
 * the engine's id of the child, what a send writes (absent for the open),
 * and the argv the child was started with. */
const SpawnSeenSchema = v.looseObject({
  argv: v.array(v.string()),
  child: v.string(),
  input: v.optional(v.string()),
});
const ReadSeenSchema = v.looseObject({ token: v.string() });

/** Whether `e`, an event of `event` the `*` hook received, is the module's
 * own talk on its pipe, which the event samples leave out (DR-0070): a send
 * to the pipe open now (`process.spawn` with an `input`, under the pipe's
 * child), or a read of it (`process.read` under its token). The open of the
 * module's own pipe, seen while it is under way, gives the child it started
 * (PipeState's `opening`); the open itself is kept as a sample. */
export function seenOnPipe(state: PipeState, event: string, e: unknown): boolean {
  const pipe = state.modulePipe;
  if (event === "process.read") {
    const read = parseWith(ReadSeenSchema, e);
    return read.ok && pipe.open !== undefined && read.value.token === pipe.open.token;
  }
  if (event !== "process.spawn") return false;
  const spawn = parseWith(SpawnSeenSchema, e);
  if (!spawn.ok) return false;
  const { argv, child, input } = spawn.value;
  if (input !== undefined) return pipe.open !== undefined && child === pipe.open.child;
  const opening = pipe.opening;
  if (
    opening !== undefined &&
    opening.child === undefined &&
    argv.length === opening.argv.length &&
    argv.every((arg, i) => arg === opening.argv[i])
  ) {
    opening.child = child;
  }
  return false;
}

/** `text` in pieces of at most PIPE_SEND_MAX_UNITS, none ending between the
 * two halves of a surrogate pair. */
export function sendPieces(text: string): string[] {
  const pieces: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = Math.min(at + PIPE_SEND_MAX_UNITS, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    pieces.push(text.slice(at, end));
    at = end;
  }
  return pieces;
}

async function askOn(
  $: Engine,
  open: OpenPipe,
  request: RequestInput,
  options: { readonly timeoutMs?: number } = {},
): Promise<PipeAskOutcome> {
  if (open.ended) return { kind: "not_sent", reason: "the pipe has ended" };
  open.sent += 1;
  const id = `m${String(open.sent)}`;
  const answered = new Promise<PipeAskOutcome>((resolve) => {
    open.waiting.set(id, resolve);
  });
  // The pieces are sent back to back, with nothing awaited between them:
  // the engine writes the sends in the order they were called, so no other
  // request's line comes between the pieces of this one.
  const line = `${JSON.stringify({ ...request, request_id: id })}\n`;
  const sends = sendPieces(line).map((text) => $.process.send({ token: open.token, text }));
  const refused: unknown[] = [];
  for (const sent of await Promise.allSettled(sends)) {
    if (sent.status === "rejected") refused.push(sent.reason);
  }
  if (refused.length > 0) {
    open.waiting.delete(id);
    const why = errorText(refused[0]);
    // Some pieces went: the daemon read a broken line, and answers no request
    // under this id.
    return refused.length === sends.length
      ? { kind: "not_sent", reason: why }
      : {
          kind: "unanswered",
          cause: "send_failed",
          reason: `part of the request was not sent: ${why}`,
        };
  }
  const { timeoutMs } = options;
  if (timeoutMs === undefined) return answered;
  const timer = $.clock.after(timeoutMs, () => {
    const settle = open.waiting.get(id);
    if (settle === undefined) return;
    open.waiting.delete(id);
    settle({
      kind: "unanswered",
      cause: "timeout",
      reason: `no reply within ${String(timeoutMs / 1000)} s`,
    });
  });
  return answered.finally(() => timer.cancel());
}

/** The run's name as session `sid`: what the module knows of itself, and
 * where the session is as its state file says (each part left out while the
 * file does not say it). */
async function moduleHelloOf(
  $: Engine,
  state: PipeHost,
  sid: string,
): Promise<Extract<RequestInput, { op: "module_hello" }>> {
  const [run, version, terminal, configDir, stateDir] = await Promise.all([
    runOf($, state),
    pluginVersion($),
    ownTerminal($, state),
    $.env.get("CLAUDE_CONFIG_DIR"),
    moduleStateDir($),
  ]);
  const where = await readStateFile($, `${stateDir}/sessions/${sid}.json`);
  return {
    op: "module_hello",
    sid,
    protocol: PROTOCOL_VERSION,
    ...(version !== undefined ? { ccmsg_version: version } : {}),
    ccmsg_plugin: CCMSG_PLUGIN,
    ...(where?.cwd !== undefined ? { cwd: where.cwd } : {}),
    ...(where?.repo_root !== undefined ? { repo_root: where.repo_root } : {}),
    ...(where?.branch !== undefined ? { branch: where.branch } : {}),
    ...(configDir ? { config_dir: configDir } : {}),
    run_id: run.id,
    started_at: run.startedAt,
    ...(terminal !== undefined ? { hyoui_session_id: terminal } : {}),
  };
}

/** The session's state file, or undefined while there is none that reads
 * (`ccmsg sidecar begin` writes it beside the pipe's start). */
async function readStateFile(
  $: Engine,
  file: string,
): Promise<{ cwd?: string; repo_root?: string; branch?: string } | undefined> {
  let text: string;
  try {
    text = await $.fs.read(file);
  } catch {
    return undefined;
  }
  const read = parseWith(SessionStateFileTextSchema, text);
  if (read.ok) return read.value;
  $.ui.log(`ccmsg pipe: ${file} not read: ${read.failure.summary}`, { to: "debug" });
  return undefined;
}

/** Name the run as session `sid` on `open`. A name refused as `unknown_peer`
 * is tried again after NAME_RETRY_MS[attempt], while the pipe is the one
 * open and the run is still to be named under `sid`; any other outcome is
 * logged. Never rejects. */
async function nameRun(
  $: Engine,
  state: PipeHost,
  open: OpenPipe,
  sid: string,
  attempt: number,
): Promise<void> {
  open.named = sid;
  const current = (): boolean =>
    !open.ended && state.modulePipe.open === open && open.named === sid;
  try {
    const hello = await moduleHelloOf($, state, sid);
    if (!current()) return;
    const asked = await askOn($, open, hello);
    if (asked.kind !== "answered") {
      $.ui.log(`ccmsg pipe: the run is not named as ${sid}: ${asked.reason}`, { to: "debug" });
      return;
    }
    if (parseWith(NamedTextSchema, asked.text).ok) {
      open.taken = sid;
      open.terminal = hello.hyoui_session_id;
      const logins = parseWith(NamedLoginsTextSchema, asked.text);
      open.logins = logins.ok ? logins.value : {};
      const protocol = parseWith(NamedProtocolTextSchema, asked.text);
      open.daemonProtocol = protocol.ok ? protocol.value.protocol : undefined;
      if (!logins.ok) {
        $.ui.log(`ccmsg pipe: the logins of the name do not read: ${logins.failure.summary}`, {
          to: "debug",
        });
      }
      $.ui.log(`ccmsg pipe: the run is named as ${sid}`, { to: "debug" });
      for (const named of state.modulePipe.namedWaiters.splice(0)) named();
      for (const listener of state.modulePipe.namedListeners) listener();
      tellLogins($, state);
      return;
    }
    const refused = parseWith(RefusalTextSchema, asked.text);
    if (
      refused.ok &&
      refused.value.error.code === "invalid_args" &&
      refused.value.error.msg === unknownOpRefusalMsg("module_hello")
    ) {
      open.outdated = true;
      $.ui.log(
        "ccmsg pipe: the daemon is older than this plugin (it does not know module_hello): nothing is asked on the pipe until a newer daemon runs",
        { to: "debug" },
      );
      return;
    }
    const wait = NAME_RETRY_MS[attempt];
    if (refused.ok && refused.value.error.code === "unknown_peer" && wait !== undefined) {
      $.ui.log(
        `ccmsg pipe: the name as ${sid} was refused (${refused.value.error.msg}); naming again in ${String(wait)} ms`,
        { to: "debug" },
      );
      $.clock.after(wait, () => {
        if (current()) void nameRun($, state, open, sid, attempt + 1);
      });
      return;
    }
    $.ui.log(`ccmsg pipe: the name as ${sid} was refused: ${asked.text.slice(0, 300)}`, {
      to: "debug",
    });
  } catch (e) {
    $.ui.log(`ccmsg pipe: the run is not named as ${sid}: ${errorText(e)}`, { to: "debug" });
  }
}
