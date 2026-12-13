// The dump dialog's two ops (DR-0081): where session_dump_file writes a dump,
// and session_dump_adjust, which rewrites a dump the daemon wrote by running a
// model once, non-interactively, with the person's prompt. The model reads the
// dump and writes the adjusted file itself, beside the dump. Pure logic split
// out of server.ts with the external effects injectable, the same division of
// labor as claude-update.ts.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type DumpAdjustModel, ErrorCode } from "@ccmsg/protocol";
import { type CommandRun, outputGist } from "./claude-update.ts";

/** Where session_dump_file writes a session's dump: the session process's
 * `$TMPDIR` (`sessionTmpdir`, when it is an absolute path), else the user's
 * temp directory. */
export function dumpDirOf(sessionTmpdir: string | undefined, userTemp: string | undefined): string {
  if (sessionTmpdir !== undefined && path.isAbsolute(sessionTmpdir)) {
    return path.resolve(sessionTmpdir);
  }
  return userTemp ?? os.tmpdir();
}

/** The commands a dump adjustment runs. */
export type DumpAdjustCommand = "claude" | "agy";

/** How each model the adjustment can run on is run: the command looked for
 * on the daemon's PATH and the error when it is not there. The command line
 * itself is `dumpAdjustInvocation`. */
const DUMP_ADJUST_COMMANDS = {
  sonnet: { command: "claude", notFound: ErrorCode.claude_not_found },
  hydrogen: { command: "agy", notFound: ErrorCode.agy_not_found },
} as const satisfies Record<DumpAdjustModel, { command: DumpAdjustCommand; notFound: ErrorCode }>;

/** How long one adjustment may run before it is stopped and answered with
 * dump_adjust_timeout. A long dump is read in several Read calls and written
 * back whole, so this is minutes, not seconds. */
export const DUMP_ADJUST_TIMEOUT_MS = 900_000;

export interface DumpAdjustDeps {
  /** The `command` the daemon's PATH names, or null when it names none. */
  which(command: DumpAdjustCommand): string | null;
  /** Run `argv` in `cwd`, writing `stdin` to its stdin and closing it
   * (closed from the start when undefined), stopping it once `deadline`
   * (epoch ms) passes. */
  run(
    argv: readonly string[],
    stdin: string | undefined,
    cwd: string,
    deadline: number,
  ): Promise<CommandRun>;
  now(): number;
}

export type DumpAdjustOutcome =
  | { ok: true; path: string; bytes: number }
  | { ok: false; code: ErrorCode; msg: string };

/** What the model is told: kawaz's wording (DR-0081 §4), the two absolute
 * paths, then the person's prompt as written. */
export function dumpAdjustPrompt(input: string, output: string, prompt: string): string {
  return [
    `input: ${input}`,
    `output: ${output}`,
    "inputを次のプロンプトに従ってoutputに書き出してください。",
    "--- プロンプト ---",
    prompt,
  ].join("\n");
}

/** How `model` is run, `cmd` being its command's path: the command line,
 * and the text written to its stdin (then closed), or undefined for a closed
 * stdin. Both are a plain one-shot `-p` run at effort low (a cheap, quick
 * model: the job is rewriting text by an instruction, not reasoning about it).
 * With the dump's directory as the cwd, the edit mode lets the model write its
 * output there without asking (nobody is there to answer): claude's
 * `acceptEdits`, agy's `accept-edits`. claude reads the text from stdin, so
 * the process list does not carry it, and keeps no session of the run. agy
 * takes the effort in the model name, and its `-p` takes the text only as its
 * argument (an empty `-p` with the text on stdin is refused as an empty
 * prompt). */
export function dumpAdjustInvocation(
  model: DumpAdjustModel,
  cmd: string,
  text: string,
): { argv: string[]; stdin: string | undefined } {
  switch (model) {
    case "sonnet":
      return {
        argv: [
          cmd,
          "-p",
          "--model",
          "sonnet",
          "--effort",
          "low",
          "--permission-mode",
          "acceptEdits",
          "--no-session-persistence",
        ],
        stdin: text,
      };
    case "hydrogen":
      return {
        argv: [cmd, "-p", text, "--model", "gemini-4-hydrogen-low", "--mode", "accept-edits"],
        stdin: undefined,
      };
  }
}

/** The adjusted file's name: the dump's name with `-adjusted-<local time>`
 * before its extension, so it sorts beside its dump and a second adjustment
 * of the same dump does not overwrite the first. */
export function adjustedDumpFileName(dumpName: string, at: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  const ext = path.extname(dumpName);
  return `${dumpName.slice(0, dumpName.length - ext.length)}-adjusted-${stamp}${ext}`;
}

/** Adjust the dump at `dump` by `prompt` on `model`. Only a dump the daemon
 * wrote (a key of `written`, the paths session_dump_file answered, each to
 * the sid it dumped) is taken. */
export async function runDumpAdjust(
  deps: DumpAdjustDeps,
  req: {
    dump: string;
    written: ReadonlyMap<string, string>;
    prompt: string;
    model: DumpAdjustModel;
  },
): Promise<DumpAdjustOutcome> {
  if (req.prompt.trim() === "") {
    return { ok: false, code: ErrorCode.bad_request, msg: "prompt is empty" };
  }
  if (!req.written.has(req.dump)) {
    return {
      ok: false,
      code: ErrorCode.not_found,
      msg: `not a dump this daemon wrote: ${req.dump}`,
    };
  }
  if (!fs.statSync(req.dump, { throwIfNoEntry: false })?.isFile()) {
    return { ok: false, code: ErrorCode.not_found, msg: `the dump is gone: ${req.dump}` };
  }
  const { command, notFound } = DUMP_ADJUST_COMMANDS[req.model];
  const cmd = deps.which(command);
  if (cmd === null) {
    return { ok: false, code: notFound, msg: `${command} is not on the daemon's PATH` };
  }
  const dir = path.dirname(req.dump);
  const output = path.join(
    dir,
    adjustedDumpFileName(path.basename(req.dump), new Date(deps.now())),
  );
  const { argv, stdin } = dumpAdjustInvocation(
    req.model,
    cmd,
    dumpAdjustPrompt(req.dump, output, req.prompt),
  );
  const run = await deps.run(argv, stdin, dir, deps.now() + DUMP_ADJUST_TIMEOUT_MS);
  if (run.kind === "timed_out") {
    return {
      ok: false,
      code: ErrorCode.dump_adjust_timeout,
      msg: `the model did not finish within ${DUMP_ADJUST_TIMEOUT_MS / 1000} s and was stopped`,
    };
  }
  if (run.code !== 0) {
    const gist = outputGist(run.stderr) || outputGist(run.stdout);
    return {
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: `${command} -p exited ${run.code}${gist !== "" ? `: ${gist}` : ""}`,
    };
  }
  const written = fs.statSync(output, { throwIfNoEntry: false });
  if (!written?.isFile()) {
    const gist = outputGist(run.stdout);
    return {
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: `the model did not write the output${gist !== "" ? `: ${gist}` : ""}`,
    };
  }
  return { ok: true, path: output, bytes: written.size };
}
