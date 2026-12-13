// Workspace file access (DR-0008 / DR-0024): containment-checked fs_list /
// fs_read, transcript-allowlisted fs_read_external.
//
// fs_list/fs_read resolve paths from the browsable containment root
// (`repo_root ?? cwd`). Clients cannot name the filesystem base directly —
// only a session sid. DR-0024's
// sole absolute-path surface accepts exact files already recorded in that sid's
// folded transcript allowlist, never an arbitrary path or directory prefix.
import * as fs from "node:fs";
import * as path from "node:path";
import {
  compareTreeOrder,
  ErrorCode,
  FS_READ_MAX_BYTES,
  FS_STAT_BATCH_MAX_PATHS,
  type FsCreateResponse,
  type FsDeleteResponse,
  type FsEditResponse,
  type FsEntry,
  type FsListResponse,
  type FsReadResponse,
  type FsStatBatchResponse,
  type FsStatEntry,
} from "@ccmsg/protocol";
import {
  canonicalizeExternalPath,
  externalReadAllowlist,
  getSessionStatus,
  type SessionStatusLookup,
  type SessionStatusStore,
} from "./session-status.ts";
import { resolveVirtualRoot } from "./virtual-sessions.ts";

/** Minimal shape fs-access needs from `Daemon.sessions` — kept structural
 *  (rather than importing `Daemon`/`SessionEntry` from server.ts) so this
 *  module has no dependency edge back to the module that imports it. */
export interface SessionLookup extends SessionStatusLookup {
  get(sid: string):
    | {
        meta: { cwd: string; repo_root?: string; transcript_path?: string };
      }
    | undefined;
}

/**
 * Hello-time validation (DR-0008 addendum): a session's self-declared
 * `repo_root` is adopted only if ALL of the following hold — any failure
 * returns `undefined` (silent no-op, fail-open): hello still succeeds, and
 * fs_list/fs_read simply keep using cwd as the containment root, same as a
 * session that never announced one.
 *
 *  1. absolute path (same shape requirement as fs_list/fs_read's own `path`
 *     contract — no client-facing way to name a root via a relative string).
 *  2. `cwd` itself is present/absolute and realpath-resolvable — the "widen
 *     the root" request is meaningless without a real anchor to widen from.
 *  3. `repo_root` is realpath-resolvable (the container directory must
 *     actually exist on this machine right now).
 *  4. realpath(repo_root) is a *strict* ancestor of realpath(cwd) — not cwd
 *     itself. This is the crux of DR-0008's containment guarantee: the
 *     announced root may only ever *widen* browsing to siblings of the
 *     session's own workspace, never point somewhere unrelated to where the
 *     session actually is.
 *  5. realpath(repo_root) is neither "/" nor `$HOME` nor any ancestor of
 *     `$HOME` (e.g. `/Users` above `$HOME=/Users/kawaz`) — all of these are
 *     catastrophically wide containers (the entire filesystem / the user's
 *     whole home directory / everything alongside it), and accepting any of
 *     them would defeat the "sibling workspaces of this repo" scoping
 *     DR-0008 intends. `$HOME` is `home`, the daemon's own (DaemonHost.home,
 *     which the host takes from `os.homedir()`), never the session's
 *     environment, so a spoofed `HOME` there can't be used to pick a
 *     different exclusion target; it's also realpath'd before comparison so a
 *     symlinked home doesn't slip past the ancestor check.
 */
export async function validateRepoRoot(
  cwd: string,
  repoRootCandidate: string | undefined,
  home: string,
): Promise<string | undefined> {
  if (repoRootCandidate === undefined || repoRootCandidate === "") return undefined;
  if (!path.isAbsolute(repoRootCandidate)) return undefined;
  if (cwd === "" || !path.isAbsolute(cwd)) return undefined;

  let realRoot: string;
  let realCwd: string;
  try {
    realRoot = await fs.promises.realpath(repoRootCandidate);
    realCwd = await fs.promises.realpath(cwd);
  } catch {
    return undefined;
  }

  if (realRoot === "/") return undefined;
  let realHome: string;
  try {
    realHome = await fs.promises.realpath(home);
  } catch {
    realHome = "";
  }
  // realRoot must not be $HOME itself, nor an ancestor of $HOME (e.g. "/Users"
  // sitting above "/Users/kawaz") — an ancestor-or-self check, not just "===".
  if (realHome !== "" && (realHome === realRoot || realHome.startsWith(realRoot + path.sep))) {
    return undefined;
  }

  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (realRoot === realCwd || !realCwd.startsWith(prefix)) return undefined;

  return realRoot;
}

export type FsAccessResult<T> = { ok: true; data: T } | { ok: false; code: ErrorCode; msg: string };

// --- root resolution ---------------------------------------------------

interface RootOk {
  ok: true;
  root: string;
}
interface RootErr {
  ok: false;
  code: ErrorCode;
  msg: string;
}

export interface FsAccessOptions {
  /** Historical fallback, passed only by user-role fs_list/fs_read: given, a
   * sid no session is connected as is rooted at the cwd its transcript names
   * (resolveVirtualRoot), the transcript looked up in the `projects/` of the
   * config dirs `configDirs` returns, and the root refused when it is `home`
   * or an ancestor of it. The daemon passes its HOME (DaemonHost.home) and
   * that HOME's `.claude*` dirs (detectConfigDirs). The writing ops omit it,
   * so an unconnected session can never be modified. */
  virtual?: { home: string; configDirs: () => readonly string[] };
}

/** Resolve `sid` to its containment root: the session's accepted `repo_root`
 *  (DR-0008 addendum) when present — widening browsing to sibling
 *  workspaces/worktrees — else its plain `cwd`, exactly as before that
 *  addendum. Historical user-role reads may fall back to the cwd-derived virtual
 *  root; connected sessions retain the existing contract unchanged. */
async function resolveRoot(
  sessions: SessionLookup,
  sid: string,
  opts: FsAccessOptions = {},
): Promise<RootOk | RootErr> {
  const entry = sessions.get(sid);
  if (!entry) {
    if (opts.virtual !== undefined) {
      return await resolveVirtualRoot(sid, opts.virtual.configDirs(), opts.virtual.home);
    }
    return { ok: false, code: ErrorCode.session_not_found, msg: `unknown session: ${sid}` };
  }
  const base = entry.meta.repo_root ?? entry.meta.cwd;
  if (!base || !path.isAbsolute(base)) {
    return {
      ok: false,
      code: ErrorCode.session_not_found,
      msg: `session has no usable cwd: ${sid}`,
    };
  }
  try {
    return { ok: true, root: await fs.promises.realpath(base) };
  } catch {
    return {
      ok: false,
      code: ErrorCode.session_not_found,
      msg: `session cwd not accessible: ${sid}`,
    };
  }
}

/** realpath, or the input unchanged when it cannot be resolved (missing path,
 *  permission denied). Every containment root in this module is realpath'd, so
 *  anything compared against one — an fs_stat_batch input, a session's
 *  self-declared cwd — has to be canonicalized the same way or a spelling that
 *  goes through a symlink (`/tmp` -> `/private/tmp` on macOS) fails a compare
 *  it should have passed. Falling back to the literal spelling keeps the
 *  unresolvable case behaving exactly as it did before canonicalization.
 *  Async per DR-0029: both callers sit on a request path. */
export async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await fs.promises.realpath(p);
  } catch {
    return p;
  }
}

// --- containment ---------------------------------------------------------

export interface ContainedOk {
  ok: true;
  realPath: string;
}
export interface ContainedErr {
  ok: false;
  code: ErrorCode;
  msg: string;
}

/**
 * Resolve `reqPath` relative to the containment root `root` to a realpath
 * guaranteed to be inside it, or a fail-closed error. The strict resolver:
 * the writing ops (fs_create / fs_edit / fs_delete), fs_find's walk root and
 * agent-transcripts use it. The reading ops of the Files pane use
 * resolveReadable instead, which judges the requested name rather than where
 * its symlinks lead (DR-0008 §3).
 *
 * Three checks, in order:
 *  1. Absolute rejection: the wire contract (FsListRequest/FsReadRequest)
 *     requires `path` to be relative to the session root — there's no
 *     client-facing way to name a filesystem root directly. An absolute
 *     `reqPath` is a contract violation and is rejected unconditionally,
 *     even in the degenerate case where it happens to point at (or under)
 *     `root` itself — `path.resolve(root, absolutePath)` would otherwise
 *     return `absolutePath` unchanged and could pass containment by
 *     coincidence. This check is about the *shape* of the input, not a
 *     ".."-style string blacklist.
 *  2. Lexical: `path.resolve(root, reqPath)` normalizes ".." — this alone
 *     rejects any ".." escape that survives normalization, without
 *     touching the filesystem. (Pure optimization: step 3's realpath walk
 *     would also catch this, just after extra syscalls.)
 *  3. Realpath walk: a lexically-inside path can still escape via a
 *     symlink somewhere in the chain (e.g. `root/link -> /etc`). We walk up
 *     from the full candidate to the nearest *existing* ancestor,
 *     realpath-resolve it, and check containment on the resolved path. This
 *     catches symlink escapes at any depth. If the full candidate existed,
 *     that realpath is the answer. If only an ancestor existed, readers get
 *     not_found; a create-only caller instead receives the existing
 *     ancestor's realpath joined with the missing lexical remainder — a
 *     realpath-normalized location, so a create can't be redirected by an
 *     in-root symlink sitting between the root and the leaf. An escaping ancestor is always
 *     path_forbidden, so we never leak "does this exist" information about
 *     paths reachable only through a forbidden symlink.
 *
 * Known limitation (TOCTOU): the realpath walk above and the later
 * `open`/`lstat` on the resolved path are not atomic — a
 * symlink somewhere in the chain could be repointed between the check and
 * the open. This is only exploitable by a process sharing the daemon's own
 * UID with write access to the containment path, and such a process could
 * already read the filesystem directly without going through the daemon at
 * all. So the gap doesn't cross the trust boundary this check exists to
 * enforce (DR-0008): it doesn't let anyone reach further than they could
 * already reach on their own.
 */
export async function resolveContained(
  root: string,
  reqPath: string,
  allowMissing = false,
): Promise<ContainedOk | ContainedErr> {
  if (path.isAbsolute(reqPath)) {
    return { ok: false, code: ErrorCode.path_forbidden, msg: `path must be relative: ${reqPath}` };
  }
  const raw = reqPath === "." ? "" : reqPath;
  const candidate = path.resolve(root, raw);
  // `root + path.sep` would double up to "//" when root is itself the
  // filesystem root (e.g. a session cwd of "/"), making every direct child
  // fail the startsWith check. Only append the separator if root doesn't
  // already end with one.
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;

  if (candidate !== root && !candidate.startsWith(prefix)) {
    return {
      ok: false,
      code: ErrorCode.path_forbidden,
      msg: `path escapes session root: ${reqPath}`,
    };
  }

  let cursor = candidate;
  for (;;) {
    let real: string;
    try {
      real = await fs.promises.realpath(cursor);
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) {
        // permission denied / not-a-directory-in-path / etc — fail closed
        // rather than let filesystem errors leak structure information.
        return {
          ok: false,
          code: ErrorCode.path_forbidden,
          msg: `cannot resolve path: ${reqPath}`,
        };
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        // walked all the way to "/" and nothing existed (root itself must
        // exist, since resolveRoot realpath'd it, so this is unreachable
        // in practice; kept as a fail-closed terminator).
        return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
      }
      cursor = parent;
      continue;
    }
    if (real !== root && !real.startsWith(prefix)) {
      return {
        ok: false,
        code: ErrorCode.path_forbidden,
        msg: `path escapes session root: ${reqPath}`,
      };
    }
    if (cursor !== candidate) {
      // An ancestor existed and stayed in-root, but the full candidate didn't.
      // Read/list callers keep the existing not_found contract. A create-only
      // caller gets realpath(ancestor) + the missing lexical remainder — NOT
      // the raw lexical candidate — so an in-root symlink between root and
      // leaf (e.g. docs -> src) is already resolved in the returned path and
      // the create lands at the true location.
      if (allowMissing) {
        return { ok: true, realPath: path.join(real, path.relative(cursor, candidate)) };
      }
      return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
    }
    return { ok: true, realPath: real };
  }
}

/** `reqPath` normalized against `root` — the spelling a read is judged by and
 * echoed back in. */
function lexicalCandidate(root: string, reqPath: string): string {
  return path.resolve(root, reqPath === "." ? "" : reqPath);
}

/**
 * Resolve `reqPath` for a read (fs_list / fs_read / fs_serve / sandbox /
 * fs_stat_batch): the requested name decides, not where its symlinks lead
 * (DR-0008 §3). An absolute `reqPath`, or one whose normalized form leaves
 * `root` (`..`), is path_forbidden, exactly as in resolveContained. A name
 * inside `root` is then realpath'd for the open that follows, wherever that
 * lands — `root/tmp -> /elsewhere/tmp` is read as part of the root. ENOENT
 * (including a dangling link) is not_found; any other resolve failure (a
 * symlink loop, permission denied, a file in the middle of the path) is
 * path_forbidden, failing closed as resolveContained does.
 *
 * The normalization happens before the filesystem is consulted, so `..`
 * always means the lexical parent: `link/..` is the root, never the parent of
 * the link's target.
 */
export async function resolveReadable(
  root: string,
  reqPath: string,
): Promise<ContainedOk | ContainedErr> {
  if (path.isAbsolute(reqPath)) {
    return { ok: false, code: ErrorCode.path_forbidden, msg: `path must be relative: ${reqPath}` };
  }
  const candidate = lexicalCandidate(root, reqPath);
  if (!isInsideRoot(root, candidate)) {
    return {
      ok: false,
      code: ErrorCode.path_forbidden,
      msg: `path escapes session root: ${reqPath}`,
    };
  }
  try {
    return { ok: true, realPath: await fs.promises.realpath(candidate) };
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") {
      return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
    }
    return { ok: false, code: ErrorCode.path_forbidden, msg: `cannot resolve path: ${reqPath}` };
  }
}

// --- fs_list ---------------------------------------------------------------

function compareEntries(a: FsEntry, b: FsEntry): number {
  // dirs first (DR-0008: fs_list ordering), a symlink to a directory among
  // them, then name ascending in codepoint order — the one order the webui's
  // Files sections share.
  return compareTreeOrder(
    { name: a.name, isDir: a.type === "dir" || a.target === "dir" },
    { name: b.name, isDir: b.type === "dir" || b.target === "dir" },
  );
}

/** `candidate` (a realpath) is the realpath'd `root` itself or lies below it. */
function isInsideRoot(root: string, candidate: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate === root || candidate.startsWith(prefix);
}

/** `candidate` (a realpath) is one of `folders` or lies below one — the
 * directory-prefix grant of the workspace surface (DR-0026). */
function insideAnyFolder(folders: readonly string[], candidate: string): boolean {
  return folders.some((folder) => isInsideRoot(folder, candidate));
}

/** What a listed symlink resolves to, wherever that is: a read through the
 * link's name is judged by that name (resolveReadable), not by where the link
 * leads. `undefined` for a link that does not resolve (dangling, loop). */
async function symlinkTarget(full: string): Promise<FsEntry["target"]> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(full);
  } catch {
    return undefined;
  }
  if (stat.isDirectory()) return "dir";
  if (stat.isFile()) return "file";
  return "other";
}

/** The shared body of both list ops: one `lstat` per name, in stable sort
 * order, plus a follow of each symlink (symlinkTarget). Each stat is an await,
 * so listing a directory with thousands of entries re-enters the event loop
 * between entries rather than holding it for the whole directory (DR-0029). */
async function statEntries(dir: string, names: string[]): Promise<FsEntry[]> {
  const entries: FsEntry[] = [];
  for (const name of names) {
    const full = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(full);
    } catch {
      // vanished between readdir and lstat (race with external mutation) —
      // report as "other" rather than dropping the entry silently.
      entries.push({ name, type: "other" });
      continue;
    }
    const type = lstatType(stat);
    const target = type === "symlink" ? await symlinkTarget(full) : undefined;
    entries.push({
      name,
      type,
      mtime: stat.mtime.toISOString(),
      ...(type === "file" ? { size: stat.size } : {}),
      ...(target !== undefined ? { target } : {}),
    });
  }
  entries.sort(compareEntries);
  return entries;
}

function lstatType(stat: fs.Stats): FsEntry["type"] {
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isDirectory()) return "dir";
  if (stat.isFile()) return "file";
  return "other";
}

export async function fsList(
  sessions: SessionLookup,
  sid: string,
  reqPath: string | undefined,
  opts: FsAccessOptions = {},
): Promise<FsAccessResult<Omit<FsListResponse, "ok">>> {
  const rootResult = await resolveRoot(sessions, sid, opts);
  if (!rootResult.ok) return rootResult;
  const root = rootResult.root;

  const resolved = await resolveReadable(root, reqPath ?? "");
  if (!resolved.ok) return resolved;

  let dirStat: fs.Stats;
  try {
    dirStat = await fs.promises.lstat(resolved.realPath);
  } catch {
    return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath ?? ""}` };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_list target is not a directory" };
  }

  const entries = await statEntries(
    resolved.realPath,
    await fs.promises.readdir(resolved.realPath),
  );

  // The requested spelling, not the realpath's: through a symlink that leaves
  // the root, the realpath relative to it would be a `../..` path.
  const relPath = path.relative(root, lexicalCandidate(root, reqPath ?? ""));
  return { ok: true, data: { sid, path: relPath, entries } };
}

// --- fs_read / fs_read_external ---------------------------------------

/** Shared regular-file read after each operation has completed its own
 * authorization. DR-0024 intentionally reuses the byte cap/binary contract but
 * not fs_read's containment grant: fs_read_external reaches this helper only
 * after an exact transcript allowlist match and a fresh realpath check. */
async function readRegularFile(
  sid: string,
  realPath: string,
  responsePath: string,
  requestPath: string,
): Promise<FsAccessResult<Omit<FsReadResponse, "ok">>> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(realPath);
  } catch {
    return { ok: false, code: ErrorCode.not_found, msg: `not found: ${requestPath}` };
  }
  if (!stat.isFile()) {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_read target is not a regular file" };
  }

  const size = stat.size;
  const toRead = Math.min(size, FS_READ_MAX_BYTES);
  const buf = Buffer.alloc(toRead);
  const handle = await fs.promises.open(realPath, "r");
  let readTotal = 0;
  try {
    while (readTotal < toRead) {
      const { bytesRead } = await handle.read(buf, readTotal, toRead - readTotal, readTotal);
      if (bytesRead === 0) break; // file shrank concurrently; stop rather than loop forever
      readTotal += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const content = buf.subarray(0, readTotal);

  // binary sniff: NUL byte anywhere in the first 8 KiB of what was actually read.
  const sniffLen = Math.min(content.length, 8192);
  let binary = false;
  for (let i = 0; i < sniffLen; i++) {
    if (content[i] === 0) {
      binary = true;
      break;
    }
  }

  return {
    ok: true,
    data: {
      sid,
      path: responsePath,
      size,
      truncated: size > FS_READ_MAX_BYTES,
      binary,
      content: binary ? "" : content.toString("utf-8"),
      // Optimistic-lock token echoed to the viewer; a subsequent fs_edit
      // compares this against the current on-disk mtime before overwriting.
      mtime: stat.mtime.toISOString(),
    },
  };
}

export async function fsRead(
  sessions: SessionLookup,
  sid: string,
  reqPath: string,
  opts: FsAccessOptions = {},
): Promise<FsAccessResult<Omit<FsReadResponse, "ok">>> {
  const rootResult = await resolveRoot(sessions, sid, opts);
  if (!rootResult.ok) return rootResult;
  const root = rootResult.root;

  if (reqPath === "") {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_read requires path" };
  }

  const resolved = await resolveReadable(root, reqPath);
  if (!resolved.ok) return resolved;
  return await readRegularFile(
    sid,
    resolved.realPath,
    path.relative(root, lexicalCandidate(root, reqPath)),
    reqPath,
  );
}

/** DR-0024 external-file authorization. The request must name one absolute path
 * that canonicalizes to an exact absolute touched_files entry for this sid; no prefix or
 * directory grant exists. Canonicalization runs here, at request time, with the
 * same `canonicalizeExternalPath` the fold used to record the entry: that lets a
 * caller name the file the way the transcript spelled it (`/var/...`) or the way
 * realpath spells it (`/private/var/...`) — one file, either spelling. The entry
 * itself is where the path led the first time the daemon resolved it for this
 * sid (pinnedCanonicalizer), whether a live fold or a one-shot read of a session
 * that is not live recorded it, so a path/ancestor replaced by a symlink
 * afterwards resolves elsewhere now and is rejected. Every non-match is path_forbidden regardless of why the path
 * failed to resolve, so canonicalizing before the allowlist check reveals
 * nothing about paths the session was never granted. The remaining
 * canonicalize→lstat/open TOCTOU gap has the same-UID limitation documented for
 * resolveContained: a process able to win it can already read the target directly. */
export async function fsReadExternal(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  reqPath: string,
): Promise<FsAccessResult<Omit<FsReadResponse, "ok">>> {
  if (reqPath === "" || !path.isAbsolute(reqPath)) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: "fs_read_external requires an absolute path",
    };
  }

  const status = await getSessionStatus(statusStore, sessions, sid);
  if (!status.ok) return status;
  const allowlist = externalReadAllowlist(statusStore, sid, status.data.touched_files);
  const canonical = canonicalizeExternalPath(reqPath);
  if (!allowlist.has(canonical)) {
    return { ok: false, code: ErrorCode.path_forbidden, msg: `path not allowed: ${reqPath}` };
  }

  return await readRegularFile(sid, canonical, reqPath, reqPath);
}

// --- fs_list_workspace / fs_read_workspace (DR-0026) ------------------

/** Resolve `reqPath` against the session's workspace_folders allowlist:
 * accept any absolute path whose realpath is either exactly one of the
 * folder roots or lies inside one (directory-prefix grant). Returns the
 * realpath on success and the matched folder root (used by fs_list_workspace
 * to compute a relative response path when useful). The client may name the
 * folder root itself; walking `..` out of the folder is rejected because the
 * realpath is checked, not the input string.
 *
 * Failure modes:
 *  - malformed input (non-string / empty / relative) → invalid_args
 *  - path exists but its realpath is outside every allowed folder → path_forbidden
 *  - path does not exist → not_found (fresh realpath failure with ENOENT
 *    doesn't tell us whether the ancestor is in the allowlist either, so we
 *    walk up to the nearest existing ancestor and check *its* realpath —
 *    only if that ancestor is allowlisted do we return not_found for the
 *    leaf; otherwise it's still path_forbidden, so a nonexistent leaf under
 *    a forbidden directory can't be probed via "does this exist" oracles).
 *  - other realpath errors (EACCES, ENOTDIR mid-chain) → path_forbidden */
async function resolveWorkspaceContained(
  allowlist: readonly string[],
  reqPath: string,
): Promise<ContainedOk | ContainedErr> {
  if (reqPath === "") {
    return { ok: false, code: ErrorCode.invalid_args, msg: "workspace path must be a string" };
  }
  if (!path.isAbsolute(reqPath)) {
    return { ok: false, code: ErrorCode.invalid_args, msg: "workspace path must be absolute" };
  }
  if (allowlist.length === 0) {
    return { ok: false, code: ErrorCode.path_forbidden, msg: `path not allowed: ${reqPath}` };
  }

  const insideAny = (candidate: string): boolean => insideAnyFolder(allowlist, candidate);

  // Walk up from the requested path to the nearest existing ancestor, then
  // realpath that ancestor and check containment. Mirrors resolveContained
  // (fs_list/fs_read) but the containment set is now the allowlist instead
  // of a single root.
  let cursor = path.normalize(reqPath);
  for (;;) {
    let real: string;
    try {
      real = await fs.promises.realpath(cursor);
    } catch (e) {
      if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) {
        return {
          ok: false,
          code: ErrorCode.path_forbidden,
          msg: `cannot resolve path: ${reqPath}`,
        };
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return { ok: false, code: ErrorCode.path_forbidden, msg: `path not allowed: ${reqPath}` };
      }
      cursor = parent;
      continue;
    }
    if (!insideAny(real)) {
      return { ok: false, code: ErrorCode.path_forbidden, msg: `path not allowed: ${reqPath}` };
    }
    if (cursor !== path.normalize(reqPath)) {
      // The full path did not exist; the nearest existing ancestor is
      // allowlisted, so treat the leaf as a genuine not_found rather than
      // leaking existence info via path_forbidden — this matches
      // fs_list/fs_read's not_found for missing paths inside their root.
      return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
    }
    return { ok: true, realPath: real };
  }
}

/** Resolve `reqPath` for a read on the workspace surface (fs_list_workspace /
 * fs_read_workspace / fs_serve / sandbox / fs_stat_batch): a path whose
 * normalized spelling lies inside a folder is read wherever its symlinks lead,
 * as resolveReadable does for the containment root (DR-0008 §3). Any other
 * spelling falls back to resolveWorkspaceContained, so a path spelled through
 * a symlink *to* a folder (`/tmp/...` for a `/private/tmp/...` folder) keeps
 * being accepted by its realpath, and every refusal keeps its code. `..` is
 * normalized before the lexical test, so it cannot step out of a folder. */
async function resolveWorkspaceReadable(
  allowlist: readonly string[],
  reqPath: string,
): Promise<ContainedOk | ContainedErr> {
  const requested = path.isAbsolute(reqPath) ? path.normalize(reqPath) : null;
  if (requested === null || !insideAnyFolder(allowlist, requested)) {
    return await resolveWorkspaceContained(allowlist, reqPath);
  }
  try {
    return { ok: true, realPath: await fs.promises.realpath(requested) };
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") {
      return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
    }
    return { ok: false, code: ErrorCode.path_forbidden, msg: `cannot resolve path: ${reqPath}` };
  }
}

/** Pull the workspace_folders allowlist for a session from the folded status
 * snapshot. Called by both fs_list_workspace and fs_read_workspace so the two
 * ops share a single source of truth — the snapshot is what the client also
 * received to render the workspace section, so denies here can never surprise
 * a client that used a UI-visible folder. */
async function getWorkspaceAllowlist(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
): Promise<{ ok: true; folders: string[] } | { ok: false; code: ErrorCode; msg: string }> {
  const status = await getSessionStatus(statusStore, sessions, sid);
  if (!status.ok) return status;
  const folders = (status.data.workspace_folders ?? []).map((f) => f.path);
  return { ok: true, folders };
}

export async function fsListWorkspace(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  reqPath: string,
): Promise<FsAccessResult<Omit<FsListResponse, "ok">>> {
  const allow = await getWorkspaceAllowlist(sessions, statusStore, sid);
  if (!allow.ok) return allow;
  const resolved = await resolveWorkspaceReadable(allow.folders, reqPath);
  if (!resolved.ok) return resolved;

  let dirStat: fs.Stats;
  try {
    dirStat = await fs.promises.lstat(resolved.realPath);
  } catch {
    return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
  }
  if (!dirStat.isDirectory()) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: "fs_list_workspace target is not a directory",
    };
  }

  const entries = await statEntries(
    resolved.realPath,
    await fs.promises.readdir(resolved.realPath),
  );

  // Response `path` is the absolute realpath — the client keyed the request
  // by absolute path (there's no single root to subtract) and needs the
  // canonicalized spelling back for its cache keys, mirroring how
  // fs_read_external / fs_read_workspace echo the absolute path.
  return { ok: true, data: { sid, path: resolved.realPath, entries } };
}

export async function fsReadWorkspace(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  reqPath: string,
): Promise<FsAccessResult<Omit<FsReadResponse, "ok">>> {
  const allow = await getWorkspaceAllowlist(sessions, statusStore, sid);
  if (!allow.ok) return allow;
  const resolved = await resolveWorkspaceReadable(allow.folders, reqPath);
  if (!resolved.ok) return resolved;
  return await readRegularFile(sid, resolved.realPath, resolved.realPath, reqPath);
}

// --- fs_find root authorization ----------------------------------------

/** Authorize the directory an fs_find walk starts from, and hand back both its
 *  realpath and the containment root the walk's results are expressed relative
 *  to. Deliberately delegates to the same two resolvers the list ops use
 *  (resolveContained / resolveWorkspaceContained + getWorkspaceAllowlist), so
 *  fs_find can never reach a directory fs_list / fs_list_workspace would have
 *  refused — the search surface is exactly the browsable surface, not a wider
 *  one. Lives here rather than in fs-find.ts because both resolvers are
 *  module-private to this file on purpose; exporting them instead would make
 *  the raw containment primitives reusable from anywhere.
 *
 *  `containmentRoot` differs per kind for the same reason the response path
 *  shapes differ: contained results are relative to the session's single
 *  containment root, workspace results are absolute (there is no single root
 *  to subtract from), so the workspace branch returns the walk root itself and
 *  fs_find's display mapping ignores it. */
export async function resolveFindRoot(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  kind: "contained" | "workspace",
  reqRoot: string | undefined,
  opts: FsAccessOptions = {},
): Promise<FsAccessResult<{ realPath: string; containmentRoot: string }>> {
  if (kind === "workspace") {
    if (reqRoot === undefined || reqRoot === "") {
      return {
        ok: false,
        code: ErrorCode.invalid_args,
        msg: "fs_find root is required when kind is 'workspace'",
      };
    }
    const allow = await getWorkspaceAllowlist(sessions, statusStore, sid);
    if (!allow.ok) return allow;
    const resolved = await resolveWorkspaceContained(allow.folders, reqRoot);
    if (!resolved.ok) return resolved;
    return {
      ok: true,
      data: { realPath: resolved.realPath, containmentRoot: resolved.realPath },
    };
  }

  const rootResult = await resolveRoot(sessions, sid, opts);
  if (!rootResult.ok) return rootResult;
  const resolved = await resolveContained(rootResult.root, reqRoot ?? "");
  if (!resolved.ok) return resolved;
  return { ok: true, data: { realPath: resolved.realPath, containmentRoot: rootResult.root } };
}

// --- fs_serve (binary HTTP serve, image viewer) ------------------------

/** Authorize a read-only serve of `reqPath` for `sid` under `kind` and return
 *  the realpath + size. Reuses the same containment / allowlist checks
 *  fs_read / fs_read_external / fs_read_workspace use — the only differences
 *  are that this helper stops at "authorized realpath" (the HTTP serve layer
 *  streams bytes itself with a proper Content-Type) and imposes no
 *  FS_READ_MAX_BYTES cap so a screenshot larger than 512 KiB still renders.
 *
 *  `access` picks the containment rule (DR-0008 §3): `"read"` judges the
 *  requested name (resolveReadable / resolveWorkspaceReadable), `"write"` —
 *  fs_edit and fs_delete — requires the realpath itself to stay inside
 *  (resolveContained / resolveWorkspaceContained). `external` is one exact
 *  allowlist either way. */
export async function fsResolveForServe(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  reqPath: string,
  kind: "contained" | "external" | "workspace",
  access: "read" | "write",
): Promise<FsAccessResult<{ realPath: string; size: number }>> {
  let realPath: string;
  if (kind === "contained") {
    const rootResult = await resolveRoot(sessions, sid);
    if (!rootResult.ok) return rootResult;
    if (reqPath === "") {
      return { ok: false, code: ErrorCode.invalid_args, msg: "fs_serve requires path" };
    }
    const resolved =
      access === "read"
        ? await resolveReadable(rootResult.root, reqPath)
        : await resolveContained(rootResult.root, reqPath);
    if (!resolved.ok) return resolved;
    realPath = resolved.realPath;
  } else if (kind === "external") {
    if (reqPath === "" || !path.isAbsolute(reqPath)) {
      return {
        ok: false,
        code: ErrorCode.invalid_args,
        msg: "fs_serve external requires an absolute path",
      };
    }
    const status = await getSessionStatus(statusStore, sessions, sid);
    if (!status.ok) return status;
    const allowlist = externalReadAllowlist(statusStore, sid, status.data.touched_files);
    realPath = canonicalizeExternalPath(reqPath);
    if (!allowlist.has(realPath)) {
      return { ok: false, code: ErrorCode.path_forbidden, msg: `path not allowed: ${reqPath}` };
    }
  } else {
    const allow = await getWorkspaceAllowlist(sessions, statusStore, sid);
    if (!allow.ok) return allow;
    const resolved =
      access === "read"
        ? await resolveWorkspaceReadable(allow.folders, reqPath)
        : await resolveWorkspaceContained(allow.folders, reqPath);
    if (!resolved.ok) return resolved;
    realPath = resolved.realPath;
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(realPath);
  } catch {
    return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: "fs_serve target is not a regular file",
    };
  }
  return { ok: true, data: { realPath, size: stat.size } };
}

// --- fs_stat_batch (message-body path linkifier) ---

/** `~/rest` joined onto `home`, any other input unchanged, or `null` for a
 * `~/` path that names the home itself or climbs out of it (`~/../x`) — a
 * home-relative spelling that leaves the home is not one. `~user/` is not a
 * home path and stays as written (relative, so every surface refuses it). */
function expandHomePath(input: string, home: string): string | null {
  if (!input.startsWith("~/")) return input;
  const rest = path.posix.normalize(input.slice(2));
  if (rest === "." || rest === ".." || rest.startsWith("../")) return null;
  return path.join(home, rest);
}

/** Per-path existence + kind probe used by the message-body linkifier. Each
 * input is tried against the same three authorization surfaces the read ops
 * use (contained → workspace → external, in that order — contained is the
 * common case for repo-relative citations, so try it first to avoid the two
 * absolute-path allowlist walks whenever possible), and the first surface
 * that admits the path *and* whose target is a regular file wins. Every
 * failure — malformed input, forbidden, not_found, target-is-directory —
 * collapses to `null` so the response never becomes an oracle for
 * "is this path present under a surface you cannot read?" (matches the
 * DR-0024 posture that external's authorization outcome must not leak the
 * existence of paths outside its exact-file allowlist).
 *
 * Batch failure modes are limited to whole-request contract violations
 * (paths not an array, size cap) so a single bad token in the middle of an
 * otherwise-valid list still returns results for the rest.
 *
 * A `~/` input names a file under the daemon user's home: the client cannot
 * expand it (the home is the daemon's), so it is expanded here before the
 * three surfaces are tried, and the entry reports the expanded spelling. The
 * expansion grants nothing — the result goes through the same three checks as
 * the absolute spelling of the same file.
 */
export async function fsStatBatch(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  paths: readonly string[],
  /** The daemon user's home (DaemonHost.home), which `~/` expands against. */
  home: string,
): Promise<FsAccessResult<Omit<FsStatBatchResponse, "ok">>> {
  if (paths.length > FS_STAT_BATCH_MAX_PATHS) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: `fs_stat_batch paths exceeds ${FS_STAT_BATCH_MAX_PATHS}`,
    };
  }

  // Resolve the session's containment root once up front — contained probes
  // rebase the client's absolute input to a root-relative path (fs_read /
  // resolveContained refuse absolute strings by contract, so we must produce
  // a relative candidate before calling into that surface).
  const rootRes = await resolveRoot(sessions, sid);
  const containmentRoot = rootRes.ok ? rootRes.root : null;

  const results: (FsStatEntry | null)[] = await Promise.all(
    paths.map(async (input): Promise<FsStatEntry | null> => {
      const raw = expandHomePath(input, home);
      if (raw === null || raw === "" || !path.isAbsolute(raw)) return null;
      const normalized = path.normalize(raw);

      // 1) contained: absolute path lies inside the session's containment root
      //    → rebase to a root-relative string and hand off to the same
      //    resolver fs_read uses. Skip when the input equals the root itself
      //    (that's a directory, never a file).
      //    The containment root is realpath-resolved (resolveRoot), so the
      //    input must be too before the prefix compare — otherwise a spelling
      //    that reaches the root through a symlink (`/tmp/...` on macOS, where
      //    `/tmp` -> `/private/tmp`) fails the string compare and the path
      //    silently degrades to `null` even though fs_read would serve it.
      //    The input as spelled is tried second: a file below a symlink that
      //    leaves the root (`<root>/tmp.local/x -> /elsewhere`) has its
      //    realpath outside, yet fs_read serves it by that spelling
      //    (DR-0008 §3).
      if (containmentRoot) {
        const prefix = containmentRoot.endsWith(path.sep)
          ? containmentRoot
          : containmentRoot + path.sep;
        const canonical = await realpathOrSelf(normalized);
        for (const spelling of canonical === normalized ? [canonical] : [canonical, normalized]) {
          if (!spelling.startsWith(prefix)) continue;
          const rel = spelling.slice(prefix.length);
          if (rel === "") continue;
          const r = await fsResolveForServe(sessions, statusStore, sid, rel, "contained", "read");
          if (r.ok) return { kind: "contained", path: rel };
        }
      }

      // 2) workspace: absolute path is under a DR-0026 workspace_folders entry.
      const rWs = await fsResolveForServe(
        sessions,
        statusStore,
        sid,
        normalized,
        "workspace",
        "read",
      );
      if (rWs.ok) return { kind: "workspace", path: normalized };

      // 3) external: absolute path exactly matches the DR-0024 touched_files
      //    allowlist for this sid.
      const rEx = await fsResolveForServe(
        sessions,
        statusStore,
        sid,
        normalized,
        "external",
        "read",
      );
      if (rEx.ok) return { kind: "external", path: normalized };

      return null;
    }),
  );

  return { ok: true, data: { results } };
}

// --- fs_edit (in-place overwrite of an existing text file) -------------

/**
 * Overwrite an existing text file, gated by:
 *   1. the same containment / allowlist that authorized the corresponding read
 *      (via `fsResolveForServe`, kind ∈ {contained, external, workspace}),
 *   2. an optimistic-lock check on (mtime, size) so a concurrent writer isn't
 *      silently clobbered,
 *   3. a binary sniff of the CURRENT on-disk head — a file the viewer would
 *      not have shown as text cannot be turned into UTF-8 through this op,
 *   4. content ≤ FS_READ_MAX_BYTES so the same cap that fs_read applied when
 *      the viewer populated its textarea also bounds what can be written back
 *      (a truncated-view edit is refused; the viewer additionally hides the
 *      edit button on truncated files).
 *
 * The op is deliberately narrow: it never creates, deletes, or renames, and
 * refuses non-regular files (symlinks/dirs/sockets) — the file must already
 * exist as a regular file. Writes use `flag: "w"` for a straightforward
 * overwrite; the same-UID TOCTOU limitation documented for `resolveContained`
 * applies here too.
 */
export async function fsEdit(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  reqPath: string,
  kind: "contained" | "external" | "workspace",
  content: string,
  expectedMtime: string,
  expectedSize: number,
): Promise<FsAccessResult<Omit<FsEditResponse, "ok">>> {
  if (expectedMtime === "") {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_edit requires expected_mtime" };
  }
  if (!Number.isFinite(expectedSize) || expectedSize < 0) {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_edit requires expected_size (>=0)" };
  }
  // Reject content that would have been unrepresentable in the viewer's read
  // (fs_read caps at FS_READ_MAX_BYTES; editing beyond that means the viewer
  // was working from a truncated head and cannot faithfully write the tail).
  const contentBytes = Buffer.byteLength(content, "utf-8");
  if (contentBytes > FS_READ_MAX_BYTES) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: `fs_edit content exceeds FS_READ_MAX_BYTES (${contentBytes} > ${FS_READ_MAX_BYTES})`,
    };
  }

  // Delegate authorization to the serve resolver in its write mode: the
  // realpath itself must stay inside the containment root / workspace
  // folders, a stricter rule than fs_read's (DR-0008 §3).
  const resolved = await fsResolveForServe(sessions, statusStore, sid, reqPath, kind, "write");
  if (!resolved.ok) return resolved;
  const { realPath } = resolved.data;

  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(realPath);
  } catch {
    return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
  }
  if (!stat.isFile()) {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_edit target is not a regular file" };
  }

  const currentMtime = stat.mtime.toISOString();
  if (currentMtime !== expectedMtime || stat.size !== expectedSize) {
    return {
      ok: false,
      code: ErrorCode.file_conflict,
      msg: `file changed since read (mtime ${currentMtime}, size ${stat.size})`,
    };
  }

  // Binary sniff on the current on-disk head — the viewer's read side already
  // did this at read time, but we re-check against the current bytes so a file
  // that turned binary between read and edit is refused rather than blindly
  // overwritten. Also handles the (rare) case where the viewer's read
  // reported binary=false but the file grew NUL bytes in-place at matching
  // (mtime, size) — extremely unlikely but the check is nearly free.
  const sniff = Buffer.alloc(Math.min(stat.size, 8192));
  if (sniff.length > 0) {
    const handle = await fs.promises.open(realPath, "r");
    try {
      await handle.read(sniff, 0, sniff.length, 0);
    } finally {
      await handle.close();
    }
    for (let i = 0; i < sniff.length; i++) {
      if (sniff[i] === 0) {
        return {
          ok: false,
          code: ErrorCode.not_a_text_file,
          msg: `fs_edit refuses binary content on disk: ${reqPath}`,
        };
      }
    }
  }

  try {
    await fs.promises.writeFile(realPath, content, { encoding: "utf-8", flag: "w" });
  } catch {
    return { ok: false, code: ErrorCode.path_forbidden, msg: `cannot write path: ${reqPath}` };
  }

  let after: fs.Stats;
  try {
    after = await fs.promises.lstat(realPath);
  } catch {
    // The write succeeded but we can't stat the result — treat as write failure
    // rather than lie about the new mtime.
    return {
      ok: false,
      code: ErrorCode.path_forbidden,
      msg: `cannot stat after write: ${reqPath}`,
    };
  }

  return {
    ok: true,
    data: {
      sid,
      path: reqPath,
      size: after.size,
      mtime: after.mtime.toISOString(),
    },
  };
}

// --- fs_create (create a new file under fs_edit's authorization surfaces) ----

/**
 * Create a new file at `reqPath`. Symmetric partner of fsEdit: fsEdit
 * overwrites an existing text file under (contained | workspace | external),
 * fsCreate creates a new one under (contained | workspace). "external" isn't
 * offered — the external allowlist is a per-file set with no notion of a
 * "directory to create in".
 *
 * Authorization reuses the same resolvers fs_list / fs_read use: for
 * "contained", resolveContained with allowMissing=true (fs_list's own base,
 * so the create surface matches what the user can see in the tree);
 * for "workspace", a walk that mirrors resolveWorkspaceContained but permits a
 * missing leaf. Both refuse to create outside the browsable containment.
 *
 * Never overwrites (O_EXCL). Parent directory must already exist — the op does
 * NOT mkdir, so a caller creating a file in the currently-displayed tree
 * folder is safe by construction (fs_list only enumerates directories that
 * exist), and a typo like "newdir/file.txt" surfaces as `not_found` rather
 * than silently creating a directory chain.
 */
export async function fsCreate(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  reqPath: string,
  kind: "contained" | "workspace",
  content: string,
): Promise<FsAccessResult<Omit<FsCreateResponse, "ok">>> {
  if (reqPath === "") {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_create requires path" };
  }
  const contentBytes = Buffer.byteLength(content, "utf-8");
  if (contentBytes > FS_READ_MAX_BYTES) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: `fs_create content exceeds FS_READ_MAX_BYTES (${contentBytes} > ${FS_READ_MAX_BYTES})`,
    };
  }

  let realPath: string;
  let echoPath: string;
  if (kind === "contained") {
    const rootResult = await resolveRoot(sessions, sid);
    if (!rootResult.ok) return rootResult;
    const root = rootResult.root;
    const resolved = await resolveContained(root, reqPath, true);
    if (!resolved.ok) return resolved;
    realPath = resolved.realPath;
    echoPath = path.relative(root, realPath);
  } else {
    const allow = await getWorkspaceAllowlist(sessions, statusStore, sid);
    if (!allow.ok) return allow;
    if (!path.isAbsolute(reqPath)) {
      return {
        ok: false,
        code: ErrorCode.invalid_args,
        msg: "fs_create workspace path must be absolute",
      };
    }
    // Reuse resolveWorkspaceContained's containment; when the leaf is missing
    // it returns not_found (nearest existing ancestor is allowlisted). Walk up
    // manually here to obtain the realpath of the nearest existing ancestor,
    // then compose the create target from that + the missing lexical remainder
    // — mirrors resolveContained(allowMissing=true) for the workspace surface.
    const insideAny = (candidate: string): boolean => {
      for (const folder of allow.folders) {
        if (candidate === folder) return true;
        const prefix = folder.endsWith(path.sep) ? folder : folder + path.sep;
        if (candidate.startsWith(prefix)) return true;
      }
      return false;
    };
    const requested = path.normalize(reqPath);
    let cursor = requested;
    let ancestorReal: string | null = null;
    for (;;) {
      try {
        ancestorReal = await fs.promises.realpath(cursor);
        break;
      } catch (e) {
        if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) {
          return {
            ok: false,
            code: ErrorCode.path_forbidden,
            msg: `cannot resolve path: ${reqPath}`,
          };
        }
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          return {
            ok: false,
            code: ErrorCode.path_forbidden,
            msg: `path not allowed: ${reqPath}`,
          };
        }
        cursor = parent;
      }
    }
    if (!insideAny(ancestorReal)) {
      return { ok: false, code: ErrorCode.path_forbidden, msg: `path not allowed: ${reqPath}` };
    }
    realPath =
      cursor === requested
        ? ancestorReal
        : path.join(ancestorReal, path.relative(cursor, requested));
    // Re-check containment on the composed (post-realpath) location so a
    // symlinked ancestor exposing an escape can't smuggle a create outside.
    if (!insideAny(realPath)) {
      return { ok: false, code: ErrorCode.path_forbidden, msg: `path not allowed: ${reqPath}` };
    }
    echoPath = realPath;
  }

  // Parent must already exist (as a directory). No mkdir: keeps the write
  // surface narrow to "one file in an existing folder the user can see".
  const parentDir = path.dirname(realPath);
  let parentStat: fs.Stats;
  try {
    parentStat = await fs.promises.lstat(parentDir);
  } catch {
    return {
      ok: false,
      code: ErrorCode.not_found,
      msg: `parent directory does not exist: ${reqPath}`,
    };
  }
  if (!parentStat.isDirectory()) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: `parent is not a directory: ${reqPath}`,
    };
  }

  try {
    await fs.promises.writeFile(realPath, content, { encoding: "utf-8", flag: "wx" });
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "EEXIST") {
      return { ok: false, code: ErrorCode.file_exists, msg: `path already exists: ${reqPath}` };
    }
    return { ok: false, code: ErrorCode.path_forbidden, msg: `cannot write path: ${reqPath}` };
  }

  return { ok: true, data: { sid, path: echoPath } };
}

// --- fs_delete (delete a regular file under fs_edit's authorization surfaces) -

/**
 * Delete a regular file at `reqPath`. Symmetric partner of fsCreate on the
 * destructive side — kind ∈ {contained, workspace}, same authorization
 * surfaces fs_edit reuses via fsResolveForServe. Refuses:
 *   - directories (never recursive; a "delete dir" op would need its own
 *     policy design and this op is intentionally file-only)
 *   - a requested name that is itself a symlink (the leaf of `reqPath` as
 *     spelled, lstat'd without following it). Authorization resolves the
 *     path to its realpath, which for such a name is the link's target —
 *     unlinking that would delete the file the link points at, not the link
 *     the viewer asked to delete. Unlinking the link itself is not what
 *     "delete this file" means either, so refuse rather than surprise. A
 *     symlinked *directory* earlier in the path is not refused: the realpath
 *     check decides it, as for every write.
 *   - non-regular files (sockets/devices/fifos)
 *
 * Any of these replies invalid_args and no unlink happens.
 */
export async function fsDelete(
  sessions: SessionLookup,
  statusStore: SessionStatusStore,
  sid: string,
  reqPath: string,
  kind: "contained" | "workspace",
): Promise<FsAccessResult<Omit<FsDeleteResponse, "ok">>> {
  const resolved = await fsResolveForServe(sessions, statusStore, sid, reqPath, kind, "write");
  if (!resolved.ok) return resolved;
  const { realPath } = resolved.data;

  // The requested name as spelled: its last component is lstat'd, so a name
  // that is a symlink is seen as one even though realPath is its target.
  let requested: string;
  if (kind === "contained") {
    const rootResult = await resolveRoot(sessions, sid);
    if (!rootResult.ok) return rootResult;
    requested = lexicalCandidate(rootResult.root, reqPath);
  } else {
    requested = path.normalize(reqPath);
  }
  let requestedStat: fs.Stats;
  try {
    requestedStat = await fs.promises.lstat(requested);
  } catch {
    return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
  }
  if (requestedStat.isSymbolicLink()) {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_delete refuses symlinks" };
  }

  // fsResolveForServe already stat'd via lstat and confirmed isFile() (i.e.
  // regular file, not symlink/dir/other) — but re-lstat here so we notice a
  // symlink swap between the two steps and never unlink through a link.
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(realPath);
  } catch {
    return { ok: false, code: ErrorCode.not_found, msg: `not found: ${reqPath}` };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_delete refuses symlinks" };
  }
  if (stat.isDirectory()) {
    return { ok: false, code: ErrorCode.invalid_args, msg: "fs_delete refuses directories" };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      code: ErrorCode.invalid_args,
      msg: "fs_delete target is not a regular file",
    };
  }

  try {
    await fs.promises.unlink(realPath);
  } catch {
    return { ok: false, code: ErrorCode.path_forbidden, msg: `cannot delete path: ${reqPath}` };
  }

  return { ok: true, data: { sid, path: reqPath } };
}
