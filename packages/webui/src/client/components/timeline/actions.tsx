// 選択中の項目に対する操作 (dump のダイアログ) と fork 地点の区切り線。
import { useState } from "preact/hooks";
import { type DumpAdjustModel, type ForkOrigin } from "@ccmsg/protocol";
import { fileHref, sessionHref } from "../../locator.ts";
import { useApp } from "../../context.ts";
import { formatBytes } from "../../utils.ts";
import {
  adjustPromptOf,
  dumpRanges,
  sessionDumpRequest,
  type DumpRange,
} from "../../session-dump-action.ts";
import { ModalDialog } from "../ModalDialog.tsx";

/** The seam in a forked session: everything above it was copied from the
 * ancestor when the fork was taken, everything below is this session's own.
 * A labelled hairline in the sidebar's `.tree-section-label` register — the
 * point is to be findable while scrolling past, not to announce itself. */
export function ForkDivider({ origin }: { origin: ForkOrigin }) {
  return (
    <div class="tl-fork-divider">
      <span class="tl-fork-divider-label">
        {"ここから fork ("}
        <a href={sessionHref(origin.sid)} title={origin.sid}>
          {`元: ${origin.sid.slice(0, 8)}`}
        </a>
        {")"}
      </span>
    </div>
  );
}

/** 書き出したファイル (dump と調整後)。path は daemon ホスト上の絶対パスで、
 * 次にすることは「別のセッションに渡す」なので表示したまま残す。 */
interface WrittenFile {
  path: string;
  bytes: number;
}

/** 実行の進み具合 (DR-0081 §2)。dump を書いてから、調整プロンプトがあれば
 * 調整する。調整に失敗しても dump のパスは残す。 */
type DumpRun =
  | { kind: "idle" }
  | { kind: "dumping" }
  | { kind: "dump_failed"; msg: string }
  | { kind: "adjusting"; dump: WrittenFile }
  | { kind: "done"; dump: WrittenFile; adjusted: WrittenFile | null }
  | { kind: "adjust_failed"; dump: WrittenFile; msg: string };

const RANGES: readonly DumpRange[] = ["all", "until", "since"];

const RANGE_LABELS: Record<DumpRange, string> = {
  all: "すべて",
  until: "ここまで",
  since: "ここから",
};

/** 調整を実行するモデル (DR-0081 §4)。並びが分割ボタンの並び。 */
const ADJUST_MODELS: readonly DumpAdjustModel[] = ["sonnet", "hydrogen"];

/** 書き出したファイルの 1 行: パスのコピーのボタン、Files タブでそのファイルを
 * 開くリンク、大きさ。`onOpen` が無い間 (実行中) はリンクにせず字だけを出す。
 * コピーできない環境 (insecure context、権限の拒否) でも、パスは選択できる字の
 * まま画面に残る。 */
function WrittenFileRow({
  label,
  file,
  sid,
  onOpen,
}: {
  label: string;
  file: WrittenFile;
  sid: string;
  onOpen: (() => void) | undefined;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div class="dump-dialog-path">
      <span class="dump-dialog-path-label">{label}</span>
      <button
        type="button"
        class="status-action-open dump-dialog-copy"
        onClick={() => {
          void navigator.clipboard
            ?.writeText(file.path)
            .then(() => setCopied(true))
            .catch(() => setCopied(false));
        }}
      >
        {copied ? "コピー済み" : "コピー"}
      </button>
      {onOpen === undefined ? (
        <code>{file.path}</code>
      ) : (
        <a class="dump-dialog-open" href={fileHref(sid, file.path)} onClick={onOpen}>
          <code>{file.path}</code>
        </a>
      )}
      <span class="dump-dialog-bytes">{formatBytes(file.bytes)}</span>
    </div>
  );
}

/** 「チャットを dump」のダイアログ (DR-0081)。除外・範囲・調整プロンプトを
 * 選んで実行する。範囲の「ここまで」「ここから」は Timeline で選択中の項目が
 * 基準で、その項目を含む。選択が無ければ「すべて」だけを選べる。 */
export function DumpDialog({
  sid,
  position,
  onClose,
}: {
  sid: string;
  position: string;
  onClose: () => void;
}) {
  const { ws } = useApp();
  // 除外は既定でどちらも ON (DR-0081 §2)。残す側を明示操作にする。
  const [noThinking, setNoThinking] = useState(true);
  const [noAgent, setNoAgent] = useState(true);
  const [range, setRange] = useState<DumpRange>("all");
  const [prompt, setPrompt] = useState("");
  // 調整のモデルはこのダイアログの間だけ持ち、保存しない。
  const [model, setModel] = useState<DumpAdjustModel>("sonnet");
  const [run, setRun] = useState<DumpRun>({ kind: "idle" });
  const ranges = dumpRanges(position);
  const running = run.kind === "dumping" || run.kind === "adjusting";
  const adjustPrompt = adjustPromptOf(prompt);

  async function execute(): Promise<void> {
    setRun({ kind: "dumping" });
    let dump: WrittenFile;
    try {
      const res = await ws.sessionDumpFile(
        sessionDumpRequest({ sid, position, range, noThinking, noAgent }),
      );
      if (!res.ok) {
        setRun({ kind: "dump_failed", msg: res.error.msg });
        return;
      }
      dump = { path: res.path, bytes: res.bytes };
    } catch (e: unknown) {
      setRun({ kind: "dump_failed", msg: String(e) });
      return;
    }
    if (adjustPrompt === null) {
      setRun({ kind: "done", dump, adjusted: null });
      return;
    }
    setRun({ kind: "adjusting", dump });
    try {
      const res = await ws.sessionDumpAdjust(dump.path, adjustPrompt, model);
      setRun(
        res.ok
          ? { kind: "done", dump, adjusted: { path: res.path, bytes: res.bytes } }
          : { kind: "adjust_failed", dump, msg: res.error.msg },
      );
    } catch (e: unknown) {
      setRun({ kind: "adjust_failed", dump, msg: String(e) });
    }
  }

  return (
    <ModalDialog title="チャットを dump" closable={!running} onClose={onClose} class="dump-dialog">
      <div class="modal-dialog-body">
        <form
          class="dump-dialog-form"
          onSubmit={(e) => {
            e.preventDefault();
            void execute();
          }}
        >
          <fieldset class="dump-dialog-field" disabled={running}>
            <legend>除外</legend>
            <label>
              <input
                type="checkbox"
                checked={noThinking}
                onChange={(e) => setNoThinking(e.currentTarget.checked)}
              />
              thinking
            </label>
            <label>
              <input
                type="checkbox"
                checked={noAgent}
                onChange={(e) => setNoAgent(e.currentTarget.checked)}
              />
              agent 機構
            </label>
          </fieldset>
          <fieldset class="dump-dialog-field" disabled={running}>
            <legend>範囲</legend>
            {RANGES.map((r) => (
              <label key={r}>
                <input
                  type="radio"
                  name="dump-range"
                  value={r}
                  checked={range === r}
                  disabled={!ranges.includes(r)}
                  onChange={() => setRange(r)}
                />
                {RANGE_LABELS[r]}
              </label>
            ))}
          </fieldset>
          <fieldset class="dump-dialog-prompt">
            <legend>調整プロンプト</legend>
            <textarea
              aria-label="調整プロンプト"
              placeholder="空なら dump だけを書き出す"
              value={prompt}
              readOnly={running}
              onInput={(e) => setPrompt(e.currentTarget.value)}
            />
          </fieldset>
          <div
            class="dump-dialog-models joined-buttons"
            role="radiogroup"
            aria-label="調整のモデル"
          >
            {ADJUST_MODELS.map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                class={m === model ? "tl-thinking-tab active" : "tl-thinking-tab"}
                aria-checked={m === model}
                disabled={running || adjustPrompt === null}
                onClick={() => setModel(m)}
              >
                {m}
              </button>
            ))}
          </div>
          <p class="dump-dialog-note">
            {ranges.length === 1
              ? "Timeline で項目を選ぶと、ここまで・ここからを選べます (その項目を含む)。"
              : "ここまで・ここからは、選択中の項目を含みます。"}
            調整プロンプトを書くと、書き出した dump
            を選んだモデルがその指示で書き直し、同じ置き場の別のファイルに書き出します。
          </p>
          <div class="dump-dialog-actions">
            <button type="submit" class="session-input-send" disabled={running}>
              {run.kind === "dumping"
                ? "dump 出力中…"
                : run.kind === "adjusting"
                  ? "調整中…"
                  : "実行"}
            </button>
          </div>
        </form>
        <DumpRunResult run={run} sid={sid} onOpen={onClose} />
      </div>
    </ModalDialog>
  );
}

/** 実行の結果。ファイルのリンクは Files タブへ移るので、押したらダイアログを
 * 閉じる (`onOpen`)。調整中はダイアログを閉じられないのでリンクにしない。 */
function DumpRunResult({ run, sid, onOpen }: { run: DumpRun; sid: string; onOpen: () => void }) {
  switch (run.kind) {
    case "idle":
    case "dumping":
      return null;
    case "dump_failed":
      return (
        <div class="status-op-result dump-dialog-result" data-tone="error">
          <p class="status-op-result-title">dump に失敗しました</p>
          <p>{run.msg}</p>
        </div>
      );
    case "adjusting":
      return (
        <div class="status-op-result dump-dialog-result" data-tone="running">
          <WrittenFileRow label="dump" file={run.dump} sid={sid} onOpen={undefined} />
          <p>調整中… モデルの実行には数分かかることがあります。</p>
        </div>
      );
    case "done":
      return (
        <div class="status-op-result dump-dialog-result">
          <WrittenFileRow label="dump" file={run.dump} sid={sid} onOpen={onOpen} />
          {run.adjusted === null ? null : (
            <WrittenFileRow label="調整後" file={run.adjusted} sid={sid} onOpen={onOpen} />
          )}
        </div>
      );
    case "adjust_failed":
      return (
        <div class="status-op-result dump-dialog-result" data-tone="error">
          <WrittenFileRow label="dump" file={run.dump} sid={sid} onOpen={onOpen} />
          <p class="status-op-result-title">調整に失敗しました</p>
          <p>{run.msg}</p>
        </div>
      );
  }
}
