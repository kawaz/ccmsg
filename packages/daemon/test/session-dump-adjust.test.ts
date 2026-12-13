// The dump dialog's ops (DR-0081): where a dump is written, what the daemon
// runs to adjust a dump, the text it hands the model, and how the run's end
// becomes the answer. The model
// is never called: the run is a fake that records its argv and cwd and, where a
// test needs it, writes the output file the way the model would.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ErrorCode } from "@ccmsg/protocol";
import type { CommandRun } from "../src/claude-update.ts";
import {
  adjustedDumpFileName,
  DUMP_ADJUST_TIMEOUT_MS,
  dumpAdjustPrompt,
  dumpDirOf,
  runDumpAdjust,
  type DumpAdjustDeps,
} from "../src/session-dump-adjust.ts";
import type { Conn } from "../src/server.ts";
import { requestError, requestOk, stubDaemon } from "./drive-request.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const DUMP = "11111111-2222-4333-8444-555555555555-20261213-120000.txt";
const NOW = new Date(2026, 11, 13, 12, 5, 0).getTime();

/** A directory holding one dump, standing in for a session's TMPDIR; the
 * dump's path and the set of written dumps that holds it. */
function writtenDump(): { dir: string; dump: string; written: Set<string> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-dump-adjust-"));
  roots.push(dir);
  const dump = path.join(dir, DUMP);
  fs.writeFileSync(dump, "Session: x\n");
  return { dir, dump, written: new Set([dump]) };
}

interface Call {
  argv: readonly string[];
  cwd: string;
  deadline: number;
}

/** A host whose `claude` is `/bin/claude` and `agy` is `/bin/agy`, and whose
 * run answers `end`; with `writes`, the run writes the output file the prompt
 * names first. */
function fakeDeps(end: CommandRun, opts: { writes: boolean } = { writes: true }) {
  const calls: Call[] = [];
  const deps: DumpAdjustDeps = {
    which: (command) => `/bin/${command}`,
    run: async (argv, cwd, deadline) => {
      calls.push({ argv, cwd, deadline });
      const output = /^output: (.*)$/m.exec(argv[2] ?? "")?.[1];
      if (opts.writes && output !== undefined) fs.writeFileSync(output, "adjusted\n");
      return end;
    },
    now: () => NOW,
  };
  return { deps, calls };
}

const EXIT_0: CommandRun = { kind: "exited", code: 0, stdout: "done", stderr: "" };

describe("dumpDirOf", () => {
  test("is the session's TMPDIR when it is an absolute path", () => {
    expect(dumpDirOf("/s/tmp.local/sid/", "/u/T")).toBe("/s/tmp.local/sid");
  });

  test.each([[undefined], ["relative/tmp"]])(
    "falls back to the user's temp directory for a session TMPDIR of %p",
    (tmpdir) => {
      expect(dumpDirOf(tmpdir, "/u/T")).toBe("/u/T");
    },
  );

  test("falls back to the OS temp directory when there is no user temp directory", () => {
    expect(dumpDirOf(undefined, undefined)).toBe(os.tmpdir());
  });
});

describe("dumpAdjustPrompt", () => {
  test("is kawaz's wording with the two paths and the prompt as written", () => {
    expect(dumpAdjustPrompt("/d/in.txt", "/d/out.txt", "要約して\n短く")).toBe(
      [
        "input: /d/in.txt",
        "output: /d/out.txt",
        "inputを次のプロンプトに従ってoutputに書き出してください。",
        "--- プロンプト ---",
        "要約して\n短く",
      ].join("\n"),
    );
  });
});

describe("adjustedDumpFileName", () => {
  test("puts -adjusted-<local time> before the extension", () => {
    expect(adjustedDumpFileName("abc-20261213-120000.txt", new Date(NOW))).toBe(
      "abc-20261213-120000-adjusted-20261213-120500.txt",
    );
  });
});

describe("runDumpAdjust", () => {
  // 何を保証するか: sonnet は claude -p、hydrogen は agy -p を、dump の
  // ディレクトリを cwd にして 1 回だけ起動する。どちらも effort low で、出力先を
  // 書ける編集のモードを付け、それ以外の指定は付けない (DR-0081 §4)。
  test.each([
    [
      "sonnet" as const,
      (text: string) => [
        "/bin/claude",
        "-p",
        text,
        "--model",
        "sonnet",
        "--effort",
        "low",
        "--permission-mode",
        "acceptEdits",
        "--no-session-persistence",
      ],
    ],
    [
      "hydrogen" as const,
      (text: string) => [
        "/bin/agy",
        "-p",
        text,
        "--model",
        "gemini-4-hydrogen-low",
        "--mode",
        "accept-edits",
      ],
    ],
  ])("runs %s once in the dump's directory with the edit mode", async (model, argvOf) => {
    const { dir, dump, written } = writtenDump();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(deps, { dump, written, prompt: "要約して", model });
    const output = path.join(dir, adjustedDumpFileName(DUMP, new Date(NOW)));
    expect(out).toEqual({ ok: true, path: output, bytes: Buffer.byteLength("adjusted\n") });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (call === undefined) throw new Error("no run");
    expect(call.cwd).toBe(dir);
    expect(call.deadline).toBe(NOW + DUMP_ADJUST_TIMEOUT_MS);
    expect(call.argv).toEqual(argvOf(dumpAdjustPrompt(dump, output, "要約して")));
  });

  // Exit 0 says only that the command ended; the answer is the file. A run
  // that never wrote it (refused, or the model misread) must not be reported
  // done.
  test("is a failure when the run exits 0 without writing the output", async () => {
    const { dump, written } = writtenDump();
    const { deps } = fakeDeps(EXIT_0, { writes: false });
    const out = await runDumpAdjust(deps, { dump, written, prompt: "要約して", model: "sonnet" });
    expect(out).toEqual({
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: "the model did not write the output: done",
    });
  });

  test("carries the command, exit code and stderr's gist of a failed run", async () => {
    const { dump, written } = writtenDump();
    const { deps } = fakeDeps({ kind: "exited", code: 1, stdout: "", stderr: "boom\n" });
    const out = await runDumpAdjust(deps, { dump, written, prompt: "x", model: "sonnet" });
    expect(out).toEqual({
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: "claude -p exited 1: boom",
    });
  });

  test("names agy in the msg of a failed hydrogen run", async () => {
    const { dump, written } = writtenDump();
    const { deps } = fakeDeps({ kind: "exited", code: 3, stdout: "", stderr: "quota\n" });
    const out = await runDumpAdjust(deps, { dump, written, prompt: "x", model: "hydrogen" });
    expect(out).toEqual({
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: "agy -p exited 3: quota",
    });
  });

  test("reports a run stopped at its deadline as dump_adjust_timeout", async () => {
    const { dump, written } = writtenDump();
    const { deps } = fakeDeps({ kind: "timed_out" });
    const out = await runDumpAdjust(deps, { dump, written, prompt: "x", model: "sonnet" });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.dump_adjust_timeout);
  });

  // 何を保証するか: 入力は daemon が書いた dump だけ。daemon が書いていない
  // ファイル (同じディレクトリにある別のファイルを含む) は、存在しても読ませない。
  test("refuses a file the daemon did not write, even one beside a dump", async () => {
    const { dir, written } = writtenDump();
    const other = path.join(dir, "other.txt");
    fs.writeFileSync(other, "secret\n");
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(deps, { dump: other, written, prompt: "x", model: "sonnet" });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.not_found);
    expect(calls).toHaveLength(0);
  });

  test("reports a written dump that is gone as not_found", async () => {
    const { dump, written } = writtenDump();
    fs.rmSync(dump);
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(deps, { dump, written, prompt: "x", model: "sonnet" });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.not_found);
    expect(calls).toHaveLength(0);
  });

  test("refuses a prompt of only blanks", async () => {
    const { dump, written } = writtenDump();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(deps, { dump, written, prompt: " \n ", model: "sonnet" });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.bad_request);
    expect(calls).toHaveLength(0);
  });

  test("reports a PATH without agy as agy_not_found for hydrogen", async () => {
    const { dump, written } = writtenDump();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(
      { ...deps, which: (command) => (command === "agy" ? null : `/bin/${command}`) },
      { dump, written, prompt: "x", model: "hydrogen" },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.agy_not_found);
    expect(calls).toHaveLength(0);
  });

  test("reports a PATH without claude as claude_not_found", async () => {
    const { dump, written } = writtenDump();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(
      { ...deps, which: () => null },
      { dump, written, prompt: "x", model: "sonnet" },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.claude_not_found);
    expect(calls).toHaveLength(0);
  });
});

describe("session_dump_adjust op", () => {
  const USER: Conn["identity"] = { role: "user" };
  const SESSION: Conn["identity"] = { role: "session", sid: "s1", cwd: "" };

  function daemonWithDump() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-dump-adjust-op-"));
    roots.push(root);
    const { deps, calls } = fakeDeps(EXIT_0);
    const dump = path.join(root, DUMP);
    fs.writeFileSync(dump, "Session: x\n");
    const daemon = stubDaemon({ dumpAdjustDeps: deps, writtenDumps: new Set([dump]) }, root);
    return { daemon, calls, root, dump };
  }

  test("answers with the adjusted file's path and size beside the dump", async () => {
    const { daemon, calls, root, dump } = daemonWithDump();
    const reply = await requestOk(daemon, USER, {
      op: "session_dump_adjust",
      request_id: "a1",
      path: dump,
      prompt: "要約して",
      model: "sonnet",
    });
    expect(reply.path).toBe(path.join(root, adjustedDumpFileName(DUMP, new Date(NOW))));
    expect(fs.readFileSync(reply.path, "utf8")).toBe("adjusted\n");
    expect(reply.bytes).toBe(Buffer.byteLength("adjusted\n"));
    expect(calls[0]?.cwd).toBe(root);
  });

  test("runs the model the request names", async () => {
    const { daemon, calls, dump } = daemonWithDump();
    await requestOk(daemon, USER, {
      op: "session_dump_adjust",
      request_id: "a3",
      path: dump,
      prompt: "要約して",
      model: "hydrogen",
    });
    expect(calls[0]?.argv[0]).toBe("/bin/agy");
  });

  test("refuses a session-role caller without running anything", async () => {
    const { daemon, calls, dump } = daemonWithDump();
    const reply = await requestError(daemon, SESSION, {
      op: "session_dump_adjust",
      request_id: "a2",
      path: dump,
      prompt: "要約して",
      model: "sonnet",
    });
    expect(reply.error.code).toBe(ErrorCode.bad_request);
    expect(calls).toHaveLength(0);
  });
});
