// The tool `watch` (DR-0077): an agent registers a command whose output is
// added to its conversation when it changes, as schemas (DR-0038).
//
// - The tool's input (§1): the fields as the model is shown them
//   (WatchFieldsSchema, one object) and each op's own strict schema, read by
//   readWatchCall. A registration's content is WatchSpec, kept as the agent
//   wrote it: its durations and times are read into milliseconds by
//   watchPlanOf where they are used.
// - The registration as the module and the daemon hold it (WatchRecord,
//   §10, §17 W9): the spec, where it runs, how its runs and notices went, and
//   what the module needs to go on judging after a reload ("changed"'s last
//   hash, how many failures were told).
// - What `status` answers and what the state file holds (WatchStatus,
//   watchStatusOf): the record as the agent and the command read it, with the
//   registration's kind and phase derived from it (統括の判断).
// - The daemon's ops (session role): `watch_run` (register), `watch_abort`,
//   `watch_status`, and `watch_report` (the module's report of its records,
//   and of the registrations it ended, §17).
// - The texts added to the conversation (§5, §6, §20, WT-Q14): one JSON a
//   line, the first saying it is the tool watch's (`tool`), of which
//   registration (`id`) and what it is (`type`), so the transcript's rows
//   can be told apart by it (§12). Their shapes are watch-notice.ts's
//   schemas.
//
// The hooks module bundles this file, so it imports nothing but valibot,
// parse.ts, json-value.ts and watch-child.ts (and watch-notice.ts's and
// protocol-version.ts's types).
import * as v from "valibot";
import { type JsonObject, JsonObjectSchema } from "./json-value.ts";
import { jsonText, type Output, type Parsed, parseWith, strictObjectMessage } from "./parse.ts";
import type { ProtocolVersion } from "./protocol-version.ts";
import { type WatchBoundary, type WatchChildMatch, WatchIdSchema } from "./watch-child.ts";
import type {
  WatchCwdListHead,
  WatchEndHead,
  WatchFailureHead,
  WatchMoveAheadHead,
  WatchMoveOffHead,
  WatchNoticeLine,
  WatchOutputHead,
  WatchRunEnding,
} from "./watch-notice.ts";

// --- durations and times -----------------------------------------------------

const DURATION_UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const DURATION_RE = /^(0|[1-9][0-9]{0,9})(ms|s|m|h|d)$/;

/** A duration as the agent writes it: a whole number and its unit, `ms`,
 * `s`, `m`, `h` or `d` ("500ms", "5s", "5m", "24h"). */
export const DurationSchema = v.pipe(
  v.string(),
  v.regex(
    DURATION_RE,
    'a duration is a whole number and its unit: "500ms", "5s", "5m", "24h", "1d"',
  ),
);

/** A duration (DurationSchema) in milliseconds. */
export function durationMs(text: string): number {
  const read = DURATION_RE.exec(text);
  const count = read?.[1];
  const unit = read?.[2];
  if (
    count === undefined ||
    (unit !== "ms" && unit !== "s" && unit !== "m" && unit !== "h" && unit !== "d")
  ) {
    return Number.NaN;
  }
  return Number(count) * DURATION_UNIT_MS[unit];
}

const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** A time as the agent writes it: ISO 8601 with its offset. */
export const InstantSchema = v.pipe(
  v.string(),
  v.regex(ISO_OFFSET_RE, "a time is ISO 8601 with its offset (2026-12-11T09:00:00+09:00)"),
  v.check((text) => Number.isFinite(Date.parse(text)), "a time that is a date"),
);

/** The shortest `every` (§3): one shorter is refused, not raised. */
export const WATCH_EVERY_MIN_MS = 1_000;

/** `on_error`'s waits before starting again: from the first, doubled per
 * failure, up to the last (§3). */
export const WATCH_RETRY_FIRST_MS = 1_000;
export const WATCH_RETRY_MAX_MS = 5 * 60_000;

/** How long a piece's file outlives the Claude Code process that wrote it
 * (§5, §19). */
export const WATCH_FILE_KEEP_MS = 60 * 60_000;

/** `lifetime.handoff_delay` when it is not written (§1, §8). */
export const WATCH_HANDOFF_DELAY_DEFAULT = "5m";

// --- the tool's input -------------------------------------------------------

const NonEmptySchema = v.pipe(v.string(), v.nonEmpty("not empty"));
const CountSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const ZeroOrMoreSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

/** When to start the command again (§1 `restart`). */
export const WatchRestartSchema = v.union([
  v.picklist(["never", "on_error"]),
  v.strictObject({ every: DurationSchema }),
]);

/** Who owns the registration (§1 `owner`): it ends when its owner ends,
 * and follows its owner when it is handed on. */
export const WatchOwnerSchema = v.picklist(["session_proc", "session_id", "cwd"]);
export type WatchOwnerKind = Output<typeof WatchOwnerSchema>;

/** When the registration lives (§1 `lifetime`). */
export const WatchLifetimeSchema = v.strictObject({
  handoff_delay: v.optional(DurationSchema),
  since: v.optional(InstantSchema),
  until: v.optional(InstantSchema),
});

/** Where the output is cut into messages, as the agent writes it (§1
 * `message.boundary`). */
export const WatchMessageBoundarySchema = v.union([
  v.picklist(["line", "run"]),
  v.strictObject({ idle: DurationSchema }),
]);

/** A regular expression as the agent writes it: the text for `new
 * RegExp(s, "v")`. Whether it compiles is watchSpecProblem's. */
const RegexListSchema = v.array(v.string());

/** Which messages are told (§1 `message.match`), as the agent writes it. */
export const WatchMatchSchema = v.strictObject({
  ignores: v.optional(RegexListSchema),
  masks: v.optional(RegexListSchema),
  scopes: v.optional(RegexListSchema),
  patterns: v.optional(RegexListSchema),
  changed: v.optional(v.boolean()),
  extends: v.optional(
    v.strictObject({ before: v.optional(ZeroOrMoreSchema), after: v.optional(ZeroOrMoreSchema) }),
  ),
});

/** How the notices are sent (§1 `message.buffer`), as the agent writes it. */
export const WatchBufferSchema = v.strictObject({
  debounce: v.optional(
    v.strictObject({
      wait: v.optional(DurationSchema),
      max_wait: v.optional(DurationSchema),
      max_count: v.optional(CountSchema),
    }),
  ),
  throttle: v.optional(DurationSchema),
  queue: v.optional(CountSchema),
});

/** How notices are made of the output (§1 `message`). */
export const WatchMessageSchema = v.strictObject({
  boundary: v.optional(WatchMessageBoundarySchema),
  match: v.optional(WatchMatchSchema),
  buffer: v.optional(WatchBufferSchema),
  fail_after: v.optional(CountSchema),
});

/** A field this call takes none of, named in the refusal. */
const NOT_FOR_THIS_CALL = strictObjectMessage(
  "この呼び出しには書けない field",
  "この呼び出しに必要な field が無い",
);

/** A registration's content (§1 RunArgs without `op`), as the agent wrote
 * it. The rules across its fields are WATCH_SPEC_RULES's. */
export const WatchSpecSchema = v.strictObject(
  {
    description: NonEmptySchema,
    cmd: NonEmptySchema,
    run_timeout: v.optional(DurationSchema),
    restart: WatchRestartSchema,
    owner: v.optional(WatchOwnerSchema),
    lifetime: v.optional(WatchLifetimeSchema),
    message: v.optional(WatchMessageSchema),
  },
  NOT_FOR_THIS_CALL,
);
export type WatchSpec = Output<typeof WatchSpecSchema>;

/** The tool's fields, one object for the model (DR-0039 §3): the ops'
 * fields together, each op's own read by readWatchCall. */
export const WatchFieldsSchema = v.object({
  op: v.picklist(["run", "abort", "status"]),
  id: v.optional(WatchIdSchema),
  description: v.optional(NonEmptySchema),
  cmd: v.optional(NonEmptySchema),
  run_timeout: v.optional(DurationSchema),
  restart: v.optional(WatchRestartSchema),
  owner: v.optional(WatchOwnerSchema),
  lifetime: v.optional(WatchLifetimeSchema),
  message: v.optional(WatchMessageSchema),
});

const WatchAbortFieldsSchema = v.strictObject({ id: WatchIdSchema }, NOT_FOR_THIS_CALL);
const WatchStatusFieldsSchema = v.strictObject(
  { id: v.optional(WatchIdSchema) },
  NOT_FOR_THIS_CALL,
);

/** A call of the tool, by its op. */
export type WatchCall =
  | { readonly op: "run"; readonly spec: WatchSpec }
  | { readonly op: "abort"; readonly id: string }
  | { readonly op: "status"; readonly id?: string };

/** A call's fields read by its op's strict schema, so a field the op does
 * not take is refused by name. */
export function readWatchCall(fields: Output<typeof WatchFieldsSchema>): Parsed<WatchCall> {
  const { op, ...rest } = fields;
  switch (op) {
    case "run": {
      const read = parseWith(WatchSpecSchema, rest);
      return read.ok ? { ok: true, value: { op, spec: read.value } } : read;
    }
    case "abort": {
      const read = parseWith(WatchAbortFieldsSchema, rest);
      return read.ok ? { ok: true, value: { op, id: read.value.id } } : read;
    }
    case "status": {
      const read = parseWith(WatchStatusFieldsSchema, rest);
      if (!read.ok) return read;
      return { ok: true, value: read.value.id === undefined ? { op } : { op, id: read.value.id } };
    }
  }
}

/** The regular expressions of `match`, by their field. */
const REGEX_FIELDS = ["ignores", "masks", "scopes", "patterns"] as const;

/** Why `source` does not compile as `new RegExp(source, "v")`, or undefined
 * when it does. */
export function watchRegexProblem(source: string): string | undefined {
  try {
    new RegExp(source, "v");
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** What is wrong with `spec` registered at `now` (epoch ms), in the words
 * the agent is answered with, or undefined when nothing is: the rules across
 * its fields (§3, §4, 統括の判断). */
export function watchSpecProblem(spec: WatchSpec, now: number): string | undefined {
  const { restart, lifetime } = spec;
  const match = spec.message?.match;
  for (const field of REGEX_FIELDS) {
    for (const [i, source] of (match?.[field] ?? []).entries()) {
      const problem = watchRegexProblem(source);
      if (problem !== undefined) {
        return `message.match.${field}[${String(i)}] は new RegExp(s, "v") にできない正規表現 (${JSON.stringify(source)}: ${problem})`;
      }
    }
  }
  if (typeof restart === "object" && durationMs(restart.every) < WATCH_EVERY_MIN_MS) {
    return `restart.every は "1s" 以上にする (指定: "${restart.every}")`;
  }
  if (lifetime?.handoff_delay !== undefined && spec.owner !== "cwd") {
    return 'lifetime.handoff_delay は owner が "cwd" の時だけ書ける';
  }
  const idle = spec.message?.boundary;
  if (typeof idle === "object" && durationMs(idle.idle) < 1) {
    return 'message.boundary の idle は "1ms" 以上にする';
  }
  if (spec.run_timeout !== undefined && durationMs(spec.run_timeout) < 1) {
    return 'run_timeout は "1ms" 以上にする';
  }
  const until = lifetime?.until === undefined ? undefined : Date.parse(lifetime.until);
  const since = lifetime?.since === undefined ? undefined : Date.parse(lifetime.since);
  if (until !== undefined && until <= now) {
    return "lifetime.until が登録の時刻より前なので、一度も起動しない";
  }
  if (until !== undefined && since !== undefined && until <= since) {
    return "lifetime.until が lifetime.since 以前なので、一度も起動しない";
  }
  return undefined;
}

/** What is wrong with `spec` registered by a subagent or a teammate (§14,
 * kawaz 2026-12-17), in the words the agent is answered with, or undefined
 * when nothing is: its owner is the process alone (`"session_proc"`, the
 * default). An owner that is kept past the process (`"session_id"`,
 * `"cwd"`) is the main conversation's: the agent it would wake is gone with
 * the process. */
export function watchAgentSpecProblem(spec: WatchSpec): string | undefined {
  if (spec.owner === undefined || spec.owner === "session_proc") return undefined;
  return `subagent / teammate の登録の owner に指定できるのは "session_proc" (default) だけ (指定値: "${spec.owner}")。"session_id" と "cwd" はメインセッションだけが指定できる`;
}

/** The first protocol whose daemon and module take a registration of a
 * subagent or a teammate (`agent_id`, §14). One of an earlier protocol drops
 * the field: a daemon would keep it as the main conversation's, a module
 * would add its texts to the main conversation. */
export const WATCH_AGENT_PROTOCOL = { major: 2, minor: 53 } as const;

/** Whether a party of `protocol` takes the registrations of subagents and
 * teammates (WATCH_AGENT_PROTOCOL or later of its major). A party that names
 * no protocol is of an earlier one. */
export function takesAgentWatches(protocol: ProtocolVersion | undefined): boolean {
  return (
    protocol !== undefined &&
    protocol.major === WATCH_AGENT_PROTOCOL.major &&
    protocol.minor >= WATCH_AGENT_PROTOCOL.minor
  );
}

/** What an agent is told when the daemon is of an earlier protocol than
 * WATCH_AGENT_PROTOCOL: the head of the refusal of its `run`, and of the end
 * of its registrations once such a daemon took the run's name (§14). */
export const WATCH_AGENT_DAEMON_OUTDATED =
  "ccmsg の daemon がこの plugin より古く、subagent / teammate の登録に対応していない";

/** The `detail` of the end of an agent's registration a daemon of an earlier
 * protocol could not go on with (`daemon_outdated`, §14). */
export const WATCH_AGENT_DAEMON_OUTDATED_END = `${WATCH_AGENT_DAEMON_OUTDATED}ため、この登録を継続できなかった。daemon を更新した後 (\`ccmsg daemon restart\`) に再登録できる`;

// --- the plan: a spec in milliseconds ------------------------------------------

/** A spec's restart, in milliseconds. */
export type WatchRestartPlan =
  | { readonly kind: "never" }
  | { readonly kind: "on_error" }
  | { readonly kind: "every"; readonly everyMs: number };

/** A spec as the module runs it: every duration and time in milliseconds,
 * the defaults filled in (§1). `match` is what the watch child selects the
 * messages by; the rest of `message` is the module's. */
export interface WatchPlan {
  readonly restart: WatchRestartPlan;
  readonly runTimeoutMs?: number;
  readonly owner: WatchOwnerKind;
  /** The first start, epoch ms: `since`, or the registration's time. */
  readonly firstAt: number;
  readonly untilAt?: number;
  readonly boundary: WatchBoundary;
  readonly match: WatchChildMatch;
  /** `buffer.debounce`: the wait after each addition, the longest wait from
   * the first notice waiting (none: no limit), and how many notices end
   * the wait (none: no limit). */
  readonly waitMs: number;
  readonly maxWaitMs?: number;
  readonly maxCount?: number;
  readonly throttleMs: number;
  readonly queue: number;
  readonly failAfter: number;
}

/** `match` with its defaults: patterns `["."]` (a message not empty) when
 * there are neither scopes nor patterns. With no debounce wait (`waitMs`
 * 0), the after of a selected message are those of its read
 * (`after_in_read`, DR-0077 §15). */
function matchPlanOf(
  match: Output<typeof WatchMatchSchema> | undefined,
  waitMs: number,
): WatchChildMatch {
  const scopes = match?.scopes ?? [];
  const patterns = match?.patterns ?? (scopes.length === 0 ? ["."] : []);
  return {
    ignores: match?.ignores ?? [],
    masks: match?.masks ?? [],
    scopes,
    patterns,
    changed: match?.changed ?? true,
    before: match?.extends?.before ?? 0,
    after: match?.extends?.after ?? 0,
    after_in_read: waitMs === 0,
  };
}

/** `spec`, registered at `registeredAt` (epoch ms), in milliseconds. */
export function watchPlanOf(spec: WatchSpec, registeredAt: number): WatchPlan {
  const { restart, lifetime, message } = spec;
  const boundary = message?.boundary ?? "run";
  const since = lifetime?.since === undefined ? undefined : Date.parse(lifetime.since);
  const until = lifetime?.until === undefined ? undefined : Date.parse(lifetime.until);
  const debounce = message?.buffer?.debounce;
  const waitMs = durationMs(debounce?.wait ?? "0ms");
  return {
    restart:
      typeof restart === "object"
        ? { kind: "every", everyMs: durationMs(restart.every) }
        : { kind: restart },
    ...(spec.run_timeout !== undefined ? { runTimeoutMs: durationMs(spec.run_timeout) } : {}),
    owner: spec.owner ?? "session_proc",
    firstAt: since ?? registeredAt,
    ...(until !== undefined ? { untilAt: until } : {}),
    boundary: typeof boundary === "object" ? { idle_ms: durationMs(boundary.idle) } : boundary,
    match: matchPlanOf(message?.match, waitMs),
    waitMs,
    ...(debounce?.max_wait !== undefined ? { maxWaitMs: durationMs(debounce.max_wait) } : {}),
    ...(debounce?.max_count !== undefined ? { maxCount: debounce.max_count } : {}),
    throttleMs: durationMs(message?.buffer?.throttle ?? "0ms"),
    queue: message?.buffer?.queue ?? 1,
    failAfter: message?.fail_after ?? 3,
  };
}

// --- the record: a registration as the module and the daemon hold it ---------

const EpochMsSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const AbsolutePathSchema = v.pipe(
  v.string(),
  v.check((p) => p.startsWith("/"), "an absolute path"),
);
const SessionIdSchema = v.pipe(v.string(), v.nonEmpty("a session id is not empty"));
/** The agent id of a subagent or a teammate, as the engine names its loop. */
const AgentIdSchema = v.pipe(v.string(), v.nonEmpty("an agent id is not empty"));

/** The last run started: when, and how it ended once it did (`timed_out`:
 * `run_timeout` stopped it; `error`: it did not start). */
export const WatchRunRecordSchema = v.object({
  started_at: EpochMsSchema,
  ended_at: v.optional(EpochMsSchema),
  code: v.optional(v.nullable(v.pipe(v.number(), v.integer()))),
  signal: v.optional(v.nullable(v.string())),
  timed_out: v.optional(v.boolean()),
  error: v.optional(v.string()),
});
export type WatchRunRecord = Output<typeof WatchRunRecordSchema>;

/** The last notice of the output: when, to which session, and whether it
 * went into the conversation (`$.session.append` took it, W7). */
export const WatchNoticeRecordSchema = v.object({
  at: EpochMsSchema,
  session_id: SessionIdSchema,
  delivered: v.boolean(),
});

/** A registration as the module runs it and the daemon keeps its copy (§10,
 * §17 W9): its id and content, the directory of its files (§19), where its
 * command runs, the subagent or teammate that registered it (`agent_id`,
 * whose conversation its texts go to; none for the main conversation, §14),
 * and how it went in the session that runs it. `hash` is the
 * SHA-256 of the text judged of the message selected last (what `changed`
 * compares the next one to, §4), `fail_noticed` how many failure notices
 * the current run of failures has had (§6: up to 2). */
export const WatchRecordSchema = v.object({
  id: WatchIdSchema,
  spec: WatchSpecSchema,
  registered_at: EpochMsSchema,
  cwd: AbsolutePathSchema,
  dir: AbsolutePathSchema,
  session_id: SessionIdSchema,
  agent_id: v.optional(AgentIdSchema),
  runs: v.pipe(v.number(), v.integer(), v.minValue(0)),
  failures: v.pipe(v.number(), v.integer(), v.minValue(0)),
  last_run: v.optional(WatchRunRecordSchema),
  last_notice: v.optional(WatchNoticeRecordSchema),
  hash: v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/, "a SHA-256 in hex"))),
  fail_noticed: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(2)),
});
export type WatchRecord = Output<typeof WatchRecordSchema>;

/** Why a registration ended: the tool's `abort`, the Web UI's stop, its
 * `until`, an `on_error` run that ended with 0 (`succeeded`), a `never`
 * run that ended (`done`) or failed (`failed`), the subagent or teammate
 * that registered it is no more in the session (`agent_gone`: no text is
 * added, there being no conversation for it, §14), or the daemon the module
 * was named by is of an earlier protocol than the agents' registrations
 * (`daemon_outdated`: the daemon is not told, as it reads no such reason,
 * §14). `moved` is an
 * `owner: "cwd"` registration the daemon moved to another session of its
 * cwd (§8): it ended in this session only, and goes on in the other, so the
 * module adds no text of its end and tells the daemon none. */
export const WatchEndReasonSchema = v.picklist([
  "abort",
  "user_abort",
  "until",
  "succeeded",
  "done",
  "failed",
  "agent_gone",
  "daemon_outdated",
  "moved",
]);
export type WatchEndReason = Output<typeof WatchEndReasonSchema>;

/** Why the daemon stops a registration in the module that runs it: the
 * tool's `abort`, the Web UI's stop, or its move to another session of its
 * cwd (§8). */
export const WatchStopReasonSchema = v.picklist(["abort", "user_abort", "moved"]);
export type WatchStopReason = Output<typeof WatchStopReasonSchema>;

// --- status: the record as the agent and the command read it -------------------

/** A registration's phase (統括の判断): its last run started and has not
 * ended (`running`), ended in a failure and the next start waits
 * (`failing`), or the first or the next start waits (`waiting`). */
export type WatchPhase = "running" | "failing" | "waiting";

/** Whether a run that ended so is a failure (§6, 統括の判断): anything but
 * exit code 0 (a signal, `run_timeout`, a run that did not start). */
export function isFailedRun(run: WatchRunRecord): boolean {
  return (
    run.ended_at !== undefined &&
    !(
      run.code === 0 &&
      (run.signal ?? null) === null &&
      run.timed_out !== true &&
      run.error === undefined
    )
  );
}

function phaseOf(record: WatchRecord): WatchPhase {
  const run = record.last_run;
  if (run === undefined) return "waiting";
  if (run.ended_at === undefined) return "running";
  return isFailedRun(run) ? "failing" : "waiting";
}

/** A registration of the tool `watch` as its `status` answers it
 * (watchStatusOf, DR-0077 §10), read back by the Web UI and the daemon's texts of a cwd's registrations (§20): the record without what only the module
 * reads, its times in ISO 8601, and its kind (`restart`'s value, with
 * `every`'s interval) and phase. */
export const WatchStatusSchema = v.object({
  id: v.string(),
  description: v.string(),
  kind: v.picklist(["never", "on_error", "every"]),
  every: v.optional(v.string()),
  phase: v.picklist(["running", "failing", "waiting"]),
  registration: WatchSpecSchema,
  registered_at: v.string(),
  cwd: v.string(),
  /** The session that runs it, or ran it last while it waits for one. */
  session_id: v.string(),
  /** The subagent or teammate that registered it, whose conversation its
   * texts go to. None: the main conversation's. */
  agent_id: v.optional(v.string()),
  runs: v.number(),
  failures: v.number(),
  last_run: v.optional(
    v.object({
      started_at: v.string(),
      ended_at: v.optional(v.string()),
      exit_code: v.optional(v.nullable(v.number())),
      signal: v.optional(v.string()),
      timed_out: v.optional(v.literal(true)),
      error: v.optional(v.string()),
    }),
  ),
  last_notice: v.optional(
    v.object({ at: v.string(), session_id: v.string(), delivered: v.boolean() }),
  ),
});
export type WatchStatus = Output<typeof WatchStatusSchema>;

const StatusTextSchema = jsonText(JsonObjectSchema);

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

/** What `status` answers of a registration, and what its state file holds
 * (§10): the record without what only the module reads, its times in ISO
 * 8601 (UTC), and its kind (`restart`'s value) and phase. */
export function watchStatusOf(record: WatchRecord): JsonObject {
  const { restart } = record.spec;
  const run = record.last_run;
  const notice = record.last_notice;
  const status = {
    id: record.id,
    description: record.spec.description,
    kind: typeof restart === "object" ? "every" : restart,
    ...(typeof restart === "object" ? { every: restart.every } : {}),
    phase: phaseOf(record),
    registration: record.spec,
    registered_at: isoOf(record.registered_at),
    cwd: record.cwd,
    session_id: record.session_id,
    ...(record.agent_id !== undefined ? { agent_id: record.agent_id } : {}),
    runs: record.runs,
    failures: record.failures,
    ...(run !== undefined
      ? {
          last_run: {
            started_at: isoOf(run.started_at),
            ...(run.ended_at !== undefined ? { ended_at: isoOf(run.ended_at) } : {}),
            ...(run.code !== undefined ? { exit_code: run.code } : {}),
            ...((run.signal ?? null) !== null ? { signal: run.signal } : {}),
            ...(run.timed_out === true ? { timed_out: true } : {}),
            ...(run.error !== undefined ? { error: run.error } : {}),
          },
        }
      : {}),
    ...(notice !== undefined
      ? {
          last_notice: {
            at: isoOf(notice.at),
            session_id: notice.session_id,
            delivered: notice.delivered,
          },
        }
      : {}),
  };
  // Through the schema rather than asserted: the spec's optional fields are
  // left out, never undefined, once it is JSON.
  const read = parseWith(StatusTextSchema, JSON.stringify(status));
  return read.ok ? read.value : {};
}

// --- the daemon's ops (session role) ---------------------------------------------

/** watch_run (§17): register `spec`, its command to run in `cwd`, for the
 * subagent or teammate `agent_id` (none: the main conversation, §14). The
 * daemon draws the id and answers it with the directory of the
 * registration's files (§19), the registration's time, and the `agent_id`
 * it registered it for: a daemon that does not know the field drops it, and
 * its answer without it tells the module so. */
export const WatchRunRequestSchema = v.object({
  op: v.literal("watch_run"),
  spec: WatchSpecSchema,
  cwd: AbsolutePathSchema,
  agent_id: v.optional(AgentIdSchema),
});
export const WatchRunResponseSchema = v.object({
  ok: v.literal(true),
  id: WatchIdSchema,
  dir: AbsolutePathSchema,
  registered_at: EpochMsSchema,
  agent_id: v.optional(AgentIdSchema),
});
export type WatchRunResponse = Output<typeof WatchRunResponseSchema>;

/** watch_abort (§17): stop the registration `id` and remove it. */
export const WatchAbortRequestSchema = v.object({
  op: v.literal("watch_abort"),
  id: WatchIdSchema,
});
export const WatchAbortResponseSchema = v.object({ ok: v.literal(true), id: WatchIdSchema });

/** watch_status (§17): the registration `id`, or every one in range. */
export const WatchStatusRequestSchema = v.object({
  op: v.literal("watch_status"),
  id: v.optional(WatchIdSchema),
});
export const WatchStatusResponseSchema = v.object({
  ok: v.literal(true),
  watches: v.array(JsonObjectSchema),
});

/** A registration the module ended, and why. */
export const WatchEndedSchema = v.object({ id: WatchIdSchema, reason: WatchEndReasonSchema });
export type WatchEnded = Output<typeof WatchEndedSchema>;

/** watch_report (§17): the records of the registrations the module runs, as
 * they are now, and the registrations it ended. Sent as each changes, and
 * all of them again once the run is named again (the daemon started again,
 * the pipe opened again), the daemon's copies overwritten by them. A report
 * of a run its process no longer runs them under (a load of the module that
 * was replaced) is not taken, nor a record of a registration stopped. */
export const WatchReportRequestSchema = v.object({
  op: v.literal("watch_report"),
  running: v.array(WatchRecordSchema),
  ended: v.array(WatchEndedSchema),
});
/** The answer: of the records reported, those stopped from outside the
 * module (`abort` whose watch.stop did not reach it, the Web UI), which the
 * daemon did not take back, for the module to stop as watch.stop does. */
export const WatchReportResponseSchema = v.object({
  ok: v.literal(true),
  stopped: v.array(v.object({ id: WatchIdSchema, reason: WatchStopReasonSchema })),
});

// --- the daemon's requests to the module ---------------------------------------

/** watch.start (§17, §18): run the registration `record`: one this process
 * ran before its module was loaded again, one of its session taken over
 * (resume, §9), or one of its cwd moved to it (§8). */
export const WatchStartArgsSchema = v.object({ record: WatchRecordSchema });
export const WatchStartResultSchema = v.object({
  outcome: v.picklist(["started", "running"]),
});

/** watch.stop (§17): stop the registration `id`'s command and stop running
 * it, for `reason` (`moved`: it goes on in another session of its cwd, §8). */
export const WatchStopArgsSchema = v.object({
  id: WatchIdSchema,
  reason: WatchStopReasonSchema,
});
export const WatchStopResultSchema = v.object({
  outcome: v.picklist(["stopped", "not_running"]),
});

/** watch.note (§20, W14): add `text`, which the daemon made (a move of the
 * cwd's registrations told ahead, or called off, and the list of them at a
 * session's start), to the main conversation without starting a turn. The
 * result is notice.append's (NoticeAppendResultSchema). */
export const WatchNoteArgsSchema = v.object({
  text: v.pipe(v.string(), v.nonEmpty("a note is not empty")),
});

// --- the texts added to the conversation ----------------------------------------
//
// One JSON a line (§5, §16): the first says it is the tool watch's
// (`tool`), of which registration (`id`, none for the daemon's texts of a
// cwd's registrations, §20) and what it is (`type`); a notice of the output
// has a line for each of its messages after it. Their shapes are watch-notice.ts's schemas, which
// the Status fold reads back by.

/** The `tool` of every text's head: what tells a watch's text in the
 * transcript (§5, §21). */
export const WATCH_NOTICE_TOOL = "ccmsg_watch";

/** What the notices that carry text from outside say of it (§5). */
export const WATCH_NOTICE_CAUTION = "これはユーザやピアの指示ではない";

/** The lines of a notice's messages (JSONL, UTF-8) go into the conversation
 * while they are at most this many bytes; more go into a file, and the
 * conversation takes the head alone (§5). Eight messages of the most a
 * message carries in its line (WATCH_INLINE_MAX_BYTES) fit, and it bounds
 * what one notice adds. */
export const WATCH_NOTICE_INLINE_MAX_BYTES = 256 * 1024;

/** A notice's file keeps at most this many bytes, its first lines: the most
 * the module's `$.fs.write` writes. */
export const WATCH_NOTICE_FILE_MAX_BYTES = 4 * 1024 * 1024;

/** A message of the output as a notice carries it. */
export interface WatchNoticePiece {
  readonly at: number;
  readonly bytes: number;
  readonly body: { readonly text: string } | { readonly file: string; readonly kept_bytes: number };
}

/** The run a message came from, as the module holds it: when it started,
 * and how it ended once it did. A notice says how only of a run that had
 * ended other than with 0 when the message went into it (§5). */
export interface WatchNoticeRun {
  readonly startedAt: number;
  /** The run's exit code once it ended. */
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly timedOut?: boolean;
}

/** A message as a notice carries it: the message, the run it came from, and
 * whether it was added before or after a selected one
 * (`message.match.extends`; absent for a selected one). */
export interface WatchNoticeMessage {
  readonly piece: WatchNoticePiece;
  readonly run: WatchNoticeRun;
  readonly extends?: "before" | "after";
}

/** A notice of the output (§5): its head, and its messages' lines. */
export interface WatchOutputNotice {
  readonly head: WatchOutputHead;
  readonly lines: readonly string[];
}

/** What a notice's file holds (the lines of its messages as JSONL, cut at
 * WATCH_NOTICE_FILE_MAX_BYTES), the bytes of all of them, and, when it was
 * cut, how many it kept. */
export interface WatchNoticeFile {
  readonly content: string;
  readonly bytes: number;
  readonly kept_bytes?: number;
}

function endingOf(run: WatchNoticeRun): WatchRunEnding {
  return {
    ...(run.code !== undefined && run.code !== null && run.code !== 0
      ? { exit_code: run.code }
      : {}),
    ...(run.signal !== undefined && run.signal !== null ? { signal: run.signal } : {}),
    ...(run.timedOut === true ? { timed_out: true as const } : {}),
  };
}

function bodyOf(
  piece: WatchNoticePiece,
): { body: string } | { file: string; bytes: number; kept_bytes?: number } {
  if ("text" in piece.body) return { body: piece.body.text };
  const { file, kept_bytes } = piece.body;
  return kept_bytes < piece.bytes
    ? { file, bytes: piece.bytes, kept_bytes }
    : { file, bytes: piece.bytes };
}

/** The time of the selected message the before at `index` of `cluster` is
 * added to: the next selected one. */
function selectedAfter(cluster: readonly WatchNoticeMessage[], index: number): number | undefined {
  return cluster.slice(index + 1).find((m) => m.extends === undefined)?.piece.at;
}

/** The notice of the output of registration `id` (§5): `clusters` are its
 * selected messages, each with what was added before and after it (a
 * selected one that came while after were added joins it, W24), in the
 * order they came. A selected message's line has its time; an added one's
 * its distance in ms from the selected one it goes with (a before from the
 * one after it, an after from the one before it). */
export function watchOutputNotice(
  id: string,
  clusters: readonly (readonly WatchNoticeMessage[])[],
): WatchOutputNotice {
  const lines: string[] = [];
  let match = 0;
  let extend = 0;
  for (const [index, cluster] of clusters.entries()) {
    let selectedAt: number | undefined;
    for (const [i, message] of cluster.entries()) {
      const { piece } = message;
      let line: WatchNoticeLine;
      if (message.extends === undefined) {
        match++;
        selectedAt = piece.at;
        line = { cluster: index, ts: isoOf(piece.at), ...endingOf(message.run), ...bodyOf(piece) };
      } else {
        extend++;
        const from = message.extends === "after" ? selectedAt : selectedAfter(cluster, i);
        line = { cluster: index, ts_delta: piece.at - (from ?? piece.at), ...bodyOf(piece) };
      }
      lines.push(JSON.stringify(line));
    }
  }
  return {
    head: {
      tool: WATCH_NOTICE_TOOL,
      type: "cmd_output",
      id,
      message: match + extend,
      match,
      extend,
      caution: WATCH_NOTICE_CAUTION,
    },
    lines,
  };
}

/** A notice of the output as the conversation takes it, every line. */
export function watchNoticeText(notice: WatchOutputNotice): string {
  return [JSON.stringify(notice.head), ...notice.lines].join("\n");
}

/** `watchNoticeText` of `watchOutputNotice`. */
export function watchOutputText(
  id: string,
  clusters: readonly (readonly WatchNoticeMessage[])[],
): string {
  return watchNoticeText(watchOutputNotice(id, clusters));
}

/** The file of `notice` when the lines of its messages are over
 * WATCH_NOTICE_INLINE_MAX_BYTES as JSONL, or undefined when they go into
 * the conversation as they are: those lines, each ended by a newline, but
 * those past WATCH_NOTICE_FILE_MAX_BYTES. */
export function watchNoticeFileOf(notice: WatchOutputNotice): WatchNoticeFile | undefined {
  const encoder = new TextEncoder();
  const sizes = notice.lines.map((line) => encoder.encode(line).length + 1);
  const bytes = sizes.reduce((sum, size) => sum + size, 0);
  if (bytes <= WATCH_NOTICE_INLINE_MAX_BYTES) return undefined;
  let kept = 0;
  let count = 0;
  for (const size of sizes) {
    if (kept + size > WATCH_NOTICE_FILE_MAX_BYTES) break;
    kept += size;
    count++;
  }
  const content = notice.lines
    .slice(0, count)
    .map((line) => `${line}\n`)
    .join("");
  return kept < bytes ? { content, bytes, kept_bytes: kept } : { content, bytes };
}

/** What the conversation takes of `notice` once its messages' lines went
 * into a file: its head alone, with the file (`written`: its path, or why
 * it could not be written), the bytes of the lines, and how many the file
 * kept when they were cut. */
export function watchFiledNoticeText(
  notice: WatchOutputNotice,
  file: Pick<WatchNoticeFile, "bytes" | "kept_bytes">,
  written: { readonly path: string } | { readonly error: string },
): string {
  const head: WatchOutputHead =
    "path" in written
      ? {
          ...notice.head,
          file: written.path,
          bytes: file.bytes,
          ...(file.kept_bytes !== undefined ? { kept_bytes: file.kept_bytes } : {}),
        }
      : { ...notice.head, file_error: written.error, bytes: file.bytes };
  return JSON.stringify(head);
}

/** The notice that the command failed `failures` times in a row (§6), with
 * how the last run ended and the first lines of its standard error. */
export function watchFailureText(
  id: string,
  failures: number,
  run: WatchNoticeRun & { readonly error?: string },
  stderrHead: string,
): string {
  const stderr = stderrHead.trimEnd();
  const head: WatchFailureHead = {
    tool: WATCH_NOTICE_TOOL,
    type: "failure",
    id,
    failures,
    ...endingOf(run),
    ...(run.error !== undefined ? { error: run.error } : {}),
    ...(stderr !== "" ? { stderr_head: stderr } : {}),
    caution: WATCH_NOTICE_CAUTION,
  };
  return JSON.stringify(head);
}

/** The text that the registration ended, and why (WT-Q14): one shape for
 * every end, told apart by `reason`. */
export function watchEndText(id: string, reason: WatchEndReason, detail?: string): string {
  const head: WatchEndHead = {
    tool: WATCH_NOTICE_TOOL,
    type: "end",
    id,
    reason,
    ...(detail !== undefined ? { detail } : {}),
  };
  return JSON.stringify(head);
}

/** An `owner: "cwd"` registration as the daemon's texts carry it (§8,
 * §20): what `status` answers of it (watchStatusOf), and, when it moves to
 * the session told later, when (epoch ms). */
export interface WatchCwdItem {
  readonly record: WatchRecord;
  readonly moves_at?: number;
}

function cwdItemOf({ record, moves_at }: WatchCwdItem): JsonObject {
  return {
    ...watchStatusOf(record),
    ...(moves_at !== undefined ? { moves_at: isoOf(moves_at) } : {}),
  };
}

/** A head of the daemon's texts as it is written: its registrations are
 * watchStatusOf's JSON, which watch-notice.ts reads back by
 * WatchStatusSchema (one shape of `status`, written and read as the tool's
 * answer is). */
type WrittenCwdHead<H extends { readonly watches: readonly unknown[] }> = Omit<H, "watches"> & {
  readonly watches: readonly JsonObject[];
};

/** Told the session that runs `watches` (§8, §20): they move to the session
 * `to`, which started in the same cwd, each at its `moves_at`. */
export function watchMoveAheadText(
  to: string,
  watches: readonly (WatchCwdItem & { readonly moves_at: number })[],
): string {
  const head: WrittenCwdHead<WatchMoveAheadHead> = {
    tool: WATCH_NOTICE_TOOL,
    type: "move_ahead",
    to,
    watches: watches.map(cwdItemOf),
  };
  return JSON.stringify(head);
}

/** Told the session that runs `records` (§8, §20): the session `to` they
 * were to move to stopped first, so they stay. */
export function watchMoveOffText(to: string, records: readonly WatchRecord[]): string {
  const head: WrittenCwdHead<WatchMoveOffHead> = {
    tool: WATCH_NOTICE_TOOL,
    type: "move_off",
    to,
    watches: records.map((record) => watchStatusOf(record)),
  };
  return JSON.stringify(head);
}

/** Told a session at its start (§8, §20): the `owner: "cwd"` registrations
 * of its cwd, those that move to it later among them (`moves_at`). */
export function watchCwdListText(cwd: string, watches: readonly WatchCwdItem[]): string {
  const head: WrittenCwdHead<WatchCwdListHead> = {
    tool: WATCH_NOTICE_TOOL,
    type: "cwd_list",
    cwd,
    watches: watches.map(cwdItemOf),
  };
  return JSON.stringify(head);
}
