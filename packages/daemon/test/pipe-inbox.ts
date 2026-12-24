// A live run as the daemon holds it once its module's pipe named it
// (sidecar-runs.ts), with the pipe stood in for by a function: for the tests
// of what the daemon asks of a session's runs, which stub the runs.
import {
  CCMSG_PLUGIN,
  jsonText,
  ModuleRequestEventSchema,
  parseWith,
  type SidecarRequest,
  SidecarRequestSchema,
} from "@ccmsg/protocol";
import type { SidecarRun } from "../src/sidecar-runs.ts";

const PushTextSchema = jsonText(ModuleRequestEventSchema);
const RequestTextSchema = jsonText(SidecarRequestSchema);

/** A request line a stood-in pipe was handed, read as the request it must
 * be. */
export function requestIn(line: string): SidecarRequest {
  const read = parseWith(RequestTextSchema, line);
  if (!read.ok) throw new Error(`not a module request: ${read.failure.summary}`);
  return read.value;
}

/** What a stood-in pipe does with a request the daemon writes on it: `line`
 * is the request as the module reads it out of the push (one JSON line),
 * `via` the pipe to answer on (SidecarReplies.take). False is a pipe that
 * took nothing (its connection gone). */
export type PipeWrite = (line: string, via: object) => boolean;

/** A live run `runId` of session `sid` whose pipe is `write`. */
export function runOnPipe(
  sid: string,
  runId: string,
  write: PipeWrite,
  extra: Partial<SidecarRun> = {},
): SidecarRun {
  const via = {};
  return {
    sid,
    runId,
    startedAt: 1,
    pid: 1,
    ccmsgPlugin: CCMSG_PLUGIN,
    to: {
      via,
      name: `${sid}.${runId} pipe`,
      write: (pushed) => {
        const read = parseWith(PushTextSchema, pushed);
        if (!read.ok) throw new Error(`not a module_request: ${read.failure.summary}`);
        return write(`${JSON.stringify(read.value.request)}\n`, via);
      },
    },
    ...extra,
  };
}
