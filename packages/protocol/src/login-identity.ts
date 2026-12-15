// The macOS login a process belongs to (DR-0074 §6): the boot it runs in
// (`kern.bootsessionuuid`) and its audit session (`asid`). Two values are the
// same login when both fields are equal. Carried by a session's peer row
// (`PeerInfo.login`), by the daemon's own hello and ping replies (`login`),
// and as the login the user is logged in at now (`current_login`, §9).
import * as v from "valibot";
import type { Output } from "./parse.ts";

export const LoginIdentitySchema = v.object({
  /** `sysctl kern.bootsessionuuid`: made once per boot. */
  bootsessionuuid: v.string(),
  /** The audit session id (`getaudit_addr`'s `ai_asid`, `/usr/bin/id -A`'s
   * `asid`), unsigned. A process keeps the one it was started with. */
  asid: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
export type LoginIdentity = Output<typeof LoginIdentitySchema>;

/** The login the user is logged in at now, as the daemon last read it
 * (DR-0074 §9): the GUI login of the daemon's user (launchd's `gui/<uid>`).
 * `null` when the read found no GUI login; the field is left out when the
 * daemon could not tell (no read yet, `launchctl` failed or printed what does
 * not read, an OS other than macOS). */
export const CurrentLoginSchema = v.nullable(LoginIdentitySchema);
export type CurrentLogin = Output<typeof CurrentLoginSchema>;

/** The logins the daemon tells a session's hooks module on the module_hello
 * reply (DR-0074 §18), each left out when the daemon does not know it: the
 * login of the session's process (`session_login`, read from the pipe's
 * connection as `PeerInfo.login` is, §7), the daemon's own (`login`, §8) and
 * the current login (`current_login`, as the hello and ping replies carry it,
 * §9). The module decides from them whether the agent is told the process
 * outlived its login. */
export const RunLoginsSchema = v.object({
  session_login: v.optional(LoginIdentitySchema),
  login: v.optional(LoginIdentitySchema),
  current_login: v.optional(CurrentLoginSchema),
});
export type RunLogins = Output<typeof RunLoginsSchema>;

/** The login the user is logged in at now (DR-0074 §9), pushed when the
 * daemon's read of it comes out other than the read before: to every
 * user-role subscriber (same posture as ev:"claude_version"), and on every
 * hooks module's pipe the daemon took a name on (§18). `current_login` is
 * what the hello and ping replies carry: `null` for no GUI login, left out
 * when the daemon cannot tell. Nothing of it goes into a conversation as it
 * is (§16). */
export const CurrentLoginStreamEventSchema = v.object({
  ev: v.literal("current_login"),
  current_login: v.optional(CurrentLoginSchema),
});
export type CurrentLoginStreamEvent = Output<typeof CurrentLoginStreamEventSchema>;

/** Whether two logins are the same (DR-0074 §6). */
export function sameLogin(a: LoginIdentity, b: LoginIdentity): boolean {
  return a.bootsessionuuid === b.bootsessionuuid && a.asid === b.asid;
}
