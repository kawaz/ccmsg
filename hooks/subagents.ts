// The session's subagents and teammates as ccmsg reaches them: which of them
// are running, as a part of the facts; `agent.append`, which adds what a
// person wrote in the web UI to a running one's conversation (DR-0039 §6);
// and `agent.send`, which sends what another session sent with `send` to one,
// running or not (DR-0039 §3).
import * as v from "valibot";
import { errorText, type Output } from "@ccmsg/protocol/parse";
import {
  type AgentAppendArgs,
  type AgentAppendResult,
  type AgentSendArgs,
  type AgentSendResult,
  type SessionFactsSubagent,
} from "@ccmsg/protocol/sidecar";
import { NO_AGENT_TEXT } from "./conversation-append.ts";
import type { Engine } from "./engine.ts";
import { type FactsHost, sendFacts } from "./facts.ts";
import { isBtwFork, isListedBtwFork, type ForkState } from "./fork-ask.ts";

// The engine's turn events name the subagent whose loop they belong to
// (`agentId`), absent on the main thread.
export const SubagentTurnInputSchema = v.looseObject({ agentId: v.optional(v.string()) });

/** Read the subagents running now off the session (`$.agent.list()`): what
 * the module knows when it has seen none start (it was loaded meanwhile, or
 * the session changed its id). When their turns started is not known, so it
 * is left out. A btw's fork is not one of them: the web UI shows it as its
 * btw. Sends nothing; never rejects. */
export async function readSubagents($: Engine, state: FactsHost): Promise<void> {
  try {
    const running = (await $.agent.list()).filter(
      (agent) => agent.status === "running" && !isListedBtwFork(agent),
    );
    state.facts = {
      ...state.facts,
      subagents: running.map((agent) => subagentFacts(agent.id, agent)),
    };
  } catch (e) {
    $.ui.log(`ccmsg: could not read the subagents: ${errorText(e)}`, { to: "debug" });
  }
}

function subagentFacts(
  id: string,
  agent: { description: string; type: string } | undefined,
  since?: number,
): SessionFactsSubagent {
  return {
    id,
    ...(agent !== undefined && agent.description !== "" ? { description: agent.description } : {}),
    ...(agent !== undefined && agent.type !== "" ? { type: agent.type } : {}),
    ...(since !== undefined ? { since } : {}),
  };
}

/** A subagent's loop started a turn: it is running, and a message can be
 * added to its conversation until the turn ends. A btw's fork is left out:
 * the web UI shows it as its btw. Never rejects. */
async function subagentStarted($: Engine, state: FactsHost & ForkState, id: string): Promise<void> {
  try {
    if (await isBtwFork($, state, id)) return;
    const since = Math.floor(await $.clock.now());
    const agent = (await $.agent.list()).find((a) => a.id === id);
    const others = (state.facts.subagents ?? []).filter((a) => a.id !== id);
    state.facts = { ...state.facts, subagents: [...others, subagentFacts(id, agent, since)] };
  } catch (e) {
    $.ui.log(`ccmsg: could not take the subagent ${id}: ${errorText(e)}`, { to: "debug" });
  }
  sendFacts($, state);
}

/** A subagent's turn ended: nothing can be added to its conversation now. */
function subagentEnded($: Engine, state: FactsHost, id: string): void {
  const held = state.facts.subagents;
  if (held === undefined || !held.some((a) => a.id === id)) return;
  state.facts = { ...state.facts, subagents: held.filter((a) => a.id !== id) };
  sendFacts($, state);
}

/** What an agent reads of a message: marked as the person's through ccmsg,
 * or as from the session `from` that sent it with `send` (DR-0039 §3), so the
 * model takes it as a word from outside its task, not a tool's output. The
 * mark is the first line: an agent reached by `$.session.send` reads the
 * message as its parent's (the engine's envelope names the parent as the
 * sender), and the mark is what says who sent it. */
export function agentMessage(text: string, from?: string): string {
  const mark = from !== undefined ? `ccmsg:${from} から:` : "ユーザから (ccmsg 経由):";
  return `${mark}\n${text}`;
}

/** agent.append: add what a person wrote to the running subagent's
 * conversation. Claude Code refuses an id no loop runs under with "no
 * running loop is <id>". */
export async function appendToAgent($: Engine, args: AgentAppendArgs): Promise<AgentAppendResult> {
  try {
    await $.session.append({
      message: {
        type: "user",
        content: [{ type: "text", text: agentMessage(args.text) }],
      },
      agentId: args.agentId,
    });
    return { outcome: "appended" };
  } catch (e) {
    const why = errorText(e);
    $.ui.log(`ccmsg: agent.append to ${args.agentId} refused: ${why}`, { to: "debug" });
    return {
      outcome: "not_delivered",
      reason: why.includes("no running loop") ? "not_running" : "refused",
    };
  }
}

/** agent.send: send what the session `from` sent to the agent `agentId`
 * with `$.session.send`, which reaches it whether it runs, waits or has
 * ended (DR-0039 §3). */
export async function sendToAgent($: Engine, args: AgentSendArgs): Promise<AgentSendResult> {
  const { agentId } = args;
  const notDelivered = (message: string): AgentSendResult => {
    $.ui.log(`ccmsg: agent.send to ${agentId} not delivered: ${message}`, { to: "debug" });
    return {
      outcome: "not_delivered",
      reason: message.includes(NO_AGENT_TEXT) ? "no_agent" : "refused",
      message,
    };
  };
  try {
    const sent = await $.session.send({
      to: { agentId },
      text: agentMessage(args.text, args.from),
    });
    return sent.isDelivered ? { outcome: "delivered" } : notDelivered(sent.reason);
  } catch (e) {
    return notDelivered(errorText(e));
  }
}

/** A subagent's loop started a turn (the engine names the loop by `agentId`;
 * the main thread's turns are session-facts.ts's). */
export function subagentTurnStarted(
  $: Engine,
  state: FactsHost & ForkState,
  input: Output<typeof SubagentTurnInputSchema>,
): void {
  if (input.agentId !== undefined) void subagentStarted($, state, input.agentId);
}

/** A subagent's loop ended its turn. */
export function subagentTurnCompleted(
  $: Engine,
  state: FactsHost,
  input: Output<typeof SubagentTurnInputSchema>,
): void {
  if (input.agentId !== undefined) subagentEnded($, state, input.agentId);
}
