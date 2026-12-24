// Drive one request through handleRequest on a connection that only records
// what the daemon writes, for the op tests that stub the daemon around one op.
// Every line written is read as a frame of the wire's schemas, as the
// TestClient does, and a line that does not read fails the request.
import * as path from "node:path";
import {
  CCMSG_PLUGIN,
  PROTOCOL_VERSION,
  readDaemonFrame,
  resolvePaths,
  type ErrorResponse,
  type Request,
  type RequestBody,
  type RequestOp,
  type ResponseOf,
} from "@ccmsg/protocol";
import { Logger } from "../src/log.ts";
import { createDaemon, handleRequest, type Conn, type Daemon } from "../src/server.ts";
import {
  readStreamItem,
  refusedReply,
  servedReply,
  testProcessEnv,
  type StreamItem,
} from "./helpers.ts";
import { recordProcess, type StandIn } from "./module-run.ts";

/** A Logger that writes nothing: the op tests read what a request is
 * answered with, not what the daemon logs on the way. */
class SilentLogger extends Logger {
  override log(): void {}
}

/** A daemon in memory for driving one op with `handleRequest`: nothing is
 * listening, polling or locked, and `fields` sets what the op under test
 * reads. Its paths name `base`, which nothing here creates or writes; a test
 * whose op writes files passes a directory of its own. */
export function stubDaemon(fields: Partial<Daemon> = {}, base = "/nonexistent/ccmsg-stub"): Daemon {
  const paths = resolvePaths({
    CCMSG_STATE_DIR: path.join(base, "s"),
    CCMSG_CONFIG_DIR: path.join(base, "c"),
    CCMSG_DATA_DIR: path.join(base, "d"),
  });
  const daemon = createDaemon({
    paths,
    config: {},
    log: new SilentLogger(paths.log),
    lock: { fd: -1, release() {} },
    httpAllow: [],
    // Nothing of the developer's shell but what every test daemon is given
    // (testProcessEnv), and no CLAUDE_CONFIG_DIR of the developer's: the stub
    // reads no settings.
    env: {
      ...testProcessEnv(),
      HOME: path.join(base, "home"),
      CLAUDE_CONFIG_DIR: path.join(base, "claude-config"),
    },
    // Not this process's HOME: the stub finds no `.claude*` config dirs.
    home: path.join(base, "home"),
    exit() {
      throw new Error("a stub daemon has no host to end");
    },
  });
  // Assigned onto the daemon rather than spread into a copy: the daemon's own
  // closures (the status store reading `daemon.sessionFacts`) see what the
  // test put in.
  return Object.assign(daemon, fields);
}

/** A line the daemon wrote back: as it came, and what it reads as. */
interface WrittenLine {
  readonly line: string;
  readonly item: StreamItem;
}

/** Write `line` as a request and resolve once `count` lines (replies and
 * pushes, in write order) have been written back; reject at the first line
 * outside the wire's schemas. `op` is the op a reply answers, when the line
 * names a request_id to answer under. */
function driveLine(
  daemon: Daemon,
  identity: Conn["identity"],
  line: string,
  op: RequestOp | undefined,
  count: number,
): Promise<WrittenLine[]> {
  return new Promise((resolve, reject) => {
    const written: WrittenLine[] = [];
    const conn: Conn = {
      identity,
      subscribed: false,
      write(raw) {
        const back = raw.trimEnd();
        const read = readStreamItem(back, readDaemonFrame(back), op);
        if (!read.ok) {
          reject(new Error(`${read.problem}: ${raw}`));
          return;
        }
        written.push({ line: back, item: read.item });
        if (written.length === count) resolve(written);
      },
    };
    // Register like the real transports do.
    daemon.connections.add(conn);
    handleRequest(daemon, conn, line);
  });
}

/** A connection of `identity` to `daemon` (one in this process) that the
 * test hands requests on itself, with `handleRequest`. */
export interface HandingConn {
  readonly conn: Conn;
  /** Hand `request` over and return its answer. Only for an op that answers
   * with no wait on the way (transcript_push): it is done and answered when
   * this returns, so the test's next step comes before anything the op set
   * going (a catch-up read) moves on. An op answered later, or refused, is
   * an error thrown. */
  hand<R extends RequestBody>(request: R): ResponseOf<R["op"]>;
  /** Hand `request` over and resolve with the first line written after it,
   * read as its answer, for an op that waits on the way (module_hello reads
   * files): the test's next step comes right after the answer is written,
   * before anything the op set going that waits on the event loop (a
   * catch-up read) moves on. A refusal is an error thrown. */
  handAwaited<R extends RequestBody>(request: R): Promise<ResponseOf<R["op"]>>;
}

/** `peer` is what the connection's transport would tell of the process at
 * its other end (Conn's peerPid and peerAsid). */
export function handingConn(
  daemon: Daemon,
  identity: Conn["identity"],
  peer: Pick<Conn, "peerPid" | "peerAsid"> = {},
): HandingConn {
  const written: string[] = [];
  let onWrite: (() => void) | undefined;
  const conn: Conn = {
    identity,
    subscribed: false,
    write: (line) => {
      written.push(line.trimEnd());
      onWrite?.();
    },
    ...peer,
  };
  // Register like the real transports do.
  daemon.connections.add(conn);
  function hand<R extends RequestBody>(request: R): ResponseOf<R["op"]> {
    const before = written.length;
    handleRequest(daemon, conn, JSON.stringify({ ...request, request_id: crypto.randomUUID() }));
    const answer = written[before];
    if (answer === undefined) throw new Error(`${request.op} was not answered within the call`);
    return servedReply<R["op"]>(request.op, answer);
  }
  function handAwaited<R extends RequestBody>(request: R): Promise<ResponseOf<R["op"]>> {
    const before = written.length;
    const answered = Promise.withResolvers<string>();
    onWrite = () => {
      const answer = written[before];
      if (answer === undefined) return;
      onWrite = undefined;
      answered.resolve(answer);
    };
    handleRequest(daemon, conn, JSON.stringify({ ...request, request_id: crypto.randomUUID() }));
    onWrite();
    return answered.promise.then((answer) => servedReply<R["op"]>(request.op, answer));
  }
  return { conn, hand, handAwaited };
}

/** A connection the test hands requests on, as the pipe of a run of session
 * `sid` whose process is `standIn` (module-run.ts startStandIn), with the run
 * named (module_hello) on it: the session is live, and what the name set
 * going (the catch-up read of its transcript) is under way when this
 * resolves. `configDir` is where the stand-in is recorded as running `sid`. */
export async function namedHandingRun(
  daemon: Daemon,
  sid: string,
  standIn: StandIn,
  options: { configDir: string; runId?: string; asid?: number },
): Promise<HandingConn> {
  recordProcess(options.configDir, standIn.harnessPid, sid);
  const run = handingConn(daemon, null, {
    peerPid: () => standIn.childPid,
    ...(options.asid !== undefined ? { peerAsid: options.asid } : {}),
  });
  await run.handAwaited({
    op: "module_hello",
    sid,
    protocol: PROTOCOL_VERSION,
    ccmsg_plugin: CCMSG_PLUGIN,
    config_dir: options.configDir,
    cwd: "/tmp",
    run_id: options.runId ?? "run1",
    started_at: Date.now(),
  });
  return run;
}

/** The line one request is answered with first. */
async function firstLine(
  daemon: Daemon,
  identity: Conn["identity"],
  line: string,
  op: RequestOp | undefined,
): Promise<string> {
  const [first] = await driveLine(daemon, identity, line, op, 1);
  if (first === undefined) throw new Error("no line was written back");
  return first.line;
}

/** Resolve once `count` lines (replies and pushes, in write order) have been
 * written back for `request`, each read as a stream item; reject at the first
 * line outside the wire's schemas. */
export async function requestFrames(
  daemon: Daemon,
  identity: Conn["identity"],
  request: Request,
  count: number,
): Promise<StreamItem[]> {
  const written = await driveLine(daemon, identity, JSON.stringify(request), request.op, count);
  return written.map((back) => back.item);
}

/** The success reply one request is answered with; a refusal is an error
 * thrown. */
export async function requestOk<R extends Request>(
  daemon: Daemon,
  identity: Conn["identity"],
  request: R,
): Promise<ResponseOf<R["op"]>> {
  const line = await firstLine(daemon, identity, JSON.stringify(request), request.op);
  return servedReply<R["op"]>(request.op, line);
}

/** The refusal one request is answered with; a success reply is an error
 * thrown. */
export async function requestError(
  daemon: Daemon,
  identity: Conn["identity"],
  request: Request,
): Promise<ErrorResponse> {
  const line = await firstLine(daemon, identity, JSON.stringify(request), request.op);
  return refusedReply(request.op, line);
}

/** Write a value the daemon cannot read as a request and return its refusal,
 * with the request_id it is answered under when the value named one. Such a
 * reply answers no request of a known op, so it can only be an error. */
export async function requestRefusal(
  daemon: Daemon,
  identity: Conn["identity"],
  malformed: object,
): Promise<ErrorResponse & { readonly request_id?: string }> {
  const [first] = await driveLine(daemon, identity, JSON.stringify(malformed), undefined, 1);
  const item = first?.item;
  if (item === undefined || !("ok" in item) || item.ok) {
    throw new Error(`a malformed request was not refused: ${first?.line}`);
  }
  return item;
}
