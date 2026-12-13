// Timeline と、Timeline から切り出した hook をマウントして検証するための部品。
// daemon の代わりに transcript 系の要求 (transcript_read / subscribe /
// unsubscribe / fork_origin) を記録し、応答はテストが好きな時に返す。store は
// 本物を使うので、応答が reducer を通って Timeline に届くまでの配線がそのまま
// 検証される。
import { h, render, type ComponentChild } from "preact";
import { act } from "preact/test-utils";
import type {
  AgentTranscriptRef,
  ForkOrigin,
  ReplyOf,
  DumpAdjustModel,
  SessionDumpFileRequest,
  SessionPermit,
  BookmarkRow,
  SessionSay,
} from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import type { AgentRef } from "../src/client/locator.ts";
import { EMPTY_SIDEBAR_URL } from "../src/client/sidebar-url.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import {
  assistantContentRow,
  line as jsonl,
  textBlock,
  userContentRow,
} from "../../protocol/test/transcript-rows.ts";

export const SID = "aaaaaaaa-0000-4000-8000-000000000001";

type ReadOpts = Parameters<WsHandle["transcriptRead"]>[1];

export interface PendingRead {
  sid: string;
  opts: ReadOpts;
  /** その要求に応答を返す。reducer まで流し終えてから解決する。 */
  answer(reply: ReplyOf<"transcript_read">): Promise<void>;
}

/** transcript 系の要求を記録する ws。それ以外の要求は接続していない本物の
 * client に任せる (送ると reject されるので、使われたらテストが気づく)。 */
export class FakeTranscriptWs {
  readonly reads: PendingRead[] = [];
  /** The sids whose own transcript was subscribed / unsubscribed. */
  readonly subscribes: string[] = [];
  readonly unsubscribes: string[] = [];
  /** The agent transcripts subscribed / unsubscribed (DR-0025 §4), with the
   * fields they were named by. */
  readonly agentSubscribes: Array<{ sid: string; agent: AgentTranscriptRef }> = [];
  readonly agentUnsubscribes: Array<{ sid: string; agent: AgentTranscriptRef }> = [];
  /** How many of the next transcript_subscribe the daemon refuses
   * (`session_not_found`, as before the session registered). */
  refuseSubscribes = 0;
  /** The size transcript_subscribe answers, where its events start. */
  subscribeSize = 0;
  readonly forkOrigins: string[] = [];
  /** agy_response_read の要求 (送られた順)。 */
  readonly agyResponseReads: Array<{ agyid: string; seq: number }> = [];
  /** agy_response_read の答えの本文 (`<agyid>|<seq>` ごと)。無ければ not_found。 */
  agyResponses = new Map<string, string>();
  /** agy_step_output_read の要求 (送られた順)。 */
  readonly agyStepOutputReads: Array<{ sid: string; agyid: string; step: number }> = [];
  /** agy_step_output_read の答えの本文 (`<agyid>|<step>` ごと)。無ければ not_found。 */
  agyStepOutputs = new Map<string, string>();
  /** fork_origin の答え (既定は fork ではない)。 */
  origin: ForkOrigin | null = null;
  /** notification_list を聞かれた sid (聞かれた順)。 */
  readonly notificationLists: string[] = [];
  /** notification_list の答えの say (既定は無し)。 */
  says: readonly SessionSay[] = [];
  /** notification_list の答えの許可依頼 (既定は無し)。 */
  permits: readonly SessionPermit[] = [];
  /** bookmark_rows を聞かれた sid (聞かれた順)。 */
  readonly bookmarkRowsAsked: string[] = [];
  /** bookmark_rows の答え (既定は無し)。 */
  bookmarkRows: readonly BookmarkRow[] = [];
  /** prompt_rows を聞かれた sid (聞かれた順)。 */
  readonly promptRowsAsked: string[] = [];
  /** prompt_rows の答え (既定は無し)。 */
  promptRows: readonly BookmarkRow[] = [];
  /** bookmark_set の要求 (送られた順)。daemon と同じく、答える前に新しい
   * ev:"bookmarks" を store に入れる。 */
  readonly bookmarkSets: Array<{ sid: string; uuid: string; on: boolean }> = [];
  /** session_dump_file の要求 (送られた順)。答えは `/t/dump-<n>.txt`。 */
  readonly dumpFiles: Array<Omit<SessionDumpFileRequest, "op" | "request_id">> = [];
  /** session_dump_adjust の要求 (送られた順)。 */
  readonly dumpAdjusts: Array<{ path: string; prompt: string; model: DumpAdjustModel }> = [];
  /** session_dump_adjust の答え (既定は成功)。 */
  dumpAdjustReply: ReplyOf<"session_dump_adjust"> = {
    ok: true,
    path: "/t/dump-adjusted.txt",
    bytes: 5,
  };
  /** true の間、session_dump_adjust は答えを保留し、答える関数を
   * `heldAdjusts` に (送られた順に) 積む。 */
  holdDumpAdjusts = false;
  readonly heldAdjusts: Array<(reply: ReplyOf<"session_dump_adjust">) => void> = [];
  readonly handle: WsHandle;

  constructor(store: Store) {
    const base = createWsClient((action) => store.dispatch(action));
    this.handle = {
      ...base,
      transcriptRead: (sid, opts) => {
        let resolveReply: (reply: ReplyOf<"transcript_read">) => void = () => {};
        const replied = new Promise<ReplyOf<"transcript_read">>((resolve) => {
          resolveReply = resolve;
        });
        this.reads.push({
          sid,
          opts,
          // 要求側の then は応答より先に登録されているので、`await replied` の
          // 続きはその then (store への dispatch) の後に回る。
          answer: (reply) =>
            act(async () => {
              resolveReply(reply);
              await replied;
            }),
        });
        return replied;
      },
      transcriptSubscribe: (sid, agent) => {
        if (agent !== undefined) this.agentSubscribes.push({ sid, agent });
        else this.subscribes.push(sid);
        if (this.refuseSubscribes > 0) {
          this.refuseSubscribes -= 1;
          return Promise.resolve({
            ok: false,
            error: { code: "session_not_found", msg: `unknown session: ${sid}` },
          });
        }
        return Promise.resolve({ ok: true, sid, size: this.subscribeSize });
      },
      transcriptUnsubscribe: (sid, agent) => {
        if (agent !== undefined) this.agentUnsubscribes.push({ sid, agent });
        else this.unsubscribes.push(sid);
        return Promise.resolve({ ok: true, sid });
      },
      forkOrigin: (sid) => {
        this.forkOrigins.push(sid);
        return Promise.resolve({ ok: true, origin: this.origin });
      },
      sessionDumpFile: (params) => {
        this.dumpFiles.push(params);
        const path = `/t/dump-${String(this.dumpFiles.length)}.txt`;
        return Promise.resolve({ ok: true, path, bytes: 10 });
      },
      sessionDumpAdjust: (path, prompt, model) => {
        this.dumpAdjusts.push({ path, prompt, model });
        if (!this.holdDumpAdjusts) return Promise.resolve(this.dumpAdjustReply);
        return new Promise((resolve) => {
          this.heldAdjusts.push(resolve);
        });
      },
      agyStepOutputRead: (sid, agyid, step) => {
        this.agyStepOutputReads.push({ sid, agyid, step });
        const text = this.agyStepOutputs.get(`${agyid}|${String(step)}`);
        return Promise.resolve(
          text === undefined
            ? { ok: false, error: { code: "not_found", msg: `step ${String(step)} の出力が無い` } }
            : { ok: true, text },
        );
      },
      agyResponseRead: (agyid, seq) => {
        this.agyResponseReads.push({ agyid, seq });
        const text = this.agyResponses.get(`${agyid}|${String(seq)}`);
        return Promise.resolve(
          text === undefined
            ? { ok: false, error: { code: "not_found", msg: `${agyid} の seq ${String(seq)}` } }
            : { ok: true, text },
        );
      },
      bookmarkSet: (sid, uuid, on) => {
        this.bookmarkSets.push({ sid, uuid, on });
        const held = new Map(store.getState().bookmarks);
        const uuids = (held.get(sid) ?? []).filter((u) => u !== uuid);
        if (on) uuids.push(uuid);
        if (uuids.length === 0) held.delete(sid);
        else held.set(sid, uuids);
        store.dispatch({
          type: "bookmarks/loaded",
          sessions: [...held].map(([session_id, list]) => ({ session_id, uuids: [...list] })),
        });
        return Promise.resolve({ ok: true });
      },
      bookmarkRows: (sid) => {
        this.bookmarkRowsAsked.push(sid);
        return Promise.resolve({ ok: true, sid, rows: [...this.bookmarkRows] });
      },
      promptRows: (sid) => {
        this.promptRowsAsked.push(sid);
        return Promise.resolve({ ok: true, sid, rows: [...this.promptRows] });
      },
      notificationList: (sid) => {
        this.notificationLists.push(sid);
        return Promise.resolve({
          ok: true,
          sid,
          says: [...this.says],
          permits: [...this.permits],
        });
      },
    };
  }

  /** 最後に出た transcript_read。無ければテストを落とす。 */
  lastRead(): PendingRead {
    const read = this.reads.at(-1);
    if (read === undefined) throw new Error("expected a transcript_read, found none");
    return read;
  }
}

/** sid の Timeline を開いた store。`position` は `/timeline/<uuid>` の位置。 */
export function timelineStore(
  options: { position?: string; agent?: AgentRef; connected?: boolean } = {},
): Store {
  const store = createStore(initialState());
  store.dispatch({
    type: "locator/changed",
    locator: {
      view: "timeline",
      sid: SID,
      ...(options.position !== undefined ? { position: options.position } : {}),
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
    },
    sidebar: EMPTY_SIDEBAR_URL,
  });
  if (options.connected ?? true) store.dispatch({ type: "conn/status", status: "connected" });
  return store;
}

/** 1 往復分 (ユーザの発話と assistant の応答) の行。uuid は `u<n>` / `a<n>`。 */
export function exchange(n: number, words = `question ${n}`): string[] {
  return [
    jsonl(userContentRow(words, { uuid: uuidOf("u", n) })),
    jsonl(assistantContentRow([textBlock(`answer ${n}`)], { uuid: uuidOf("a", n) })),
  ];
}

/** Opens every item of the Timeline folded to one line, as a person presses
 * each to read it again: a say or a request for permission not unread, a
 * response read (DR-0068 §5), a resolved thread's item (DR-0062 §12). */
export async function openFoldedItems(root: HTMLElement): Promise<void> {
  for (const fold of root.querySelectorAll<HTMLButtonElement>(".tl-item > .tl-item-fold")) {
    await act(() => fold.click());
  }
}

export function uuidOf(kind: "u" | "a", n: number): string {
  const tail = String(n).padStart(4, "0");
  return `00000000-0000-4000-8000-${kind === "u" ? "1" : "2"}0000000${tail}`;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** `start` から並ぶ `lines` を返す transcript_read の成功応答。`end` は行の
 * byte 長 (改行込み) から数え、`size` は `end` と同じ (末尾まで読んだ)。 */
export function page(lines: readonly string[], start = 0): ReplyOf<"transcript_read"> {
  const end = lines.reduce((sum, text) => sum + utf8Bytes(text) + 1, start);
  return { ok: true, sid: SID, lines: [...lines], start, end, size: end };
}

/** `page` と同じ数え方で、`start` から並ぶ `lines` の終わりの byte 位置。 */
export function endOf(lines: readonly string[], start: number): number {
  return lines.reduce((sum, text) => sum + utf8Bytes(text) + 1, start);
}

export class Mounted {
  private root: HTMLElement | null = null;

  async mount(store: Store, ws: WsHandle, vnode: ComponentChild): Promise<HTMLElement> {
    const root = document.createElement("div");
    document.body.append(root);
    this.root = root;
    await act(() => render(h(AppContext.Provider, { value: { store, ws } }, vnode), root));
    return root;
  }

  async rerender(store: Store, ws: WsHandle, vnode: ComponentChild): Promise<void> {
    const root = this.root;
    if (root === null) throw new Error("rerender before mount");
    await act(() => render(h(AppContext.Provider, { value: { store, ws } }, vnode), root));
  }

  async unmount(): Promise<void> {
    const root = this.root;
    this.root = null;
    if (root === null) return;
    await act(() => render(null, root));
    root.remove();
  }
}
