// The runs of each session as their modules' pipes name them (DR-0071 §1,
// §3): a run is live while the connection of the pipe that named it is open
// and its harness process runs, and takes the daemon's requests on that pipe.
import { describe, expect, test } from "bun:test";
import { type RunNamer, type SidecarRunHello, SidecarRuns } from "../src/sidecar-runs.ts";

const SID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";
const DIR = "/h/.claude-a";
const T0 = 1_791_955_713_000;

function hello(extra: Partial<SidecarRunHello> = {}): SidecarRunHello {
  return {
    sid: SID,
    runId: "run1",
    startedAt: T0 + 300,
    configDir: DIR,
    ccmsgPlugin: "ccmsg-v1",
    ...extra,
  };
}

/** The pipe of harness process `pid`, whose writes go to `written`. */
function pipeOf(pid = 100, written: string[] = []): RunNamer {
  return { pid, write: (line) => written.push(line) > 0 };
}

/** A registry over a process table of `alive` and a clock that reads `at`. */
function registry(alive: Set<number> = new Set([100, 200, 300])) {
  const clock = { at: T0 + 1_000 };
  const runs = new SidecarRuns({
    isAlive: (pid) => alive.has(pid),
    now: () => clock.at,
  });
  return { runs, clock, alive };
}

describe("a run is live while its pipe's connection is open", () => {
  test("named: live, with the harness the pipe brought, written on that pipe", () => {
    const { runs } = registry();
    const pipe = {};
    const written: string[] = [];
    runs.announce(pipe, hello({ hyouiSessionId: "hy-1" }), pipeOf(100, written));
    const [run] = runs.liveOf(SID);
    expect(run?.pid).toBe(100);
    expect(run?.hyouiSessionId).toBe("hy-1");
    expect(run?.to.via).toBe(pipe);
    expect(run?.to.name).toBe(`${SID}.run1 pipe`);
    expect(run?.to.write("x\n")).toBe(true);
    expect(written).toEqual(["x\n"]);
    expect(runs.liveOf(OTHER)).toEqual([]);
  });

  // The module's pipe opened again (the pipe process ended and was started
  // again) names the same run before the first connection's close arrived.
  test("closed: gone, and only the connection that holds it takes it away", () => {
    const { runs } = registry();
    const first = {};
    const second = {};
    runs.announce(first, hello(), pipeOf());
    runs.announce(second, hello({ hyouiSessionId: "hy-2" }), pipeOf());
    expect(runs.liveOf(SID).map((r) => r.hyouiSessionId)).toEqual(["hy-2"]);
    expect(runs.liveOf(SID)[0]?.to.via).toBe(second);
    expect(runs.leave(first)).toBe(false);
    expect(runs.liveOf(SID).length).toBe(1);
    expect(runs.leave(second)).toBe(true);
    expect(runs.liveOf(SID)).toEqual([]);
    expect(runs.leave(second)).toBe(false);
  });

  test("the same pipe naming the run again holds it as before", () => {
    const { runs } = registry();
    const pipe = {};
    runs.announce(pipe, hello(), pipeOf());
    runs.announce(pipe, hello(), pipeOf());
    expect(runs.liveOf(SID).length).toBe(1);
    expect(runs.leave(pipe)).toBe(true);
  });

  // A resume started twice: one session, two harness processes, each with a
  // run id of its own. Listed oldest first, the order user_prompt asks in.
  test("two runs of one session are both live and told apart by run id", () => {
    const { runs } = registry();
    const late = {};
    const early = {};
    runs.announce(late, hello({ runId: "run2", startedAt: T0 + 900 }), pipeOf(200));
    runs.announce(early, hello({ runId: "run1", startedAt: T0 + 300 }), pipeOf(100));
    expect(runs.liveOf(SID).map((r) => r.runId)).toEqual(["run1", "run2"]);
    runs.leave(early);
    expect(runs.liveOf(SID).map((r) => r.runId)).toEqual(["run2"]);
  });

  test("a connection that names another run no longer holds the first", () => {
    const { runs } = registry();
    const conn = {};
    runs.announce(conn, hello(), pipeOf());
    runs.announce(conn, hello({ runId: "run9" }), pipeOf());
    expect(runs.liveOf(SID).map((r) => r.runId)).toEqual(["run9"]);
  });
});

describe("a run whose harness is gone", () => {
  // A pipe's connection can stay open a moment after its harness ended.
  test("a pid that no longer runs: not live, and dropped by the next poll", () => {
    const { runs, alive } = registry();
    const pipe = {};
    runs.announce(pipe, hello(), pipeOf(100));
    alive.delete(100);
    expect(runs.liveOf(SID)).toEqual([]);
    expect(runs.reconcile(T0).map((run) => run.runId)).toEqual(["run1"]);
    alive.add(100);
    expect(runs.liveOf(SID)).toEqual([]);
    expect(runs.leave(pipe)).toBe(false);
  });

  test("a poll that changes nothing says so", () => {
    const { runs } = registry();
    runs.announce({}, hello(), pipeOf(100));
    expect(runs.reconcile(T0)).toEqual([]);
    expect(runs.liveOf(SID).length).toBe(1);
  });
});

describe("a session that changed its id (/clear, /resume)", () => {
  // The module keeps its run id across the change and names the run under
  // the new id on the same pipe, so a run once named under the old id is now
  // live under another.
  test("its run now serves another id: moved on", () => {
    const { runs } = registry();
    const pipe = {};
    runs.announce(pipe, hello(), pipeOf());
    expect(runs.movedOn(SID)).toBe(false);
    runs.announce(pipe, hello({ sid: OTHER }), pipeOf());
    expect(runs.liveOf(SID)).toEqual([]);
    expect(runs.movedOn(SID)).toBe(true);
    expect(runs.movedOn(OTHER)).toBe(false);
  });

  test("a live run of the id itself, or no run of it ever: not moved on", () => {
    const { runs } = registry();
    runs.announce({}, hello({ runId: "run2" }), pipeOf(200));
    runs.announce({}, hello({ sid: OTHER }), pipeOf(100));
    expect(runs.movedOn(SID)).toBe(false);
    expect(runs.movedOn("aaaaaaaa-2222-4333-8444-555555555555")).toBe(false);
  });

  // What a run once served is kept while the run lives on — between two of
  // its pipes included — and let go once a poll begun after the run's last
  // close finds it named nowhere.
  test("forgotten once the run itself is gone", () => {
    const { runs, clock } = registry();
    const before = {};
    runs.announce(before, hello(), pipeOf());
    runs.leave(before);
    const after = {};
    runs.announce(after, hello({ sid: OTHER }), pipeOf());
    clock.at += 1_000;
    runs.leave(after);
    // Begun before that close: the run may be between two pipes.
    runs.reconcile(clock.at - 500);
    const again = {};
    runs.announce(again, hello({ sid: OTHER }), pipeOf());
    expect(runs.movedOn(SID)).toBe(true);
    clock.at += 1_000;
    runs.leave(again);
    runs.reconcile(clock.at + 500);
    runs.announce({}, hello({ sid: OTHER }), pipeOf());
    expect(runs.movedOn(SID)).toBe(false);
  });
});
