// ccmsg の plugin の名前 (src/peer-tools.ts)。
//
// 何を保証するか:
//   - transcript の読み手は、ccmsg の tool の呼び出しを plugin 名が `ccmsg-v1` でも
//     `ccmsg` でも同じに読む。両方の名前のセッションが 1 つの daemon と webui を
//     共有し、過去の会話の呼び出しは呼ばれた時の名前で transcript に残るため
//   - 他の plugin の同名の tool、ccmsg の別の tool は読まない
//   - この plugin 自身の名前 (CCMSG_PLUGIN) を import できずに直書きしている
//     ファイルが、どれも CCMSG_PLUGIN と一致する。名前を変えた時は、ここで落ちた
//     ファイルが直す箇所の一覧になる
//   - module の名乗り (module_hello) の plugin 名は受け付ける名前だけを読み、
//     名前の無い名乗りは `ccmsg-v1` と読む (DR-0079 §7)
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import {
  CCMSG_PLUGIN,
  CCMSG_PLUGIN_KEY,
  CCMSG_SKILL,
  CCMSG_TOOLS,
  ccmsgCommentReply,
  ccmsgPermitCall,
  ccmsgPermitVoice,
  ccmsgSayText,
  ccmsgSendCall,
  type CcmsgTool,
  commentReplyRecordedText,
  isCcmsgTool,
  ModuleHelloRequestSchema,
  jsonText,
  mayCallCcmsgTool,
  parseWith,
  PROTOCOL_VERSION,
} from "../src/index.ts";

/** Every tool, by a record the compiler holds to be all of them. */
const TOOLS = {
  send: true,
  say: true,
  peers: true,
  session: true,
  permit: true,
  comment_reply: true,
  agy: true,
  watch: true,
} satisfies Record<CcmsgTool, true>;
const isTool = (name: string): name is CcmsgTool => name in TOOLS;
const TOOL_NAMES = Object.keys(TOOLS).filter(isTool);

describe.each(["ccmsg-v1", "ccmsg"])("a call under the plugin name %s", (plugin) => {
  test("is each of ccmsg's tools, and only the one it names", () => {
    for (const called of TOOL_NAMES) {
      const name = `mcp__${plugin}__${called}`;
      const line = JSON.stringify({ type: "tool_use", name, input: {} });
      expect(TOOL_NAMES.filter((tool) => isCcmsgTool(name, tool))).toEqual([called]);
      expect(TOOL_NAMES.filter((tool) => mayCallCcmsgTool(line, tool))).toEqual([called]);
    }
  });

  test("reads as the say, permit, send and comment_reply call it is", () => {
    const permit = { blocked: "b", commands: [{ command: "ls" }], voice: "許可をお願いします。" };
    expect(ccmsgSayText(`mcp__${plugin}__say`, { text: "終わりました" })).toBe("終わりました");
    expect(ccmsgPermitVoice(`mcp__${plugin}__permit`, permit)).toBe("許可をお願いします。");
    expect(ccmsgPermitCall(`mcp__${plugin}__permit`, permit)).toMatchObject({
      blocked: "b",
      commands: [{ command: "ls" }],
    });
    expect(ccmsgSendCall(`mcp__${plugin}__send`, { session_id: "s", text: "hi" })).toEqual({
      text: "hi",
      sessionId: "s",
    });
    expect(
      ccmsgCommentReply(
        `mcp__${plugin}__comment_reply`,
        { cid: "c7k2p", body: "答え" },
        { text: commentReplyRecordedText("c7k2p", "ここは?", "c8m1t"), isError: false },
      ),
    ).toEqual({ cid: "c8m1t", reply_to: "c7k2p", body: "答え" });
  });
});

test("another plugin's tool of the same name, and a name only like it, are not ccmsg's", () => {
  for (const name of [
    "say",
    "mcp__other__say",
    "mcp__ccmsg-v2__say",
    "mcp__my-ccmsg__say",
    "mcp__ccmsg__say_more",
    "mcp__ccmsg-v1__say_more",
  ]) {
    expect(isCcmsgTool(name, "say")).toBe(false);
    expect(mayCallCcmsgTool(JSON.stringify({ name }), "say")).toBe(false);
  }
});

describe("the plugin a module's name says it runs under", () => {
  const read = (fields: { ccmsg_plugin?: string }) => {
    const hello = parseWith(ModuleHelloRequestSchema, {
      op: "module_hello",
      sid: "s",
      protocol: PROTOCOL_VERSION,
      run_id: "abc",
      started_at: 1,
      ...fields,
    });
    return hello.ok ? hello.value.ccmsg_plugin : undefined;
  };

  test("is either of the plugin's names, and no other", () => {
    expect(read({ ccmsg_plugin: "ccmsg-v1" })).toBe("ccmsg-v1");
    expect(read({ ccmsg_plugin: "ccmsg" })).toBe("ccmsg");
    expect(read({ ccmsg_plugin: "ccmsg-v2" })).toBeUndefined();
  });

  // The literal on purpose, not CCMSG_PLUGIN: the modules that say no name are
  // ccmsg-v1's, also to a daemon of the plugin `ccmsg`.
  test("is ccmsg-v1 when it says none", () => {
    expect(read({})).toBe("ccmsg-v1");
  });
});

describe("this plugin's own name", () => {
  const read = (file: string): string =>
    fs.readFileSync(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), "utf8");
  /** What `pattern`'s first group captures in `file`, each once. */
  const captured = (file: string, pattern: RegExp): string[] => [
    ...new Set([...read(file).matchAll(pattern)].map((match) => match[1] ?? "")),
  ];
  const NamedTextSchema = jsonText(
    v.object({ name: v.string(), plugins: v.optional(v.array(v.object({ name: v.string() }))) }),
  );

  test("names its tools, skill and install", () => {
    expect<string[]>(Object.values(CCMSG_TOOLS)).toEqual(
      Object.keys(CCMSG_TOOLS).map((tool) => `mcp__${CCMSG_PLUGIN}__${tool}`),
    );
    expect<string>(CCMSG_SKILL).toBe(`${CCMSG_PLUGIN}:ccmsg`);
    expect<string>(CCMSG_PLUGIN_KEY).toBe(`${CCMSG_PLUGIN}@${CCMSG_PLUGIN}`);
  });

  test("is the manifests' name, the marketplace's too", () => {
    for (const file of [".claude-plugin/plugin.json", "package.json"]) {
      expect([file, parseWith(NamedTextSchema, read(file))]).toMatchObject([
        file,
        { ok: true, value: { name: CCMSG_PLUGIN } },
      ]);
    }
    expect(parseWith(NamedTextSchema, read(".claude-plugin/marketplace.json"))).toEqual({
      ok: true,
      value: { name: CCMSG_PLUGIN, plugins: [{ name: CCMSG_PLUGIN }] },
    });
  });

  test("is the one the PATH launcher looks up", () => {
    expect(captured("packages/cli/path-launcher.sh", /^plugin=(.*)$/gm)).toEqual([
      CCMSG_PLUGIN_KEY,
    ]);
  });

  test.each(["skills/ccmsg/SKILL.md", "README.md", "README-ja.md"])(
    "is the one %s names the tools by",
    (file) => {
      expect(captured(file, /mcp__(.+?)__/g)).toEqual([CCMSG_PLUGIN]);
    },
  );

  test.each(["README.md", "README-ja.md"])("is the one %s installs and updates by", (file) => {
    expect(captured(file, /claude plugin (?:install|update) (\S+)/g)).toEqual([CCMSG_PLUGIN_KEY]);
    expect(captured(file, /claude plugin marketplace update (\S+)/g)).toEqual([CCMSG_PLUGIN]);
  });
});
