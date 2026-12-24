// An agent uses ccmsg through the tools the module registers at
// session.start (DR-0039 §3): `send` (to other sessions, named by any of
// their id, directory, name and process, in any config home), `say` (to the
// person, by voice and in the webui), `peers` (who `send` can reach),
// `permit` (ask the person for permission after the auto mode classifier
// stopped an action, DR-0040) and `comment_reply` (answer a comment of the
// person's, DR-0062 §5). Each is answered here without `next`: `send`,
// `peers`, `permit` and `comment_reply` by asking the daemon on the module's
// pipe as the session (module-pipe.ts, DR-0071 §6 stages 3 and 5), the result
// always a text the model reads. `say` is the daemon's to speak: it finds the
// call in the rows the module pushes (DR-0045 §6), so the tool only reads the
// input. `session` (start, carry on, restart and stop sessions, DR-0078),
// `agy` and `watch` are answered once the call went through permission
// (`tool.run`). SendMessage is left to the harness.
import * as v from "valibot";
import {
  CommentReplyResponseTextSchema,
  CommentReplyToolInputSchema,
  commentReplyRecordedText,
} from "@ccmsg/protocol/comment-reply";
import { errorText, parseWith } from "@ccmsg/protocol/parse";
import {
  PeerListResponseTextSchema,
  PeersToolInputSchema,
  RefusalTextSchema,
  SayToolInputSchema,
  SendMessageResponseTextSchema,
  SendToolInputSchema,
} from "@ccmsg/protocol/peer-tools";
import { peersText, sendResultText, UNCONFIRMED_ADVICE } from "@ccmsg/protocol/peer-tools-text";
import {
  PERMIT_REQUESTED_TEXT,
  PERMIT_VOICE_REQUIRED,
  PERMIT_VOICE_TOO_LONG,
  PermitRequestResponseTextSchema,
  PermitToolInputSchema,
} from "@ccmsg/protocol/permit-request";
import {
  readSessionCall,
  type SessionCall,
  sessionErrorText,
  SessionFieldsSchema,
  sessionResultText,
  SessionToolResponseTextSchema,
} from "@ccmsg/protocol/session-tool";
import { type AgyToolState, agyTool, registerAgyTool } from "./agy.ts";
import type { Engine, On } from "./engine.ts";
import { type ForkState, isBtwFork } from "./fork-ask.ts";
import {
  type PipeOpOutcome,
  type PipeRequest,
  type PipeState,
  pipeOp,
  whenNamed,
} from "./module-pipe.ts";
import type { LifecycleState } from "./session-lifecycle.ts";
import {
  COMMENT_REPLY_DESCRIPTION,
  inputRefusalText,
  PEERS_DESCRIPTION,
  PERMIT_DESCRIPTION,
  SAY_DESCRIPTION,
  SEND_DESCRIPTION,
  SESSION_DESCRIPTION,
  WATCH_DESCRIPTION,
} from "./tool-descriptions.ts";
import { ownToolName } from "./own-tool-name.ts" with { type: "macro" };
import { toolInputSchemas } from "./tool-input-schemas.ts" with { type: "macro" };
import { type WatchHost, watchTool } from "./watch.ts";

/** The tools' input schemas for the model, derived from the schemas their
 * handlers read the inputs with when the module is bundled (a macro). */
const TOOL_INPUT_SCHEMAS = toolInputSchemas();

/** Register the tools. Deferred, each with its use in its description
 * (tool-descriptions.ts): an agent reads it once it loads the tool with
 * ToolSearch, and none of it is in the context of one that does not (DR-0039
 * §3, "mods の tool の作り方"). Subagents and teammates see them too. A
 * registration that fails is logged; the session goes on without that tool. */
async function registerTools($: Engine, state: AgyToolState & PipeState): Promise<void> {
  const registered = await Promise.allSettled([
    $.tool.register({
      name: "send",
      description: SEND_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.send,
      isDeferred: true,
    }),
    $.tool.register({
      name: "say",
      description: SAY_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.say,
      isDeferred: true,
    }),
    $.tool.register({
      name: "peers",
      description: PEERS_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.peers,
      isDeferred: true,
    }),
    $.tool.register({
      name: "session",
      description: SESSION_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.session,
      isDeferred: true,
    }),
    $.tool.register({
      name: "permit",
      description: PERMIT_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.permit,
      isDeferred: true,
    }),
    $.tool.register({
      name: "comment_reply",
      description: COMMENT_REPLY_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.comment_reply,
      isDeferred: true,
    }),
    $.tool.register({
      name: "watch",
      description: WATCH_DESCRIPTION,
      inputSchema: TOOL_INPUT_SCHEMAS.watch,
      isDeferred: true,
    }),
  ]);
  for (const outcome of registered) {
    if (outcome.status === "rejected") {
      $.ui.log(`ccmsg: a tool was not registered: ${errorText(outcome.reason)}`, { to: "debug" });
    }
  }
  // Answered at tool.run, after permission (DR-0066 §3, K12); its choices
  // are the daemon's list of agy's models, asked once the run is named on
  // the module's pipe, which comes after the session's start (DR-0071).
  void whenNamed(state).then(() => registerAgyTool($, state, TOOL_INPUT_SCHEMAS.agy));
}

/** The descriptions the refusals of these tools take their examples from. */
const REFUSAL_DESCRIPTIONS = {
  send: SEND_DESCRIPTION,
  say: SAY_DESCRIPTION,
  peers: PEERS_DESCRIPTION,
  session: SESSION_DESCRIPTION,
  permit: PERMIT_DESCRIPTION,
  comment_reply: COMMENT_REPLY_DESCRIPTION,
} as const;

/** What a tool says when its input is not the tool's: what is wrong, and the
 * tool's current examples. */
function notTheInput(tool: keyof typeof REFUSAL_DESCRIPTIONS, summary: string): string {
  return inputRefusalText(tool, REFUSAL_DESCRIPTIONS[tool], summary);
}

/** What to do about no daemon running (`no_daemon` with no daemon's
 * socket): a tool starts none (DR-0046 §6). */
const START_DAEMON = "daemon を起こす (`ccmsg daemon start`)";
/** What to do about a daemon the module has not reached yet (`no_daemon`
 * with the daemon's socket there): the pipe is being opened, or the run
 * named, again (DR-0071 Q5, Q6). */
const WAIT_FOR_DAEMON =
  "少し待ってから呼び直す (daemon の起動・再起動の直後は数秒かかる。続くなら daemon を起こす: `ccmsg daemon start`)";
/** What to do about a daemon from before the way the module asks it
 * (`outdated`). */
const UPDATE_DAEMON = "daemon を更新する (`ccmsg daemon restart`)";

/** Ask the daemon `request` on the module's pipe as the session's id now:
 * the sender of a tool's request is the session whose tool was called. */
async function askAsSession(
  $: Engine,
  state: PipeState,
  request: PipeRequest,
): Promise<PipeOpOutcome> {
  return pipeOp($, state, request, { asSession: await $.session.id() });
}

/** The `send` tool: send the text to the sessions the input names, and say
 * what came of it for each. Never rejects.
 *
 * The daemon answers when every run's write (2 s) and refusal window
 * (0.25 s) are over, the runs in parallel: about 5 s at worst. */
async function sendTool<E>($: Engine, state: PipeState, e: E): Promise<string> {
  const read = parseWith(SendToolInputSchema, e);
  if (!read.ok) return notTheInput("send", read.failure.summary);
  const { text, agent_id, ...to } = read.value;
  const asked = await askAsSession($, state, {
    op: "send_message",
    to,
    ...(agent_id !== undefined ? { agent_id } : {}),
    text,
  });
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので、送っていない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので、送っていない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので、送っていない。${UPDATE_DAEMON}`;
    case "unanswered":
      $.ui.log(`ccmsg: send unanswered: ${asked.reason}`, { to: "debug" });
      return `ccmsg の daemon から返事が無く、届いたか確かめられなかった: ${asked.reason}。${UNCONFIRMED_ADVICE}`;
    case "answered":
      break;
  }
  const answered = parseWith(SendMessageResponseTextSchema, asked.text);
  if (answered.ok) return sendResultText(answered.value.results);
  // The daemon refuses a send before it writes to any session; only an op
  // that threw (`internal`) may have stopped part way.
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok && refusal.value.error.code !== "internal") {
    return `ccmsg の daemon が送信を断ったので、送っていない: ${refusal.value.error.msg}`;
  }
  $.ui.log(`ccmsg: send answered what is not its reply: ${asked.text}`, { to: "debug" });
  const why = refusal.ok ? `: ${refusal.value.error.msg}` : "";
  return `ccmsg が送信の結果を返さず、届いたか確かめられなかった${why}。${UNCONFIRMED_ADVICE}`;
}

/** The `say` tool: the daemon speaks the text and shows it in the webui (🔔)
 * when the call's row reaches it, so this only reads the input. Whether the
 * speech went is not known here. */
function sayTool<E>(e: E): string {
  const read = parseWith(SayToolInputSchema, e);
  if (!read.ok) return notTheInput("say", read.failure.summary);
  return "読み上げを依頼した (daemon が読み上げ、webui に 🔔 で出る)";
}

/** The `peers` tool: the sessions `send` can reach, spelled as it takes them.
 * Never rejects. */
async function peersTool<E>($: Engine, state: PipeState, e: E): Promise<string> {
  const read = parseWith(PeersToolInputSchema, e);
  if (!read.ok) return notTheInput("peers", read.failure.summary);
  const asked = await askAsSession($, state, { op: "peer_list", ...read.value });
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `一覧を返せなかった: ccmsg の daemon にまだ繋がっていない。${WAIT_FOR_DAEMON}`
        : `一覧を返せなかった: ccmsg の daemon が居ない。${START_DAEMON}`;
    case "outdated":
      return `一覧を返せなかった: ccmsg の daemon がこの plugin より古い。${UPDATE_DAEMON}`;
    case "unanswered":
      return `一覧を返せなかった: ${asked.reason}`;
    case "answered":
      break;
  }
  const answered = parseWith(PeerListResponseTextSchema, asked.text);
  if (answered.ok) return peersText(answered.value.peers);
  const refusal = parseWith(RefusalTextSchema, asked.text);
  return `一覧を返せなかった: ${refusal.ok ? refusal.value.error.msg : asked.text}`;
}

/** The engine's field a subagent's call carries: the subagent's id. */
const CallerSchema = v.object({ agentId: v.optional(v.string()) });

/** What a call whose outcome the module did not learn did, in the tool's
 * words: what to look at before calling again. */
function sessionUnconfirmed(call: SessionCall): string {
  return call.op === "stop"
    ? "止まったか確かめられなかった。`peers` で確かめる"
    : `${call.op} が済んだか確かめられなかった。\`peers\` で確かめる`;
}

/** What the tool answers for a call still running when the daemon answered:
 * its outcome comes later into this conversation (a subagent's own, for a
 * subagent's call). */
function sessionRunningText(call: SessionCall): string {
  const what = call.op === "restart" ? "再起動" : call.op === "stop" ? "停止" : "起動コマンド";
  return `${what}がまだ終わっていない。結果は終わった時に ccmsg からこの会話に届く`;
}

/** What the tool answers when the pipe ended before the reply to a restart
 * or a stop of the session that asked (DR-0078 §9). In the stop's own course
 * the session's shutdown ends the module's relay process first, and this
 * answer reaches the conversation before the process goes; but a daemon's
 * restart, the daemon dropping the connection, or the relay process failing
 * ends the pipe the same way with the session left running. So it says the
 * turn ends here, with nothing to do if the process goes, and that a next
 * turn means the session was not stopped, to be checked with `peers` then. */
function sessionStoppingSelfText(op: "restart" | "stop"): string {
  const after =
    op === "restart"
      ? "このプロセスは間もなく終わり、開き直した後の最初のプロンプトで伝わる"
      : "このプロセスは間もなく終わる";
  return `このセッション自身の ${op} を頼んだ後、返事の前に ccmsg の daemon との接続が切れた。止める手順によるものなら${after}ので、ここで turn を終える。終わらずに次の turn が来たら止まっていないので、その時に \`peers\` で確かめる`;
}

/** The `session` tool (DR-0078): ask the daemon to start, carry on, restart
 * or stop a session (`session_tool`), and answer what came of it as JSON, or,
 * for a call still running when the daemon answers, that its result comes
 * later into this conversation. Answered at `tool.run`, after the call went
 * through permission. A restart or a stop of this session itself whose pipe
 * ends before the reply answers that the turn ends here, and what to check
 * on a next turn (sessionStoppingSelfText). Never rejects.
 *
 * Design rationale: the input is read for the tool's fields alone (a
 * non-strict object), so the engine's own fields beside it (the tool's name,
 * the call's id, a subagent's id) do not make a call unreadable; each op's
 * strict schema then refuses a field of the tool the op takes none of
 * (DR-0018 §3.7, as watch reads its ops). */
async function sessionTool<E>($: Engine, state: PipeState, e: E): Promise<string> {
  const fields = parseWith(SessionFieldsSchema, e);
  if (!fields.ok) return notTheInput("session", fields.failure.summary);
  const read = readSessionCall(fields.value);
  if (!read.ok) return notTheInput("session", read.failure.summary);
  const call = read.value;
  const caller = parseWith(CallerSchema, e);
  const agentId = caller.ok ? caller.value.agentId : undefined;
  // The session the request is asked as: the one a restart or a stop of
  // itself stops (a subagent's call too, as the daemon's stopsTheAsker).
  const self = await $.session.id();
  const asked = await pipeOp(
    $,
    state,
    { op: "session_tool", call, ...(agentId !== undefined ? { agent_id: agentId } : {}) },
    { asSession: self },
  );
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので、何もしていない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので、何もしていない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので、何もしていない。${UPDATE_DAEMON}`;
    case "unanswered":
      $.ui.log(`ccmsg: session unanswered: ${asked.reason}`, { to: "debug" });
      if (
        (call.op === "restart" || call.op === "stop") &&
        call.session_id === self &&
        asked.cause === "pipe_ended"
      ) {
        return sessionStoppingSelfText(call.op);
      }
      return `ccmsg の daemon から返事が無かった: ${asked.reason}。${sessionUnconfirmed(call)}`;
    case "answered":
      break;
  }
  const answered = parseWith(SessionToolResponseTextSchema, asked.text);
  if (answered.ok) {
    return answered.value.outcome === "running"
      ? sessionRunningText(call)
      : sessionResultText(answered.value.result);
  }
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok) {
    const failed = sessionErrorText(call.op, refusal.value.error);
    return failed.done === "unknown" ? `${failed.text}。\`peers\` で確かめる` : failed.text;
  }
  $.ui.log(`ccmsg: session answered what is not its reply: ${asked.text}`, { to: "debug" });
  return `ccmsg が ${call.op} の結果を返さなかった。${sessionUnconfirmed(call)}`;
}

/** The `permit` tool: ask the person for permission by asking the daemon's
 * `permit_request` on the module's pipe as the session (DR-0071 §6 stage 5).
 * The request is the call's row, which the daemon speaks of as it is pushed
 * (DR-0040 §6) and the session's Timeline draws once this answers that the
 * request went out (§4). The daemon answers on reading, so the tool's hook
 * waits within its budget (DR-0071 Q12). No daemon is started: with none,
 * nothing was asked (DR-0046 §6). Never rejects.
 *
 * Design rationale: a subagent's call is refused rather than shown. The
 * person's permission reaches the main thread (the person writes to the
 * session), and the classifier lets only the conversation the permission is
 * written into run the action again, so a subagent hands what was stopped to
 * whoever delegated to it, which runs it, and asks when stopped itself. */
async function permitTool<E>($: Engine, state: PipeState, e: E): Promise<string> {
  const caller = parseWith(CallerSchema, e);
  if (caller.ok && caller.value.agentId !== undefined) {
    return "permit は subagent からは使えない。止められた操作は委譲元に報告して止まる (委譲元が自分で実行し、止められたら委譲元が permit で許可を求める)";
  }
  const read = parseWith(PermitToolInputSchema, e);
  if (!read.ok) {
    // A missing `voice` is valibot's own "Invalid key" text; the model is told
    // what to write instead.
    const reasons = read.failure.issues.map((issue) =>
      issue.path === "voice" && issue.message !== PERMIT_VOICE_TOO_LONG
        ? PERMIT_VOICE_REQUIRED
        : issue.path === ""
          ? issue.message
          : `${issue.path}: ${issue.message}`,
    );
    return notTheInput("permit", reasons.join("; "));
  }
  const asked = await askAsSession($, state, { op: "permit_request", permit: read.value });
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので、許可依頼を出していない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので、許可依頼を出していない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので、許可依頼を出していない。${UPDATE_DAEMON}`;
    case "unanswered":
      $.ui.log(`ccmsg: permit unanswered: ${asked.reason}`, { to: "debug" });
      return `ccmsg の daemon から返事が無く、許可依頼が出たか確かめられなかった: ${asked.reason}`;
    case "answered":
      break;
  }
  // The Timeline draws the call as the request on this result alone.
  if (parseWith(PermitRequestResponseTextSchema, asked.text).ok) return PERMIT_REQUESTED_TEXT;
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok) return `許可依頼を出せなかった: ${refusal.value.error.msg}`;
  $.ui.log(`ccmsg: permit answered what is not its reply: ${asked.text}`, { to: "debug" });
  return "ccmsg が許可依頼の結果を返さず、許可依頼が出たか確かめられなかった";
}

/** The engine's field every call carries: the call's tool_use id. */
const CallIdSchema = v.object({ tool_use_id: v.pipe(v.string(), v.nonEmpty()) });

const COMMENT_REPLY_UNCONFIRMED =
  "記録されていれば webui のコメントのスレッドに出る。同じ返信で呼び直さない (二重に残る)";

/** The `comment_reply` tool: ask the daemon to keep the reply to the comment
 * `cid` (op `comment_reply`, DR-0062 §5), with the call's tool_use id so a
 * call asked twice is kept once, and say the reply's own cid. The reply's
 * text is the call's row in the transcript, which the Timeline draws; the
 * daemon keeps where it stands. Never rejects.
 *
 * Design rationale: a subagent's call is refused. A comment goes to the
 * session's main conversation, and a subagent has no way to be given one's
 * cid (DR-0062 P6, as permit refuses one, DR-0040 §9). A btw's fork has the
 * main conversation's cids, and its answer is its own text (DR-0062 §14):
 * it is told so. */
async function commentReplyTool<E>($: Engine, state: ForkState & PipeState, e: E): Promise<string> {
  const caller = parseWith(CallerSchema, e);
  if (caller.ok && caller.value.agentId !== undefined) {
    if (await isBtwFork($, state, caller.value.agentId)) {
      return "この btw の横道からは comment_reply を使えない。何も記録していない。答えは応答の本文に書く (本文がそのまま btw の答えになる)";
    }
    return "comment_reply は subagent / teammate からは使えない (コメントは本体のセッションに届く)。何も記録していない";
  }
  const read = parseWith(CommentReplyToolInputSchema, e);
  if (!read.ok) return notTheInput("comment_reply", read.failure.summary);
  const call = parseWith(CallIdSchema, e);
  if (!call.ok) {
    $.ui.log(`ccmsg: comment_reply has no tool_use id: ${call.failure.summary}`, { to: "debug" });
    return "comment_reply の呼び出しの id が読めず、記録していない";
  }
  const { cid, body } = read.value;
  const asked = await askAsSession($, state, {
    op: "comment_reply",
    cid,
    body,
    tool_use_id: call.value.tool_use_id,
  });
  switch (asked.kind) {
    case "no_daemon":
      return asked.daemonSocket
        ? `ccmsg の daemon にまだ繋がっていないので、返信を記録していない。${WAIT_FOR_DAEMON}`
        : `ccmsg の daemon が居ないので、返信を記録していない。${START_DAEMON}`;
    case "outdated":
      return `ccmsg の daemon がこの plugin より古いので、返信を記録していない。${UPDATE_DAEMON}`;
    case "unanswered":
      $.ui.log(`ccmsg: comment_reply unanswered: ${asked.reason}`, { to: "debug" });
      return `ccmsg の daemon から返事が無く、返信を記録したか確かめられなかった: ${asked.reason}。${COMMENT_REPLY_UNCONFIRMED}`;
    case "answered":
      break;
  }
  const answered = parseWith(CommentReplyResponseTextSchema, asked.text);
  if (answered.ok) return commentReplyRecordedText(cid, answered.value.quote, answered.value.cid);
  const refusal = parseWith(RefusalTextSchema, asked.text);
  if (refusal.ok && refusal.value.error.code === "not_found") {
    return `cid ${cid} はこのセッションの本体に届いたコメントに無いので記録していない。届いたコメントの "comment" の cid を確かめて書き直す`;
  }
  if (refusal.ok && refusal.value.error.code !== "internal") {
    return `ccmsg の daemon が返信の記録を断ったので、記録していない: ${refusal.value.error.msg}`;
  }
  $.ui.log(`ccmsg: comment_reply answered what is not its reply: ${asked.text}`, { to: "debug" });
  const why = refusal.ok ? `: ${refusal.value.error.msg}` : "";
  return `ccmsg が返信の記録の結果を返さず、記録したか確かめられなかった${why}。${COMMENT_REPLY_UNCONFIRMED}`;
}

/** At session.start: register the tools, awaited so they are listed by the
 * first turn (agy once the run is named, registerTools). `-p` and the SDK get none: talking with other sessions from
 * there is not a use ccmsg serves (DR-0039 §3). Registrations outlive /clear
 * and /resume, so this is the one place. */
export async function toolsAtStart(
  $: Engine,
  state: Pick<LifecycleState, "interactive"> & AgyToolState & PipeState,
): Promise<void> {
  if (state.interactive) await registerTools($, state);
}

/** At a main turn's start: the tool `agy` registered again when the
 * daemon's list of agy's models changed, or first when there was none at
 * session.start (DR-0066 §3). */
export async function agyToolAtTurn(
  $: Engine,
  state: Pick<LifecycleState, "interactive"> & AgyToolState & PipeState,
): Promise<void> {
  if (state.interactive) await registerAgyTool($, state, TOOL_INPUT_SCHEMAS.agy);
}

/** The tools' calls, each by its tool's name; `state` holds the module's pipe
 * the requests go on, and tells a btw's fork's call of comment_reply. */
export function registerToolCalls(on: On, state: ForkState & PipeState & WatchHost): void {
  // The tools answer without `next`, which would only reach core's "no
  // tool.call hook answered". A handler settles every failure as a text; the
  // `.catch` answers one that overran its budget the same way.
  on("tool.call", { tool: ownToolName("send") }, async ($, e) => ({
    result: await sendTool($, state, e),
  })).catch(async () => ({
    result: `ccmsg の send が途中で止まり、届いたか確かめられなかった。${UNCONFIRMED_ADVICE}`,
  }));
  on("tool.call", { tool: ownToolName("say") }, async (_$, e) => ({ result: sayTool(e) }));
  on("tool.call", { tool: ownToolName("peers") }, async ($, e) => ({
    result: await peersTool($, state, e),
  })).catch(async () => ({ result: "ccmsg の peers が途中で止まり、一覧を返せなかった" }));
  on("tool.call", { tool: ownToolName("permit") }, async ($, e) => ({
    result: await permitTool($, state, e),
  })).catch(async () => ({
    result: "ccmsg の permit が途中で止まり、許可依頼が出たか確かめられなかった",
  }));
  on("tool.call", { tool: ownToolName("comment_reply") }, async ($, e) => ({
    result: await commentReplyTool($, state, e),
  })).catch(async () => ({
    result: `ccmsg の comment_reply が途中で止まり、返信を記録したか確かめられなかった。${COMMENT_REPLY_UNCONFIRMED}`,
  }));
  // session is answered once the call went through permission (DR-0078):
  // it starts sessions and stops or restarts others, so the person, or in
  // auto mode the classifier reading the call, decides each call.
  on("tool.run", { tool: ownToolName("session") }, async ($, e) => ({
    result: await sessionTool($, state, e),
  })).catch(async () => ({
    result: "ccmsg の session が途中で止まり、済んだか確かめられなかった。`peers` で確かめる",
  }));
  // agy is answered once the call went through permission (DR-0066 §11,
  // K12), as session is; permission never sees send, say, peers, permit and
  // comment_reply (C1).
  on("tool.run", { tool: ownToolName("agy") }, async ($, e) => ({
    result: await agyTool($, state, e),
  })).catch(async () => ({
    result:
      "ccmsg の agy が途中で止まり、受け付けたか確かめられなかった。同じ依頼を投げ直さず、status で確かめる",
  }));
  // watch goes through permission as agy does (DR-0077 §14, WT-Q9): its
  // `cmd` is a command the agent has run.
  on("tool.run", { tool: ownToolName("watch") }, async ($, e) => ({
    result: await watchTool($, state, e),
  })).catch(async () => ({
    result:
      "ccmsg の watch が途中で止まり、受け付けたか確かめられなかった。同じ登録を投げ直さず、status で確かめる",
  }));
}
