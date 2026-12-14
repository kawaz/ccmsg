// When a process started, as `ps -o lstart=` gives it: what tells a process
// from another that got the same pid after it ended. Claude Code writes its
// harness process's start time into `sessions/<pid>.json` (`procStart`) in
// this same form, so a record is told to name the process that runs under its
// pid now by the two being equal (session-runs.ts).
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** lstart in the C locale (`%a %b %e %T %Y`, `Mon Dec  7 20:33:56 2026`), on
 * macOS and on Linux's procps alike: always 24 characters. */
export const LSTART_LENGTH = 24;

const LSTART = /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/u;

/** An lstart, read as UTC (`ps` is run in UTC, and Claude Code writes
 * `procStart` in UTC), as epoch ms to the second, or undefined when it is not
 * one. */
export function parseLstart(text: string): number | undefined {
  const m = LSTART.exec(text.trim());
  if (m === null) return undefined;
  const [, mon, day, hh, mm, ss, year] = m;
  const month = MONTHS.indexOf(mon ?? "");
  if (month < 0) return undefined;
  const at = Date.UTC(Number(year), month, Number(day), Number(hh), Number(mm), Number(ss));
  return Number.isNaN(at) ? undefined : at;
}

/** How long a `ps` may take before it is killed and its list taken as not
 * read. */
export const START_TIMES_PS_WAIT_MS = 5_000;

/** The start times (parseLstart) of those of `pids` that run, by pid, or
 * undefined when they could not be read (no `ps`, or one that failed): a pid
 * missing from the map is a process that is not there. */
export type StartTimes = (
  pids: readonly number[],
) => Promise<ReadonlyMap<number, number> | undefined>;

const PS_LINE = new RegExp(`^\\s*(\\d+)\\s+(.{${String(LSTART_LENGTH)}})\\s*$`, "u");

function spawnPs(pids: readonly number[]) {
  return Bun.spawn(["ps", "-o", "pid=,lstart=", "-p", pids.join(",")], {
    // lstart's words in English whatever the daemon's locale is, and its time
    // in UTC, as Claude Code writes procStart.
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: START_TIMES_PS_WAIT_MS,
    killSignal: "SIGKILL",
  });
}

/** StartTimes from one `ps -o pid=,lstart= -p <pid>,<pid>…` over them all. */
export const readStartTimes: StartTimes = async (pids) => {
  const wanted = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  if (wanted.length === 0) return new Map();
  let proc: ReturnType<typeof spawnPs>;
  try {
    proc = spawnPs(wanted);
  } catch {
    return undefined;
  }
  // Both pipes drained at once: a child blocked writing to an unread pipe
  // never exits.
  const [code, text, said] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  // `-p` naming no process that runs: exit 1 with nothing said.
  if (code !== 0 && !(code === 1 && text.trim() === "" && said.trim() === "")) return undefined;
  const times = new Map<number, number>();
  for (const line of text.split("\n")) {
    const m = PS_LINE.exec(line);
    if (m === null) continue;
    const at = parseLstart(m[2] ?? "");
    if (at !== undefined) times.set(Number(m[1]), at);
  }
  return times;
};
