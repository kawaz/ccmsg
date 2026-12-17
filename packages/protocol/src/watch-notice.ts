// The shapes of the texts the tool `watch` adds to the conversation (DR-0077
// §5, §6, §20, WT-Q14), and their reading back off the transcript: the
// Status tab lists the notices the session was given by the registration's
// `description` (§12, WT-Q11), from the transcript's rows as it does every
// other item.
//
// A text is one JSON a line. Its first line, the head, says it is the tool
// watch's (`tool`), of which registration (`id`) and what it is (`type`); a notice of
// the output has a line for each of its messages after it, unless those
// lines went into a file, which the head then names. The writers (watch.ts) build their lines as
// these schemas' types, and the reader reads the head by them, so the two
// cannot part. The texts the daemon makes for `owner: "cwd"` (§20) are of
// no one registration (no `id`) and are not read as a notice.
//
// Not in watch.ts: the hooks module bundles that file, and the schemas here
// would go into its bundle with it; it takes their types only.
import * as v from "valibot";
import { jsonText, type Output, parseWith } from "./parse.ts";
import { WATCH_NOTICE_TOOL, WatchEndReasonSchema, WatchStatusSchema } from "./watch.ts";
import { WatchIdSchema } from "./watch-child.ts";

const ToolEntries = { tool: v.literal(WATCH_NOTICE_TOOL) };

const CountSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const IsoSchema = v.pipe(
  v.string(),
  v.regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "ISO 8601 in UTC, with ms"),
);

/** How a run ended other than with 0, as a line says it: its exit code, the
 * signal that ended it, or that `run_timeout` stopped it. */
const WatchRunEndingEntries = {
  exit_code: v.optional(v.pipe(v.number(), v.integer())),
  signal: v.optional(v.string()),
  timed_out: v.optional(v.literal(true)),
};
const WatchRunEndingSchema = v.object(WatchRunEndingEntries);
export type WatchRunEnding = Output<typeof WatchRunEndingSchema>;

const NamedEntries = { ...ToolEntries, id: WatchIdSchema };

/** The head of a notice of the output: how many messages it carries, how
 * many were selected and how many added before and after them. Once the lines of its messages went into a file (over
 * WATCH_NOTICE_INLINE_MAX_BYTES), the head is all the conversation takes:
 * it names the file (or why it could not be written, `file_error`), the
 * bytes of the lines, and how many the file kept when they were cut at
 * WATCH_NOTICE_FILE_MAX_BYTES. */
export const WatchOutputHeadSchema = v.object({
  ...NamedEntries,
  type: v.literal("cmd_output"),
  message: CountSchema,
  match: CountSchema,
  extend: CountSchema,
  caution: v.string(),
  file: v.optional(v.string()),
  file_error: v.optional(v.string()),
  bytes: v.optional(CountSchema),
  kept_bytes: v.optional(CountSchema),
});
export type WatchOutputHead = Output<typeof WatchOutputHeadSchema>;

/** The head of a notice of failures in a row (§6): how many, how the last
 * run ended (or why it did not start), and its standard error's first
 * lines. */
export const WatchFailureHeadSchema = v.object({
  ...NamedEntries,
  type: v.literal("failure"),
  failures: CountSchema,
  ...WatchRunEndingEntries,
  error: v.optional(v.string()),
  stderr_head: v.optional(v.string()),
  caution: v.string(),
});
export type WatchFailureHead = Output<typeof WatchFailureHeadSchema>;

/** The text that a registration ended, and why (WT-Q14): `detail` says
 * what the agent can do about it, when the reason alone does not (§14). */
export const WatchEndHeadSchema = v.object({
  ...NamedEntries,
  type: v.literal("end"),
  reason: WatchEndReasonSchema,
  detail: v.optional(v.string()),
});
export type WatchEndHead = Output<typeof WatchEndHeadSchema>;

/** The daemon's texts of `owner: "cwd"` registrations (§20): a move told
 * ahead, a move called off, the list at a session's start. Each registration
 * is what `status` answers of it (WatchStatusSchema), with when it moves to
 * the session told (`moves_at`), when it does. */
export const WatchMoveAheadHeadSchema = v.object({
  ...ToolEntries,
  type: v.literal("move_ahead"),
  to: v.string(),
  watches: v.array(v.object({ ...WatchStatusSchema.entries, moves_at: IsoSchema })),
});
export type WatchMoveAheadHead = Output<typeof WatchMoveAheadHeadSchema>;

export const WatchMoveOffHeadSchema = v.object({
  ...ToolEntries,
  type: v.literal("move_off"),
  to: v.string(),
  watches: v.array(WatchStatusSchema),
});
export type WatchMoveOffHead = Output<typeof WatchMoveOffHeadSchema>;

export const WatchCwdListHeadSchema = v.object({
  ...ToolEntries,
  type: v.literal("cwd_list"),
  cwd: v.string(),
  watches: v.array(v.object({ ...WatchStatusSchema.entries, moves_at: v.optional(IsoSchema) })),
});
export type WatchCwdListHead = Output<typeof WatchCwdListHeadSchema>;

/** The first line of every text the tool watch adds, by its `type`. */
export const WatchNoticeHeadSchema = v.variant("type", [
  WatchOutputHeadSchema,
  WatchFailureHeadSchema,
  WatchEndHeadSchema,
  WatchMoveAheadHeadSchema,
  WatchMoveOffHeadSchema,
  WatchCwdListHeadSchema,
]);
export type WatchNoticeHead = Output<typeof WatchNoticeHeadSchema>;

const TextBodyEntries = { body: v.string() };
const FileBodyEntries = {
  file: v.string(),
  bytes: CountSchema,
  kept_bytes: v.optional(CountSchema),
};
const SelectedEntries = { cluster: CountSchema, ts: IsoSchema, ...WatchRunEndingEntries };
const AddedEntries = { cluster: CountSchema, ts_delta: v.pipe(v.number(), v.integer()) };

/** A line of a notice of the output: one message, of the cluster of a
 * selected message and what was added before and after it. A selected one
 * has its time (and how its run ended, when it had ended other than with 0
 * as it went into the notice); an added one its distance in ms from the
 * selected one it goes with. Its body, or the file it was kept in (§5). */
export const WatchNoticeLineSchema = v.union([
  v.strictObject({ ...SelectedEntries, ...TextBodyEntries }),
  v.strictObject({ ...SelectedEntries, ...FileBodyEntries }),
  v.strictObject({ ...AddedEntries, ...TextBodyEntries }),
  v.strictObject({ ...AddedEntries, ...FileBodyEntries }),
]);
export type WatchNoticeLine = Output<typeof WatchNoticeLineSchema>;

/** What a notice of a registration is: of the command's output, of its
 * failure, or that the registration ended. */
export const WatchNoticeKindSchema = v.picklist(["cmd_output", "failure", "end"]);
export type WatchNoticeKind = Output<typeof WatchNoticeKindSchema>;

/** A notice as its head says it: of which registration, what it is, and,
 * for an end, why. */
export interface WatchNoticeRead {
  readonly id: string;
  readonly kind: WatchNoticeKind;
  readonly reason?: Output<typeof WatchEndReasonSchema>;
}

const WatchNoticeHeadTextSchema = jsonText(WatchNoticeHeadSchema);

/** The notice `text` is, as its head says it, or null when it is none
 * (another text, or one of the daemon's texts of a cwd's registrations). */
export function readWatchNotice(text: string): WatchNoticeRead | null {
  const newline = text.indexOf("\n");
  const read = parseWith(WatchNoticeHeadTextSchema, newline === -1 ? text : text.slice(0, newline));
  if (!read.ok) return null;
  const head = read.value;
  switch (head.type) {
    case "cmd_output":
    case "failure":
      return { id: head.id, kind: head.type };
    case "end":
      return { id: head.id, kind: "end", reason: head.reason };
    case "move_ahead":
    case "move_off":
    case "cwd_list":
      return null;
  }
}
