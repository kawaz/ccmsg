// Filesystem layout (DR-0002 §1). runtime (state), user configuration (config)
// and data are separated so that "the thing you must not lose is only data/" is
// expressed structurally, and "the thing you may hand-edit is only config/".
//
//   state:  ${CCMSG_STATE_DIR:-${XDG_STATE_HOME:-~/.local/state}/ccmsg}
//             daemon.sock / daemon.lock / daemon.pid / daemon.log
//             say-read.json (which says the person has read, DR-0045 §7)
//             userscript.js (the JavaScript built from userscript.ts when it
//               was saved, DR-0057 §2)
//             permit-state.json (which requests for permission the person has
//               acted on, and the project permissions applied, DR-0040 §5)
//             bookmarks.json (the Timeline items the person bookmarked, DR-0058)
//             launch-settings/<sha-256>.json (the settings a start or a btw
//               is handed, DR-0063 §4)
//             login-sessions/<bootsessionuuid>.<asid>.json (the sessions of
//               each macOS login, DR-0082)
//   config: ${CCMSG_CONFIG_DIR:-${XDG_CONFIG_HOME:-~/.config}/ccmsg}
//             config.ts / config.js / config.json
//             allowed-origins.json
//             say-dictionary.tsv
//             userscript.ts (the webui's userscript as written, DR-0057 §2)
//             project-auto-mode.json (each project's autoMode, DR-0063 §2)
//   data:   ${CCMSG_DATA_DIR:-${XDG_DATA_HOME:-~/.local/share}/ccmsg}
//             dumps/<sid>-<YYYYMMDD-HHmmss>.{txt,jsonl}
//             rooms/ is not the daemon's: it neither reads nor writes it
//             (DR-0076)
//
// CCMSG_STATE_DIR / CCMSG_CONFIG_DIR / CCMSG_DATA_DIR are direct overrides
// (tests depend on them).
import * as os from "node:os";
import * as path from "node:path";
import { DAEMON_SOCKET, stateDirOf } from "./module-op.ts";

export interface Paths {
  stateDir: string;
  configDir: string;
  dataDir: string;
  sock: string;
  lock: string;
  pid: string;
  log: string;
  /** Correlated component-boundary timestamps for transcript latency diagnosis. */
  trace: string;
  /** persisted extra allowed `Origin` values (JSON string[]), managed by
   * `ccmsg origins add/remove/list` and read by the daemon's Origin check.
   * Lives in config/ because it is declarative user configuration that must
   * survive daemon restarts — unlike CCMSG_HTTP_ALLOW_ORIGIN, which vanishes
   * whenever a client respawns the daemon without that env set. */
  allowedOrigins: string;
  /** The readings the daemon speaks words as (`word<TAB>reading` lines,
   * DR-0045 §6), edited by hand and read just before each speech, laid over
   * the dictionary shipped in protocol's say-dictionary.ts. */
  sayDictionary: string;
  /** The person's userscript for the webui, as the TypeScript they wrote
   * (DR-0057 §2), TypeScript or JavaScript. In config/ beside config.ts: code
   * the person writes to make the app behave their way, which they may also
   * edit by hand; the daemon writes it only when the person saves it from the
   * webui. */
  userscript: string;
  /** `<stateDir>/userscript.js`: the JavaScript the daemon built from
   * `userscript` when it was saved, which the browser imports (DR-0057 §2).
   * Made again from the source whenever it is missing or older than the
   * source, so in state/ — losing it costs a build, never the person's code. */
  userscriptBuilt: string;
  /** `<stateDir>/say-read.json`: the ids of the says the person has read, and
   * the time before which every say counts as read (DR-0045 §7). */
  sayRead: string;
  /** `<stateDir>/permit-state.json`: the ids of the requests for permission
   * the person has acted on, the time before which every request counts as
   * acted on, and the project permissions applied (DR-0040 §5). */
  permitState: string;
  /** `<stateDir>/bookmarks.json`: the uuids of the transcript rows the person
   * bookmarked, by session (DR-0058). */
  bookmarks: string;
  /** DR-0018 session launcher and the rest of the daemon's user configuration
   * (hand-edited JSON). Lives in config/ beside allowedOrigins; state/ remains
   * disposable runtime state and data/ holds only what must not be lost. */
  config: string;
  /** The same configuration written as an ES module (`export default {…}`),
   * which is what the daemon prefers when both files exist. A module can build
   * values JSON can only spell out literally, and it is the form every JS tool
   * now offers for hand-written configuration. */
  configJs: string;
  /** The same configuration written as a TypeScript ES module, evaluated the
   * same way as configJs (Bun's ESM loader strips types without a build step)
   * and preferred over it when both exist. The only reason to reach for this
   * over configJs is wanting type annotations on the default export — the
   * daemon writes `<configDir>/ccmsg-config.d.ts` at startup so config.ts can
   * `import type { CcmsgConfig }` from it — the accepted shape is otherwise
   * identical. */
  configTs: string;
  /** Session dumps written for a human to hand to another session
   * (`ccmsg dump --out`, the webui's dump action). Lives in data/ because the
   * path is meant to be pasted somewhere and read back later, possibly after
   * a daemon restart. */
  dumps: string;
  /** `<configDir>/project-auto-mode.json`: each project's autoMode
   * (DR-0063 §2). In config/: the person may edit it by hand; the daemon
   * writes it only for the webui's changes. */
  projectAutoMode: string;
  /** `<stateDir>/launch-settings`: the settings files a start or a btw is
   * handed (`--settings`), each named by the SHA-256 of its content
   * (DR-0063 §4). Made again at each start, so in state/. */
  launchSettingsDir: string;
  /** `<stateDir>/launches`: the output of a launch command too long to answer
   * with, one `<launch id>/stdout|stderr` per launch, kept 7 days (DR-0018
   * §3.6). */
  launches: string;
  /** `<stateDir>/login-sessions`: the sessions the daemon knew in each macOS
   * login, one file per login, kept 90 days (DR-0082). */
  loginSessions: string;
}

/** The environment variables resolvePaths reads, besides the home directory
 * the OS gives: the ones that decide where the daemon's socket, state, config
 * and data are. A process that is to find the same daemon as another has to
 * have the same values of these (and none where the other has none), which
 * is what the launchd job of `ccmsg service register` keeps (DR-0074 §10). */
export const PATH_ENV_KEYS = [
  "CCMSG_STATE_DIR",
  "XDG_STATE_HOME",
  "CCMSG_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "CCMSG_DATA_DIR",
  "XDG_DATA_HOME",
] as const;

function home(): string {
  return os.homedir();
}

export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return stateDirOf(
    { CCMSG_STATE_DIR: env.CCMSG_STATE_DIR, XDG_STATE_HOME: env.XDG_STATE_HOME },
    home(),
  );
}

export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CCMSG_CONFIG_DIR) return env.CCMSG_CONFIG_DIR;
  const base = env.XDG_CONFIG_HOME || path.join(home(), ".config");
  return path.join(base, "ccmsg");
}

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CCMSG_DATA_DIR) return env.CCMSG_DATA_DIR;
  const base = env.XDG_DATA_HOME || path.join(home(), ".local", "share");
  return path.join(base, "ccmsg");
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const stateDir = resolveStateDir(env);
  const configDir = resolveConfigDir(env);
  const dataDir = resolveDataDir(env);
  return {
    stateDir,
    configDir,
    dataDir,
    sock: path.join(stateDir, DAEMON_SOCKET),
    lock: path.join(stateDir, "daemon.lock"),
    pid: path.join(stateDir, "daemon.pid"),
    log: path.join(stateDir, "daemon.log"),
    trace: path.join(stateDir, "trace.jsonl"),
    allowedOrigins: path.join(configDir, "allowed-origins.json"),
    sayDictionary: path.join(configDir, "say-dictionary.tsv"),
    userscript: path.join(configDir, "userscript.ts"),
    sayRead: path.join(stateDir, "say-read.json"),
    permitState: path.join(stateDir, "permit-state.json"),
    bookmarks: path.join(stateDir, "bookmarks.json"),
    userscriptBuilt: path.join(stateDir, "userscript.js"),
    config: path.join(configDir, "config.json"),
    configJs: path.join(configDir, "config.js"),
    configTs: path.join(configDir, "config.ts"),
    dumps: path.join(dataDir, "dumps"),
    launches: path.join(stateDir, "launches"),
    projectAutoMode: path.join(configDir, "project-auto-mode.json"),
    launchSettingsDir: path.join(stateDir, "launch-settings"),
    loginSessions: path.join(stateDir, "login-sessions"),
  };
}

/** Where the session is working, as Claude Code fixed it when the session
 * started (`CLAUDE_PROJECT_DIR`, exported to hooks and to the subprocesses of
 * the Bash/Monitor tools alike).
 *
 * This is one of the three sources allowed to name a session's location (see
 * DR-0003 §3 「所在の正本」); `process.cwd()` is not among them, because a
 * command a session runs is run wherever its last Bash tool went.
 *
 * Absolute or nothing: a relative path is read against the working directory,
 * which is the very thing this exists not to depend on.
 */
export function sessionProjectDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dir = env.CLAUDE_PROJECT_DIR;
  return dir !== undefined && dir !== "" && path.isAbsolute(dir) ? dir : undefined;
}
