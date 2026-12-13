// session_dump_adjust (DR-0081 §3): what the daemon runs to adjust a dump, the
// text it hands the model, and how the run's end becomes the answer. The model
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

function dumpsDir(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccmsg-dump-adjust-"));
  roots.push(root);
  const dir = path.join(root, "dumps");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, DUMP), "Session: x\n");
  return dir;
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
  // 何を保証するか: sonnet は claude -p、hydrogen は agy -p を、dumps/ を cwd
  // にして 1 回だけ起動する。どちらも effort low で、出力先を書ける編集の
  // モードを付け、それ以外の指定は付けない (DR-0081 §3)。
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
  ])("runs %s once in dumps/ with the edit mode", async (model, argvOf) => {
    const dir = dumpsDir();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(deps, { dumpsDir: dir, file: DUMP, prompt: "要約して", model });
    const output = path.join(dir, adjustedDumpFileName(DUMP, new Date(NOW)));
    expect(out).toEqual({ ok: true, path: output });
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (call === undefined) throw new Error("no run");
    expect(call.cwd).toBe(dir);
    expect(call.deadline).toBe(NOW + DUMP_ADJUST_TIMEOUT_MS);
    expect(call.argv).toEqual(argvOf(dumpAdjustPrompt(path.join(dir, DUMP), output, "要約して")));
  });

  // Exit 0 says only that claude ended; the answer is the file. A run that
  // never wrote it (refused, or the model misread) must not be reported done.
  test("is a failure when the run exits 0 without writing the output", async () => {
    const dir = dumpsDir();
    const { deps } = fakeDeps(EXIT_0, { writes: false });
    const out = await runDumpAdjust(deps, {
      dumpsDir: dir,
      file: DUMP,
      prompt: "要約して",
      model: "sonnet",
    });
    expect(out).toEqual({
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: "the model did not write the output: done",
    });
  });

  test("carries the exit code and stderr's gist of a failed run", async () => {
    const dir = dumpsDir();
    const { deps } = fakeDeps({ kind: "exited", code: 1, stdout: "", stderr: "boom\n" });
    const out = await runDumpAdjust(deps, {
      dumpsDir: dir,
      file: DUMP,
      prompt: "x",
      model: "sonnet",
    });
    expect(out).toEqual({
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: "claude -p exited 1: boom",
    });
  });

  test("reports a run stopped at its deadline as dump_adjust_timeout", async () => {
    const dir = dumpsDir();
    const { deps } = fakeDeps({ kind: "timed_out" });
    const out = await runDumpAdjust(deps, {
      dumpsDir: dir,
      file: DUMP,
      prompt: "x",
      model: "sonnet",
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.dump_adjust_timeout);
  });

  // The client names a dump, never a path: anything but a bare name of a file
  // in dumps/ is refused before claude is looked for.
  test.each([["../escape.txt"], ["sub/a.txt"], [".hidden"], ["/abs/a.txt"]])(
    "refuses %p as not a dump's file name",
    async (file) => {
      const dir = dumpsDir();
      const { deps, calls } = fakeDeps(EXIT_0);
      const out = await runDumpAdjust(deps, { dumpsDir: dir, file, prompt: "x", model: "sonnet" });
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.code).toBe(ErrorCode.bad_request);
      expect(calls).toHaveLength(0);
    },
  );

  test("reports a dump that is not there as not_found", async () => {
    const dir = dumpsDir();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(deps, {
      dumpsDir: dir,
      file: "nope.txt",
      prompt: "x",
      model: "sonnet",
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.not_found);
    expect(calls).toHaveLength(0);
  });

  test("refuses a prompt of only blanks", async () => {
    const dir = dumpsDir();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(deps, {
      dumpsDir: dir,
      file: DUMP,
      prompt: " \n ",
      model: "sonnet",
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.bad_request);
    expect(calls).toHaveLength(0);
  });

  test("names agy in the msg of a failed hydrogen run", async () => {
    const dir = dumpsDir();
    const { deps } = fakeDeps({ kind: "exited", code: 3, stdout: "", stderr: "quota\n" });
    const out = await runDumpAdjust(deps, {
      dumpsDir: dir,
      file: DUMP,
      prompt: "x",
      model: "hydrogen",
    });
    expect(out).toEqual({
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: "agy -p exited 3: quota",
    });
  });

  test("reports a PATH without agy as agy_not_found for hydrogen", async () => {
    const dir = dumpsDir();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(
      { ...deps, which: (command) => (command === "agy" ? null : `/bin/${command}`) },
      { dumpsDir: dir, file: DUMP, prompt: "x", model: "hydrogen" },
    );
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe(ErrorCode.agy_not_found);
    expect(calls).toHaveLength(0);
  });

  test("reports a PATH without claude as claude_not_found", async () => {
    const dir = dumpsDir();
    const { deps, calls } = fakeDeps(EXIT_0);
    const out = await runDumpAdjust(
      { ...deps, which: () => null },
      { dumpsDir: dir, file: DUMP, prompt: "x", model: "sonnet" },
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
    const daemon = stubDaemon({ dumpAdjustDeps: deps }, root);
    fs.mkdirSync(daemon.paths.dumps, { recursive: true });
    fs.writeFileSync(path.join(daemon.paths.dumps, DUMP), "Session: x\n");
    return { daemon, calls };
  }

  test("answers with the adjusted file's path in the daemon's dumps/", async () => {
    const { daemon, calls } = daemonWithDump();
    const reply = await requestOk(daemon, USER, {
      op: "session_dump_adjust",
      request_id: "a1",
      file: DUMP,
      prompt: "要約して",
      model: "sonnet",
    });
    expect(reply.path).toBe(
      path.join(daemon.paths.dumps, adjustedDumpFileName(DUMP, new Date(NOW))),
    );
    expect(fs.readFileSync(reply.path, "utf8")).toBe("adjusted\n");
    expect(calls[0]?.cwd).toBe(path.resolve(daemon.paths.dumps));
  });

  test("runs the model the request names", async () => {
    const { daemon, calls } = daemonWithDump();
    await requestOk(daemon, USER, {
      op: "session_dump_adjust",
      request_id: "a3",
      file: DUMP,
      prompt: "要約して",
      model: "hydrogen",
    });
    expect(calls[0]?.argv[0]).toBe("/bin/agy");
  });

  test("refuses a session-role caller without running anything", async () => {
    const { daemon, calls } = daemonWithDump();
    const reply = await requestError(daemon, SESSION, {
      op: "session_dump_adjust",
      request_id: "a2",
      file: DUMP,
      prompt: "要約して",
      model: "sonnet",
    });
    expect(reply.error.code).toBe(ErrorCode.bad_request);
    expect(calls).toHaveLength(0);
  });
});
