// The daemon's own restart of the sessions left idle on an older version
// (DR-0079): once an hour it looks over the live sessions, and restarts the one
// idle the longest among those whose ccmsg module or Claude Code is older than
// the one installed, whose main thread has not answered a turn for 6 hours,
// and that runs nothing a restart would stop or add to (§5, §9). The restart
// is DR-0028's, with no prompt: a resume that sends no request.
//
// What is judged here: the versions (§7), the idle time (§8) and the
// exclusions (§9), each from what the daemon hands over (PatrolSession), and
// the patrol itself on an injected clock. Where the daemon reads each part is
// server.ts's.
import * as fs from "node:fs";
import * as path from "node:path";
import * as v from "valibot";
import {
  ccmsgPluginKey,
  compareVersions,
  jsonText,
  parseWith,
  TranscriptRowLineSchema,
  type AutoRestartReason,
  type CcmsgPluginName,
  type SessionAutoRestart,
  type SessionFactsTurn,
} from "@ccmsg/protocol";
import { CronSchedules, isCronCandidate } from "./cron-schedules.ts";
import {
  createSessionStatusState,
  scanTranscript,
  type OneShotLineReader,
  type SessionStatusState,
} from "./session-status.ts";

/** How often the patrol looks over the sessions, and how long after the
 * daemon's start it looks first: the modules' names and facts come in after
 * the start (A1). */
export const AUTO_RESTART_PATROL_MS = 60 * 60 * 1000;

/** How long a session's main thread has not answered a turn before it may be
 * restarted (§1). */
export const AUTO_RESTART_IDLE_MS = 6 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

/** Who asks the launch command for the restart (`CCMSG_LAUNCH_REQUESTED_BY`,
 * A15): neither the person (`user`) nor a session (its id). */
export const AUTO_RESTART_REQUESTER = "daemon";

/** How many sessions' last restarts the daemon keeps (§11, A6): one a patrol
 * at most, so a daemon running for weeks stays far below it; the oldest goes
 * past it. */
const MAX_RECORDS = 512;

// --- versions (§7) -----------------------------------------------------------

/** A version as ccmsg's plugin and Claude Code spell it (`0.518.0`,
 * `2.1.345`), with an optional pre-release or build suffix. */
const VersionSchema = v.pipe(v.string(), v.regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/));

/** `text` as a version, or undefined when it does not read as one. */
export function readVersion(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const read = parseWith(VersionSchema, text);
  return read.ok ? read.value : undefined;
}

/** `claude --version`'s output, read for the version it starts with
 * (`2.1.345 (Claude Code)` → `2.1.345`). */
const ClaudeVersionOutputSchema = v.pipe(
  v.string(),
  v.transform((out) => out.trim().split(/\s+/)[0] ?? ""),
  VersionSchema,
);

/** The version `claude --version` printed, or undefined when it printed
 * none. */
export function claudeVersionOfOutput(stdout: string): string | undefined {
  const read = parseWith(ClaudeVersionOutputSchema, stdout);
  return read.ok ? read.value : undefined;
}

/** Claude Code's record of the plugins installed in a config dir
 * (`plugins/installed_plugins.json`), read for the installs' scope and
 * version: what the PATH launcher reads (`packages/cli/path-launcher.sh`). */
const InstalledPluginsSchema = jsonText(
  v.looseObject({
    plugins: v.record(
      v.string(),
      v.array(v.looseObject({ scope: v.string(), version: v.optional(v.string()) })),
    ),
  }),
);

/** The version of ccmsg's plugin named `plugin` the user scope of
 * `configDir` has installed, the version a session started there with that
 * plugin loads (A3); undefined when the record does not read or names
 * none. */
export async function readInstalledModuleVersion(
  configDir: string,
  plugin: CcmsgPluginName,
): Promise<string | undefined> {
  let text: string;
  try {
    text = await fs.promises.readFile(
      path.join(configDir, "plugins", "installed_plugins.json"),
      "utf8",
    );
  } catch {
    return undefined;
  }
  const read = parseWith(InstalledPluginsSchema, text);
  if (!read.ok) return undefined;
  const install = read.value.plugins[ccmsgPluginKey(plugin)]?.find(
    (entry) => entry.scope === "user",
  );
  return readVersion(install?.version);
}

// --- one session (§7 – §9) --------------------------------------------------------

/** What the daemon knows of one live session's process, for the patrol: its
 * agents row, the run its module named in that process, its hooks module's
 * facts and the daemon's other records of it. */
export interface PatrolSession {
  sid: string;
  pid: number;
  /** The agents row's `kind` (A20). */
  kind: string;
  /** When the process started, epoch ms. */
  startedAt: number;
  /** Claude Code's word for the process (`sessions/<pid>.json`): only
   * `idle` and `waiting` (a dialog, which §4 does not consider) let the
   * session through. */
  status?: string;
  configDir: string;
  /** The Claude Code version the process runs. */
  claudeVersion?: string;
  /** The plugin the run of this process named, and the version of it, when it
   * named one (A4); absent when the process has no run. */
  module?: { plugin: CcmsgPluginName; version?: string };
  /** Whether the main thread answers a turn, and since when, as the module's
   * facts say; absent without facts (§8). */
  turn?: SessionFactsTurn;
  /** How many subagents the facts name running a turn. */
  subagents: number;
  /** How many processes run the session id (A19). */
  processes: number;
  /** Whether the session's Status lists a registration of the tool watch,
   * or it has one parked. */
  watches: boolean;
  /** Whether the session runs in another login than the one the daemon
   * would start it in (A18). */
  otherLogin: boolean;
}

/** The versions installed now that one session is judged against, each
 * undefined when it does not read. */
export interface InstalledVersions {
  /** Of the plugin the session's module runs under. */
  module?: string;
  claude?: string;
}

/** A version the session runs at and the one installed. */
interface VersionStep {
  from: string;
  to: string;
}

/** A module's step, within the plugin it runs under. */
interface ModuleStep extends VersionStep {
  plugin: CcmsgPluginName;
}

/** A session the patrol may restart, and why. */
export interface StaleSession {
  sid: string;
  pid: number;
  startedAt: number;
  /** When the main thread last answered a turn (the facts' `since`). */
  idleSince: number;
  reason: AutoRestartReason;
  module?: ModuleStep;
  claude?: VersionStep;
}

/** Of each axis, the installed version the session was last restarted
 * toward while that axis was older (A6). A module's is held for its plugin
 * alone: the restart may bring the session back under the other one, whose
 * versions are its own. */
interface HeldAt {
  module?: { plugin: CcmsgPluginName; version: string };
  claude?: string;
}

/** The axis's step when the session runs an older version than the one
 * installed. An axis whose either side does not read is not older; nor is one
 * still older than the same installed version a restart already went for
 * (A6). */
function olderStep(
  runs: string | undefined,
  installed: string | undefined,
  heldAt: string | undefined,
): VersionStep | undefined {
  const from = readVersion(runs);
  const to = readVersion(installed);
  if (from === undefined || to === undefined) return undefined;
  if (compareVersions(from, to) >= 0) return undefined;
  if (heldAt === to) return undefined;
  return { from, to };
}

/** The record statuses a session may be restarted in: Claude Code idle, or
 * waiting on a dialog (§4, A10). `busy`, `shell` and any other word (or none)
 * hold it out. */
const RESTARTABLE_STATUSES: ReadonlySet<string> = new Set(["idle", "waiting"]);

/** Whether `session` may be restarted by what the daemon holds of it (§1,
 * §7, §8 and the parts of §9 that are not read off the transcript), and
 * why. Facts whose idle began before the process started are a previous
 * process's (the module of this one has not said anything yet), and hold the
 * session out. */
export function judgeSession(
  session: PatrolSession,
  installed: InstalledVersions,
  heldAt: HeldAt | undefined,
  now: number,
): StaleSession | undefined {
  if (session.kind !== "interactive") return undefined;
  const turn = session.turn;
  if (turn?.state !== "idle" || now - turn.since < AUTO_RESTART_IDLE_MS) return undefined;
  if (turn.since < session.startedAt) return undefined;
  if (session.status === undefined || !RESTARTABLE_STATUSES.has(session.status)) return undefined;
  if (session.processes > 1 || session.subagents > 0) return undefined;
  if (session.watches || session.otherLogin) return undefined;
  const runs = session.module;
  const held = heldAt?.module?.plugin === runs?.plugin ? heldAt?.module?.version : undefined;
  const module = olderStep(runs?.version, installed.module, held);
  const claude = olderStep(session.claudeVersion, installed.claude, heldAt?.claude);
  if (module === undefined && claude === undefined) return undefined;
  return {
    sid: session.sid,
    pid: session.pid,
    startedAt: session.startedAt,
    idleSince: turn.since,
    reason: module !== undefined && claude !== undefined ? "both" : module ? "module" : "claude",
    ...(runs !== undefined && module !== undefined
      ? { module: { plugin: runs.plugin, ...module } }
      : {}),
    ...(claude !== undefined ? { claude } : {}),
  };
}

// --- the transcript's part of §9 ----------------------------------------------------

/** Whether the Status fold holds a background task the process at
 * `startedAt` started and has not seen end: a Bash, Monitor or agent still
 * `running` (A9, A13). A task a previous process of the session started is
 * not counted: the fold does not read every end, and those would hold the
 * session out for good. One whose start does not read is not counted either.
 * A teammate is an agent like any other (A14): one running a turn is in the
 * facts' subagents, and one waiting is resumed by a message after the
 * restart. */
export function foldHoldsWork(
  state: Pick<SessionStatusState, "background">,
  startedAt: number,
): boolean {
  for (const task of state.background.values()) {
    if (task.status !== "running") continue;
    const at = Date.parse(task.started_at);
    if (!Number.isNaN(at) && at >= startedAt) return true;
  }
  return false;
}

/** CronSchedules over a transcript's lines, as the scan hands them. */
class CronLines implements OneShotLineReader {
  readonly crons = new CronSchedules();

  take(line: string): void {
    if (!isCronCandidate(line, this.crons.waiting)) return;
    const read = parseWith(TranscriptRowLineSchema, line);
    if (read.ok) this.crons.take(read.value);
  }

  done(): void {}
}

/** Whether session's transcript at `file` holds work the restart would stop
 * or that would add to its conversation after the resume: a background task
 * of the process started at `startedAt` (foldHoldsWork), or a
 * live Cron schedule (CronSchedules). One read for both. */
export async function transcriptHoldsWork(
  file: string,
  startedAt: number,
  now: number,
): Promise<boolean> {
  const state = createSessionStatusState();
  const lines = new CronLines();
  await scanTranscript(file, state, undefined, lines);
  return foldHoldsWork(state, startedAt) || lines.crons.live(now);
}

// --- the patrol (§6, §10, §11) ---------------------------------------------------------

/** A restart started, or why it was not (the daemon shutting down, the
 * launches at their bound). */
export type StartedAutoRestart =
  | { ok: false; msg: string }
  | {
      ok: true;
      /** Settles with why it did not resume the session, or nothing when it
       * did. */
      running: Promise<{ failure?: string }>;
    };

export interface AutoRestartPatrolDeps {
  now(): number;
  /** Run `fire` once after `ms`; what it returns settles when the round it
   * runs ends. */
  after(ms: number, fire: () => Promise<void>): { cancel(): void };
  /** Whether a restart may start now: the daemon is not shutting down, a
   * launcher is configured, and the launches are below their bound. */
  canStart(): boolean;
  /** The live sessions' processes as the daemon knows them now. */
  sessions(): Promise<PatrolSession[]>;
  /** The version of ccmsg's plugin named `plugin` installed in `configDir`
   * (A3). */
  installedModule(configDir: string, plugin: CcmsgPluginName): Promise<string | undefined>;
  /** The version of the PATH's claude (A5). */
  installedClaude(): Promise<string | undefined>;
  /** Whether `sid`'s transcript holds work of the process started at
   * `startedAt` (transcriptHoldsWork); true as well when it cannot be
   * read. */
  holdsWork(sid: string, startedAt: number, now: number): Promise<boolean>;
  /** The processes `sessions/<pid>.json` records for `sid` now, read afresh
   * (not the agents poll's cache), with each one's status. */
  freshProcesses(sid: string): Promise<{ pid: number; status?: string }[]>;
  /** Restart `sid` as DR-0028 does, with no prompt, model or effort, asking
   * `beforeStop` with the pid it is about to stop once every check of its
   * own has passed: a reason it returns stops the restart there, the
   * process untouched. */
  restart(
    sid: string,
    beforeStop: (pid: number) => Promise<string | undefined>,
  ): StartedAutoRestart;
  /** A restart of `sid` was recorded: its Status moves. */
  recorded(sid: string): void;
  log: { info(msg: string): void; error(msg: string): void };
}

/** A session's last restart by the patrol, and the versions it held (A6). */
interface AutoRestartRecord {
  shown: SessionAutoRestart;
  heldAt: HeldAt;
}

function stepText(runs: string | undefined, installed: string | undefined): string {
  return `${runs ?? "-"}->${installed ?? "-"}`;
}

/** The patrol of DR-0079: one round each AUTO_RESTART_PATROL_MS, the first
 * that long after start; each round restarts at most one session (A2). */
export class AutoRestartPatrol {
  readonly #deps: AutoRestartPatrolDeps;
  readonly #records = new Map<string, AutoRestartRecord>();
  #timer: { cancel(): void } | undefined;
  #stopped = false;

  constructor(deps: AutoRestartPatrolDeps) {
    this.#deps = deps;
  }

  /** Arm the first round. */
  start(): void {
    if (this.#stopped || this.#timer !== undefined) return;
    this.#arm();
  }

  stop(): void {
    this.#stopped = true;
    this.#timer?.cancel();
    this.#timer = undefined;
  }

  /** The last restart the patrol did of `sid`, as `session_status` carries
   * it. */
  lastOf(sid: string): SessionAutoRestart | undefined {
    return this.#records.get(sid)?.shown;
  }

  #arm(): void {
    this.#timer = this.#deps.after(AUTO_RESTART_PATROL_MS, async () => {
      this.#timer = undefined;
      await this.round();
      if (!this.#stopped) this.#arm();
    });
  }

  /** One round: the stale sessions, the one idle the longest first, the
   * first of them whose transcript holds no work restarted once what the
   * daemon holds of it is read again (§6). */
  async round(): Promise<void> {
    try {
      await this.#round();
    } catch (e) {
      this.#deps.log.error(`auto-restart round failed: ${String(e)}`);
    }
  }

  async #round(): Promise<void> {
    const deps = this.#deps;
    if (!deps.canStart()) return;
    const claude = await deps.installedClaude();
    const modules = new Map<string, Promise<string | undefined>>();
    const installedOf = async (session: PatrolSession): Promise<InstalledVersions> => {
      const plugin = session.module?.plugin;
      if (plugin === undefined) return { claude };
      const key = `${plugin} ${session.configDir}`;
      let module = modules.get(key);
      if (module === undefined) {
        module = deps.installedModule(session.configDir, plugin);
        modules.set(key, module);
      }
      return { module: await module, claude };
    };
    const now = deps.now();
    const stale: StaleSession[] = [];
    for (const session of await deps.sessions()) {
      const judged = judgeSession(
        session,
        await installedOf(session),
        this.#records.get(session.sid)?.heldAt,
        now,
      );
      if (judged !== undefined) stale.push(judged);
    }
    stale.sort((a, b) => a.idleSince - b.idleSince || (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0));
    for (const pick of stale) {
      if (await deps.holdsWork(pick.sid, pick.startedAt, now)) continue;
      await this.#restart(pick, installedOf);
      return;
    }
  }

  /** Restart `pick`, its process stopped only once everything is read
   * again right before the stop (#recheck); a check that fails there ends the
   * round with no restart and no record. Any other end is recorded, a refusal
   * before the stop and a throw included (A23). */
  async #restart(
    pick: StaleSession,
    installedOf: (session: PatrolSession) => Promise<InstalledVersions>,
  ): Promise<void> {
    const deps = this.#deps;
    if (!deps.canStart()) return;
    let passed: { judged: StaleSession; at: number } | undefined;
    let declined = false;
    const started = deps.restart(pick.sid, async (pid) => {
      const checked = await this.#recheck(pick, pid, installedOf);
      if (typeof checked === "string") {
        declined = true;
        return checked;
      }
      passed = { judged: checked.judged, at: checked.at };
      deps.log.info(
        `auto_restart: session_id=${checked.judged.sid} reason=${checked.judged.reason}` +
          ` module=${stepText(readVersion(checked.session.module?.version), checked.installed.module)}` +
          ` claude=${stepText(readVersion(checked.session.claudeVersion), checked.installed.claude)}` +
          ` idle_hours=${String(Math.floor((checked.at - checked.judged.idleSince) / HOUR_MS))}`,
      );
      return undefined;
    });
    if (!started.ok) return;
    let failure: string | undefined;
    try {
      ({ failure } = await started.running);
    } catch (e) {
      failure = `the restart threw: ${String(e)}`;
    }
    if (declined) return;
    const { judged, at } = passed ?? { judged: pick, at: deps.now() };
    this.#remember(judged, at, failure);
    deps.recorded(judged.sid);
  }

  /** What `pick` is right before its process `pid` is stopped, read again:
   * the transcript (background tasks, Cron), the records of the session's
   * processes (exactly one, the chosen pid, its status), then what the
   * daemon holds of it (facts, watch, login), judged with no wait between
   * that last read and the return, so the stop that follows acts on it. A
   * reason when it is no longer to be restarted. */
  async #recheck(
    pick: StaleSession,
    pid: number,
    installedOf: (session: PatrolSession) => Promise<InstalledVersions>,
  ): Promise<
    | string
    | { judged: StaleSession; session: PatrolSession; installed: InstalledVersions; at: number }
  > {
    const deps = this.#deps;
    if (pid !== pick.pid) {
      return `the process to stop (pid ${String(pid)}) is not the one chosen (pid ${String(pick.pid)})`;
    }
    if (await deps.holdsWork(pick.sid, pick.startedAt, deps.now())) {
      return "its transcript holds work";
    }
    const fresh = await deps.freshProcesses(pick.sid);
    const [only] = fresh;
    if (fresh.length !== 1 || only?.pid !== pick.pid) {
      return `its processes are now ${fresh.map((p) => String(p.pid)).join(", ") || "none"}`;
    }
    const known = (await deps.sessions()).find((s) => s.sid === pick.sid && s.pid === pick.pid);
    if (known === undefined) return "the daemon no longer knows its process";
    const installed = await installedOf(known);
    const { status: _cached, ...rest } = known;
    const session: PatrolSession = {
      ...rest,
      ...(only.status !== undefined ? { status: only.status } : {}),
      processes: fresh.length,
    };
    const at = deps.now();
    const judged = judgeSession(session, installed, this.#records.get(pick.sid)?.heldAt, at);
    if (judged === undefined) return "it is no longer to be restarted";
    return { judged, session, installed, at };
  }

  #remember(judged: StaleSession, at: number, failure: string | undefined): void {
    this.#records.delete(judged.sid);
    this.#records.set(judged.sid, {
      shown: {
        at: new Date(at).toISOString(),
        reason: judged.reason,
        ...(judged.module !== undefined
          ? { module: { from: judged.module.from, to: judged.module.to } }
          : {}),
        ...(judged.claude !== undefined ? { claude: judged.claude } : {}),
        ...(failure !== undefined ? { failure } : {}),
      },
      heldAt: {
        ...(judged.module !== undefined
          ? { module: { plugin: judged.module.plugin, version: judged.module.to } }
          : {}),
        ...(judged.claude !== undefined ? { claude: judged.claude.to } : {}),
      },
    });
    while (this.#records.size > MAX_RECORDS) {
      const oldest = this.#records.keys().next();
      if (oldest.done === true) break;
      this.#records.delete(oldest.value);
    }
  }
}
