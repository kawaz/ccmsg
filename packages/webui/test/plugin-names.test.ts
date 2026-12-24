// ccmsg の tool の呼び出しは、plugin 名が `ccmsg-v1` でも `ccmsg` でも Timeline で
// 同じ専用の表示になる。両方の名前のセッションを 1 つの webui で見るため、また
// 過去の会話の呼び出しは呼ばれた時の名前で transcript に残るため。
import { describe, expect, test } from "bun:test";
import {
  commentReplyRecordedText,
  type JsonObject,
  PERMIT_REQUESTED_TEXT,
  sendResultText,
} from "@ccmsg/protocol";
import {
  classifyBoundaryLine,
  extractCcmsgMessages,
  parseTranscriptLines,
  resolveToolResults,
  type ParsedLine,
} from "../src/client/transcript-model.ts";
import {
  assistantContentRow,
  line as jsonl,
  toolResultBlock,
  toolUseBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";
import { AGYID, agyTakenText } from "./agy-rows.ts";

const SID = "11111111-2222-4333-8444-555555555555";

describe.each(["ccmsg-v1", "ccmsg"])("a call under the plugin name %s", (plugin) => {
  /** The line of a call of `tool`, answered with `result`. */
  const called = (tool: string, input: JsonObject, result: string): ParsedLine => {
    const [call] = resolveToolResults(
      parseTranscriptLines([
        jsonl(assistantContentRow([toolUseBlock(`mcp__${plugin}__${tool}`, input, "toolu_1")])),
        jsonl(userContentRow([toolResultBlock(result, { tool_use_id: "toolu_1" })])),
      ]),
    );
    if (call === undefined) throw new Error("the call has no line");
    return call;
  };

  test("say is the bubble of what was said", () => {
    expect(classifyBoundaryLine(called("say", { text: "終わった" }, "ok"))).toEqual({
      kind: "say",
      text: "終わった",
      toolUseId: "toolu_1",
    });
  });

  test("permit is the bubble of the request", () => {
    const input = { blocked: "b", commands: [{ command: "ls" }], voice: "許可をお願いします。" };
    expect(classifyBoundaryLine(called("permit", input, PERMIT_REQUESTED_TEXT))).toMatchObject({
      kind: "permit",
      toolUseId: "toolu_1",
      permit: { blocked: "b", commands: [{ command: "ls" }] },
    });
  });

  test("comment_reply is the bubble of the reply", () => {
    const recorded = commentReplyRecordedText("c7k2p", "ここは?", "c8m1t");
    expect(
      classifyBoundaryLine(called("comment_reply", { cid: "c7k2p", body: "答え" }, recorded)),
    ).toEqual({
      kind: "comment-reply",
      toolUseId: "toolu_1",
      cid: "c8m1t",
      replyTo: "c7k2p",
      body: "答え",
    });
  });

  test("send is the sent message", () => {
    const result = sendResultText([{ sid: SID, outcome: "delivered" }]);
    expect(
      extractCcmsgMessages(called("send", { session_id: SID, text: "こんにちは" }, result)),
    ).toMatchObject([{ to: [SID], msg: "こんにちは", direct: { verb: "send", status: "sent" } }]);
  });

  test("agy is the run of the conversation", () => {
    const line = called("agy", { op: "run", agyid: AGYID, prompt: "続き" }, agyTakenText(AGYID, 2));
    expect(line.kind === "turn" ? line.segments : null).toMatchObject([
      { kind: "agy-run", call: { agyid: AGYID, prompt: "続き" } },
    ]);
  });
});
