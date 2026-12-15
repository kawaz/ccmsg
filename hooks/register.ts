// Hooks module (Claude Mods, DR-0035): the plugin's one tie to Claude Code
// (DR-0039 §1). It hooks no classic event.
//
// The module is split by concern, each in its own file, each reading and
// writing only its part of the module's state:
//
//   session-lifecycle.ts  whether the session has a composer, the id it runs
//                         under and its generation, its state file
//   module-pipe.ts        the run's pipe to the daemon (DR-0071): its name,
//                         requests and their replies, opening it again
//   daemon-requests.ts    the daemon's requests that come on the pipe, run
//                         by each concern, and their replies
//   own-terminal.ts       the hyoui terminal checked to be this claude's,
//                         which the run names and presses keys on
//   session-facts.ts      the main thread's facts: model, effort, window, turn
//   subagents.ts          the running subagents, agent.append and
//                         agent.send
//   prompt-send.ts        a person's text from the web UI put in as a prompt
//   request-override.ts   the model and effort a person overrides the
//                         requests with from the web UI
//   turn-abort.ts         the main loop's running turn, and turn.abort,
//                         which stops it from the web UI
//   session-rename.ts     session.rename, the session's name changed from
//                         the web UI with `/rename`
//   fork-ask.ts           fork.ask and fork.stop, a btw answered by a fork
//                         of the main conversation whose report is taken
//   transcript-push.ts    the rows that go into the conversation, passed on
//                         to the daemon (DR-0045 §2)
//   guidance.ts           what the model is told of ccmsg before its first turn
//   idle-note.ts          what the main conversation is told with a
//                         teammate's idle notification
//   login-note.ts         what the main conversation is told once when its
//                         process outlived the login it started in
//   tools.ts              the send / say / peers / launch / permit /
//                         comment_reply / agy / watch tools
//   agy.ts                the agy tool, and agy's responses appended
//                         (notice.append)
//   watch.ts              the watch tool: the registrations' commands run in
//                         the watch child, judged by watch-judge.ts, their
//                         notices appended; watch.start and watch.stop
//   conversation-append.ts  a text the module puts into a conversation
//                         (agy's responses, watch's notices), kept for an
//                         agent's turn.start; whether a request carried it,
//                         and the wake of a loop that stopped without one
//   event-samples.ts      samples of every event (`*`), the latest few of
//                         each kind, written for the daemon to keep
//
// bus.ts registers the events they observe, once per event, and runs each
// concern's part of it; engine.ts is the engine as the module uses it, and
// facts.ts the facts and their sending.
//
// Claude Code's module loader allows no imports that run, so this file is not
// what hooks.json names: `just build-hooks` bundles it, with the files it
// imports, valibot and the protocol's sidecar schemas it reads requests by,
// into the one file register.bundle.js, and `just check-hooks-bundle`
// (in `just ci` and GitHub CI) fails while that file is not this source's
// bundle. Every request of the daemon's is read once by the protocol's schema
// (`SidecarRequestSchema`) into a typed request or a failure, and every engine
// input a hook uses by a schema of the fields it reads. The module loader and
// `claude plugin validate` read the bundle statically: each call is spelled
// out as `$.noun.method(...)` with literal arguments where the engine
// requires them, each hook is a function literal, and `$` is passed only to
// functions declared at the top of a file, which the bundle keeps at its top.
import { type AgyToolState, newAgyToolState } from "./agy.ts";
import { type ConversationAppendState, newConversationAppendState } from "./conversation-append.ts";
import { registerBus, registerForkReports } from "./bus.ts";
import type { On } from "./engine.ts";
import {
  type EventSamplesState,
  newEventSamplesState,
  registerEventSamples,
} from "./event-samples.ts";
import { type FactsState, newFactsState } from "./facts.ts";
import { type LoginNoteState, newLoginNoteState } from "./login-note.ts";
import { type ForkState, newForkState } from "./fork-ask.ts";
import type { TerminalState } from "./own-terminal.ts";
import { newPromptSendState, type PromptSendState } from "./prompt-send.ts";
import { newPipeState, type PipeState, seenOnPipe } from "./module-pipe.ts";
import { type LifecycleState, newLifecycleState } from "./session-lifecycle.ts";
import { registerToolCalls } from "./tools.ts";
import { newTranscriptPushState, type TranscriptPushState } from "./transcript-push.ts";
import { newTurnAbortState, type TurnAbortState } from "./turn-abort.ts";
import { newWatchToolState, type WatchToolState } from "./watch.ts";

/** The module's state for one load: one object, each concern's part
 * declared by that concern, and each concern given the parts it reads.
 *
 * Design rationale: one object rather than one per concern. The parts meet
 * where a request crosses concerns (a prompt.send is checked against the
 * session's id and generation; a new generation drops the awaited
 * prompt.send), and each concern's functions are typed by the parts they
 * read, so what a concern touches is still stated by its types. */
export type ModuleState = LifecycleState &
  PipeState &
  ConversationAppendState &
  AgyToolState &
  PromptSendState &
  FactsState &
  TurnAbortState &
  TranscriptPushState &
  ForkState &
  TerminalState &
  EventSamplesState &
  WatchToolState &
  LoginNoteState;

export function newState(): ModuleState {
  return {
    ...newLifecycleState(),
    ...newPipeState(),
    ...newConversationAppendState(),
    ...newAgyToolState(),
    ...newPromptSendState(),
    ...newFactsState(),
    ...newTurnAbortState(),
    ...newTranscriptPushState(),
    ...newForkState(),
    ...newEventSamplesState(),
    ...newWatchToolState(),
    ...newLoginNoteState(),
  };
}

/** Register the module's hooks: the events the concerns observe (bus.ts),
 * the forks' reports, the tools' calls, and last, innermost, every event for
 * its samples. */
export function register(on: On): ModuleState {
  const state = newState();
  registerBus(on, state);
  registerForkReports(on, state);
  registerToolCalls(on, state);
  registerEventSamples(on, state, (event, e) => seenOnPipe(state, event, e));
  return state;
}
