// How a session's conversation with agy (DR-0066) reads in its transcript:
// the `agy` tool's run call and what it was answered, and the response the
// daemon later appended under the mark `agyid:<agyid> から:` (§7). Pure, so
// transcript-model.ts can read these into segments and the tests can pin
// them without a DOM.
import * as v from "valibot";
import {
  AgyResultViewSchema,
  agyMark,
  isCcmsgTool,
  type JsonObject,
  jsonText,
  parseWith,
} from "@ccmsg/protocol";

/** A run call's input, read for what the Timeline shows of it. Looser than the
 * tool's own schema (protocol's agy.ts): a transcript keeps the calls of every
 * build, so `model` and `effort` are read as the text the model wrote (a full
 * model name or a family name alike), and the fields the Timeline does not
 * show are not read. */
const AgyRunInputSchema = v.looseObject({
  op: v.literal("run"),
  agyid: v.optional(v.string()),
  prompt: v.string(),
  model: v.optional(v.string()),
  effort: v.optional(v.string()),
});

/** A run call: the conversation it goes on (null when it starts one), and for
 * a new one what it starts it with. */
export interface AgyRunCall {
  agyid: string | null;
  model: string | null;
  effort: string | null;
  prompt: string;
}

/** The run a tool call makes, or null when the call is not the `agy` tool's
 * run (its status and abort, another tool, an input that does not read). */
export function agyRunCall(name: string, input: JsonObject): AgyRunCall | null {
  if (!isCcmsgTool(name, "agy")) return null;
  const read = parseWith(AgyRunInputSchema, input);
  if (!read.ok) return null;
  return {
    agyid: read.value.agyid ?? null,
    model: read.value.model ?? null,
    effort: read.value.effort ?? null,
    prompt: read.value.prompt,
  };
}

/** What the tool answers a run it took: the conversation, the request's
 * number in it, and how many requests are ahead of it (the daemon's reply
 * without its `ok`, hooks/agy.ts). */
const AgyRunAnswerTextSchema = jsonText(
  v.object({ agyid: v.string(), seq: v.number(), ahead: v.number() }),
);

/** What came of a run call: no answer yet, taken, or not taken (the tool's
 * answer is then the words of why, as it wrote them). */
export type AgyRunOutcome =
  | { kind: "pending" }
  | { kind: "taken"; agyid: string; seq: number }
  | { kind: "not-taken"; text: string };

export function agyRunOutcome(result: { text: string; isError: boolean } | null): AgyRunOutcome {
  if (result === null) return { kind: "pending" };
  const read = result.isError ? null : parseWith(AgyRunAnswerTextSchema, result.text);
  if (read?.ok) return { kind: "taken", agyid: read.value.agyid, seq: read.value.seq };
  return { kind: "not-taken", text: result.text };
}

/** One response appended into the conversation that asked (§7): its
 * conversation, and the result as the note says it. A note whose body does not
 * read as a result keeps its body, and only that. */
export interface AgyNote {
  agyid: string;
  /** The body under the mark, as written. */
  body: string;
  seq: number | null;
  status: string | null;
  response: string | null;
  error: string | null;
}

const AgyResultViewTextSchema = jsonText(AgyResultViewSchema);

/** The mark around the agyid (`agyMark`), split where the id goes. */
const MARK_HEAD = "agyid:";
const MARK_TAIL = agyMark("").slice(MARK_HEAD.length);

/** The note `text` is, or null when it is not one: its first line is the
 * mark (`agyMark`) and the rest the result as JSON. */
export function readAgyNote(text: string): AgyNote | null {
  const newline = text.indexOf("\n");
  const head = newline === -1 ? text : text.slice(0, newline);
  if (!head.startsWith(MARK_HEAD) || !head.endsWith(MARK_TAIL)) return null;
  const agyid = head.slice(MARK_HEAD.length, head.length - MARK_TAIL.length);
  if (agyid === "" || agyMark(agyid) !== head) return null;
  const body = newline === -1 ? "" : text.slice(newline + 1);
  const read = parseWith(AgyResultViewTextSchema, body);
  if (!read.ok) return { agyid, body, seq: null, status: null, response: null, error: null };
  return {
    agyid,
    body,
    seq: read.value.seq,
    status: read.value.status ?? null,
    response: read.value.response ?? null,
    error: read.value.error ?? null,
  };
}

/** The size of a response the daemon kept in a file instead of the note
 * (`output is <N> bytes, file: <path>`, §7), or null for a response that is
 * the text itself. The path is not read: the webui asks for the text by the
 * conversation and the seq. */
export function keptResponseBytes(response: string): number | null {
  const match = /^output is (\d+) bytes, file: \S/.exec(response);
  return match === null ? null : Number(match[1]);
}

/** The words a person's Timeline names conversation `agyid` by: the mark's
 * `agyid:` and the id's first 8 characters. */
export function agyName(agyid: string): string {
  return `agyid:${agyid.slice(0, 8)}`;
}

/** The text a session's main thread is woken by once a response is appended
 * (K17): the body `.` alone, in the harness's frame for a peer's message.
 * Nothing a person reads. */
const PEER_FRAME_HEAD = "Another Claude session sent a message:\n";

export function isAgyWakeText(text: string): boolean {
  if (!text.startsWith(PEER_FRAME_HEAD)) return false;
  const rest = text.slice(PEER_FRAME_HEAD.length);
  return rest === "." || rest.startsWith(".\n\n");
}
