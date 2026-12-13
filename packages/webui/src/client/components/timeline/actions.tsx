// 選択中の項目に対する操作 (dump のダイアログ) と fork 地点の区切り線。
import { useEffect, useRef, useState } from "preact/hooks";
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
import { CopyButton } from "../CopyButton.tsx";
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

/** 1 回の実行の進み具合 (DR-0081 §2)。dump を書いてから、調整プロンプトが
 * あれば調整する。調整に失敗しても dump のパスは残す。`model` は調整した
 * モデルで、実行を押した時の値のまま (後で欄を変えても書き換えない)。 */
type DumpRunState =
  | { kind: "dumping" }
  | { kind: "dump_failed"; msg: string }
  | { kind: "adjusting"; dump: WrittenFile; model: DumpAdjustModel }
  | {
      kind: "done";
      dump: WrittenFile;
      adjusted: { file: WrittenFile; model: DumpAdjustModel } | null;
    }
  | { kind: "adjust_failed"; dump: WrittenFile; model: DumpAdjustModel; msg: string };

/** 実行 1 回分。`id` は結果の並びのキー。 */
interface DumpRun {
  id: number;
  state: DumpRunState;
}

const RANGES: readonly DumpRange[] = ["all", "until", "since"];

const RANGE_LABELS: Record<DumpRange, string> = {
  all: "すべて",
  until: "ここまで",
  since: "ここから",
};

/** 調整を実行するモデル (DR-0081 §4)。並びが分割ボタンの並び。 */
const ADJUST_MODELS: readonly DumpAdjustModel[] = ["sonnet", "hydrogen"];

/** 書き出したファイルの 1 行: 見出し、パスのコピーのボタン、Files タブでその
 * ファイルを開くリンク、大きさ。コピーできない環境 (insecure context、権限の
 * 拒否) でも、パスは選択できる字のまま画面に残る。 */
function WrittenFileRow({
  label,
  file,
  sid,
  onOpen,
}: {
  label: string;
  file: WrittenFile;
  sid: string;
  onOpen: () => void;
}) {
  return (
    <div class="dump-dialog-path">
      <span class="dump-dialog-path-label">{label}</span>
      <CopyButton value={file.path} label={`${label} のパス`} />
      <a class="dump-dialog-open" href={fileHref(sid, file.path)} onClick={onOpen}>
        <code>{file.path}</code>
      </a>
      <span class="dump-dialog-bytes">{formatBytes(file.bytes)}</span>
    </div>
  );
}

/** 「チャットを dump」のダイアログ (DR-0081)。除外・範囲・調整プロンプトを
 * 選んで実行する。範囲の「ここまで」「ここから」は Timeline で選択中の項目が
 * 基準で、その項目を含む。選択が無ければ「すべて」だけを選べる。
 *
 * 実行中もダイアログは塞がない: 欄を変えてもう一度実行でき (先の実行を待た
 * ない)、いつでも閉じられる。結果は実行ごとに 1 つずつ、新しいものを上に
 * 並べる。閉じた後に終わった実行の答えは捨てる (daemon 側の実行は止めない)。 */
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
  // 新しい実行が先頭。
  const [runs, setRuns] = useState<readonly DumpRun[]>([]);
  const nextRunId = useRef(0);
  // 答えを待っている要求は、閉じて外れた後にも返ってくる。外れた後は state に
  // 書かない (結果を見せる場所がもう無い)。
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const ranges = dumpRanges(position);
  const adjustPrompt = adjustPromptOf(prompt);

  function settle(id: number, state: DumpRunState): void {
    if (!mounted.current) return;
    setRuns((all) => all.map((r) => (r.id === id ? { ...r, state } : r)));
  }

  // 実行のたびに dump を書き直す。セッションは開いている間も進むので、同じ
  // 除外・範囲でも先の dump が今の会話と同じとは限らない。
  async function execute(): Promise<void> {
    const id = nextRunId.current;
    nextRunId.current += 1;
    const request = sessionDumpRequest({ sid, position, range, noThinking, noAgent });
    const adjust = adjustPrompt === null ? null : { prompt: adjustPrompt, model };
    setRuns((all) => [{ id, state: { kind: "dumping" } }, ...all]);
    let dump: WrittenFile;
    try {
      const res = await ws.sessionDumpFile(request);
      if (!res.ok) {
        settle(id, { kind: "dump_failed", msg: res.error.msg });
        return;
      }
      dump = { path: res.path, bytes: res.bytes };
    } catch (e: unknown) {
      settle(id, { kind: "dump_failed", msg: String(e) });
      return;
    }
    if (adjust === null) {
      settle(id, { kind: "done", dump, adjusted: null });
      return;
    }
    settle(id, { kind: "adjusting", dump, model: adjust.model });
    try {
      const res = await ws.sessionDumpAdjust(dump.path, adjust.prompt, adjust.model);
      settle(
        id,
        res.ok
          ? {
              kind: "done",
              dump,
              adjusted: { file: { path: res.path, bytes: res.bytes }, model: adjust.model },
            }
          : { kind: "adjust_failed", dump, model: adjust.model, msg: res.error.msg },
      );
    } catch (e: unknown) {
      settle(id, { kind: "adjust_failed", dump, model: adjust.model, msg: String(e) });
    }
  }

  return (
    <ModalDialog title="チャットを dump" closable onClose={onClose} class="dump-dialog">
      <div class="modal-dialog-body">
        <form
          class="dump-dialog-form"
          onSubmit={(e) => {
            e.preventDefault();
            void execute();
          }}
        >
          <fieldset class="dump-dialog-field">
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
          <fieldset class="dump-dialog-field">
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
                disabled={adjustPrompt === null}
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
            <button type="submit" class="session-input-send">
              実行
            </button>
          </div>
        </form>
        {runs.map((r) => (
          <DumpRunResult key={r.id} run={r} sid={sid} onOpen={onClose} />
        ))}
      </div>
    </ModalDialog>
  );
}

/** 実行 1 回の結果。ファイルのリンクは Files タブへ移るので、押したら
 * ダイアログを閉じる (`onOpen`)。 */
function DumpRunResult({ run, sid, onOpen }: { run: DumpRun; sid: string; onOpen: () => void }) {
  const { state } = run;
  switch (state.kind) {
    case "dumping":
      return (
        <div class="status-op-result dump-dialog-result" data-tone="running">
          <p class="status-op-result-title">dump 出力中…</p>
        </div>
      );
    case "dump_failed":
      return (
        <div class="status-op-result dump-dialog-result" data-tone="error">
          <p class="status-op-result-title">dump に失敗しました</p>
          <p>{state.msg}</p>
        </div>
      );
    case "adjusting":
      return (
        <div class="status-op-result dump-dialog-result" data-tone="running">
          <p class="status-op-result-title">{`${state.model} で調整中…`}</p>
          <WrittenFileRow label="dump" file={state.dump} sid={sid} onOpen={onOpen} />
          <p>モデルの実行には数分かかることがあります。</p>
        </div>
      );
    case "done":
      return (
        <div class="status-op-result dump-dialog-result">
          <WrittenFileRow label="dump" file={state.dump} sid={sid} onOpen={onOpen} />
          {state.adjusted === null ? null : (
            <WrittenFileRow
              label={`調整後 (${state.adjusted.model})`}
              file={state.adjusted.file}
              sid={sid}
              onOpen={onOpen}
            />
          )}
        </div>
      );
    case "adjust_failed":
      return (
        <div class="status-op-result dump-dialog-result" data-tone="error">
          <WrittenFileRow label="dump" file={state.dump} sid={sid} onOpen={onOpen} />
          <p class="status-op-result-title">{`${state.model} での調整に失敗しました`}</p>
          <p>{state.msg}</p>
        </div>
      );
  }
}
