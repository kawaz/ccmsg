// DR-0080 §3: a move to the Status tab that asked for its 再起動 (the
// Timeline's 再起動 beside プロセスは停止済み, navigation.ts `openStatusDialog`)
// arrives with the 再起動 dialog open.
//
// 何を保証するか (kawaz 2026-12-14):
//   - 開くのは、Status の「再起動」の行を押した時と同じダイアログ (終了済みのセッションは
//     model / effort の選択の無い resume のフォーム、生きているセッションは止めてから resume
//     するフォーム) で、送ると同じ依頼になる
//   - 1 回の到達で開くのは 1 回: 閉じた後・送った後は、パネルが付け直されても開き直さない。
//     閉じも送りもしない間にパネルが付け直された時 (snapshot を待つ間など) は開いたまま
//   - 依頼の無い到達 (リロード・戻る / 進む。遷移の info が無い) と、別のセッションの
//     Status への依頼では開かない
//   - パネルが到達より後に付いた場合も開く
import { afterEach, describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import {
  RESTART_PROMPT,
  type AgentInfo,
  type ErrorResponse,
  type LaunchInput,
  type ReplyOf,
  type RequestOverrideResponse,
  type SessionEnvResponse,
  type SessionKillResponse,
  type SessionRestartResponse,
  type SessionStatusSnapshot,
} from "@ccmsg/protocol";
import { AppContext } from "../src/client/context.ts";
import { StatusPanel, useSessionRestart } from "../src/client/components/StatusPanel.tsx";
import { parseUrl } from "../src/client/locator.ts";
import { initialState } from "../src/client/store.ts";
import { createStore, type Store } from "../src/client/useStore.ts";
import { createWsClient, type WsHandle } from "../src/client/ws.ts";
import { withDom } from "./dom.ts";
import { instanceOf } from "./helpers.ts";
import { closeButton, dialogTitled, pressEscape } from "./status-actions.ts";

withDom();

const SID = "abababab-0000-4000-8000-000000000011";
const OTHER_SID = "abababab-0000-4000-8000-000000000012";
const CWD = "/repos/app";
const RESTART = "再起動";
const SNAPSHOT: SessionStatusSnapshot = { todos: [], workflows: [], background: [] };

let roots: HTMLElement[] = [];

afterEach(async () => {
  for (const root of roots) {
    await act(() => render(null, root));
    root.remove();
  }
  roots = [];
  localStorage.clear();
});

interface Harness {
  store: Store;
  root: HTMLElement;
  /** The launches asked for (the 再起動 of a session that ended). */
  launches: LaunchInput[];
  /** The restarts asked for (the 再起動 of a live session). */
  restarts: number;
  /** Puts the Status panel on, or takes it off (null). */
  panel: (on: boolean) => Promise<void>;
}

/** The Status tab of SID: a session that ended (its cwd from a bookmark), or
 * a live one. The panel is not on until `panel(true)`. */
function harness(options: { live?: boolean } = {}): Harness {
  const store = createStore(initialState());
  store.dispatch({ type: "launch/availability", available: true });
  if (options.live === true) {
    const agent: AgentInfo = {
      pid: 4242,
      cwd: CWD,
      kind: "interactive",
      startedAt: 0,
      sessionId: SID,
      config_dir: "/home/u/.claude-personal",
    };
    store.dispatch({ type: "agents/loaded", agents: [agent] });
  } else {
    store.dispatch({ type: "peers/loaded", peers: [] });
    store.dispatch({ type: "agents/loaded", agents: [] });
    store.dispatch({
      type: "session-bookmarks/added",
      bookmark: {
        sid: SID,
        cwd: CWD,
        repo: null,
        ws: null,
        title: null,
        file: "",
        updated_at: "2026-12-14T00:00:00.000Z",
      },
    });
  }
  const launches: LaunchInput[] = [];
  const made: Harness = {
    store,
    root: document.createElement("div"),
    launches,
    restarts: 0,
    panel: async () => {},
  };
  const ws: WsHandle = {
    ...createWsClient((action) => store.dispatch(action)),
    sessionRunsAs: (): Promise<ReplyOf<"session_runs_as">> => Promise.resolve({ ok: true }),
    sessionLaunch: (req) => {
      launches.push(req.launch);
      return new Promise(() => {});
    },
  };
  const onRestart = (): Promise<SessionRestartResponse | ErrorResponse> => {
    made.restarts++;
    return new Promise(() => {});
  };
  const onKill = (): Promise<SessionKillResponse | ErrorResponse> =>
    Promise.resolve({ ok: true, terminated: true });
  const onLoadEnv = (): Promise<SessionEnvResponse | ErrorResponse> =>
    Promise.resolve({ ok: true, pid: 4242, env: {} });
  const onOverride = (): Promise<RequestOverrideResponse | ErrorResponse> =>
    Promise.resolve({ ok: true, delivery: "applied" });
  // The session's view holds the restart; the panel inside it may go and
  // come back (the snapshot asked for again).
  function Host({ on }: { on: boolean }) {
    const restart = useSessionRestart(SID, onRestart);
    if (!on) return null;
    return h(StatusPanel, {
      shown: true,
      snapshot: SNAPSHOT,
      loading: false,
      failure: null,
      sid: SID,
      onKill,
      restart,
      onLoadEnv,
      onOverride,
    });
  }
  document.body.append(made.root);
  roots.push(made.root);
  made.panel = async (on) => {
    await act(() =>
      render(h(AppContext.Provider, { value: { store, ws } }, h(Host, { on })), made.root),
    );
    for (let i = 0; i < 3; i++) await act(() => Promise.resolve());
  };
  return made;
}

/** The URL of `sid`'s Status tab reached, with the navigation's dialog when
 * it asked for one (navigation.ts `apply`). */
async function arrive(store: Store, sid: string, dialog?: "restart"): Promise<void> {
  await act(() =>
    store.dispatch({
      type: "locator/changed",
      locator: parseUrl(`/s/${sid}/status`),
      sidebar: { launch: {}, search: null },
      ...(dialog === undefined ? {} : { dialog }),
    }),
  );
  for (let i = 0; i < 3; i++) await act(() => Promise.resolve());
}

function restartForm(root: HTMLElement): HTMLFormElement | null {
  const dialog = dialogTitled(root, RESTART);
  if (dialog === null) return null;
  return instanceOf(dialog.querySelector(".status-restart-form"), HTMLFormElement, "the form");
}

async function send(form: HTMLFormElement): Promise<void> {
  const button = instanceOf(
    form.querySelector("button.session-input-send"),
    HTMLButtonElement,
    "the send",
  );
  await act(() => button.click());
}

describe("a move that asked for the Status tab's 再起動", () => {
  test("arrives with the 再起動 of a session that ended open, as its row's press opens it", async () => {
    const t = harness();
    await t.panel(true);
    await arrive(t.store, SID, "restart");
    const form = restartForm(t.root);
    expect(form).not.toBeNull();
    // The ended session's form: no model nor effort to choose.
    expect(form?.querySelector("button.override-value")).toBeNull();
    expect(form?.querySelector("textarea")?.value).toBe(RESTART_PROMPT);
    await send(instanceOf(form, HTMLFormElement, "the form"));
    expect(t.launches).toEqual([{ cwd: CWD, resume: SID, prompt: RESTART_PROMPT }]);
  });

  test("a live session's arrives with its stop-and-resume 再起動 open", async () => {
    const t = harness({ live: true });
    await t.panel(true);
    await arrive(t.store, SID, "restart");
    const form = instanceOf(restartForm(t.root), HTMLFormElement, "the form");
    expect(form.querySelector("button.override-value")).not.toBeNull();
    await send(form);
    expect(t.restarts).toBe(1);
    expect(t.launches).toEqual([]);
  });

  test("opens when the panel comes on after the arrival", async () => {
    const t = harness();
    await arrive(t.store, SID, "restart");
    await t.panel(true);
    expect(restartForm(t.root)).not.toBeNull();
  });

  test("closed, it is not opened again: neither by the panel put on again nor by the store", async () => {
    const t = harness();
    await t.panel(true);
    await arrive(t.store, SID, "restart");
    const dialog = instanceOf(dialogTitled(t.root, RESTART), HTMLDialogElement, "the dialog");
    await act(() => closeButton(dialog).click());
    expect(dialogTitled(t.root, RESTART)).toBeNull();
    expect(t.store.getState().arrivalDialog).toBeNull();
    await t.panel(false);
    await t.panel(true);
    expect(dialogTitled(t.root, RESTART)).toBeNull();
  });

  test("closed by Escape, it is settled the same", async () => {
    const t = harness();
    await t.panel(true);
    await arrive(t.store, SID, "restart");
    await pressEscape(instanceOf(dialogTitled(t.root, RESTART), HTMLDialogElement, "dialog"));
    expect(dialogTitled(t.root, RESTART)).toBeNull();
    expect(t.store.getState().arrivalDialog).toBeNull();
  });

  test("sent, it is not opened again when the panel goes and comes back", async () => {
    const t = harness();
    await t.panel(true);
    await arrive(t.store, SID, "restart");
    await send(instanceOf(restartForm(t.root), HTMLFormElement, "the form"));
    expect(t.store.getState().arrivalDialog).toBeNull();
    await t.panel(false);
    await t.panel(true);
    expect(dialogTitled(t.root, RESTART)).toBeNull();
  });

  test("neither closed nor sent, the panel put on again opens it again", async () => {
    const t = harness();
    await t.panel(true);
    await arrive(t.store, SID, "restart");
    await t.panel(false);
    await t.panel(true);
    expect(restartForm(t.root)).not.toBeNull();
  });
});

describe("an arrival that did not ask for it", () => {
  test("a reload or a 戻る / 進む onto the entry (no info) opens nothing, after one that did", async () => {
    const t = harness();
    await t.panel(true);
    await arrive(t.store, SID, "restart");
    const dialog = instanceOf(dialogTitled(t.root, RESTART), HTMLDialogElement, "the dialog");
    await act(() => closeButton(dialog).click());
    await arrive(t.store, SID);
    expect(dialogTitled(t.root, RESTART)).toBeNull();
    expect(t.store.getState().arrivalDialog).toBeNull();
  });

  test("another session's Status asked for opens nothing here", async () => {
    const t = harness();
    await t.panel(true);
    await arrive(t.store, OTHER_SID, "restart");
    expect(dialogTitled(t.root, RESTART)).toBeNull();
  });

  test("a dialog asked for on a tab other than Status reaches nothing", async () => {
    const t = harness();
    await t.panel(true);
    await act(() =>
      t.store.dispatch({
        type: "locator/changed",
        locator: parseUrl(`/s/${SID}/timeline/head`),
        sidebar: { launch: {}, search: null },
        dialog: "restart",
      }),
    );
    expect(t.store.getState().arrivalDialog).toBeNull();
    expect(dialogTitled(t.root, RESTART)).toBeNull();
  });
});
