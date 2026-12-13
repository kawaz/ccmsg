// What the Timeline's dump dialog puts on the wire (session-dump-action.ts).
// The daemon distinguishes an absent field from a false one — absent
// `since`/`until` mean no cut, absent `no_thinking`/`no_agent` mean "keep it"
// — so these tests pin field *presence*, not just values.
import { describe, expect, test } from "bun:test";
import {
  adjustPromptOf,
  dumpFileName,
  dumpRanges,
  sessionDumpRequest,
} from "../src/client/session-dump-action.ts";

const SID = "11111111-2222-4333-8444-555555555555";
const RECORD = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee01";
const off = { noThinking: false, noAgent: false };

describe("sessionDumpRequest", () => {
  test("すべて asks for the whole session, with no bound at all", () => {
    const req = sessionDumpRequest({ sid: SID, position: RECORD, range: "all", ...off });
    expect(req).toEqual({ sid: SID });
    // Not `since: undefined`: the fields have to be absent, since the op reads
    // any present bound as a cut.
    expect("since" in req).toBe(false);
    expect("until" in req).toBe(false);
  });

  test("ここから makes the selected record the since bound", () => {
    expect(sessionDumpRequest({ sid: SID, position: RECORD, range: "since", ...off })).toEqual({
      sid: SID,
      since: RECORD,
    });
  });

  test("ここまで makes the selected record the until bound", () => {
    expect(sessionDumpRequest({ sid: SID, position: RECORD, range: "until", ...off })).toEqual({
      sid: SID,
      until: RECORD,
    });
  });

  test("with nothing selected a cut falls back to the whole session", () => {
    expect(sessionDumpRequest({ sid: SID, position: "head", range: "since", ...off })).toEqual({
      sid: SID,
    });
    expect(sessionDumpRequest({ sid: SID, position: "head", range: "until", ...off })).toEqual({
      sid: SID,
    });
  });

  test("unchecked 除外 boxes send nothing at all", () => {
    const req = sessionDumpRequest({ sid: SID, position: "head", range: "all", ...off });
    expect("no_thinking" in req).toBe(false);
    expect("no_agent" in req).toBe(false);
  });

  test("checked 除外 boxes ride along with the bound", () => {
    expect(
      sessionDumpRequest({
        sid: SID,
        position: RECORD,
        range: "since",
        noThinking: true,
        noAgent: true,
      }),
    ).toEqual({ sid: SID, since: RECORD, no_thinking: true, no_agent: true });
  });
});

describe("dumpRanges", () => {
  // The radios the dialog enables follow this, so it must agree with what
  // sessionDumpRequest sends for each.
  test("offers the cuts only when a record is selected", () => {
    expect(dumpRanges("head")).toEqual(["all"]);
    expect(dumpRanges(RECORD)).toEqual(["all", "until", "since"]);
  });
});

describe("adjustPromptOf", () => {
  test("is null for blanks, so only the dump is written", () => {
    expect(adjustPromptOf("")).toBeNull();
    expect(adjustPromptOf(" \n\t")).toBeNull();
  });

  test("keeps a prompt as written", () => {
    expect(adjustPromptOf("  要約して\n")).toBe("  要約して\n");
  });
});

describe("dumpFileName", () => {
  test("is the base name of the answered path", () => {
    expect(dumpFileName("/d/dumps/a-20261213-120000.txt")).toBe("a-20261213-120000.txt");
  });
});
