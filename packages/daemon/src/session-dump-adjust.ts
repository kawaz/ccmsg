// session_dump_adjust (DR-0081 §3): rewrite a dump the daemon wrote by running
// a model once, non-interactively, with the person's prompt. The model reads
// the dump and writes the adjusted file itself, both in the daemon's dumps/.
// Pure logic split out of server.ts with the external effects injectable, the
// same division of labor as claude-update.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { ErrorCode } from "@ccmsg/protocol";
import { type CommandRun, outputGist } from "./claude-update.ts";

/** The model and effort the adjustment runs on: the one place to change
 * them. A cheap, quick model, since the job is rewriting text by an
 * instruction, not reasoning about it. */
export const DUMP_ADJUST_MODEL = { model: "sonnet", effort: "low" } as const;

/** How long one adjustment may run before it is stopped and answered with
 * dump_adjust_timeout. A long dump is read in several Read calls and written
 * back whole, so this is minutes, not seconds. */
export const DUMP_ADJUST_TIMEOUT_MS = 900_000;

export interface DumpAdjustDeps {
  /** The `claude` the daemon's PATH names, or null when it names none. */
  which(): string | null;
  /** Run `argv` in `cwd` with stdin closed, stopping it once `deadline`
   * (epoch ms) passes. */
  run(argv: readonly string[], cwd: string, deadline: number): Promise<CommandRun>;
  now(): number;
}

export type DumpAdjustOutcome =
  | { ok: true; path: string }
  | { ok: false; code: ErrorCode; msg: string };

/** What the model is told: kawaz's wording (DR-0081 §3), the two absolute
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

/** The command line. `--safe-mode` keeps the person's plugins and hooks out of
 * the run (the ccmsg plugin would otherwise register it as one more session),
 * `--tools` leaves the model only the two file tools the job needs, and
 * `acceptEdits` with the dumps/ directory as the cwd lets it write there and
 * nowhere else without asking; anything that would ask is refused
 * (`--permission-prompts none`), since nobody is there to answer. The run is
 * not kept as a session (`--no-session-persistence`). */
export function dumpAdjustArgv(claude: string, text: string): string[] {
  return [
    claude,
    "-p",
    text,
    "--model",
    DUMP_ADJUST_MODEL.model,
    "--effort",
    DUMP_ADJUST_MODEL.effort,
    "--safe-mode",
    "--permission-mode",
    "acceptEdits",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--tools",
    "Read,Write",
  ];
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

/** Whether `file` names a file directly inside dumps/: a bare name (no
 * directory part, not a dot name). */
function isBareName(file: string): boolean {
  return path.basename(file) === file && !file.startsWith(".");
}

/** Adjust dump `file` (a name inside `dumpsDir`) by `prompt`. */
export async function runDumpAdjust(
  deps: DumpAdjustDeps,
  req: { dumpsDir: string; file: string; prompt: string },
): Promise<DumpAdjustOutcome> {
  if (!isBareName(req.file)) {
    return { ok: false, code: ErrorCode.bad_request, msg: "file must be a dump's file name" };
  }
  if (req.prompt.trim() === "") {
    return { ok: false, code: ErrorCode.bad_request, msg: "prompt is empty" };
  }
  const dir = path.resolve(req.dumpsDir);
  const input = path.join(dir, req.file);
  if (!fs.statSync(input, { throwIfNoEntry: false })?.isFile()) {
    return { ok: false, code: ErrorCode.not_found, msg: `no dump named ${req.file}` };
  }
  const claude = deps.which();
  if (claude === null) {
    return {
      ok: false,
      code: ErrorCode.claude_not_found,
      msg: "claude is not on the daemon's PATH",
    };
  }
  const output = path.join(dir, adjustedDumpFileName(req.file, new Date(deps.now())));
  const run = await deps.run(
    dumpAdjustArgv(claude, dumpAdjustPrompt(input, output, req.prompt)),
    dir,
    deps.now() + DUMP_ADJUST_TIMEOUT_MS,
  );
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
      msg: `claude -p exited ${run.code}${gist !== "" ? `: ${gist}` : ""}`,
    };
  }
  if (!fs.statSync(output, { throwIfNoEntry: false })?.isFile()) {
    const gist = outputGist(run.stdout);
    return {
      ok: false,
      code: ErrorCode.dump_adjust_failed,
      msg: `the model did not write the output${gist !== "" ? `: ${gist}` : ""}`,
    };
  }
  return { ok: true, path: output };
}
