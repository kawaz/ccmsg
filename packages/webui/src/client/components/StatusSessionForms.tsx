// The Status tab's セッション操作 (DR-0028 「restart」, DR-0018 §3.9): a list of
// the operations that start a session in this session's cwd, each a row with
// what it does and a button that opens its form in a modal dialog —
// 新セッションを起動, a new session there; 再起動, the restart's prompt; and
// fork, a new session on this one's history while this one goes on.
//
// A form is mounted while its dialog is open, so it opens each time on its
// defaults — the prompt the person saved, else the built-in one; the model
// and effort what the session runs as, as the daemon reads it when the form
// opens (`session_runs_as`, the reading a restart or fork is filled with) — and
// what was left in it goes with the closing. A send that comes to what it was
// for (a launch or fork whose command exits 0, a restart that resumed) closes the
// dialog; one that does not keeps it open with what went wrong, the text kept
// to try again. Either way what it came to shows under the list too, outside
// the dialog, so it stays after the dialog closes (and, for a restart, after
// the panel itself goes and comes back while the session is between
// processes).
//
// Each form is the FAB's prompt form (SessionInputComposer): its textarea,
// then its row with the selects and the send at the right end — here
// デフォルトに保存 on the left where the FAB's attach button is, and the
// model / effort the session is started (or resumed) with as the FAB's effort
// select (OverrideSelect). Its
// colours are not the FAB's (app.css `.status-prompt-form`), so it does not
// read as the box that writes to the session on screen.
import type { JSX } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import {
  launchErrorText,
  namedRunsAs,
  RESTART_PROMPT,
  type LaunchInput,
  type SessionAutoRestart,
  type SpelledRunsAs,
} from "@ccmsg/protocol";
import { useApp } from "../context.ts";
import {
  checkSessionCreatorForm,
  LAUNCH_EFFORTS,
  LAUNCH_MODELS,
  shownEffort,
  shownModel,
  type SessionCreatorForm,
} from "../session-creator.ts";
import { pasteHtmlAsMarkdown } from "../paste-html-as-markdown.ts";
import { autoRestartText } from "../session-status-view.ts";
import {
  chooseEffort,
  chooseModel,
  FORK_PROMPT,
  endedRestartLaunch,
  forkLaunch,
  initialLaunchForm,
  parseStatusFormDefaults,
  restartAsk,
  serializeStatusFormDefaults,
  shownRunsAs,
  STATUS_FORM_DEFAULTS_STORAGE_KEY,
  type RunsAs,
  type StatusFormDefaults,
  type StatusFormName,
} from "../status-session-forms.ts";
import { readStorage, writeStorage } from "../storage.ts";
import type { ArrivalDialogRequest } from "../store.ts";
import { useStoreState } from "../useStore.ts";
import { errorMessage } from "../utils.ts";
import { shouldSendOnKeyDown } from "./composer-keydown.ts";
import { ComposePreview, ComposeViewTabs, useComposeView } from "./ComposePreview.tsx";
import { PasteButton } from "./PasteButton.tsx";
import { ModalDialog } from "./ModalDialog.tsx";
import { OverrideSelect, type PickGroup } from "./RequestOverridePicker.tsx";
import { LaunchResultPanel, type LaunchState } from "./SessionCreator.tsx";
import type { SessionRestart, SessionRestartResult } from "./StatusPanel.tsx";

function readDefaults(): StatusFormDefaults {
  return parseStatusFormDefaults(readStorage(STATUS_FORM_DEFAULTS_STORAGE_KEY));
}

/** Saves one form's prompt as its default over what is stored now, so saving
 * one form keeps the others', and returns what was stored. */
function saveDefaults(form: StatusFormName, prompt: string): StatusFormDefaults {
  const next = { ...readDefaults(), [form]: { prompt } };
  writeStorage(STATUS_FORM_DEFAULTS_STORAGE_KEY, serializeStatusFormDefaults(next));
  return next;
}

/** The save button's label: what the form holds is the saved default, or not
 * yet — the feedback that a save took is the label turning to 保存済み. */
function saveLabel(saved: boolean): string {
  return saved ? "保存済み" : "デフォルトに保存";
}

/** Focuses the prompt as the form opens, the caret after its text: the person
 * either sends it or adds to it. The textarea also carries `autofocus`:
 * `showModal()` moves the focus to the dialog's autofocus element (else its
 * first focusable one, the 戻る / ×) when it opens, after this has run. */
function useFocusAtEnd(): (el: HTMLTextAreaElement | null) => void {
  return useCallback((el: HTMLTextAreaElement | null) => {
    if (el === null) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
}

/** The select of one of the launch's fields (`--model`, `--effort`), its
 * values in one group. While the form holds none of them, a first option
 * `none` says what that stands for. */
function launchPicks(
  field: string,
  values: readonly string[],
  chosen: string,
  none: string,
): PickGroup[] {
  const options = values.map((value) => ({ key: value, label: value }));
  return [
    {
      label: field,
      options: values.includes(chosen) ? options : [{ key: chosen, label: none }, ...options],
    },
  ];
}

/** Why a form was not sent, as the FAB says what kept a send from arriving:
 * a notice above the row. Nothing when there is no reason. */
function FormIssues({ reasons }: { reasons: readonly string[] }) {
  if (reasons.length === 0) return null;
  return (
    <div class="session-input-notice session-input-notice-danger" role="alert">
      {reasons.map((reason) => (
        <p key={reason} class="session-input-notice-detail">
          {reason}
        </p>
      ))}
    </div>
  );
}

/** Whether a launch came to a session: the command ran and exited 0. */
function launchSucceeded(state: LaunchState): boolean {
  return state.status === "done" && state.result.exit_code === 0;
}

/** A launch from the Status tab as it runs and what it came to. Held above
 * the dialogs: while it runs, the restart's send and the kill wait. */
export interface StatusLaunch {
  state: LaunchState;
  /** Launch; settles with what it came to. */
  start: (launch: LaunchInput) => Promise<LaunchState>;
}

export function useStatusLaunch(): StatusLaunch {
  const { ws } = useApp();
  const [state, setState] = useState<LaunchState>({ status: "idle" });
  return {
    state,
    start: (launch) => {
      setState({ status: "running" });
      return ws
        .sessionLaunch({ launch })
        .then(
          (res): LaunchState =>
            res.ok
              ? { status: "done", result: res }
              : { status: "error", message: launchErrorText(res.error).text },
        )
        .catch(
          (err: unknown): LaunchState => ({
            status: "error",
            message: `起動したか確かめられなかった: ${errorMessage(err)}`,
          }),
        )
        .then((settled) => {
          setState(settled);
          return settled;
        });
    },
  };
}

/** What a launch from here (新セッションを起動, or a fork) came to, under the
 * list (and in the dialog when it did not come to a session). Nothing before
 * the first launch. */
function LaunchResultCard({
  state,
  title,
  className,
}: {
  state: LaunchState;
  title: string;
  className: string;
}) {
  if (state.status === "idle") return null;
  const tone = state.status === "running" ? "running" : launchSucceeded(state) ? "ok" : "error";
  return (
    <div class={`status-op-result ${className}`} data-tone={tone}>
      <p class="status-op-result-title">{title}</p>
      <LaunchResultPanel state={state} />
    </div>
  );
}

/** What a restart came to, under the list (and in the dialog when it did not
 * resume). */
function RestartResultCard({ result }: { result: SessionRestartResult }) {
  return (
    <div class="status-op-result status-restart-result" data-tone={result.ok ? "ok" : "error"}>
      <p>{result.text}</p>
      {result.output?.stdout ? <pre>{result.output.stdout}</pre> : null}
      {result.output?.stderr ? <pre>{result.output.stderr}</pre> : null}
    </div>
  );
}

/** The last restart the daemon did of the session on its own (DR-0079 §11),
 * beside a restart's result. */
function AutoRestartCard({ record }: { record: SessionAutoRestart }) {
  const { ok, title, detail } = autoRestartText(record);
  return (
    <div class="status-op-result status-auto-restart-result" data-tone={ok ? "ok" : "error"}>
      <p class="status-op-result-title">{title}</p>
      <p>{detail}</p>
    </div>
  );
}

type LauncherProbe =
  | { status: "loading" }
  | { status: "unconfigured" }
  | { status: "error"; message: string }
  | { status: "ready" };

function probeText(probe: Exclude<LauncherProbe, { status: "ready" }>): string {
  if (probe.status === "loading") return "確認中…";
  if (probe.status === "error") return probe.message;
  return "daemon にセッションの起動が設定されていません (docs/runbooks/session-launcher-setup.md)";
}

/** デフォルトに保存 of a form whose prompt is what it saves. */
function PromptSaveButton({
  form,
  prompt,
  stored,
  onStored,
  disabled,
}: {
  form: StatusFormName;
  prompt: string;
  stored: StatusFormDefaults;
  onStored: (stored: StatusFormDefaults) => void;
  disabled: boolean;
}) {
  const saved = stored[form]?.prompt === prompt;
  return (
    <button
      type="button"
      class="session-input-secondary"
      disabled={saved || disabled}
      onClick={() => onStored(saveDefaults(form, prompt))}
    >
      {saveLabel(saved)}
    </button>
  );
}

/** Whether the daemon can launch, read once as 新セッションを起動 opens. */
function useLauncherProbe(): LauncherProbe {
  const { ws } = useApp();
  const [probe, setProbe] = useState<LauncherProbe>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    ws.sessionLauncherConfig()
      .then((res) => {
        if (cancelled) return;
        if (res.ok) setProbe({ status: "ready" });
        else if (res.error.code === "launcher_not_configured") setProbe({ status: "unconfigured" });
        else setProbe({ status: "error", message: res.error.msg });
      })
      .catch((err: unknown) => {
        if (!cancelled) setProbe({ status: "error", message: errorMessage(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [ws]);
  return probe;
}

/** What the session runs as, as the daemon reads it (`session_runs_as`): read
 * once as a form opens, so the form holds it while open and starts from it
 * anew each time it opens. */
type RunsAsRead =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; runsAs: SpelledRunsAs };

function useSessionRunsAs(sid: string): RunsAsRead {
  const { ws } = useApp();
  const [read, setRead] = useState<RunsAsRead>({ status: "loading" });
  useEffect(() => {
    let cancelled = false;
    ws.sessionRunsAs(sid)
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setRead({ status: "error", message: res.error.msg });
          return;
        }
        const { ok: _ok, ...runsAs } = res;
        setRead({ status: "ready", runsAs });
      })
      .catch((err: unknown) => {
        if (!cancelled) setRead({ status: "error", message: errorMessage(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [ws, sid]);
  return read;
}

/** A form's dialog while what it opens on is read (確認中…), or why it could
 * not be. */
function FormPending({ text, failed }: { text: string; failed: boolean }) {
  return (
    <div class="modal-dialog-body">
      {failed ? (
        <div class="session-input-notice session-input-notice-danger" role="alert">
          <p class="session-input-notice-detail">{text}</p>
        </div>
      ) : (
        <p class="status-empty">{text}</p>
      )}
    </div>
  );
}

/** The text of a read not ready yet: 確認中…, or why it failed. */
function pendingText(read: { status: "loading" } | { status: "error"; message: string }): string {
  return read.status === "loading" ? "確認中…" : read.message;
}

/** 新セッションを起動: a new session in the cwd, once the daemon says it can
 * launch and what the session `sid` runs as, which its model and effort open
 * on (`initialLaunchForm`). Only the prompt is saved as the default. */
function LaunchForm({
  sid,
  cwd,
  launch,
  blocked,
  onLaunched,
}: {
  sid: string;
  cwd: string;
  launch: StatusLaunch;
  blocked: boolean;
  onLaunched: () => void;
}) {
  const probe = useLauncherProbe();
  const runsAs = useSessionRunsAs(sid);
  if (probe.status !== "ready") {
    return <FormPending text={probeText(probe)} failed={probe.status !== "loading"} />;
  }
  if (runsAs.status !== "ready") {
    return <FormPending text={pendingText(runsAs)} failed={runsAs.status === "error"} />;
  }
  return (
    <LaunchFormBody
      cwd={cwd}
      runsAs={runsAs.runsAs}
      launch={launch}
      blocked={blocked}
      onLaunched={onLaunched}
    />
  );
}

function LaunchFormBody({
  cwd,
  runsAs,
  launch,
  blocked,
  onLaunched,
}: {
  cwd: string;
  runsAs: SpelledRunsAs;
  launch: StatusLaunch;
  blocked: boolean;
  onLaunched: () => void;
}) {
  const [stored, setStored] = useState(() => readDefaults());
  const [form, setForm] = useState<SessionCreatorForm>(() =>
    initialLaunchForm(cwd, stored.launch, runsAs),
  );
  // Reasons show once a launch was refused, then follow the edits.
  const [showIssues, setShowIssues] = useState(false);
  // Whether a launch was sent from this opening: what it came to shows here
  // only then, not what an earlier opening's launch came to.
  const [sent, setSent] = useState(false);
  const focusPrompt = useFocusAtEnd();
  // prompt の md | source (ComposePreview.tsx)。起動したら source に戻す。
  const view = useComposeView();

  const check = showIssues ? checkSessionCreatorForm(form) : null;
  const issues = check && !check.ok ? check.issues : {};
  const reasons = [
    ...(issues.model !== undefined ? [`--model: ${issues.model}`] : []),
    ...(issues.effort !== undefined ? [`--effort: ${issues.effort}`] : []),
    ...(issues.prompt !== undefined ? [`prompt: ${issues.prompt}`] : []),
    ...(check && !check.ok ? check.general : []),
  ];
  const model = shownModel(form);
  const effort = shownEffort(form);
  const running = launch.state.status === "running";

  function update(change: Partial<SessionCreatorForm>): void {
    setForm({ ...form, ...change });
  }

  function submit(e: JSX.TargetedSubmitEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (blocked) return;
    view.reset();
    const read = checkSessionCreatorForm(form);
    if (!read.ok) {
      setShowIssues(true);
      return;
    }
    setSent(true);
    void launch.start(read.launch).then((settled) => {
      if (launchSucceeded(settled)) onLaunched();
    });
  }

  // ⌘/Ctrl+Enter launches through the form's own submit, with the FAB's
  // judgement: a bare Enter and an IME's confirming Enter stay a newline.
  function launchOnModEnter(e: JSX.TargetedKeyboardEvent<HTMLTextAreaElement>): void {
    if (!shouldSendOnKeyDown(e)) return;
    e.preventDefault();
    e.currentTarget.form?.requestSubmit();
  }

  return (
    <div class="modal-dialog-body">
      <form class="status-prompt-form status-launch-form" onSubmit={submit}>
        <p class="status-prompt-where">
          <span>cwd</span>
          <code>{cwd}</code>
        </p>
        <div
          class="compose-frame"
          data-compose-view={view.source ? undefined : "md"}
          ref={view.frameRef}
        >
          <textarea
            ref={focusPrompt}
            autoFocus
            class="session-input-textarea"
            aria-label="新しいセッションの最初の prompt"
            placeholder="空なら起動コマンドが決める (⌘+Enter で起動)"
            value={form.prompt}
            onInput={(e) => update({ prompt: e.currentTarget.value })}
            onKeyDown={launchOnModEnter}
            onPaste={pasteHtmlAsMarkdown}
            // As the FAB's: while it is sent, the text stays what was sent.
            readOnly={running}
          />
          {view.source ? null : <ComposePreview text={form.prompt} />}
        </div>
        <FormIssues reasons={reasons} />
        <div class="session-input-actions">
          <PasteButton view={view} disabled={running} />
          <ComposeViewTabs view={view} />
          <PromptSaveButton
            form="launch"
            prompt={form.prompt}
            stored={stored}
            onStored={setStored}
            disabled={running}
          />
          <OverrideSelect
            groups={launchPicks("--model", LAUNCH_MODELS, model, "model を選ぶ")}
            chosen={model}
            // A model chosen takes its default effort, over one chosen before.
            onChoose={(chosen) => update({ model: chosen, effort: undefined })}
            disabled={running}
            label="--model"
          />
          <OverrideSelect
            groups={launchPicks("--effort", LAUNCH_EFFORTS, effort, "effort を選ぶ")}
            chosen={effort}
            onChoose={(chosen) => update({ effort: chosen })}
            disabled={running}
            label="--effort"
          />
          <button
            type="submit"
            class="session-input-send"
            title="⌘+Enter でも起動する"
            disabled={blocked}
          >
            {running ? "起動中…" : "起動"}
          </button>
        </div>
        {sent && !running ? (
          <LaunchResultCard
            state={launch.state}
            title="新セッションを起動"
            className="status-launch-result"
          />
        ) : null}
      </form>
    </div>
  );
}

/** The `--model` / `--effort` of a restart or fork: what the session runs as
 * (`runsAs`) until the person chooses, a field the webui cannot name for the
 * session showing as 元の model / 元の effort. A model chosen takes its
 * `DEFAULT_LAUNCH_EFFORT`, over an effort chosen before; an effort may be
 * chosen alone. */
function RunsAsPicks({
  runsAs,
  chosen,
  onChoose,
  disabled,
}: {
  runsAs: RunsAs;
  chosen: RunsAs;
  onChoose: (chosen: RunsAs) => void;
  disabled: boolean;
}) {
  const shown = shownRunsAs(runsAs, chosen);
  return (
    <>
      <OverrideSelect
        groups={launchPicks("--model", LAUNCH_MODELS, shown.model ?? "", "元の model")}
        chosen={shown.model ?? ""}
        onChoose={(value) => {
          const model = LAUNCH_MODELS.find((m) => m === value);
          if (model !== undefined) onChoose(chooseModel(model));
        }}
        disabled={disabled}
        label="--model"
      />
      <OverrideSelect
        groups={launchPicks("--effort", LAUNCH_EFFORTS, shown.effort ?? "", "元の effort")}
        chosen={shown.effort ?? ""}
        onChoose={(value) => {
          const effort = LAUNCH_EFFORTS.find((e) => e === value);
          if (effort !== undefined) onChoose(chooseEffort(chosen, effort));
        }}
        disabled={disabled}
        label="--effort"
      />
    </>
  );
}

/** What tells the 再起動 form from the fork one, apart from the send: which
 * saved prompt it opens on and what its text and send button say. */
interface ResumeFormKind {
  form: "restart" | "fork";
  /** The first prompt when nothing was saved. */
  defaultPrompt: string;
  formClass: string;
  promptLabel: string;
  placeholder: string;
  sendTitle: string;
  sendLabel: string;
  sendingLabel: string;
}

const RESTART_FORM: ResumeFormKind = {
  form: "restart",
  defaultPrompt: RESTART_PROMPT,
  formClass: "status-restart-form",
  promptLabel: "再起動後の最初の prompt",
  placeholder: "resume したセッションに最初に渡す文 (⌘+Enter で再起動)",
  sendTitle: "⌘+Enter でも再起動する",
  sendLabel: "再起動",
  sendingLabel: "再起動中…",
};

const FORK_FORM: ResumeFormKind = {
  form: "fork",
  defaultPrompt: FORK_PROMPT,
  formClass: "status-fork-form",
  promptLabel: "fork したセッションの最初の prompt",
  placeholder: "fork したセッションに最初に渡す文 (⌘+Enter で fork)",
  sendTitle: "⌘+Enter でも fork する",
  sendLabel: "fork",
  sendingLabel: "fork 中…",
};

/** Sends a resume form's prompt with the model and effort it shows; returns
 * why it was not sent, nothing when it was. */
type ResumeSend = (prompt: string, shown: RunsAs) => readonly string[];

interface ResumeFormProps {
  kind: ResumeFormKind;
  /** The restart or fork is running: the form holds what was sent. */
  busy: boolean;
  blocked: boolean;
  send: ResumeSend;
  /** What the send came to, shown in the form once it sent from this
   * opening; null while there is nothing to show. */
  result: JSX.Element | null;
}

/** A form that resumes the session `sid` — 再起動, or fork (a resume with
 * `fork_session`) — once the daemon says what the session runs as: the resumed session's first prompt, and its model and effort,
 * which open on what the daemon would fill a resume left as it opened with
 * (`RunsAsPicks` over `namedRunsAs` of `session_runs_as`). What the form
 * shows goes with the send (`shownRunsAs`), so the session is resumed on what
 * the person saw. Only the prompt is saved as the default, each form's under
 * its own key. */
function ResumeForm({ sid, ...props }: ResumeFormProps & { sid: string }) {
  const read = useSessionRunsAs(sid);
  if (read.status !== "ready") {
    return <FormPending text={pendingText(read)} failed={read.status === "error"} />;
  }
  return <ResumeFormBody runsAs={namedRunsAs(read.runsAs)} {...props} />;
}

function ResumeFormBody({
  kind,
  runsAs,
  busy,
  blocked,
  send,
  result,
}: ResumeFormProps & {
  /** What the model and effort picks open on; null: the form has no picks,
   * and sends none (the 再起動 of a session that ended). */
  runsAs: RunsAs | null;
}) {
  const [stored, setStored] = useState(() => readDefaults());
  const [draft, setDraft] = useState(() => stored[kind.form]?.prompt ?? kind.defaultPrompt);
  const [chosen, setChosen] = useState<RunsAs>({});
  const [refused, setRefused] = useState<readonly string[]>([]);
  // Whether it was sent from this opening (see LaunchForm's `sent`).
  const [sent, setSent] = useState(false);
  const focusDraft = useFocusAtEnd();
  // prompt の md | source (ComposePreview.tsx)。送ったら source に戻す。
  const view = useComposeView();

  // A blank text is sent too: the session starts without a prompt (kawaz
  // 2026-12-08).
  function sendDraft(): void {
    if (blocked) return;
    view.reset();
    const reasons = send(draft, runsAs === null ? {} : shownRunsAs(runsAs, chosen));
    setRefused(reasons);
    if (reasons.length === 0) setSent(true);
  }

  function submit(e: JSX.TargetedSubmitEvent<HTMLFormElement>): void {
    e.preventDefault();
    sendDraft();
  }

  // ⌘/Ctrl+Enter sends, as in the composer (same judgement); a bare Enter and
  // an IME's confirming Enter stay a newline.
  function sendOnModEnter(e: JSX.TargetedKeyboardEvent<HTMLTextAreaElement>): void {
    if (!shouldSendOnKeyDown(e)) return;
    e.preventDefault();
    sendDraft();
  }

  return (
    <div class="modal-dialog-body">
      <form class={`status-prompt-form ${kind.formClass}`} onSubmit={submit}>
        <div
          class="compose-frame"
          data-compose-view={view.source ? undefined : "md"}
          ref={view.frameRef}
        >
          <textarea
            ref={focusDraft}
            autoFocus
            class="session-input-textarea"
            aria-label={kind.promptLabel}
            placeholder={kind.placeholder}
            value={draft}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={sendOnModEnter}
            onPaste={pasteHtmlAsMarkdown}
            // As the FAB's: while it is sent, the text stays what was sent.
            readOnly={busy}
          />
          {view.source ? null : <ComposePreview text={draft} />}
        </div>
        <FormIssues reasons={refused} />
        <div class="session-input-actions">
          <PasteButton view={view} disabled={busy} />
          <ComposeViewTabs view={view} />
          <PromptSaveButton
            form={kind.form}
            prompt={draft}
            stored={stored}
            onStored={setStored}
            disabled={busy}
          />
          {runsAs !== null ? (
            <RunsAsPicks runsAs={runsAs} chosen={chosen} onChoose={setChosen} disabled={busy} />
          ) : null}
          <button
            type="submit"
            class="session-input-send"
            title={kind.sendTitle}
            disabled={blocked}
          >
            {busy ? kind.sendingLabel : kind.sendLabel}
          </button>
        </div>
        {sent ? result : null}
      </form>
    </div>
  );
}

/** The 再起動 form: `session_restart` with the form's prompt and what it
 * shows (`restartAsk`). */
function RestartForm({
  sid,
  restart,
  blocked,
  onSent,
  onRestarted,
}: {
  sid: string;
  restart: SessionRestart;
  blocked: boolean;
  /** The restart was asked for. */
  onSent: () => void;
  onRestarted: () => void;
}) {
  const send: ResumeSend = (prompt, shown) => {
    onSent();
    void restart.start(restartAsk(prompt, shown)).then((result) => {
      if (result.ok) onRestarted();
    });
    return [];
  };
  return (
    <ResumeForm
      sid={sid}
      kind={RESTART_FORM}
      busy={restart.busy}
      blocked={blocked}
      send={send}
      result={restart.result !== null ? <RestartResultCard result={restart.result} /> : null}
    />
  );
}

/** The 再起動 form of a session that ended: the restart's form without the
 * model and effort picks, whose send resumes the session in its cwd as
 * `session_launch` (`endedRestartLaunch`) — no process to stop. What it came
 * to is shown as a launch's. */
function EndedRestartForm({
  sid,
  cwd,
  name,
  resume,
  blocked,
  onSent,
  onResumed,
}: {
  sid: string;
  cwd: string;
  name: string;
  resume: StatusLaunch;
  blocked: boolean;
  /** The resume was asked for. */
  onSent: () => void;
  onResumed: () => void;
}) {
  const running = resume.state.status === "running";
  const send: ResumeSend = (prompt) => {
    const read = endedRestartLaunch({ sid, cwd, name, prompt });
    if (!read.ok) return read.failure.issues.map((issue) => issue.message);
    onSent();
    void resume.start(read.value).then((settled) => {
      if (launchSucceeded(settled)) onResumed();
    });
    return [];
  };
  return (
    <ResumeFormBody
      kind={RESTART_FORM}
      runsAs={null}
      busy={running}
      blocked={blocked}
      send={send}
      result={
        running ? null : (
          <LaunchResultCard state={resume.state} title="再起動" className="status-restart-result" />
        )
      }
    />
  );
}

/** The fork form: the restart's resume as `session_launch` with
 * `fork_session` (`forkLaunch`) in the session's cwd under its name, the
 * session itself left running. */
function ForkForm({
  sid,
  cwd,
  name,
  fork,
  blocked,
  onForked,
}: {
  sid: string;
  cwd: string;
  name: string;
  fork: StatusLaunch;
  blocked: boolean;
  onForked: () => void;
}) {
  const running = fork.state.status === "running";
  const send: ResumeSend = (prompt, shown) => {
    const read = forkLaunch({ sid, cwd, name, prompt, shown });
    if (!read.ok) return read.failure.issues.map((issue) => issue.message);
    void fork.start(read.value).then((settled) => {
      if (launchSucceeded(settled)) onForked();
    });
    return [];
  };
  return (
    <ResumeForm
      sid={sid}
      kind={FORK_FORM}
      busy={running}
      blocked={blocked}
      send={send}
      result={
        running ? null : (
          <LaunchResultCard state={fork.state} title="fork" className="status-fork-result" />
        )
      }
    />
  );
}

/** One row of an operations list: what it is, one line on what it does, and
 * the button that does it at the end. The danger zone's kill is a row of the
 * same shape. With `onPress`, a click anywhere in the row does what its button
 * does (the button stays the one thing the keyboard reaches); the kill's row
 * has none, so only its button ends the session. */
export function ActionRow({
  name,
  description,
  onPress,
  detail,
  children,
}: {
  name: string;
  description: string;
  onPress?: (() => void) | undefined;
  /** What opens under the row's text and button, in the row's frame. */
  detail?: JSX.Element | null;
  children: JSX.Element;
}) {
  return (
    <li
      class={onPress ? "status-action status-action-pressable" : "status-action"}
      onClick={onPress}
    >
      <span class="status-action-what">
        <span class="status-action-name">{name}</span>
        <span class="status-action-desc">{description}</span>
      </span>
      {children}
      {detail ?? null}
    </li>
  );
}

/** セッション操作: 新セッションを起動 (a new session in this session's cwd,
 * with the model, effort and prompt chosen in its dialog and nothing else — no
 * name, no resume), 再起動 (`restartShown`) and fork (a new session on this
 * one's history, this one left running; it needs the cwd, not the process),
 * each opening its dialog.
 *
 * A move here that asked for the 再起動 (the Timeline's 再起動 by
 * プロセスは停止済み, navigation.ts `openStatusDialog`) opens it as a press of
 * its row does, once the row is there to press: the request held in the store
 * (`arrivalDialog`) is answered while rendering (react.dev "Adjusting some
 * state when a prop changes"). The request stays until the dialog closes or
 * sends, so the list mounted again before that (the panel waiting for the
 * snapshot) opens it again, and after that does not. */
export function SessionActions({
  sid,
  cwd,
  name,
  launch,
  fork,
  restart,
  restartShown,
  ended,
  blocked,
  autoRestart,
}: {
  sid: string;
  cwd: string | null;
  /** The session's name, which the fork's launch carries. */
  name: string;
  launch: StatusLaunch;
  fork: StatusLaunch;
  restart: SessionRestart;
  restartShown: boolean;
  /** The session ended (no peer, no agents row): its 再起動 resumes it in its
   * cwd as a launch (`restart.ofEnded`), with nothing to stop. */
  ended: boolean;
  /** Something of the tab's (a launch, a fork, a restart, the kill) is
   * running: the sends wait. */
  blocked: boolean;
  /** The last restart the daemon did of the session on its own (DR-0079
   * §11); undefined when it did none. */
  autoRestart: SessionAutoRestart | undefined;
}) {
  const { store } = useApp();
  const [opened, setOpened] = useState<"launch" | "restart" | "resume" | "fork" | null>(null);
  const arrival = useStoreState(store, (s) =>
    s.arrivalDialog !== null && s.arrivalDialog.sid === sid ? s.arrivalDialog : null,
  );
  const [answered, setAnswered] = useState<ArrivalDialogRequest | null>(null);
  // The 再起動 the arrival asked for has had its one opening.
  const settleArrival = () => {
    if (arrival !== null) store.dispatch({ type: "arrival-dialog/settled" });
  };
  const close = () => {
    setOpened(null);
    settleArrival();
  };
  const openLaunch = cwd === null ? undefined : () => setOpened("launch");
  // A restart of the live session stops it on the way: while it runs, the
  // session is between its processes, not ended.
  const resumesEnded = ended && !restart.busy;
  const restartRowShown = restartShown || resumesEnded;
  const openRestart = resumesEnded
    ? cwd === null
      ? undefined
      : () => setOpened("resume")
    : () => setOpened("restart");
  const openFork = cwd === null ? undefined : () => setOpened("fork");
  if (arrival !== null && arrival !== answered && restartRowShown && openRestart !== undefined) {
    setAnswered(arrival);
    openRestart();
  }
  return (
    <section class="status-section status-session-actions">
      <h3 class="status-section-title">セッション操作</h3>
      <ul class="status-actions">
        <ActionRow
          name="新セッションを起動"
          description={
            cwd === null
              ? "このセッションの cwd が分からないので起動できません (切断中)"
              : "同じ cwd で、別のセッションを立てる"
          }
          onPress={openLaunch}
        >
          <button type="button" class="status-action-open" disabled={openLaunch === undefined}>
            起動
          </button>
        </ActionRow>
        {restartRowShown ? (
          <ActionRow
            name="再起動"
            description={
              !resumesEnded
                ? "止めてから同じ session_id で resume する"
                : cwd === null
                  ? "このセッションの cwd が分からないので起動できません (切断中)"
                  : "同じ session_id で resume する"
            }
            onPress={openRestart}
          >
            <button type="button" class="status-action-open" disabled={openRestart === undefined}>
              再起動
            </button>
          </ActionRow>
        ) : null}
        <ActionRow
          name="fork"
          description={
            cwd === null
              ? "このセッションの cwd が分からないので fork できません (切断中)"
              : "このセッションを続けたまま、同じ履歴の新しいセッションを起動する"
          }
          onPress={openFork}
        >
          <button type="button" class="status-action-open" disabled={openFork === undefined}>
            fork
          </button>
        </ActionRow>
      </ul>
      <LaunchResultCard
        state={launch.state}
        title="新セッションを起動"
        className="status-launch-result"
      />
      {restart.result ? <RestartResultCard result={restart.result} /> : null}
      {autoRestart ? <AutoRestartCard record={autoRestart} /> : null}
      <LaunchResultCard
        state={restart.ofEnded.state}
        title="再起動"
        className="status-restart-result"
      />
      <LaunchResultCard state={fork.state} title="fork" className="status-fork-result" />
      {opened === "launch" && cwd !== null ? (
        <ModalDialog
          title="新セッションを起動"
          closable={launch.state.status !== "running"}
          onClose={close}
        >
          <LaunchForm sid={sid} cwd={cwd} launch={launch} blocked={blocked} onLaunched={close} />
        </ModalDialog>
      ) : null}
      {opened === "restart" ? (
        <ModalDialog title="再起動" closable={!restart.busy} onClose={close}>
          <RestartForm
            sid={sid}
            restart={restart}
            blocked={blocked}
            onSent={settleArrival}
            onRestarted={close}
          />
        </ModalDialog>
      ) : null}
      {opened === "resume" && cwd !== null ? (
        <ModalDialog
          title="再起動"
          closable={restart.ofEnded.state.status !== "running"}
          onClose={close}
        >
          <EndedRestartForm
            sid={sid}
            cwd={cwd}
            name={name}
            resume={restart.ofEnded}
            blocked={blocked}
            onSent={settleArrival}
            onResumed={close}
          />
        </ModalDialog>
      ) : null}
      {opened === "fork" && cwd !== null ? (
        <ModalDialog title="fork" closable={fork.state.status !== "running"} onClose={close}>
          <ForkForm
            sid={sid}
            cwd={cwd}
            name={name}
            fork={fork}
            blocked={blocked}
            onForked={close}
          />
        </ModalDialog>
      ) : null}
    </section>
  );
}
