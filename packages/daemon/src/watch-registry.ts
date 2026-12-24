// The registrations of the tool `watch` (DR-0077 §17, W8–W11): the daemon
// holds each registration's content and id, and which Claude Code process
// runs it; the state of a registration it runs is the module's, and this is
// a copy, overwritten by the module's reports (W9).
//
// A registration of `owner: "session_proc"` belongs to the process that
// registered it (W10): it lives while that process does, across the module's
// loads and the daemon's restarts. The daemon keeps its content in memory
// only; after a restart the module's report of what it runs gives it back
// (§17 状態の送り直し). What is kept on disk is that the process holds its
// session (`holders`), so that until it names itself again or ends, another
// process of the session does not take the session (§9). A process is a pid
// and the start Claude Code recorded for it, so a pid used again by another
// process is another owner (W11); which record is the process's own is
// module_hello's to check (process-session.ts).
//
// A registration of `owner: "session_id"` belongs to the process that runs it
// as well, and is kept on disk with it, so it outlives the daemon. When that
// process ends, it waits (parked) for a run of its session in another
// process (a resume, or the other of two processes of the session), which
// takes it when no other process holds the session (§9, §18). One whose
// `until` passed is dropped then, not run again (§3).
//
// A registration a run took and could not be asked to start (its pipe was
// gone) is parked held for its process, whatever its owner: only a run of
// that process takes it (the next that names itself, or the next round of
// the agents poll), and the process holds the session meanwhile. When the
// process ends, a `"session_proc"` one ends with it, and a `"session_id"` one waits
// for any run of its session. Held ones are kept on disk whole, since no
// module runs them.
//
// Of the processes that hold a session, the one that started first is its
// holder; the others are refused the tool's calls (otherHolder), so two
// processes never refuse each other.
//
// A registration of `owner: "cwd"` belongs to the cwd its registering session
// was at (its location, realpath'd, DR-0034 §5), and is kept on disk with the
// run that runs it, as a `"session_id"` one is (§8, §18). The runs of that cwd
// that may take it are told it by the daemon each round (handOffByCwd): the
// current run of a living process on a live pipe, that is not the later
// process of a session another process holds (§9). Of those, a session that
// started no earlier than it was registered and after the process that runs
// it, is its next: it moves there once `handoff_delay` passed from that session's
// start (`startedAt`, which a load of the module or a restart of the daemon
// does not move), to the newest such one. When the process that runs it
// ends, it is parked for its cwd, and the newest run of the cwd takes it,
// with no wait. Each session found started since it was registered is kept
// with it (`seen`; the registering session is in it from the start), and so
// is an older session found taking it when the process that ran it ended:
// the list at that session's start, or when it first takes it, and the word
// to the session that runs it that it will move there, are said once,
// across restarts; and when that session ends before the move, the word that it
// will not (movesCalledOff).
//
// The stops (`#stopped`) are kept on disk too, so a report of a registration
// stopped does not bring it back after a restart. A move to another session
// of its cwd is kept as a stop of the process it left. A write of what is
// kept that failed is tried again at the next change, and at each flush.
//
// Nothing here reads processes or the clock on its own: the daemon tells it
// which processes ended (processEnded), and gives it the time, the
// directories of the processes' files, and where to keep what is saved.
import {
  durationMs,
  WATCH_HANDOFF_DELAY_DEFAULT,
  type WatchCwdItem,
  watchCwdListText,
  type WatchEnded,
  watchMoveAheadText,
  watchMoveOffText,
  type WatchRecord,
  type WatchSpec,
  type WatchStopReason,
} from "@ccmsg/protocol";

/** How a registration was stopped from outside the module that runs it. */
export type { WatchStopReason };

/** The Claude Code process that runs a registration: its pid, and its
 * start as its `sessions/<pid>.json` records it (`startedAt`), the record
 * module_hello took as the process's own (process-session.ts, DR-0071 §4).
 * The pair tells the process from a later one given the same pid (W11). */
export interface WatchOwner {
  readonly pid: number;
  readonly startedAt: number;
}

/** Whether `a` and `b` are the same process. */
export function sameOwner(a: WatchOwner, b: WatchOwner): boolean {
  return a.pid === b.pid && a.startedAt === b.startedAt;
}

/** The module run that runs a registration: its process, the session it was
 * named as, and the run's id (one load of the module). */
export interface WatchRunner {
  readonly owner: WatchOwner;
  readonly sid: string;
  readonly runId: string;
}

/** A session of a cwd found started after an `owner: "cwd"` registration of
 * it was registered, or found taking it (§8). `listed`: the list of them was
 * added to it (or is being). `told`: whether the session that ran the
 * registration was told it would move there (or is being); absent while
 * that is not decided (that session's `last_activity_at` not known yet, or
 * the word not added). */
export interface WatchSeen {
  readonly owner: WatchOwner;
  readonly sid: string;
  readonly listed: boolean;
  readonly told?: boolean;
}

/** How lately a session's agent worked, for the word of a move (§8):
 * within 5 minutes (`recent`), not (`idle`), or not known yet (`unknown`:
 * the daemon has not read it since it started). */
export type WatchActivity = "recent" | "idle" | "unknown";

/** What an `owner: "cwd"` registration keeps for its moves (§8): the cwd it
 * belongs to (the location of the session that registered it, realpath'd), and the
 * sessions of it found started since it was registered. */
export interface WatchHandoff {
  readonly cwd: string;
  readonly seen: readonly WatchSeen[];
}

/** A registration as the daemon holds it. */
export interface WatchEntry {
  record: WatchRecord;
  runner: WatchRunner;
  /** Present on an `owner: "cwd"` registration. */
  handoff?: WatchHandoff;
}

/** A registration no run runs (parked): held for the process `held_for`
 * (a run of it could not be asked to start it), or, with none, a
 * `"session_id"` one waiting for any run of its session, or an `owner:
 * "cwd"` one waiting for any run of its cwd. */
interface Parked {
  readonly record: WatchRecord;
  readonly held_for?: WatchOwner;
  readonly handoff?: WatchHandoff;
}

/** A run that may take an `owner: "cwd"` registration: the current run of
 * its process on a live pipe, its session's location (realpath'd), and which
 * registrations its module takes (the server's takesWatch: one of an
 * earlier protocol does not take every one). */
export interface WatchLiveRun {
  readonly runner: WatchRunner;
  readonly cwd: string;
  readonly takes: (record: WatchRecord) => boolean;
}

/** A text for the daemon to add to the conversation of the session of `to`
 * without starting a turn (§20). `about`: the list to `session`, or the word
 * ahead of a move to it, of the registrations `ids`, which noteNotAdded
 * takes back when the text was not added, to be made again. */
export interface WatchNote {
  readonly to: WatchRunner;
  readonly text: string;
  readonly about?: {
    readonly kind: "list" | "ahead";
    readonly session: WatchOwner;
    readonly ids: readonly string[];
  };
}

/** A registration moved to `entry.runner` (§8): to be stopped first in the
 * run `from`, when one ran it. */
export interface WatchMove {
  readonly entry: WatchEntry;
  readonly from?: WatchRunner;
}

/** What the registry keeps on disk: the `"session_id"` and `"cwd"`
 * registrations, each with the run that runs it, or parked; the parked ones
 * held for a process,
 * of either owner; the runs whose `"session_proc"` registrations hold their
 * session (`holders`); and the stops not yet forgotten (their process has
 * not ended). */
export interface WatchSaved {
  readonly watches: readonly {
    readonly record: WatchRecord;
    readonly runner?: WatchRunner;
    readonly held_for?: WatchOwner;
    readonly handoff?: WatchHandoff;
  }[];
  readonly holders: readonly WatchRunner[];
  readonly stopped: readonly {
    readonly id: string;
    readonly owner: WatchOwner;
    readonly reason: WatchStopReason;
  }[];
}

export interface WatchRegistryDeps {
  now(): number;
  /** A new registration's id (WatchIdSchema). */
  newId(): string;
  /** The directory of `owner`'s files (§19), made when it is not there:
   * undefined when it cannot be made. */
  dirOf(owner: WatchOwner): string | undefined;
  /** Keep `saved` on disk (each time it changes): whether it was written. */
  save(saved: WatchSaved): boolean;
  /** What was kept on disk when the daemon started. */
  saved?: WatchSaved;
  /** Told after each change of what it holds (and at each flush), for the
   * lists the Web UI shows of it to follow (DR-0077 §21). */
  changed?(): void;
}

/** What a report changed: the ids it took, the ids it could not take (a
 * registration another process runs, or a report of a run the process no
 * longer runs them under), and of the records it reported, those that were
 * stopped (`abort`, the Web UI), for the module to stop. */
export interface ReportTaken {
  readonly taken: readonly string[];
  readonly refused: readonly string[];
  readonly stopped: readonly { readonly id: string; readonly reason: WatchStopReason }[];
  /** Present when some ended in the process they were moving from (§8)
   * before it heard of the move: the runs they had moved to, which may have
   * been started with them, to stop. */
  readonly endedMoving?: readonly WatchEntry[];
}

function ownerKey(owner: WatchOwner): string {
  return `${String(owner.pid)}-${String(owner.startedAt)}`;
}

/** Whether `record` goes on in another process of its session (§7). */
function ownedBySessionId(record: WatchRecord): boolean {
  return record.spec.owner === "session_id";
}

/** Whether `record` is kept on disk and outlives the process that runs it:
 * owned by its session or by its cwd (§7). */
function outlivesProcess(record: WatchRecord): boolean {
  return record.spec.owner === "session_id" || record.spec.owner === "cwd";
}

/** How long a new session of `record`'s cwd waits for it (§8). */
function handoffDelayMs(record: WatchRecord): number {
  return durationMs(record.spec.lifetime?.handoff_delay ?? WATCH_HANDOFF_DELAY_DEFAULT);
}

/** The key of a stop: of the registration `id`, in the process `owner`. */
function stopKey(id: string, owner: WatchOwner): string {
  return `${id} ${ownerKey(owner)}`;
}

/** Of `runs`, the one whose process started last. */
function newestOf(runs: readonly WatchLiveRun[]): WatchLiveRun | undefined {
  let newest: WatchLiveRun | undefined;
  for (const run of runs) {
    const { owner } = run.runner;
    if (
      newest === undefined ||
      owner.startedAt > newest.runner.owner.startedAt ||
      (owner.startedAt === newest.runner.owner.startedAt && owner.pid > newest.runner.owner.pid)
    ) {
      newest = run;
    }
  }
  return newest;
}

/** An `owner: "cwd"` registration as one round of handOffByCwd reads it. */
interface CwdRegistration {
  readonly record: WatchRecord;
  readonly handoff: WatchHandoff;
  /** The session that runs it, or that the process it is held for runs. */
  readonly sid?: string;
  /** The run that runs it. */
  readonly runner?: WatchRunner;
  /** Parked for a process (a run of it could not be asked to start it). */
  readonly held: boolean;
}

/** `runner`'s session as one that knows of a registration already: shown
 * no list, told nothing. */
function knownTo(runner: WatchRunner): WatchSeen {
  return { owner: runner.owner, sid: runner.sid, listed: true, told: false };
}

/** Whether `record`'s `until` is past at `now`: it is not run again (§3). */
function untilPassed(record: WatchRecord, now: number): boolean {
  const until = record.spec.lifetime?.until;
  return until !== undefined && Date.parse(until) <= now;
}

export class WatchRegistry {
  readonly #deps: WatchRegistryDeps;
  readonly #entries = new Map<string, WatchEntry>();
  /** The run each process runs its registrations under now, by ownerKey:
   * the run that last named itself (or, before any did after the daemon
   * started, the first that called or reported). A report or a call of
   * another run of the process is of a load of its module that was replaced
   * (§18), and is not taken. */
  readonly #currentRun = new Map<string, string>();
  /** The registrations stopped from outside the module that ran them (or
   * moved from it), by stopKey, until their process ends: a report of one is
   * not taken (it would bring it back), and the module is told to stop it. */
  readonly #stopped = new Map<string, { id: string; owner: WatchOwner; reason: WatchStopReason }>();
  readonly #parked = new Map<string, Parked>();
  /** The runs whose `"session_proc"` registrations held their session when the
   * daemon stopped, by ownerKey: they hold it until their process names
   * itself as another run (that load's registrations went with it), reports
   * (its registrations are known again), or ends. */
  readonly #restored = new Map<string, WatchRunner>();
  /** What was last written by `save`, as JSON: a change that leaves it the
   * same writes nothing; a write that failed leaves it, so the next is
   * tried. */
  #lastSaved: string;

  constructor(deps: WatchRegistryDeps) {
    this.#deps = deps;
    for (const { record, runner, held_for, handoff } of deps.saved?.watches ?? []) {
      const kept = handoff !== undefined ? { handoff } : {};
      if (runner !== undefined) this.#entries.set(record.id, { record, runner, ...kept });
      else {
        this.#parked.set(record.id, {
          record,
          ...(held_for !== undefined ? { held_for } : {}),
          ...kept,
        });
      }
    }
    for (const runner of deps.saved?.holders ?? []) {
      this.#restored.set(ownerKey(runner.owner), runner);
    }
    for (const { id, owner, reason } of deps.saved?.stopped ?? []) {
      this.#stopped.set(stopKey(id, owner), { id, owner, reason });
    }
    this.#lastSaved = JSON.stringify(this.#saved());
  }

  #saved(): WatchSaved {
    const holders = new Map(this.#restored);
    for (const { record, runner } of this.#entries.values()) {
      if (!outlivesProcess(record)) holders.set(ownerKey(runner.owner), runner);
    }
    return {
      watches: [
        ...[...this.#entries.values()]
          .filter(({ record }) => outlivesProcess(record))
          .map(({ record, runner, handoff }) => ({
            record,
            runner,
            ...(handoff !== undefined ? { handoff } : {}),
          })),
        ...[...this.#parked.values()]
          .filter(({ record, held_for }) => held_for !== undefined || outlivesProcess(record))
          .map((parked) => ({ ...parked })),
      ],
      holders: [...holders.values()],
      stopped: [...this.#stopped.values()].map(({ id, owner, reason }) => ({ id, owner, reason })),
    };
  }

  /** Write what is kept now, when it differs from what was last written,
   * and tell that what it holds may have changed: a copy of a `"session_proc"`
   * registration is not kept on disk, so the write does not say it. */
  #save(): void {
    const saved = this.#saved();
    const text = JSON.stringify(saved);
    if (text !== this.#lastSaved && this.#deps.save(saved)) this.#lastSaved = text;
    this.#deps.changed?.();
  }

  /** Write what is kept again, when the last write of it failed (each round
   * of the agents poll). */
  flush(): void {
    this.#save();
  }

  /** Register `spec`, to run in `cwd` by `runner`, its files under `dir`:
   * the record the module starts from. An `owner: "cwd"` one belongs to
   * `place`, the location of `runner`'s session (§8). `agentId` is the subagent or
   * teammate that registered it (§14), whose conversation its texts go to. */
  register(
    spec: WatchSpec,
    cwd: string,
    dir: string,
    runner: WatchRunner,
    place: string = cwd,
    agentId?: string,
  ): WatchRecord {
    let id = this.#deps.newId();
    while (this.#entries.has(id) || this.#parked.has(id)) id = this.#deps.newId();
    const record: WatchRecord = {
      id,
      spec,
      registered_at: this.#deps.now(),
      cwd,
      dir,
      session_id: runner.sid,
      ...(agentId !== undefined ? { agent_id: agentId } : {}),
      runs: 0,
      failures: 0,
      fail_noticed: 0,
    };
    this.#entries.set(id, {
      record,
      runner,
      // The registering session is found already: it is shown no list.
      ...(spec.owner === "cwd" ? { handoff: { cwd: place, seen: [knownTo(runner)] } } : {}),
    });
    const key = ownerKey(runner.owner);
    if (!this.#currentRun.has(key)) this.#currentRun.set(key, runner.runId);
    this.#save();
    return record;
  }

  get(id: string): WatchEntry | undefined {
    return this.#entries.get(id);
  }

  /** The registrations `owner` runs, oldest first: with those of ofCwd, what
   * its session's `status` lists and its `abort` reaches (統括の判断). */
  ofOwner(owner: WatchOwner): WatchEntry[] {
    return [...this.#entries.values()].filter((entry) => sameOwner(entry.runner.owner, owner));
  }

  /** The registrations the runs of session `sid` run, oldest first: with
   * those of ofCwd, what the session's Status lists (DR-0077 §21). */
  ofSession(sid: string): WatchEntry[] {
    return [...this.#entries.values()].filter((entry) => entry.runner.sid === sid);
  }

  /** The `owner: "cwd"` registrations of `cwd` (a location, realpath'd),
   * run or parked, oldest first: those a session of that cwd lists and may
   * stop (統括の判断). */
  ofCwd(cwd: string): { readonly record: WatchRecord; readonly runner?: WatchRunner }[] {
    return [
      ...[...this.#entries.values()].filter((entry) => entry.handoff?.cwd === cwd),
      ...[...this.#parked.values()]
        .filter((parked) => parked.handoff?.cwd === cwd)
        .map(({ record }) => ({ record })),
    ].sort((a, b) => a.record.registered_at - b.record.registered_at);
  }

  /** Whether `runner` may call the tool's ops: it is its process's current
   * run, or no run of its process has named itself yet (it becomes the
   * current one). A run its process no longer runs under is a load of the
   * module that was replaced. */
  mayCall(runner: WatchRunner): boolean {
    const key = ownerKey(runner.owner);
    const current = this.#currentRun.get(key);
    if (current === undefined) {
      this.#currentRun.set(key, runner.runId);
      return true;
    }
    return current === runner.runId;
  }

  /** The processes that hold session `sid`: those that run a registration
   * of it, those a parked one of it is held for, and those restored as
   * holding it. */
  #holdersOf(sid: string): WatchOwner[] {
    const holders: WatchOwner[] = [];
    const add = (owner: WatchOwner): void => {
      if (!holders.some((known) => sameOwner(known, owner))) holders.push(owner);
    };
    for (const { record, runner } of this.#entries.values()) {
      if (record.session_id === sid) add(runner.owner);
    }
    for (const { record, held_for } of this.#parked.values()) {
      if (held_for !== undefined && record.session_id === sid) add(held_for);
    }
    for (const runner of this.#restored.values()) {
      if (runner.sid === sid) add(runner.owner);
    }
    return holders;
  }

  /** The process that holds `runner`'s session when it is not `runner`'s,
   * or undefined (§9): of the processes that hold the session, the one that
   * started first. While another holds it, `runner` neither takes the
   * session's parked registrations nor is answered the tool's calls. A
   * process here is one not found ended. */
  otherHolder(runner: WatchRunner): WatchOwner | undefined {
    let first: WatchOwner | undefined;
    for (const owner of this.#holdersOf(runner.sid)) {
      if (
        first === undefined ||
        owner.startedAt < first.startedAt ||
        (owner.startedAt === first.startedAt && owner.pid < first.pid)
      ) {
        first = owner;
      }
    }
    return first === undefined || sameOwner(first, runner.owner) ? undefined : first;
  }

  /** Stop `id` for `reason`: remove it, and keep that it was stopped, so a
   * report of it from its module (which may not have heard of the stop yet)
   * does not bring it back. What it was, or undefined when there was none. */
  remove(id: string, reason: WatchStopReason): WatchEntry | undefined {
    const entry = this.#entries.get(id);
    if (entry === undefined) return undefined;
    this.#entries.delete(id);
    this.#stopped.set(stopKey(id, entry.runner.owner), { id, owner: entry.runner.owner, reason });
    this.#save();
    return entry;
  }

  /** Stop `id` when it is parked (no run runs it, so none is told): what it
   * was, or undefined when it is not parked. */
  removeParked(id: string): WatchRecord | undefined {
    const parked = this.#parked.get(id);
    if (parked === undefined) return undefined;
    this.#parked.delete(id);
    this.#save();
    return parked.record;
  }

  /** The module of `runner` reports the records it runs and the
   * registrations it ended. Nothing is taken from a run its process no
   * longer runs them under (a load replaced, whose report was on its way as
   * the new load named itself). A record it runs is taken as its copy
   * whether or not the daemon knew it (one the daemon lost to a restart
   * comes back so, and a parked one is the reporter's again), unless
   * another process runs that id, it is held for another process, or it was
   * stopped, which the answer says; an end removes the registration when
   * this process ran it. Once its process reported, what was restored of
   * it is known again. An `owner: "cwd"` record keeps the cwd it belongs to;
   * one the daemon did not know belongs to `place`, the location of
   * `runner`'s session. */
  report(
    runner: WatchRunner,
    running: readonly WatchRecord[],
    ended: readonly WatchEnded[],
    place?: string,
  ): ReportTaken {
    const key = ownerKey(runner.owner);
    const current = this.#currentRun.get(key);
    if (current !== undefined && current !== runner.runId) {
      return {
        taken: [],
        refused: [...running.map((record) => record.id), ...ended.map((end) => end.id)],
        stopped: [],
      };
    }
    this.#currentRun.set(key, runner.runId);
    this.#restored.delete(key);
    const taken: string[] = [];
    const refused: string[] = [];
    const stopped: { id: string; reason: WatchStopReason }[] = [];
    for (const record of running) {
      const stop = this.#stopped.get(stopKey(record.id, runner.owner));
      if (stop !== undefined) {
        stopped.push({ id: record.id, reason: stop.reason });
        refused.push(record.id);
        continue;
      }
      const held = this.#entries.get(record.id);
      const heldFor = this.#parked.get(record.id)?.held_for;
      if (
        (held !== undefined && !sameOwner(held.runner.owner, runner.owner)) ||
        (heldFor !== undefined && !sameOwner(heldFor, runner.owner))
      ) {
        refused.push(record.id);
        continue;
      }
      const handoff =
        held?.handoff ??
        this.#parked.get(record.id)?.handoff ??
        (record.spec.owner === "cwd" && place !== undefined && place !== ""
          ? { cwd: place, seen: [knownTo(runner)] }
          : undefined);
      this.#parked.delete(record.id);
      this.#entries.set(record.id, {
        record,
        runner,
        ...(handoff !== undefined ? { handoff } : {}),
      });
      taken.push(record.id);
    }
    const endedMoving: WatchEntry[] = [];
    for (const end of ended) {
      // It ended in this process before the stop of its move reached it
      // (its `until`, its success): it ends, wherever it was moved (§8).
      const key = stopKey(end.id, runner.owner);
      if (this.#stopped.get(key)?.reason === "moved") {
        this.#stopped.delete(key);
        const moved = this.#entries.get(end.id);
        if (moved !== undefined) {
          this.#entries.delete(end.id);
          this.#stopped.set(stopKey(end.id, moved.runner.owner), {
            id: end.id,
            owner: moved.runner.owner,
            reason: "moved",
          });
          endedMoving.push(moved);
        }
        this.#parked.delete(end.id);
        taken.push(end.id);
        continue;
      }
      const held = this.#entries.get(end.id);
      if (held === undefined) continue;
      if (!sameOwner(held.runner.owner, runner.owner)) {
        refused.push(end.id);
        continue;
      }
      this.#entries.delete(end.id);
      taken.push(end.id);
    }
    this.#save();
    return { taken, refused, stopped, ...(endedMoving.length > 0 ? { endedMoving } : {}) };
  }

  /** `runner` named itself, or is a run a parked registration may go to:
   * it is its process's current run, and what it is to start now. That is
   * the registrations its process runs under another run (the module was
   * loaded again, and its watch child ended with the old load, §18), the
   * parked ones held for its process, and, when no other process holds its
   * session, the parked ones of its session (a resume, or the end of the
   * process that ran them, §9), whose files go to its process's directory
   * now. A parked one of its session whose `until` passed is dropped
   * instead. Those its own run runs already are left: the module goes on
   * with them and reports them again. A restored hold of its process under
   * another run goes: that load's registrations went with it. A
   * registration the run's module does not take (`takes` false: its
   * protocol is earlier than the registration needs, the server's
   * takesWatch) is not given to it: one its process ran under another run
   * is parked held for its process instead, for a run of it that takes it
   * (or its end, as any held for it), and a parked one stays. */
  movedTo(
    runner: WatchRunner,
    { takes }: { readonly takes: (record: WatchRecord) => boolean } = { takes: () => true },
  ): WatchEntry[] {
    const key = ownerKey(runner.owner);
    this.#currentRun.set(key, runner.runId);
    if (this.#restored.get(key)?.runId !== runner.runId) this.#restored.delete(key);
    const moved: WatchEntry[] = [];
    for (const entry of this.#entries.values()) {
      if (!sameOwner(entry.runner.owner, runner.owner)) continue;
      if (entry.runner.runId === runner.runId) continue;
      if (!takes(entry.record)) {
        this.#entries.delete(entry.record.id);
        this.#parked.set(entry.record.id, {
          record: entry.record,
          held_for: runner.owner,
          ...(entry.handoff !== undefined ? { handoff: entry.handoff } : {}),
        });
        continue;
      }
      entry.runner = runner;
      moved.push(entry);
    }
    const free = this.otherHolder(runner) === undefined;
    const now = this.#deps.now();
    for (const { record, held_for, handoff } of this.#parked.values()) {
      if (!takes(record)) continue;
      if (held_for !== undefined) {
        if (!sameOwner(held_for, runner.owner)) continue;
        this.#parked.delete(record.id);
        const entry: WatchEntry = { record, runner, ...(handoff !== undefined ? { handoff } : {}) };
        this.#entries.set(record.id, entry);
        moved.push(entry);
        continue;
      }
      if (!free || !ownedBySessionId(record) || record.session_id !== runner.sid) continue;
      if (untilPassed(record, now)) {
        this.#parked.delete(record.id);
        continue;
      }
      const dir = this.#deps.dirOf(runner.owner);
      if (dir === undefined) continue;
      this.#parked.delete(record.id);
      const entry: WatchEntry = { record: { ...record, dir }, runner };
      this.#entries.set(record.id, entry);
      moved.push(entry);
    }
    this.#save();
    return moved;
  }

  /** `runner`, moved to, could not be asked to start `id` (its pipe was
   * gone): it is parked held for `runner`'s process, whatever its owner,
   * for the next run of that process that names itself, or the next round
   * of the agents poll, to take (movedTo). */
  release(runner: WatchRunner, id: string): void {
    const entry = this.#entries.get(id);
    if (entry === undefined) return;
    if (!sameOwner(entry.runner.owner, runner.owner) || entry.runner.runId !== runner.runId) {
      return;
    }
    this.#entries.delete(id);
    this.#parked.set(id, {
      record: entry.record,
      held_for: runner.owner,
      ...(entry.handoff !== undefined ? { handoff: entry.handoff } : {}),
    });
    this.#save();
  }

  /** Whether `runner` is the run its process runs its registrations under
   * now (the last of its runs to name itself). */
  isCurrent(runner: WatchRunner): boolean {
    return this.#currentRun.get(ownerKey(runner.owner)) === runner.runId;
  }

  /** The sessions with a parked registration a run of the session may take:
   * one held for a process, or a `"session_id"` one. */
  parkedSessions(): string[] {
    return [
      ...new Set(
        [...this.#parked.values()]
          .filter(({ record, held_for }) => held_for !== undefined || ownedBySessionId(record))
          .map(({ record }) => record.session_id),
      ),
    ];
  }

  /** The processes the registry holds anything of: those that run a
   * registration, those a parked registration is held for, those restored
   * as holding a session, those whose stops it keeps, and the sessions an
   * `owner: "cwd"` registration found started since it was registered. */
  owners(): WatchOwner[] {
    const owners: WatchOwner[] = [];
    const add = (owner: WatchOwner): void => {
      if (!owners.some((known) => sameOwner(known, owner))) owners.push(owner);
    };
    for (const { runner, handoff } of this.#entries.values()) {
      add(runner.owner);
      for (const seen of handoff?.seen ?? []) add(seen.owner);
    }
    for (const { held_for, handoff } of this.#parked.values()) {
      if (held_for !== undefined) add(held_for);
      for (const seen of handoff?.seen ?? []) add(seen.owner);
    }
    for (const { owner } of this.#restored.values()) add(owner);
    for (const { owner } of this.#stopped.values()) add(owner);
    return owners;
  }

  /** `owner` ended: its `"session_proc"` registrations end with it (W10), those
   * parked for it as well; its `"session_id"` ones, run or held for it, are
   * parked for any run of their session (§9, §18), and its `"cwd"` ones for
   * any run of their cwd (§8; one whose `until` passed is dropped); and what
   * was kept of its runs, its holds, its stopped registrations and of it as
   * a session found started in a cwd goes. What ended with it. */
  processEnded(owner: WatchOwner): { readonly record: WatchRecord }[] {
    const gone: { readonly record: WatchRecord }[] = [];
    const now = this.#deps.now();
    const left = (record: WatchRecord, handoff: WatchHandoff | undefined): void => {
      if (outlivesProcess(record) && !untilPassed(record, now)) {
        this.#parked.set(record.id, { record, ...(handoff !== undefined ? { handoff } : {}) });
      } else {
        gone.push({ record });
      }
    };
    for (const entry of this.ofOwner(owner)) {
      this.#entries.delete(entry.record.id);
      left(entry.record, entry.handoff);
    }
    for (const [id, { record, held_for, handoff }] of this.#parked) {
      if (held_for === undefined || !sameOwner(held_for, owner)) continue;
      this.#parked.delete(id);
      left(record, handoff);
    }
    const key = ownerKey(owner);
    this.#currentRun.delete(key);
    this.#restored.delete(key);
    for (const [k, stop] of this.#stopped) {
      if (sameOwner(stop.owner, owner)) this.#stopped.delete(k);
    }
    this.#forgetSeen(owner);
    this.#save();
    return gone;
  }

  // --- owner "cwd" (§8) ---------------------------------------------------------

  /** Each `owner: "cwd"` registration, run or parked, with its handoff. */
  #cwdRegistrations(): CwdRegistration[] {
    const all: CwdRegistration[] = [];
    for (const { record, runner, handoff } of this.#entries.values()) {
      if (handoff !== undefined)
        all.push({ record, handoff, sid: runner.sid, runner, held: false });
    }
    for (const { record, held_for, handoff } of this.#parked.values()) {
      if (handoff === undefined) continue;
      all.push(
        held_for !== undefined
          ? { record, handoff, sid: record.session_id, held: true }
          : { record, handoff, held: false },
      );
    }
    return all;
  }

  #setHandoff(id: string, handoff: WatchHandoff): void {
    const entry = this.#entries.get(id);
    if (entry !== undefined) {
      entry.handoff = handoff;
      return;
    }
    const parked = this.#parked.get(id);
    if (parked !== undefined) this.#parked.set(id, { ...parked, handoff });
  }

  /** Forget `owner` as a session found started in a cwd. */
  #forgetSeen(owner: WatchOwner): void {
    for (const { record, handoff } of this.#cwdRegistrations()) {
      if (!handoff.seen.some((seen) => sameOwner(seen.owner, owner))) continue;
      this.#setHandoff(record.id, {
        ...handoff,
        seen: handoff.seen.filter((seen) => !sameOwner(seen.owner, owner)),
      });
    }
  }

  /** One round of the `owner: "cwd"` registrations over `runs`, the runs
   * that may take one now (§8, §18):
   *
   * - one run by a process moves to the newest run of its cwd whose session
   *   started no earlier than it was registered and after that process, once
   *   `handoff_delay` passed from that session's start; a parked one (its
   *   process ended, or the daemon found none of its cwd) moves to the
   *   newest run of its cwd, with no wait. One whose `until` passed does
   *   not move: the module that runs it ends it, and a parked one is
   *   dropped
   * - a session of the cwd found started no earlier than a registration was
   *   registered, or found taking it (one older, when the process that ran
   *   it ended), is shown the list of the cwd's registrations, and the
   *   session that runs one that will move there later is told so when
   *   `recentlyActive` says it worked lately; each once
   *
   * The later process of a session another process holds (§9) takes none,
   * and is told nothing. What moved, and the texts to add. */
  handOffByCwd(
    runs: readonly WatchLiveRun[],
    activity: (sid: string) => WatchActivity,
  ): { readonly moves: readonly WatchMove[]; readonly notes: readonly WatchNote[] } {
    const now = this.#deps.now();
    const open: WatchLiveRun[] = [];
    for (const run of runs) {
      if (run.cwd === "" || this.otherHolder(run.runner) !== undefined) continue;
      if (open.some((known) => sameOwner(known.runner.owner, run.runner.owner))) continue;
      open.push(run);
    }
    const moves: WatchMove[] = [];
    for (const { record, handoff, runner, held } of this.#cwdRegistrations()) {
      if (held) continue;
      const ofCwd = open.filter((run) => run.cwd === handoff.cwd && run.takes(record));
      if (runner === undefined) {
        if (untilPassed(record, now)) {
          this.#parked.delete(record.id);
          continue;
        }
        const to = newestOf(ofCwd);
        if (to !== undefined) this.#move(record, handoff, to, undefined, moves);
        continue;
      }
      if (untilPassed(record, now)) continue;
      const delay = handoffDelayMs(record);
      const to = newestOf(
        ofCwd.filter(({ runner: { owner } }) => {
          return (
            owner.startedAt > runner.owner.startedAt &&
            owner.startedAt >= record.registered_at &&
            owner.startedAt + delay <= now
          );
        }),
      );
      if (to !== undefined) this.#move(record, handoff, to, runner, moves);
    }
    const notes: WatchNote[] = [];
    const ahead = new Map<
      string,
      {
        to: WatchRunner;
        session: WatchOwner;
        sid: string;
        ids: string[];
        watches: (WatchCwdItem & { moves_at: number })[];
      }
    >();
    const shown = new Map<string, { run: WatchLiveRun; ids: string[]; watches: WatchCwdItem[] }>();
    for (const { record, handoff, runner } of this.#cwdRegistrations()) {
      const seen = [...handoff.seen];
      let changed = false;
      for (const run of open) {
        const { owner } = run.runner;
        // A session whose module does not take it is not found: nothing
        // moves to it, and it is told nothing of it.
        if (run.cwd !== handoff.cwd || !run.takes(record)) continue;
        // A session found: one started since it was registered, or one that
        // takes it (an older session, when the one that ran it ended).
        const runsIt = runner !== undefined && sameOwner(runner.owner, owner);
        if (owner.startedAt < record.registered_at && !runsIt) continue;
        const index = seen.findIndex((s) => sameOwner(s.owner, owner));
        const known = seen[index];
        let item: WatchSeen = known ?? { owner, sid: run.runner.sid, listed: false };
        const at = owner.startedAt + handoffDelayMs(record);
        const later = runner !== undefined && owner.startedAt > runner.owner.startedAt && now < at;
        if (!item.listed) {
          const list = shown.get(ownerKey(owner)) ?? { run, ids: [], watches: [] };
          list.ids.push(record.id);
          list.watches.push(later ? { record, moves_at: at } : { record });
          shown.set(ownerKey(owner), list);
          item = { ...item, listed: true };
        }
        if (item.told === undefined) {
          // Whether to tell the session that runs it waits for its
          // `last_activity_at` to be known.
          const worked: WatchActivity =
            later && runner !== undefined ? activity(runner.sid) : "idle";
          if (worked !== "unknown") {
            const told = worked === "recent";
            item = { ...item, told };
            if (told && runner !== undefined) {
              const key = `${ownerKey(runner.owner)} ${ownerKey(owner)}`;
              const group = ahead.get(key) ?? {
                to: runner,
                session: owner,
                sid: run.runner.sid,
                ids: [],
                watches: [],
              };
              group.ids.push(record.id);
              group.watches.push({ record, moves_at: at });
              ahead.set(key, group);
            }
          }
        }
        if (item === known) continue;
        if (known === undefined) seen.push(item);
        else seen[index] = item;
        changed = true;
      }
      if (changed) this.#setHandoff(record.id, { ...handoff, seen });
    }
    for (const { to, session, sid, ids, watches } of ahead.values()) {
      notes.push({
        to,
        text: watchMoveAheadText(sid, watches),
        about: { kind: "ahead", session, ids },
      });
    }
    for (const { run, ids, watches } of shown.values()) {
      notes.push({
        to: run.runner,
        text: watchCwdListText(run.cwd, watches),
        about: { kind: "list", session: run.runner.owner, ids },
      });
    }
    this.#save();
    return { moves, notes };
  }

  /** `note` was not added (not written, refused, or not answered): what it
   * said of its session is taken back, so a later round makes it again (a
   * note whose answer was lost may so be added twice). */
  noteNotAdded(note: WatchNote): void {
    const { about } = note;
    if (about === undefined) return;
    for (const { record, handoff } of this.#cwdRegistrations()) {
      if (!about.ids.includes(record.id)) continue;
      const seen = handoff.seen.map((item) => {
        if (!sameOwner(item.owner, about.session)) return item;
        if (about.kind === "list") return { ...item, listed: false };
        const { told: _, ...undecided } = item;
        return undecided;
      });
      this.#setHandoff(record.id, { ...handoff, seen });
    }
    this.#save();
  }

  /** Move `record` to the run `to`, stopped in `from` when it ran there:
   * its files go to `to`'s process's directory, and it is `to`'s session's
   * now, its count of runs from 0 when that is another session (W9). The
   * process it left is kept as stopping it, so a report of it from there
   * does not bring it back. */
  #move(
    record: WatchRecord,
    handoff: WatchHandoff,
    to: WatchLiveRun,
    from: WatchRunner | undefined,
    moves: WatchMove[],
  ): void {
    const dir = this.#deps.dirOf(to.runner.owner);
    if (dir === undefined) return;
    const moved: WatchRecord = {
      ...record,
      dir,
      session_id: to.runner.sid,
      runs: record.session_id === to.runner.sid ? record.runs : 0,
    };
    this.#parked.delete(record.id);
    const entry: WatchEntry = { record: moved, runner: to.runner, handoff };
    this.#entries.set(record.id, entry);
    this.#stopped.delete(stopKey(record.id, to.runner.owner));
    if (from !== undefined) {
      this.#stopped.set(stopKey(record.id, from.owner), {
        id: record.id,
        owner: from.owner,
        reason: "moved",
      });
    }
    moves.push(from !== undefined ? { entry, from } : { entry });
  }

  /** `owner` ended, a session of a cwd found started after some of its
   * `owner: "cwd"` registrations (§8): the sessions that run those that
   * were to move there, and were told so, are told they will not, when
   * they still run them, the move was still ahead, and `recentlyActive`
   * says they worked lately. The texts to add; `owner` is forgotten as a
   * session found started. Asked before processEnded. */
  movesCalledOff(owner: WatchOwner, activity: (sid: string) => WatchActivity): WatchNote[] {
    const now = this.#deps.now();
    const off = new Map<string, { to: WatchRunner; sid: string; watches: WatchRecord[] }>();
    for (const { record, handoff, runner } of this.#cwdRegistrations()) {
      const seen = handoff.seen.find((s) => sameOwner(s.owner, owner));
      if (seen?.told !== true || runner === undefined) continue;
      if (now >= owner.startedAt + handoffDelayMs(record)) continue;
      if (owner.startedAt <= runner.owner.startedAt) continue;
      if (activity(runner.sid) !== "recent") continue;
      const key = ownerKey(runner.owner);
      const group = off.get(key) ?? { to: runner, sid: seen.sid, watches: [] };
      group.watches.push(record);
      off.set(key, group);
    }
    this.#forgetSeen(owner);
    this.#save();
    return [...off.values()].map(({ to, sid, watches }) => ({
      to,
      text: watchMoveOffText(sid, watches),
    }));
  }
}

/** A process as one round of the agents poll lists it. */
export interface ListedProcess {
  readonly pid: number;
  readonly startedAt: number;
}

/** Of `owners`, the processes that ended, as one round of the agents poll
 * and the kernel tell it (§18): not listed with their start, and either gone
 * (`isAlive` says no) or listed with another start (the pid used again by
 * another Claude Code process). A process alive and not listed (its config
 * dir did not answer this round) is not taken as ended. */
export function endedOwners(
  owners: readonly WatchOwner[],
  listed: readonly ListedProcess[],
  isAlive: (pid: number) => boolean,
): WatchOwner[] {
  return owners.filter((owner) => {
    const rows = listed.filter((row) => row.pid === owner.pid);
    if (rows.some((row) => sameOwner(owner, row))) return false;
    return rows.length > 0 || !isAlive(owner.pid);
  });
}
