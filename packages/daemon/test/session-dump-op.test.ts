// session_dump_file op contract: the role guard, the reply carrying the
// written path, and the sid-not-found classification the
// webui branches on. The op writes a real file into a real directory standing
// in for the session's TMPDIR — stubbing the write would leave the one thing
// the op exists for untested.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ErrorCode } from "@ccmsg/protocol";
import type { Conn, Daemon } from "../src/server.ts";
import { requestError, requestOk, requestRefusal, stubDaemon } from "./drive-request.ts";
import { line, userContentRow } from "../../protocol/test/transcript-rows.ts";

const SID = "11111111-2222-4333-8444-555555555555";
const RECORD_1 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee01";
const RECORD_2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee02";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A daemon whose data dir is disposable, optionally with `SID` connected and
 * carrying a one-line transcript. The connected route is what the test can
 * inject: the historical route reads `$HOME/.claude*`, which bun's
 * `os.homedir()` resolves from the passwd database rather than the
 * environment, so it cannot be pointed at a fixture in-process. */
function daemonWith(opts: { transcript: boolean }): { daemon: Daemon; tmpdir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-dump-op-"));
  roots.push(root);
  const sessions: Daemon["sessions"] = new Map();
  if (opts.transcript) {
    const file = path.join(root, `${SID}.jsonl`);
    fs.writeFileSync(
      file,
      [
        { timestamp: "2026-07-20T00:00:00Z", uuid: RECORD_1, content: "hello" },
        { timestamp: "2026-07-20T00:00:01Z", uuid: RECORD_2, content: "second" },
      ]
        .map((r) => line(userContentRow(r.content, { timestamp: r.timestamp, uuid: r.uuid })))
        .join("\n") + "\n",
    );
    sessions.set(SID, {
      meta: { sid: SID, cwd: "", transcript_path: file },
      connectedAt: new Date().toISOString(),
    });
  }
  // The session process's TMPDIR, as the daemon reads it from the process.
  const tmpdir = path.join(root, "session-tmp");
  fs.mkdirSync(tmpdir);
  const daemon = stubDaemon({ sessions, sessionTmpdir: async () => tmpdir }, root);
  return { daemon, tmpdir };
}

const USER: Conn["identity"] = { role: "user" };
const SESSION: Conn["identity"] = {
  role: "session",
  sid: "s1",
  cwd: "",
};

describe("session_dump_file op", () => {
  test("answers with the absolute path of the written text dump", async () => {
    const { daemon, tmpdir } = daemonWith({ transcript: true });
    const reply = await requestOk(daemon, USER, {
      op: "session_dump_file",
      request_id: "q1",
      sid: SID,
    });
    expect(reply.ok).toBe(true);
    // The path is what the caller hands to another session, so it must be
    // absolute, in the session's TMPDIR, and actually readable.
    expect(path.isAbsolute(reply.path)).toBe(true);
    expect(path.dirname(reply.path)).toBe(tmpdir);
    expect(path.basename(reply.path).startsWith(`${SID}-`)).toBe(true);
    // Text, not jsonl: a successor session reads this file directly instead
    // of parsing it as structured data.
    expect(path.basename(reply.path).endsWith(".txt")).toBe(true);
    const written = fs.readFileSync(reply.path, "utf8");
    expect(written).toContain(`Session: ${SID}`);
    expect(written).toContain("[+0ms user user→self]\nhello");
    expect(reply.bytes).toBe(Buffer.byteLength(written));
    // The one input session_dump_adjust takes, with the sid it dumped.
    expect([...daemon.writtenDumps]).toEqual([[reply.path, SID]]);
  });

  // 何を保証するか: daemon が書いた dump は、セッションの root の外 (ここでは
  // cwd の無いセッション) にあっても、その sid の fs_read_external で読める
  // (DR-0024 §4.3)。別の sid と、同じ置き場の daemon が書いていないファイルは
  // 今までどおり path_forbidden。
  test("grants the dumped sid, and only it, a read of the written dump", async () => {
    const { daemon, tmpdir } = daemonWith({ transcript: true });
    const reply = await requestOk(daemon, USER, {
      op: "session_dump_file",
      request_id: "g1",
      sid: SID,
    });
    const read = await requestOk(daemon, USER, {
      op: "fs_read_external",
      request_id: "g2",
      sid: SID,
      path: reply.path,
    });
    expect(read.content).toContain(`Session: ${SID}`);

    const beside = path.join(tmpdir, "beside.txt");
    fs.writeFileSync(beside, "not written by the daemon\n");
    const refused = await requestError(daemon, USER, {
      op: "fs_read_external",
      request_id: "g3",
      sid: SID,
      path: beside,
    });
    expect(refused.error.code).toBe(ErrorCode.path_forbidden);

    const otherSid = "99999999-2222-4333-8444-555555555555";
    expect(daemon.sessionStatus.writtenFiles.get(otherSid)).toBeUndefined();
    expect([...(daemon.sessionStatus.writtenFiles.get(SID) ?? [])]).toEqual([
      fs.realpathSync(reply.path),
    ]);
  });

  // The dump is the whole session's contents; a session-role peer asking for
  // another session's would be reading past its own boundary.
  test("refuses a session-role caller before doing any work", async () => {
    const { daemon, tmpdir } = daemonWith({ transcript: true });
    const reply = await requestError(daemon, SESSION, {
      op: "session_dump_file",
      request_id: "q2",
      sid: SID,
    });
    expect(reply.ok).toBe(false);
    expect(reply.error.code).toBe(ErrorCode.bad_request);
    expect(fs.readdirSync(tmpdir)).toEqual([]);
    expect(daemon.writtenDumps.size).toBe(0);
    expect(daemon.sessionStatus.writtenFiles.size).toBe(0);
  });

  // "pick another session" is the fix, so it must not read as a daemon fault.
  test("reports an unresolvable sid as session_not_found", async () => {
    const { daemon } = daemonWith({ transcript: false });
    const reply = await requestError(daemon, USER, {
      op: "session_dump_file",
      request_id: "q3",
      sid: SID,
    });
    expect(reply.ok).toBe(false);
    expect(reply.error.code).toBe(ErrorCode.session_not_found);
  });

  // The wire fields exist so the webui can dump "from this message on" using a
  // uuid it already displays; a bound that never reached dumpSession would
  // look identical to a full dump.
  test("passes a record-uuid bound through to the dump", async () => {
    const { daemon } = daemonWith({ transcript: true });
    const reply = await requestOk(daemon, USER, {
      op: "session_dump_file",
      request_id: "q5",
      sid: SID,
      since: RECORD_2,
    });
    expect(reply.ok).toBe(true);
    const written = fs.readFileSync(reply.path, "utf8");
    expect(written).toContain("second");
    expect(written).not.toContain("hello");
  });

  // The dump dialog's 「ここまで」 is this bound: the selected record and
  // everything before it.
  test("passes a record-uuid upper bound through to the dump", async () => {
    const { daemon } = daemonWith({ transcript: true });
    const reply = await requestOk(daemon, USER, {
      op: "session_dump_file",
      request_id: "q7",
      sid: SID,
      until: RECORD_1,
    });
    const written = fs.readFileSync(reply.path, "utf8");
    expect(written).toContain("hello");
    expect(written).not.toContain("second");
  });

  test("reports a uuid this session never recorded as an error event", async () => {
    const { daemon } = daemonWith({ transcript: true });
    const reply = await requestError(daemon, USER, {
      op: "session_dump_file",
      request_id: "q6",
      sid: SID,
      since: "ffffffff-ffff-4fff-8fff-ffffffffffff",
    });
    expect(reply.ok).toBe(false);
    expect(reply.error.msg).toContain("not found in this session's transcript");
  });

  test("requires a request_id, like every other op", async () => {
    const { daemon } = daemonWith({ transcript: true });
    const reply = await requestRefusal(daemon, USER, { op: "session_dump_file", sid: SID });
    expect(reply.ok).toBe(false);
    expect(reply.error.code).toBe(ErrorCode.bad_request);
  });
});
