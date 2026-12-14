// The sessions that were there in the other logins and are not now
// (DR-0082), as schemas (DR-0038): what the daemon saves of its sessions, the
// ops the webui's "Show gones" asks (the list, and taking a row off), and
// their replies. Only the webui reads them
// (user role), and the daemon serves the webui's bundle, so they
// move no protocol version (protocol-version.ts).
//
// Unknown fields are left out rather than refused (`v.object`): see
// request.ts for why.
import * as v from "valibot";
import { LoginIdentitySchema } from "./login-identity.ts";
import type { Output } from "./parse.ts";
import { PeerInfoSchema } from "./response-sessions.ts";

/** The daemon's file of one login's sessions (DR-0082 §3): the peers rows
 * (`PeerInfo`) of the sessions it knew the last time it saved while it ran in
 * that login, as they are. */
export const SavedSessionsFileSchema = v.object({
  login: LoginIdentitySchema,
  /** ISO time of the save. */
  saved_at: v.string(),
  sessions: v.array(PeerInfoSchema),
});
export type SavedSessionsFile = Output<typeof SavedSessionsFileSchema>;

/** The saved logins other than the daemon's own, newest first, each with the
 * sessions of it whose cwd no session the daemon knows now has (DR-0082 §5).
 * User role only. */
export const GoneSessionsRequestSchema = v.object({
  op: v.literal("gone_sessions"),
});
export type GoneSessionsRequest = Output<typeof GoneSessionsRequestSchema>;

/** One gone session: its peers row as saved, with where its cwd is in the repository
 * layout (`repos/<host>/<owner>/<name>/<workspace>`), as a Session Search
 * hit has it (`SessionSearchHit.repo` / `ws`). */
export const GoneSessionSchema = v.object({
  ...PeerInfoSchema.entries,
  /** `owner/name`, or null when the cwd is not in the layout. */
  repo: v.nullable(v.string()),
  /** The workspace under the repository, or null when there is none. */
  ws: v.nullable(v.string()),
});
export type GoneSession = Output<typeof GoneSessionSchema>;

/** One saved login: whose file it is, when it was saved, and the sessions in
 * it that are gone. */
export const GoneSaveSchema = v.object({
  login: LoginIdentitySchema,
  /** When the sessions of that login were saved. */
  saved_at: v.string(),
  /** Newest `last_activity_at` first; one without it last. */
  sessions: v.array(GoneSessionSchema),
});
export type GoneSave = Output<typeof GoneSaveSchema>;

export const GoneSessionsResponseSchema = v.object({
  ok: v.literal(true),
  /** Newest saved first. Empty when no other login has been saved (and off
   * macOS, where the daemon saves nothing). */
  saves: v.array(GoneSaveSchema),
});
export type GoneSessionsResponse = Output<typeof GoneSessionsResponseSchema>;

/** Take the session `sid` off the saved login `login`'s sessions (DR-0082
 * §7): the daemon writes that login's file again without its row, and removes
 * the file when no row is left. A `sid` that file does not have, or a login
 * with no file, changes nothing. The daemon's own login's file is never
 * touched. User role only. The reply is the list as `gone_sessions` would
 * answer it now. */
export const GoneSessionRemoveRequestSchema = v.object({
  op: v.literal("gone_session_remove"),
  login: LoginIdentitySchema,
  sid: v.pipe(v.string(), v.nonEmpty("Expected the session id")),
});
export type GoneSessionRemoveRequest = Output<typeof GoneSessionRemoveRequestSchema>;
