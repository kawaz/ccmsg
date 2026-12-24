// The live runs of each session, as their modules' pipes name them
// (DR-0071 §1, §3), and where each run takes the daemon's requests.
//
// A session's hooks module names its run on the connection its pipe holds
// (module_hello), whose harness process the daemon checked from the kernel,
// and takes the daemon's requests on that connection (DR-0071 §6 stage 4).
// The run is live while that connection is: a name is how a run arrives and a
// close is how it goes. A run whose harness process ended while its pipe's
// connection is still open is not live either.
import type { CcmsgPluginName } from "@ccmsg/protocol";

/** A run as its module named it. */
export interface SidecarRunHello {
  sid: string;
  /** SidecarRunIdSchema: drawn by the module when it was loaded, the same for
   * every pipe of that load and every session id it serves. */
  runId: string;
  /** When the module was loaded, epoch ms. */
  startedAt: number;
  /** The run's CLAUDE_CONFIG_DIR, spelled as the agents poll's rows are. */
  configDir?: string;
  /** The terminal the run's module presses Enter on. */
  hyouiSessionId?: string;
  /** The macOS audit session of the process that named the run, as the
   * kernel tells it of the connection (DR-0074 §7): a child of the session's
   * Claude Code process, and of its login. Absent when it cannot be read. */
  asid?: number;
  /** The ccmsg version of the plugin the run's module was loaded from, as its
   * name said it (`module_hello`'s `ccmsg_version`); absent when it said
   * none. The run's own: a CLI's hello for the same session (which may come
   * from a newer plugin) does not move it (DR-0079 §7). */
  ccmsgVersion?: string;
  /** The name of that plugin (`module_hello`'s `ccmsg_plugin`): the version
   * is one of its install's (DR-0079 §7). */
  ccmsgPlugin: CcmsgPluginName;
}

/** Where the daemon writes a run's requests: on its module's pipe, the
 * connection that named it (`via`, which a reply must come on). `name` is
 * for the log. */
export interface RunInbox {
  readonly via: object;
  readonly name: string;
  /** Write one line on the pipe; false when the connection is gone. */
  write(line: string): boolean;
}

/** A live run: what it was named with, where it takes requests, and its
 * harness process, which the daemon checked when the run was named. */
export interface SidecarRun extends SidecarRunHello {
  to: RunInbox;
  pid: number;
}

export interface SidecarRunsDeps {
  isAlive(pid: number): boolean;
  now(): number;
}

/** The pipe that names a run: its harness process, checked by the daemon,
 * and how to write on it. */
export interface RunNamer {
  pid: number;
  write: (line: string) => boolean;
}

/** A run and the connection that holds its name: the newest pipe that named
 * it. */
interface Held {
  owner: object;
  run: SidecarRun;
}

/** What a run id has served, kept past the run's pipes so a session that
 * changed its id can be told from one that never had a module. */
interface Served {
  sids: Set<string>;
  /** When the run's last pipe left, while none is named. */
  leftAt?: number;
}

export class SidecarRuns {
  readonly #deps: SidecarRunsDeps;
  /** By `<sid>.<run id>`: one pipe names a run of a session at a time. */
  readonly #runs = new Map<string, Held>();
  /** The run each connection named. */
  readonly #byOwner = new Map<object, string>();
  readonly #served = new Map<string, Served>();

  constructor(deps: SidecarRunsDeps) {
    this.#deps = deps;
  }

  /** Take the name `hello` on the pipe's connection `owner`. A run named
   * again by another pipe (its module's pipe was opened again) is held by the
   * newer one, and the older one's close no longer takes it away. The run
   * takes requests on the pipe that names it. */
  announce(owner: object, hello: SidecarRunHello, by: RunNamer): SidecarRun {
    const key = runKey(hello.sid, hello.runId);
    if (this.#byOwner.get(owner) !== key) this.leave(owner);
    const held = this.#runs.get(key);
    const run: SidecarRun = {
      ...hello,
      to: { via: owner, name: `${key} pipe`, write: by.write },
      pid: by.pid,
    };
    if (held !== undefined && held.owner !== owner) this.#byOwner.delete(held.owner);
    this.#runs.set(key, { owner, run });
    this.#byOwner.set(owner, key);
    const served = this.#served.get(hello.runId) ?? { sids: new Set<string>() };
    served.sids.add(hello.sid);
    served.leftAt = undefined;
    this.#served.set(hello.runId, served);
    return run;
  }

  /** The connection `owner` closed: the name it holds, if it still holds
   * one, is let go of, and the run goes with it. True when a run went. */
  leave(owner: object): boolean {
    const key = this.#byOwner.get(owner);
    if (key === undefined) return false;
    this.#byOwner.delete(owner);
    const held = this.#runs.get(key);
    if (held?.owner !== owner) return false;
    this.#drop(key, held.run);
    return true;
  }

  /** The live runs of `sid`, oldest first — the order user_prompt asks
   * them in. A run whose harness has ended is not live. */
  liveOf(sid: string): SidecarRun[] {
    const live: SidecarRun[] = [];
    for (const { run } of this.#runs.values()) {
      if (run.sid !== sid) continue;
      if (!this.#deps.isAlive(run.pid)) continue;
      live.push(run);
    }
    return live.toSorted(
      (a, b) => a.startedAt - b.startedAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
    );
  }

  /** Whether `sid` has no live run while a run that once served it is live
   * under another id: the session changed its id (/clear, /resume), and its
   * module now serves the new one. */
  movedOn(sid: string): boolean {
    if (this.liveOf(sid).length > 0) return false;
    for (const { run } of this.#runs.values()) {
      if (run.sid === sid) continue;
      if (!this.#deps.isAlive(run.pid)) continue;
      if (this.#served.get(run.runId)?.sids.has(sid) === true) return true;
    }
    return false;
  }

  /** One round of the agents poll that began no earlier than `begunAt`:
   * drop the runs whose harness no longer runs, and let go of what a run
   * once served once a round begun after the run's last pipe left finds no
   * pipe of it named again. Returns the runs dropped. */
  reconcile(begunAt: number): SidecarRun[] {
    const dropped: SidecarRun[] = [];
    for (const [key, held] of this.#runs) {
      if (this.#deps.isAlive(held.run.pid)) continue;
      this.#byOwner.delete(held.owner);
      this.#drop(key, held.run);
      dropped.push(held.run);
    }
    for (const [runId, served] of this.#served) {
      if (served.leftAt !== undefined && served.leftAt < begunAt) this.#served.delete(runId);
    }
    return dropped;
  }

  #drop(key: string, run: SidecarRun): void {
    this.#runs.delete(key);
    const stillNamed = [...this.#runs.values()].some((held) => held.run.runId === run.runId);
    const served = this.#served.get(run.runId);
    if (served !== undefined && !stillNamed) served.leftAt = this.#deps.now();
  }
}

function runKey(sid: string, runId: string): string {
  return `${sid}.${runId}`;
}
