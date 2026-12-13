// The sessions that were there in the previous login and are not now
// (DR-0082), as schemas (DR-0038): what the daemon saves of each session it
// knows, the op the webui's "Show gones" asks, and its reply. Only the webui
// reads them (user role), and the daemon serves the webui's bundle, so they
// move no protocol version (protocol-version.ts).
//
// Unknown fields are left out rather than refused (`v.object`): see
// request.ts for why.
import * as v from "valibot";
import { LoginIdentitySchema } from "./login-identity.ts";
import type { Output } from "./parse.ts";

/** One session as the daemon saves it (DR-0082 §2): the fields of its peers
 * row (`PeerInfo`) that tell it apart and resume it, each absent when the row
 * has none. */
export const SavedSessionSchema = v.object({
  sid: v.string(),
  cwd: v.string(),
  last_activity_at: v.optional(v.string()),
  /** `PeerInfo.context_used`: 0.53 is 53 %. */
  context_used: v.optional(v.pipe(v.number(), v.minValue(0))),
  kind: v.optional(v.string()),
  status: v.optional(v.string()),
  model: v.optional(v.string()),
  effort: v.optional(v.string()),
});
export type SavedSession = Output<typeof SavedSessionSchema>;

/** The daemon's file of one login's sessions (DR-0082 §2): the sessions it
 * knew the last time it saved while it ran in that login. */
export const SavedSessionsFileSchema = v.object({
  login: LoginIdentitySchema,
  /** ISO time of the save. */
  saved_at: v.string(),
  sessions: v.array(SavedSessionSchema),
});
export type SavedSessionsFile = Output<typeof SavedSessionsFileSchema>;

/** The sessions of the latest saved login other than the daemon's own whose
 * cwd no session the daemon knows now has (DR-0082 §3). User role only. */
export const GoneSessionsRequestSchema = v.object({
  op: v.literal("gone_sessions"),
});
export type GoneSessionsRequest = Output<typeof GoneSessionsRequestSchema>;

/** One gone session: as saved, with where its cwd is in the repository
 * layout (`repos/<host>/<owner>/<name>/<workspace>`), as a Session Search
 * hit has it (`SessionSearchHit.repo` / `ws`). */
export const GoneSessionSchema = v.object({
  ...SavedSessionSchema.entries,
  /** `owner/name`, or null when the cwd is not in the layout. */
  repo: v.nullable(v.string()),
  /** The workspace under the repository, or null when there is none. */
  ws: v.nullable(v.string()),
});
export type GoneSession = Output<typeof GoneSessionSchema>;

export const GoneSessionsResponseSchema = v.object({
  ok: v.literal(true),
  /** When the sessions of that login were saved. Absent when no other login
   * has been saved (and off macOS, where the daemon saves nothing). */
  saved_at: v.optional(v.string()),
  /** Newest `last_activity_at` first; one without it last. */
  sessions: v.array(GoneSessionSchema),
});
export type GoneSessionsResponse = Output<typeof GoneSessionsResponseSchema>;
