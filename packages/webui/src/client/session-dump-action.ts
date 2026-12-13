// What the Timeline's dump dialog asks the daemon for (DR-0081).
//
// The dialog's choices map to which fields the request has. The daemon reads
// an absent `since`/`until` as "no cut on that side" and an absent
// `no_thinking`/`no_agent` as "keep it", so a field sent with a falsy value is
// not the same message as a field left off. Building the request here keeps
// that mapping out of the component and under test (DR-0005 §1).
import type { SessionDumpFileRequest } from "@ccmsg/protocol";

/** The dialog's 範囲: the whole session, up to the selected record (it
 * included), or from it on (it included). */
export type DumpRange = "all" | "until" | "since";

/** What the dialog knows when 実行 is pressed. */
export interface DumpActionInput {
  sid: string;
  /** The Timeline's selected position: a record uuid, or "head" when nothing
   * is selected — the same value the URL carries. Unlike fork, an off-chain
   * record is still a valid choice: a dump cuts the transcript by record
   * position and never asks `--resume` to reconstruct anything. */
  position: string;
  range: DumpRange;
  noThinking: boolean;
  noAgent: boolean;
}

/** The ranges the dialog offers for `position`: a cut needs a selected
 * record, so with none only the whole session is offered. */
export function dumpRanges(position: string): readonly DumpRange[] {
  return position === "head" ? ["all"] : ["all", "until", "since"];
}

/** The wire request for one press. A range that needs a record falls back to
 * the whole session when nothing is selected, as the dialog offers it. */
export function sessionDumpRequest(
  input: DumpActionInput,
): Omit<SessionDumpFileRequest, "op" | "request_id"> {
  const cut = input.position === "head" ? "all" : input.range;
  return {
    sid: input.sid,
    ...(cut === "since" ? { since: input.position } : {}),
    ...(cut === "until" ? { until: input.position } : {}),
    ...(input.noThinking ? { no_thinking: true } : {}),
    ...(input.noAgent ? { no_agent: true } : {}),
  };
}

/** The adjustment prompt to send, or null when the dialog's textarea holds
 * nothing but blanks (then only the dump is written). The prompt goes as
 * written: only its being empty is judged on the trimmed text. */
export function adjustPromptOf(text: string): string | null {
  return text.trim() === "" ? null : text;
}

/** The dump's file name in the daemon's dumps/, from the absolute path
 * session_dump_file answered: what session_dump_adjust names it by. */
export function dumpFileName(dumpPath: string): string {
  return dumpPath.slice(dumpPath.lastIndexOf("/") + 1);
}
