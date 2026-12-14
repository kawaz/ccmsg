// The sessions of each macOS login, saved by the daemon, and the ones of the
// other logins that are not here now (DR-0082).
//
// The daemon keeps one file per login (`<stateDir>/login-sessions/
// <bootsessionuuid>.<asid>.json`, the daemon's own login of DR-0074 §8) and
// writes it over with the sessions it knows. The sessions "gone" are, in each
// file of another login, those whose cwd no session the daemon knows now has.
// The rows of those files can be taken off one by one by the person
// (removeGoneSession).
//
// When it saves: a change of the sessions the daemon knows (one comes, one
// goes) saves once SAVE_SETTLE_MS has passed with no other change; any other
// change of their peers rows (an activity) saves at most once per
// SAVE_SETTLE_MS. A logout or a shutdown ends the sessions one by one before
// the daemon, and a save in the middle would keep only what was left; the
// sessions going keep putting the save off, so the last save stays the one
// before them. While the daemon's own login is known not to be the current
// one (the person logged out, or in again elsewhere), it saves nothing.
import * as fs from "node:fs";
import * as path from "node:path";
import {
  type CurrentLogin,
  type GoneSave,
  type GoneSession,
  type GoneSessionsResponse,
  jsonText,
  type LoginIdentity,
  type PeerInfo,
  parseWith,
  type SavedSessionsFile,
  SavedSessionsFileSchema,
  sameLogin,
} from "@ccmsg/protocol";
import { deriveRepoLocation } from "./virtual-sessions.ts";

/** How long the sessions the daemon knows have to stay the same before they
 * are saved, and the least time between two saves.
 *
 * Design rationale: longer than the daemon's read of the current login
 * (LOGIN_READ_INTERVAL_MS, 60 s), so that a logout that ends the sessions is
 * seen before their going is saved; and longer than a shutdown takes to end
 * the processes, which is seconds. It is also how far the saved
 * `last_activity_at` and the rest can be behind; those are for telling the
 * sessions apart, which minutes behind does not hurt. */
export const SAVE_SETTLE_MS = 5 * 60_000;

/** How long the files of the other logins are all kept. When none is that
 * recent, the newest one is kept alone: what it is for is that a few restarts
 * or logins in a row do not wipe the state before them, and that the state
 * before a long time of not running is not lost; it is not to pile up. */
export const SAVED_KEEP_MS = 3 * 24 * 60 * 60_000;

/** `<bootsessionuuid>.<asid>.json`: one login's file. */
const FILE_NAME = /^[0-9A-Fa-f-]{36}\.\d+\.json$/u;

/** The file name of `login`'s sessions. */
export function savedFileNameOf(login: LoginIdentity): string {
  return `${login.bootsessionuuid}.${String(login.asid)}.json`;
}

const SavedSessionsTextSchema = jsonText(SavedSessionsFileSchema);

export interface SessionSaverDeps {
  /** `<stateDir>/login-sessions`. */
  dir: string;
  /** The daemon's own login (undefined off macOS: nothing is saved) and its
   * latest read of the current login (undefined while it cannot tell). */
  login(): { own: LoginIdentity | undefined; current: CurrentLogin | undefined };
  /** The peers rows of the sessions the daemon knows now. */
  peers(): readonly PeerInfo[];
  now(): Date;
  /** Run `fire` once `ms` from now. */
  after(ms: number, fire: () => void): { cancel(): void };
  log: { info(msg: string): void; warn(msg: string): void };
}

/** Whether the daemon saves now: its own login is known, and the current
 * login is not known to be another (or none). */
function savesNow(own: LoginIdentity | undefined, current: CurrentLogin | undefined): boolean {
  if (own === undefined) return false;
  if (current === undefined) return true;
  return current !== null && sameLogin(current, own);
}

/** Saves the sessions the daemon knows as its own login's (see the head of
 * this file for when). */
export class SessionSaver {
  readonly #deps: SessionSaverDeps;
  /** The sids as of the last note, sorted and joined. */
  #known: string | undefined;
  #pending: { cancel(): void } | undefined;
  #written: Promise<void> = Promise.resolve();
  #stopped = false;

  constructor(deps: SessionSaverDeps) {
    this.#deps = deps;
  }

  /** The peers rows may have changed; `sids` are the sessions the daemon
   * knows now. A change of them puts the save SAVE_SETTLE_MS after now; any
   * other change starts that wait unless one is under way. */
  note(sids: Iterable<string>): void {
    if (this.#stopped || this.#deps.login().own === undefined) return;
    const known = [...sids].sort().join("\n");
    const came = known !== this.#known;
    this.#known = known;
    if (!came && this.#pending !== undefined) return;
    this.#pending?.cancel();
    this.#pending = this.#deps.after(SAVE_SETTLE_MS, () => {
      this.#pending = undefined;
      // A failure is logged by save's own chain.
      this.save().catch(() => {});
    });
  }

  /** Write the sessions the daemon knows to its own login's file now, then
   * remove the files of the other logins that are not worth keeping
   * (removeOlderSaves). Nothing while the daemon's
   * login is not the current one. Saves run one at a time. */
  save(): Promise<void> {
    const write = async (): Promise<void> => {
      const { own, current } = this.#deps.login();
      if (own === undefined) return;
      if (!savesNow(own, current)) {
        this.#deps.log.info(
          "login-sessions: not saved, as the daemon's login is not the current one",
        );
        return;
      }
      const now = this.#deps.now();
      const saved: SavedSessionsFile = {
        login: own,
        saved_at: now.toISOString(),
        sessions: [...this.#deps.peers()],
      };
      const file = path.join(this.#deps.dir, savedFileNameOf(own));
      // A login that has had no session yet gets no file: an empty one would
      // be the newest of another login after the next login, with nothing in
      // it.
      if (saved.sessions.length === 0 && !(await exists(file))) return;
      try {
        await writeSavedFile(this.#deps.dir, savedFileNameOf(own), saved);
      } catch (e) {
        this.#deps.log.warn(
          `login-sessions: ${file}: ${e instanceof Error ? e.message : "not written"}`,
        );
        return;
      }
      await removeOlderSaves(this.#deps.dir, own, now.getTime(), this.#deps.log);
    };
    const written = this.#written.then(write);
    // A save that threw does not stop the ones after it.
    this.#written = written.catch((e: unknown) => {
      this.#deps.log.warn(`login-sessions: ${e instanceof Error ? e.message : "not saved"}`);
    });
    return written;
  }

  /** Stop waiting to save (the daemon is shutting down). */
  stop(): void {
    this.#stopped = true;
    this.#pending?.cancel();
    this.#pending = undefined;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.promises.stat(file);
    return true;
  } catch {
    return false;
  }
}

/** The login files in `dir`, each with its last write in ms. None when the
 * directory is not there. */
async function savedFiles(dir: string): Promise<{ name: string; mtimeMs: number }[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return [];
  }
  const files: { name: string; mtimeMs: number }[] = [];
  for (const name of names) {
    if (!FILE_NAME.test(name)) continue;
    try {
      const stat = await fs.promises.stat(path.join(dir, name));
      if (stat.isFile()) files.push({ name, mtimeMs: stat.mtimeMs });
    } catch {
      // Removed meanwhile.
    }
  }
  return files;
}

/** Write `name` in `dir` as `saved`: to a temporary file, then renamed over
 * it. Throws what the write throws. */
async function writeSavedFile(dir: string, name: string, saved: SavedSessionsFile): Promise<void> {
  const tmp = path.join(dir, `.${name}.${String(process.pid)}.tmp`);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(tmp, `${JSON.stringify(saved)}\n`, { mode: 0o600 });
  await fs.promises.rename(tmp, path.join(dir, name));
}

/** One readable file of a login other than the daemon's own. */
interface OtherSave {
  name: string;
  mtimeMs: number;
  saved: SavedSessionsFile;
}

/** The readable files in `dir` of the logins other than `own`, newest (by
 * last write) first. A file that does not read is passed over, and logged. */
async function otherSaves(
  dir: string,
  own: LoginIdentity,
  log: { warn(msg: string): void },
): Promise<OtherSave[]> {
  const ownName = savedFileNameOf(own);
  const others = (await savedFiles(dir))
    .filter((file) => file.name !== ownName)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const saves: OtherSave[] = [];
  for (const { name, mtimeMs } of others) {
    let text: string;
    try {
      text = await fs.promises.readFile(path.join(dir, name), "utf-8");
    } catch {
      continue;
    }
    const read = parseWith(SavedSessionsTextSchema, text);
    if (read.ok) saves.push({ name, mtimeMs, saved: read.value });
    else log.warn(`login-sessions: ${name}: ${read.failure.summary}`);
  }
  return saves;
}

/** Remove the files of the other logins that are not worth keeping: every one
 * last written within SAVED_KEEP_MS of `nowMs` stays, and when none is, the
 * newest readable one alone. The daemon's own login's file is never removed.
 * A file that does not read, and is older than the newest one kept, goes
 * too. */
export async function removeOlderSaves(
  dir: string,
  own: LoginIdentity,
  nowMs: number,
  log: { warn(msg: string): void },
): Promise<void> {
  const saves = await otherSaves(dir, own, log);
  const newest = saves[0];
  if (newest === undefined) return;
  const keep = new Set(
    saves.filter((save) => nowMs - save.mtimeMs <= SAVED_KEEP_MS).map((save) => save.name),
  );
  if (keep.size === 0) keep.add(newest.name);
  const ownName = savedFileNameOf(own);
  for (const { name, mtimeMs } of await savedFiles(dir)) {
    if (name === ownName || keep.has(name) || mtimeMs >= newest.mtimeMs) continue;
    try {
      await fs.promises.rm(path.join(dir, name), { force: true });
    } catch (e) {
      log.warn(`login-sessions: ${name}: ${e instanceof Error ? e.message : "not removed"}`);
    }
  }
}

/** `last_activity_at` in ms, the oldest possible when there is none. */
function activityMs(session: PeerInfo): number {
  const at =
    session.last_activity_at === undefined ? Number.NaN : Date.parse(session.last_activity_at);
  return Number.isFinite(at) ? at : Number.MIN_SAFE_INTEGER;
}

/** The saved logins other than `own`, newest saved first, each with its
 * sessions whose cwd none of `current` has, newest `last_activity_at` first.
 * Nothing off macOS (no `own`). */
export async function goneSessions(
  dir: string,
  own: LoginIdentity | undefined,
  current: readonly PeerInfo[],
  log: { warn(msg: string): void },
): Promise<GoneSessionsResponse> {
  if (own === undefined) return { ok: true, saves: [] };
  const here = new Set(current.map((peer) => peer.cwd));
  const saves = (await otherSaves(dir, own, log)).map(({ saved }): GoneSave => {
    const sessions: GoneSession[] = saved.sessions
      .filter((session) => !here.has(session.cwd))
      .map((session) => {
        const { repo, ws } = deriveRepoLocation(session.cwd);
        return { ...session, repo, ws };
      })
      .sort((a, b) => activityMs(b) - activityMs(a));
    return { login: saved.login, saved_at: saved.saved_at, sessions };
  });
  return { ok: true, saves };
}

/** The removals under way, per directory: one reads the file and writes it
 * again, so a second waits for the first rather than writing over it. */
const removals = new Map<string, Promise<unknown>>();

/** Take the rows of session `sid` off the file of the saved login `login`,
 * writing it again as the saves are written (removing it when no row is
 * left), and answer the list as goneSessions would now. A `sid` the file does
 * not have, a login with no file, and the daemon's own login change nothing.
 * Throws when the file cannot be written (the row stays). */
export function removeGoneSession(
  dir: string,
  own: LoginIdentity | undefined,
  current: readonly PeerInfo[],
  login: LoginIdentity,
  sid: string,
  log: { warn(msg: string): void },
): Promise<GoneSessionsResponse> {
  const remove = async (): Promise<GoneSessionsResponse> => {
    if (own !== undefined && !sameLogin(login, own)) {
      const name = savedFileNameOf(login);
      const target = (await otherSaves(dir, own, log)).find((save) => save.name === name);
      if (target !== undefined) {
        const sessions = target.saved.sessions.filter((session) => session.sid !== sid);
        if (sessions.length === 0 && target.saved.sessions.length > 0) {
          await fs.promises.rm(path.join(dir, name), { force: true });
        } else if (sessions.length !== target.saved.sessions.length) {
          await writeSavedFile(dir, name, { ...target.saved, sessions });
        }
      }
    }
    return goneSessions(dir, own, current, log);
  };
  const before = removals.get(dir) ?? Promise.resolve();
  const done = before.then(remove, remove);
  const tail = done.catch(() => {});
  removals.set(dir, tail);
  void tail.then(() => {
    if (removals.get(dir) === tail) removals.delete(dir);
  });
  return done;
}
