// What the main conversation is told once when its process outlived the
// login it started in (DR-0074 §18): that network and Keychain access are
// likely to fail, and that restarting itself with the session tool puts it
// right, when it chooses. Without it the agent meets those failures with no
// cause to go by, and spends its turns checking them.
//
// The note goes in while the main loop runs a turn, so the request that
// carries it is one the loop sends anyway: at a turn's start (beside a prompt
// that enters, after a teammate's delivery that went in, at the turn's own
// start) and, during a turn,
// as soon as the daemon tells the logins anew. A main loop between turns is
// not told: the note waits for the next turn, and no turn is started for it.
// Only the main conversation is told, never a subagent's or a teammate's.
//
// It is said when the session's process is in another login than the
// current one while the daemon is in the current one: a restart, which the
// daemon runs, then starts the process in the current login. While the
// daemon is in another login too, a restart would start the process in that
// login again, and the note would follow every restart; it waits for the
// daemon to be the current login's. The logins are the ones the daemon told
// on the module's pipe (module-pipe.ts pipeLogins); a turn that comes while
// no pipe is named finds none, and the next one decides.
//
// Once per current login, held in this load's memory: the agent the note
// leaves the timing to may check things before it restarts, and is not told
// again for that. Every login it was told for is kept, so one that is the
// current one again is not told again; a login not told for yet that becomes
// the current one is. A restart starts a new load, which holds nothing.
import * as v from "valibot";
import { type LoginIdentity, type RunLogins, sameLogin } from "@ccmsg/protocol/login-identity";
import { errorText, parseWith } from "@ccmsg/protocol/parse";
import { CCMSG_TOOLS } from "@ccmsg/protocol/peer-tools";
import type { Engine } from "./engine.ts";
import { type PipeState, pipeLogins } from "./module-pipe.ts";
import type { LifecycleState } from "./session-lifecycle.ts";

/** What the main conversation is told (kawaz 2026-12-15, the session tool
 * named as the agent calls it). */
export const LOGIN_NOTE = `現在のプロセスはログインを跨いで生存しており、ネットワークやKeychainアクセスなどで様々な不具合が起きやすい状態にあります。${CCMSG_TOOLS.session} で自身の再起動を行うことで正常化出来ます。実施タイミングは任せます。`;

export interface LoginNoteState {
  loginNote: {
    /** Every current login the note went in for, in this load. */
    noted: LoginIdentity[];
    /** The main loop runs a turn: from its turn.start to its turn.complete. */
    mainTurn: boolean;
    /** The listener for the logins is in place (listenForLogins). */
    listening: boolean;
  };
}

export function newLoginNoteState(): LoginNoteState {
  return { loginNote: { noted: [], mainTurn: false, listening: false } };
}

/** The current login the note is due for, or undefined: the session's
 * process, the daemon and the current login are all known, the process is
 * in another login than the current one, the daemon in the current one, and
 * the note has gone in for none of `noted`. */
export function loginNoteDue(
  logins: RunLogins | undefined,
  noted: readonly LoginIdentity[],
): LoginIdentity | undefined {
  if (logins === undefined) return undefined;
  const { session_login: session, login: daemon, current_login: current } = logins;
  if (session === undefined || daemon === undefined) return undefined;
  if (current === undefined || current === null) return undefined;
  if (sameLogin(session, current) || !sameLogin(daemon, current)) return undefined;
  if (noted.some((login) => sameLogin(login, current))) return undefined;
  return current;
}

/** What the note reads of `prompt.submit`: the slash command it runs, if
 * any, and what the prompt already carries beside it. A command's submission
 * is passed over: a built-in may start no turn, and `/clear` would leave the
 * note in the conversation it ends; a command that does run a turn is
 * decided at its turn.start. */
export const LoginPromptInputSchema = v.looseObject({
  command: v.optional(v.looseObject({ name: v.string() })),
  context: v.optional(v.array(v.string())),
});

/** What a row's append, or a prompt's submit, resolves to when it was
 * refused: a row's `{ deny }` (nothing stored), a prompt's `{ drop }`
 * (nothing entered, no turn started). */
const DenySchema = v.looseObject({ deny: v.string() });
const DropSchema = v.looseObject({ drop: v.string() });

type NoteHost = LoginNoteState & PipeState & Pick<LifecycleState, "interactive">;

/** Mark the note as gone in for the current login it is due for, and that
 * login; undefined when it is not due. Marked before it goes in, so two
 * decisions at once put it in once. Not for a session with no composer,
 * which has no pipe either. */
function markDue(state: NoteHost): LoginIdentity | undefined {
  if (state.interactive !== true) return undefined;
  const due = loginNoteDue(pipeLogins(state), state.loginNote.noted);
  if (due !== undefined) state.loginNote.noted.push(due);
  return due;
}

/** Take back the mark of a note that did not go in: the next decision puts
 * it in. */
function unmark($: Engine, state: LoginNoteState, due: LoginIdentity, why: string): void {
  const at = state.loginNote.noted.indexOf(due);
  if (at >= 0) state.loginNote.noted.splice(at, 1);
  $.ui.log(`ccmsg: login note not added: ${why}`, { to: "debug" });
}

/** Put the note into the main conversation as a row of its own when it is
 * due. An append that did not go in takes the mark back. Never rejects. */
export async function noteLogin($: Engine, state: NoteHost): Promise<void> {
  const due = markDue(state);
  if (due === undefined) return;
  try {
    const refused = parseWith(
      DenySchema,
      await $.session.append({
        message: { type: "user", content: [{ type: "text", text: LOGIN_NOTE }] },
      }),
    );
    if (refused.ok) unmark($, state, due, refused.value.deny);
  } catch (e) {
    unmark($, state, due, errorText(e));
  }
}

/** A teammate's delivery went through to the main conversation: the note
 * goes in after it when it is due. A delivery refused (`{ deny }`) is not in
 * the conversation and starts no turn: nothing goes in. */
export async function loginDelivered<R>($: Engine, state: NoteHost, result: R): Promise<void> {
  if (parseWith(DenySchema, result).ok) return;
  await noteLogin($, state);
}

/** Submit the prompt `e` with `next`, carrying the note beside it
 * (`context`) when it is due: it enters with the prompt, in the turn's first
 * request, and a prompt dropped beneath takes it with it, which takes the
 * mark back. A slash command's submission goes as it came.
 *
 * Design rationale: the prompt's `context`, not a row appended ahead of it.
 * A row appended before `next` stays in the conversation when the prompt is
 * dropped (the engine has no call that takes a row back), and one appended
 * after `next` comes once the turn started and may miss its first request. */
export async function submitWithLoginNote<E, R>(
  $: Engine,
  state: NoteHost,
  e: E,
  next: (e: E) => Promise<R>,
): Promise<R> {
  const read = parseWith(LoginPromptInputSchema, e);
  if (!read.ok) {
    $.ui.log(`ccmsg: prompt.submit not read for the login note: ${read.failure.summary}`, {
      to: "debug",
    });
    return next(e);
  }
  if (read.value.command !== undefined) return next(e);
  const due = markDue(state);
  if (due === undefined) return next(e);
  let result: R;
  try {
    result = await next({ ...e, context: [...(read.value.context ?? []), LOGIN_NOTE] });
  } catch (error) {
    unmark($, state, due, errorText(error));
    throw error;
  }
  const dropped = parseWith(DropSchema, result);
  if (dropped.ok) unmark($, state, due, `the prompt was dropped: ${dropped.value.drop}`);
  return result;
}

/** The main loop started a turn: the note goes in now when it is due. */
export async function loginTurnStarted($: Engine, state: NoteHost): Promise<void> {
  state.loginNote.mainTurn = true;
  await noteLogin($, state);
}

/** The main loop's turn ended: the logins the daemon tells from here wait
 * for the next turn. */
export function loginTurnEnded(state: LoginNoteState): void {
  state.loginNote.mainTurn = false;
}

/** Decide whenever the daemon tells the logins anew, while the main loop
 * runs a turn: the note goes into that turn's next request. Once per load. */
export function listenForLogins($: Engine, state: NoteHost): void {
  if (state.loginNote.listening) return;
  state.loginNote.listening = true;
  state.modulePipe.loginListeners.push(() => {
    if (state.loginNote.mainTurn) void noteLogin($, state);
  });
}
