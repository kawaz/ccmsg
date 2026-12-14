// agy's processes as the host's process list shows them (DR-0066 §6, §9,
// §10, Q21〜Q23): the AgyProcessView of agy run on the host.
//
// A process is told from another by its start time, to the second, and its
// command line, both as `ps` lists them (Q22, A29). The command line is the
// one agy's body runs under: `agy` is a wrapper that execs the body (A7), so
// the arguments the daemon started it with are not what the list shows, and
// what is recorded to compare with is read from the list once the start's
// init came (agy.ts). Which conversation a process holds is read from its
// arguments alone (`--conversation <agyid>`), not from the files it has open
// (Q21).
//
// Cost: one `ps -p <pid>` (about 4 ms) for each process looked at, and one
// `ps -A` (about 60 ms with a thousand processes) for each look for other
// processes of a conversation: before a process is started for a
// conversation that goes on, and after a start's init. A process whose pid is
// not there at all is answered without a `ps` (signal 0).
import { errorText } from "@ccmsg/protocol/parse";
import { LSTART_LENGTH, parseLstart } from "./process-start.ts";
import type {
  AgyListedProcess,
  AgyProcessIdentity,
  AgyProcessMark,
  AgyProcessView,
  AgySent,
} from "./agy.ts";

/** How long a `ps` may take before it is killed and its list taken as not
 * read. */
export const AGY_PS_WAIT_MS = 5_000;

/** One process as `ps -o pid=,pgid=,lstart=,command=` lists it. */
export interface PsRow extends AgyListedProcess {
  pgid: number;
}

/** `  pid  pgid Mon Dec  7 20:33:56 2026     command…`: lstart in the C
 * locale (parseLstart). */
const PS_LINE = new RegExp(
  `^\\s*(\\d+)\\s+(\\d+)\\s+(.{${String(LSTART_LENGTH)}})\\s+(\\S.*)$`,
  "u",
);

/** One line of the list, or undefined when it is not one. The start time is
 * in UTC, which `ps` is run in, and is kept as an ISO string to the
 * second. */
export function parsePsLine(line: string): PsRow | undefined {
  const m = PS_LINE.exec(line);
  if (m === null) return undefined;
  const [, pid, pgid, lstart, command] = m;
  const started = parseLstart(lstart ?? "");
  if (started === undefined || command === undefined) return undefined;
  return {
    pid: Number(pid),
    pgid: Number(pgid),
    startedAt: new Date(started).toISOString(),
    command,
  };
}

type PsRead = { ok: true; rows: PsRow[] } | { ok: false; why: string };

/** `ps` over `which` (`-A`, or `-p <pid>`). A list with no line for `-p`
 * (exit 1, nothing said) is the process not being there. */
function spawnPs(which: string[]) {
  return Bun.spawn(["ps", "-ww", "-o", "pid=,pgid=,lstart=,command=", ...which], {
    // lstart's words in English whatever the daemon's locale is, and its
    // time in UTC: no time zone's daylight saving makes an hour of it twice.
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: AGY_PS_WAIT_MS,
    killSignal: "SIGKILL",
  });
}

async function ps(which: string[]): Promise<PsRead> {
  let proc: ReturnType<typeof spawnPs>;
  try {
    proc = spawnPs(which);
  } catch (e) {
    return { ok: false, why: `ps を起こせなかった: ${errorText(e)}` };
  }
  // Both pipes drained at once: a child blocked writing to an unread pipe
  // never exits.
  const [code, text, said] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0 && !(code === 1 && text.trim() === "" && said.trim() === "")) {
    return {
      ok: false,
      why: `ps が終了コード ${String(code)} で終わった: ${said.trim().slice(0, 200)}`,
    };
  }
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const row = parsePsLine(line);
    if (row !== undefined) rows.push(row);
  }
  return { ok: true, rows };
}

/** Whether `pid` is there at all: signal 0, which a process of another
 * user answers with EPERM. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
}

type Looked =
  | { kind: "found"; identity: AgyProcessIdentity }
  | { kind: "none" }
  | { kind: "unreadable"; why: string };

async function look(pid: number): Promise<Looked> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !exists(pid)) return { kind: "none" };
  const read = await ps(["-p", String(pid)]);
  if (!read.ok) return { kind: "unreadable", why: read.why };
  const row = read.rows.find((r) => r.pid === pid);
  return row === undefined
    ? { kind: "none" }
    : { kind: "found", identity: { startedAt: row.startedAt, command: row.command } };
}

/** Whether the command line holds conversation `agyid` open by its
 * arguments: `--conversation <agyid>` or `--conversation=<agyid>`. */
export function namesConversation(command: string, agyid: string): boolean {
  const words = command.split(/\s+/u);
  return words.some(
    (w, i) => w === `--conversation=${agyid}` || (w === "--conversation" && words[i + 1] === agyid),
  );
}

/** Whether what the list shows now is the process `mark` recorded; why not
 * when it is not, or cannot be told. */
async function confirm(
  mark: AgyProcessMark,
): Promise<{ same: true } | { same: false; gone: boolean; why: string }> {
  if (mark.started_at === undefined || mark.command === undefined) {
    return {
      same: false,
      gone: false,
      why: `pid ${String(mark.pid)} の起動時刻と引数を記録していないので、同じプロセスかを確かめられない`,
    };
  }
  const now = await look(mark.pid);
  switch (now.kind) {
    case "none":
      return { same: false, gone: true, why: `pid ${String(mark.pid)} はもう居ない` };
    case "unreadable":
      return { same: false, gone: false, why: now.why };
    case "found":
      return now.identity.startedAt === mark.started_at && now.identity.command === mark.command
        ? { same: true }
        : {
            same: false,
            gone: true,
            why: `pid ${String(mark.pid)} は記録した時とは別のプロセスになっている (起動時刻か引数が違う)`,
          };
  }
}

function signal(target: number, what: string): AgySent {
  try {
    process.kill(target, "SIGINT");
    return { sent: true };
  } catch (e) {
    return { sent: false, why: `${what}に SIGINT を送れなかった: ${errorText(e)}` };
  }
}

export function hostProcessView(): AgyProcessView {
  return {
    identity: async (pid) => {
      const now = await look(pid);
      return now.kind === "found" ? now.identity : undefined;
    },

    othersOf: async (agyid, own) => {
      const read = await ps(["-A"]);
      if (!read.ok) return read;
      // The daemon starts each agy as the leader of its own process group
      // (agy.ts spawnAgy): a body that `agy.command` runs under a shell that
      // does not exec it is in `own`'s group, and is not another process.
      const others = read.rows
        .filter(
          (r) =>
            r.pid !== process.pid &&
            (own === undefined || (r.pid !== own && r.pgid !== own)) &&
            namesConversation(r.command, agyid),
        )
        .map(({ pid, startedAt, command }) => ({ pid, startedAt, command }));
      return { ok: true, others };
    },

    // A process with no record: its own pid (Q23), once what the list shows
    // of it now is what it showed when it was found (pid reuse, §6).
    stopDuplicate: async (other) => {
      const sure = await confirm({
        pid: other.pid,
        started_at: other.startedAt,
        command: other.command,
      });
      if (!sure.same) return { sent: false, why: sure.why };
      return signal(other.pid, `pid ${String(other.pid)} `);
    },

    // A process the daemon started: its process group (Q23), which reaches
    // agy's body under a shell that does not exec it (A21).
    interrupt: async (mark) => {
      const sure = await confirm(mark);
      if (!sure.same) return { sent: false, why: sure.why };
      return signal(-mark.pid, `pid ${String(mark.pid)} のプロセスグループ`);
    },

    survivor: async (mark) => {
      if (mark.started_at === undefined || mark.command === undefined) {
        // Nothing to compare with: gone only when the pid is not there.
        return exists(mark.pid) ? "unknown" : "gone";
      }
      const sure = await confirm(mark);
      if (sure.same) return "alive";
      return sure.gone ? "gone" : "unknown";
    },
  };
}
