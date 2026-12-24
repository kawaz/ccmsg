// The names a tool.call or tool.run hook matches the module's tools by. The
// module imports this as a Bun macro: it runs when the module is bundled, and
// the bundle carries each name as a literal (`just build-hooks`), which is
// how `claude plugin validate` reads which tools the hooks answer.
import { CCMSG_TOOLS, type CcmsgTool } from "@ccmsg/protocol/peer-tools";

/** `tool` as the model calls it in a session of this plugin. */
export function ownToolName<T extends CcmsgTool>(tool: T): (typeof CCMSG_TOOLS)[T] {
  return CCMSG_TOOLS[tool];
}
