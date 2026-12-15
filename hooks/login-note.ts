// What the main conversation is told once when its process outlived the
// login it started in (DR-0074 §18): that network and Keychain access are
// likely to fail, and that restarting itself with the session tool puts it
// right, when it chooses. Without it the agent meets those failures with no
// cause to go by, and spends its turns checking them.
//
// The note goes in while the main loop runs a turn, so the request that
// carries it is one the loop sends anyway: at a turn's start (a prompt that
// goes in, a teammate's delivery, the turn's own start) and, during a turn,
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
// again for that. A login that becomes the current one after it is told
// again. A restart starts a new load, which holds nothing.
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
    /** The current login the note went in for, in this load. */
    notedFor?: LoginIdentity;
    /** The main loop runs a turn: from its turn.start to its turn.complete. */
    mainTurn: boolean;
    /** The listener for the logins is in place (listenForLogins). */
    listening: boolean;
  };
}

export function newLoginNoteState(): LoginNoteState {
  return { loginNote: { mainTurn: false, listening: false } };
}

/** The current login the note is due for, or undefined: the session's
 * process, the daemon and the current login are all known, the process is
 * in another login than the current one, the daemon in the current one, and
 * the note has not gone in for it. */
export function loginNoteDue(
  logins: RunLogins | undefined,
  notedFor: LoginIdentity | undefined,
): LoginIdentity | undefined {
  if (logins === undefined) return undefined;
  const { session_login: session, login: daemon, current_login: current } = logins;
  if (session === undefined || daemon === undefined) return undefined;
  if (current === undefined || current === null) return undefined;
  if (sameLogin(session, current) || !sameLogin(daemon, current)) return undefined;
  if (notedFor !== undefined && sameLogin(notedFor, current)) return undefined;
  return current;
}

/** What the note reads of `prompt.submit`: the slash command it runs, if any.
 * A command's submission is passed over: a built-in may start no turn, and
 * `/clear` would leave the note in the conversation it ends; a command that
 * does run a turn is decided at its turn.start. */
export const LoginPromptInputSchema = v.looseObject({
  command: v.optional(v.looseObject({ name: v.string() })),
});

/** What `$.session.append` resolves to when a plugin above refused the row:
 * `{ deny }` with the reason, and nothing stored. */
const AppendDenySchema = v.looseObject({ deny: v.optional(v.string()) });

type NoteHost = LoginNoteState & PipeState & Pick<LifecycleState, "interactive">;

/** Put the note into the main conversation when it is due. Marked before the
 * append, so two decisions at once add it once; an append that did not go in
 * takes the mark back, and the next decision tries again. Not for a session
 * with no composer, which has no pipe either. Never rejects. */
export async function noteLogin($: Engine, state: NoteHost): Promise<void> {
  if (state.interactive !== true) return;
  const before = state.loginNote.notedFor;
  const due = loginNoteDue(pipeLogins(state), before);
  if (due === undefined) return;
  state.loginNote.notedFor = due;
  const unmark = (why: string): void => {
    if (state.loginNote.notedFor === due) state.loginNote.notedFor = before;
    $.ui.log(`ccmsg: login note not added: ${why}`, { to: "debug" });
  };
  try {
    const appended = parseWith(
      AppendDenySchema,
      await $.session.append({
        message: { type: "user", content: [{ type: "text", text: LOGIN_NOTE }] },
      }),
    );
    if (appended.ok && appended.value.deny !== undefined) unmark(appended.value.deny);
  } catch (e) {
    unmark(errorText(e));
  }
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
