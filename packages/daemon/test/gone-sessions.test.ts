// macOS のログインごとのセッションの保存と、前のログインに居て今は居ないセッション (gone) の読み取り。
//
// - daemon は自身のログイン (`bootsessionuuid` と `asid` の組) ごとに 1 つのファイル `<bootsessionuuid>.<asid>.json` を持ち、知っているセッションの peers の行のうち、見分けて resume するための項目 (sid・cwd・last_activity_at・context_used・kind・status・model・effort) で上書きする
// - 保存の契機は peers の行の変化。セッションの出入りは、それから SAVE_SETTLE_MS の間に次の出入りが無ければ保存する (ログアウトやシャットダウンでセッションが 1 つずつ終わる途中を保存しないため)。出入り以外の変化 (活動) は、待っている保存が無ければ SAVE_SETTLE_MS 後の保存を始める (待っている保存を後ろへずらさない)
// - 現在のログインが daemon 自身のログインでないと分かっている間 (ログインなし、別のログイン) は保存しない。分からない間は保存する
// - セッションの無いログインは、ファイルが無ければ作らない (空のファイルが次のログインで「前のログイン」になり、その前のログインのセッションを隠すため)。ファイルがあれば空でも書く (全部終えたことも記録)
// - 保存のたびに、自身のログイン以外のファイルのうち最後の書き込みが 3 日 (SAVED_KEEP_MS) 以内のものを全部残し、3 日以内のものが無い時だけ一番新しい 1 つを残して、他を消す (自身のログインのファイルは消さない)
// - 保存 (ログインのファイル) の中のセッション (sid) の行を手で取り除ける (removeGoneSession): 書き直して (空になればファイルごと消して)、その後の一覧を返す
// - gone は、自身のログイン以外の各ファイル (新しい順) のセッションのうち、今のセッションのどれとも cwd が一致しないもの。last_activity_at の新しい順 (無いものは最後)
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  type CurrentLogin,
  jsonText,
  type LoginIdentity,
  parseWith,
  type PeerInfo,
  type SavedSessionsFile,
  SavedSessionsFileSchema,
} from "@ccmsg/protocol";
import {
  goneSessions,
  removeGoneSession,
  removeOlderSaves,
  SAVE_SETTLE_MS,
  SAVED_KEEP_MS,
  savedFileNameOf,
  SessionSaver,
} from "../src/gone-sessions.ts";
import { createLoginWatch } from "../src/server.ts";
import { perTestTmpDir } from "../../testkit/src/tmp.ts";
import { sessionConn, startInProcessDaemon, stopInProcessDaemon, userConn } from "./helpers.ts";

const tmp = perTestTmpDir();

const BOOT = "F43D1F64-B0CE-4F28-B399-0D881D03E2F0";
const OWN: LoginIdentity = { bootsessionuuid: BOOT, asid: 100010 };
/** 同じ起動の、前のログイン。 */
const EARLIER: LoginIdentity = { bootsessionuuid: BOOT, asid: 100005 };
/** 前の起動のログイン (asid は起動ごとに 100000 から採番されるので重なりうる)。 */
const OTHER_BOOT: LoginIdentity = {
  bootsessionuuid: "0A6C2B4E-1D3F-4A5B-8C7D-9E0F1A2B3C4D",
  asid: 100010,
};
const SID_A = "aaaaaaaa-0000-4000-8000-000000000001";
const SID_B = "bbbbbbbb-0000-4000-8000-000000000002";
const SID_C = "cccccccc-0000-4000-8000-000000000003";

const silent = { info: () => {}, warn: () => {} };

/** 時計と保存の待ちを試験が進める SessionSaver。 */
function saverFor(
  dir: string,
  options: {
    own?: LoginIdentity;
    current?: () => CurrentLogin | undefined;
    peers?: () => PeerInfo[];
    now?: () => Date;
  } = {},
) {
  const waits: { ms: number; fire: () => void; cancelled: boolean }[] = [];
  const logged: string[] = [];
  const saver = new SessionSaver({
    dir,
    login: () => ({
      own: "own" in options ? options.own : OWN,
      current: options.current?.(),
    }),
    peers: options.peers ?? (() => []),
    now: options.now ?? (() => new Date("2026-12-14T03:00:00.000Z")),
    after: (ms, fire) => {
      const wait = { ms, fire, cancelled: false };
      waits.push(wait);
      return {
        cancel: () => {
          wait.cancelled = true;
        },
      };
    },
    log: { info: (msg) => logged.push(msg), warn: (msg) => logged.push(msg) },
  });
  /** 取り消されずに待っている保存。 */
  const live = () => waits.filter((w) => !w.cancelled);
  return { saver, waits, live, logged };
}

function readSaved(dir: string, login: LoginIdentity): SavedSessionsFile {
  const read = parseWith(
    jsonText(SavedSessionsFileSchema),
    fs.readFileSync(path.join(dir, savedFileNameOf(login)), "utf-8"),
  );
  if (!read.ok) throw new Error(read.failure.summary);
  return read.value;
}

function writeSaved(
  dir: string,
  login: LoginIdentity,
  sessions: SavedSessionsFile["sessions"],
  mtime: Date,
): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, savedFileNameOf(login));
  const saved: SavedSessionsFile = { login, saved_at: mtime.toISOString(), sessions };
  fs.writeFileSync(file, JSON.stringify(saved));
  fs.utimesSync(file, mtime, mtime);
}

function peer(sid: string, cwd: string, extra: Partial<PeerInfo> = {}): PeerInfo {
  return { sid, cwd, ...extra };
}

describe("saving the sessions of the daemon's login", () => {
  // 保存するのは peers の行そのまま (削らない)。
  // ファイル名は daemon 自身のログインの `<bootsessionuuid>.<asid>.json`。
  test("a save writes the daemon's login's file with the peers rows as they are", async () => {
    const dir = path.join(tmp("gone-"), "login-sessions");
    const { saver } = saverFor(dir, {
      peers: () => [
        peer(SID_A, "/w/a", {
          name: "kept",
          last_activity_at: "2026-12-14T02:59:00.000Z",
          context_used: 0.53,
          kind: "interactive",
          status: "idle",
          model: "claude-fable-5-2",
          effort: "high",
          connected_at: "2026-12-14T01:00:00.000Z",
        }),
        peer(SID_B, "/w/b"),
      ],
    });
    await saver.save();
    expect(readSaved(dir, OWN)).toEqual({
      login: OWN,
      saved_at: "2026-12-14T03:00:00.000Z",
      sessions: [
        {
          sid: SID_A,
          name: "kept",
          cwd: "/w/a",
          last_activity_at: "2026-12-14T02:59:00.000Z",
          context_used: 0.53,
          kind: "interactive",
          status: "idle",
          model: "claude-fable-5-2",
          effort: "high",
          connected_at: "2026-12-14T01:00:00.000Z",
        },
        { sid: SID_B, cwd: "/w/b" },
      ],
    });
  });

  // 同じログインの 2 回目の保存は同じファイルを上書きする (ログインごとに 1 つ)。
  // セッションが全部終わった後の保存は、ファイルがあるので空でも書く。
  test("a later save writes the same file over, empty too once the file is there", async () => {
    const dir = path.join(tmp("gone-"), "login-sessions");
    let peers = [peer(SID_A, "/w/a")];
    const { saver } = saverFor(dir, { peers: () => peers });
    await saver.save();
    peers = [];
    await saver.save();
    expect(readSaved(dir, OWN).sessions).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([savedFileNameOf(OWN)]);
  });

  // まだセッションの無いログインはファイルを作らない。作ると、次のログインから見て「前の
  // ログイン」がこの空のファイルになり、その前のログインに居たセッションが見えなくなる。
  test("a login with no session yet gets no file", async () => {
    const dir = path.join(tmp("gone-"), "login-sessions");
    const { saver } = saverFor(dir);
    await saver.save();
    expect(fs.existsSync(path.join(dir, savedFileNameOf(OWN)))).toBe(false);
  });

  // 現在のログインが daemon 自身のログインでないと分かっている間は保存しない: ログアウトで
  // セッションが終わった後の (空に近い) 一覧で、ログイン中に保存した一覧を上書きしないため。
  // 「ログインなし」(null) と別のログインの両方。現在のログインを読めていない間 (undefined) は、
  // 違うと分かっていないので保存する。
  test.each([
    ["no GUI login", null, false],
    ["another login", { bootsessionuuid: BOOT, asid: 100020 }, false],
    ["the daemon's own login", OWN, true],
    ["not known", undefined, true],
  ] as const)("with the current login %s, saving writes: %p", async (_name, current, writes) => {
    const dir = path.join(tmp("gone-"), "login-sessions");
    const { saver } = saverFor(dir, {
      current: () => current,
      peers: () => [peer(SID_A, "/w/a")],
    });
    await saver.save();
    expect(fs.existsSync(path.join(dir, savedFileNameOf(OWN)))).toBe(writes);
  });

  // macOS 以外 (daemon 自身のログインが無い) では、ファイル名を決められないので何も保存せず、
  // 保存の待ちも始めない。
  test("off macOS nothing is saved nor waited for", async () => {
    const dir = path.join(tmp("gone-"), "login-sessions");
    const { saver, waits } = saverFor(dir, { own: undefined, peers: () => [peer(SID_A, "/w/a")] });
    saver.note([SID_A]);
    await saver.save();
    expect(waits).toEqual([]);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe("when the daemon saves", () => {
  // セッションの出入りは SAVE_SETTLE_MS 後の保存を予約し、次の出入りはそれを取り消して
  // 予約し直す。ログアウトやシャットダウンではセッションが数秒の間に 1 つずつ終わるので、
  // その途中の一覧は保存されず、最後に保存されるのは終わり始める前の一覧になる。
  test("a session coming or going puts the save SAVE_SETTLE_MS after it", () => {
    const { saver, waits, live } = saverFor(tmp("gone-"));
    saver.note([SID_A]);
    expect(live().map((w) => w.ms)).toEqual([SAVE_SETTLE_MS]);
    saver.note([SID_A, SID_B]);
    saver.note([SID_B]);
    expect(waits.map((w) => w.cancelled)).toEqual([true, true, false]);
    expect(live()).toHaveLength(1);
  });

  // 出入りの無い変化 (活動による last_activity_at の動き) は、待っている保存があればそのまま
  // にする。活動のたびに後ろへずらすと、セッションが働き続ける間いつまでも保存されない。
  // 待っている保存が無ければ、SAVE_SETTLE_MS 後の保存を始める (保存は SAVE_SETTLE_MS に
  // 高々 1 回)。sid の並びの順は出入りではない。
  test("another change leaves the wait under way, and starts one when there is none", async () => {
    const dir = path.join(tmp("gone-"), "login-sessions");
    const { saver, waits, live } = saverFor(dir, { peers: () => [peer(SID_A, "/w/a")] });
    saver.note([SID_A, SID_B]);
    saver.note([SID_B, SID_A]);
    expect(waits).toHaveLength(1);
    const [first] = live();
    first?.fire();
    expect(live()).toHaveLength(1);
    saver.note([SID_A, SID_B]);
    expect(waits).toHaveLength(2);
    expect(waits[1]?.ms).toBe(SAVE_SETTLE_MS);
    // fire が開始した保存処理の完了を待つ。待たずに終了すると、テストのクリーンアップ
    // (afterEach) が一時ディレクトリを削除した後に保存処理が書き込み、ディレクトリが
    // 再作成されて残る。
    await saver.save();
  });

  // 予約した保存が来ると、その時点の peers の行を保存する (予約した時点の行ではない)。
  test("the save that comes writes the rows as they are then", async () => {
    const dir = path.join(tmp("gone-"), "login-sessions");
    let peers = [peer(SID_A, "/w/a")];
    const { saver, live } = saverFor(dir, { peers: () => peers });
    saver.note([SID_A]);
    peers = [peer(SID_A, "/w/a"), peer(SID_B, "/w/b")];
    live()[0]?.fire();
    // fire は保存を始めるだけなので、書き終わりは次の保存と同じ列で待つ。
    await saver.save();
    expect(readSaved(dir, OWN).sessions.map((s) => s.sid)).toEqual([SID_A, SID_B]);
  });

  // daemon の終了 (stop) は待っている保存を取り消し、その後の変化では予約しない。
  test("stop cancels the wait and nothing is waited for after it", () => {
    const { saver, waits } = saverFor(tmp("gone-"));
    saver.note([SID_A]);
    saver.stop();
    saver.note([SID_B]);
    expect(waits.map((w) => w.cancelled)).toEqual([true]);
  });
});

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-14T03:00:00.000Z");
const THIRD: LoginIdentity = { bootsessionuuid: BOOT, asid: 100001 };

describe("removing the files of the other logins", () => {
  // 自身のログイン以外のファイルは、最後の書き込みが SAVED_KEEP_MS (3 日) 以内のものを全部残す
  // (再起動やログインを何度か繰り返しても一気に消えない)。3 日を超えたものは消す。自身のログインの
  // ファイルは古くても消さない。ログインのファイルの名前でないものには触れない。
  test("those within 3 days all stay, the older ones go, the own one is never removed", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, OWN, [], new Date(NOW - 30 * DAY));
    writeSaved(dir, EARLIER, [], new Date(NOW - 60_000));
    writeSaved(dir, OTHER_BOOT, [], new Date(NOW - SAVED_KEEP_MS));
    writeSaved(dir, THIRD, [], new Date(NOW - SAVED_KEEP_MS - 1000));
    const other = path.join(dir, "notes.json");
    fs.writeFileSync(other, "{}");
    fs.utimesSync(other, new Date(0), new Date(0));
    await removeOlderSaves(dir, OWN, NOW, silent);
    expect(fs.readdirSync(dir).sort()).toEqual(
      [
        savedFileNameOf(OWN),
        savedFileNameOf(EARLIER),
        savedFileNameOf(OTHER_BOOT),
        "notes.json",
      ].sort(),
    );
  });

  // 3 日以内のものが 1 つも無い時は、一番新しい 1 つだけ残す (どれだけ間が空いても直前の 1 つは残り、
  // 過去の分は溜まらない)。
  test("when none is within 3 days the newest one alone stays", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, EARLIER, [], new Date(NOW - 400 * DAY));
    writeSaved(dir, OTHER_BOOT, [], new Date(NOW - 10 * DAY));
    writeSaved(dir, THIRD, [], new Date(NOW - 20 * DAY));
    await removeOlderSaves(dir, OWN, NOW, silent);
    expect(fs.readdirSync(dir)).toEqual([savedFileNameOf(OTHER_BOOT)]);
  });

  // 自分以外のファイルが 1 つでもあれば、必ず少なくとも 1 つは残る (1 つだけなら 1 年前でも)。
  test("a lone other login's file stays however long ago it was written", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, EARLIER, [], new Date(NOW - 400 * DAY));
    await removeOlderSaves(dir, OWN, NOW, silent);
    expect(fs.readdirSync(dir)).toEqual([savedFileNameOf(EARLIER)]);
  });

  // 「一番新しい」は読めるファイルの中で決め、読めないファイルは飛ばす。読めない新しいファイルが
  // あっても、その次に新しい読めるファイルを残す (読めないファイルは、残す方より新しいので触れない)。
  test("a file that does not read is not the newest that stays", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, OTHER_BOOT, [], new Date(NOW - 10 * DAY));
    writeSaved(dir, THIRD, [], new Date(NOW - 20 * DAY));
    const broken = path.join(dir, savedFileNameOf(EARLIER));
    fs.writeFileSync(broken, "not json");
    fs.utimesSync(broken, new Date(NOW - 9 * DAY), new Date(NOW - 9 * DAY));
    await removeOlderSaves(dir, OWN, NOW, silent);
    expect(fs.readdirSync(dir).sort()).toEqual(
      [savedFileNameOf(EARLIER), savedFileNameOf(OTHER_BOOT)].sort(),
    );
  });

  // 保存のたびに消す (daemon の常駐中に古くなったファイルも、次の保存で消える)。
  test("a save removes them", async () => {
    const dir = tmp("gone-");
    const now = new Date(NOW);
    writeSaved(dir, EARLIER, [], new Date(NOW - DAY));
    writeSaved(dir, OTHER_BOOT, [], new Date(NOW - 5 * DAY));
    const { saver } = saverFor(dir, { now: () => now, peers: () => [peer(SID_A, "/w/a")] });
    await saver.save();
    expect(fs.readdirSync(dir).sort()).toEqual(
      [savedFileNameOf(OWN), savedFileNameOf(EARLIER)].sort(),
    );
  });
});

describe("taking a gone session off", () => {
  // 指定したログインのファイルから sid の行を取り除いて書き直し、その後の一覧を返す。行は印を付けて
  // 残さず消す。他のログインや自身のログインのファイルには触れない。
  test("the row goes off that login's file, and the list is answered again", async () => {
    const dir = tmp("gone-");
    writeSaved(
      dir,
      EARLIER,
      [
        { sid: SID_A, cwd: "/w/a" },
        { sid: SID_B, cwd: "/w/b" },
      ],
      new Date("2026-12-14T02:30:00Z"),
    );
    writeSaved(dir, OTHER_BOOT, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-01T00:00:00Z"));
    writeSaved(dir, OWN, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-14T03:00:00Z"));
    const reply = await removeGoneSession(dir, OWN, [], EARLIER, SID_A, silent);
    expect(reply).toEqual({
      ok: true,
      saves: [
        {
          login: EARLIER,
          saved_at: "2026-12-14T02:30:00.000Z",
          sessions: [{ sid: SID_B, cwd: "/w/b", repo: null, ws: null }],
        },
        {
          login: OTHER_BOOT,
          saved_at: "2026-12-01T00:00:00.000Z",
          sessions: [{ sid: SID_A, cwd: "/w/a", repo: null, ws: null }],
        },
      ],
    });
    expect(readSaved(dir, EARLIER)).toEqual({
      login: EARLIER,
      saved_at: "2026-12-14T02:30:00.000Z",
      sessions: [{ sid: SID_B, cwd: "/w/b" }],
    });
    expect(readSaved(dir, OTHER_BOOT).sessions).toHaveLength(1);
    expect(readSaved(dir, OWN).sessions).toHaveLength(1);
    // 一時ファイルは残らない。
    expect(fs.readdirSync(dir).sort()).toEqual(
      [savedFileNameOf(OWN), savedFileNameOf(EARLIER), savedFileNameOf(OTHER_BOOT)].sort(),
    );
  });

  // 空になった保存は、ファイルごと消して一覧からも消える。
  test("a save left with no row goes, file and all", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, EARLIER, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-14T02:30:00Z"));
    writeSaved(dir, OTHER_BOOT, [{ sid: SID_B, cwd: "/w/b" }], new Date("2026-12-01T00:00:00Z"));
    const reply = await removeGoneSession(dir, OWN, [], EARLIER, SID_A, silent);
    expect(reply.saves.map((save) => save.login)).toEqual([OTHER_BOOT]);
    expect(fs.readdirSync(dir)).toEqual([savedFileNameOf(OTHER_BOOT)]);
  });

  // ファイルに無い sid・無いログイン・自身のログインは何も変えず、その時の一覧を返す
  // (ファイルは書き直さない)。同じ sid が別のログインのファイルにあっても、そちらは消さない。
  test("a sid or a login the file does not have, or the own login, changes nothing", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, EARLIER, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-14T02:30:00Z"));
    writeSaved(dir, OWN, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-14T03:00:00Z"));
    const files = fs.readdirSync(dir).map((name) => {
      const file = path.join(dir, name);
      return { file, text: fs.readFileSync(file, "utf-8"), mtime: fs.statSync(file).mtimeMs };
    });
    const unchanged = () =>
      files.every(
        ({ file, text, mtime }) =>
          fs.readFileSync(file, "utf-8") === text && fs.statSync(file).mtimeMs === mtime,
      );
    const reply = await removeGoneSession(dir, OWN, [], EARLIER, SID_C, silent);
    expect(reply.saves.map((save) => save.sessions.map((s) => s.sid))).toEqual([[SID_A]]);
    await removeGoneSession(dir, OWN, [], OTHER_BOOT, SID_A, silent);
    await removeGoneSession(dir, OWN, [], OWN, SID_A, silent);
    expect(unchanged()).toBe(true);
  });

  // 保存が無い時、macOS 以外の時も、エラーにせず空の一覧を返す。
  test("with no save, or off macOS, the answer is the empty list", async () => {
    const dir = tmp("gone-");
    expect(await removeGoneSession(dir, OWN, [], EARLIER, SID_A, silent)).toEqual({
      ok: true,
      saves: [],
    });
    writeSaved(dir, EARLIER, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-14T02:30:00Z"));
    expect(await removeGoneSession(dir, undefined, [], EARLIER, SID_A, silent)).toEqual({
      ok: true,
      saves: [],
    });
    expect(readSaved(dir, EARLIER).sessions).toHaveLength(1);
  });

  // 同時に 2 つ消しても、片方の書き直しがもう片方を上書きして行を復活させない。
  test("two removals at once both take effect", async () => {
    const dir = tmp("gone-");
    writeSaved(
      dir,
      EARLIER,
      [
        { sid: SID_A, cwd: "/w/a" },
        { sid: SID_B, cwd: "/w/b" },
        { sid: SID_C, cwd: "/w/c" },
      ],
      new Date("2026-12-14T02:30:00Z"),
    );
    await Promise.all([
      removeGoneSession(dir, OWN, [], EARLIER, SID_A, silent),
      removeGoneSession(dir, OWN, [], EARLIER, SID_B, silent),
    ]);
    expect(readSaved(dir, EARLIER).sessions.map((s) => s.sid)).toEqual([SID_C]);
  });
});

describe("the gone sessions", () => {
  // 自身のログイン以外の保存が新しい順 (最後の書き込みの順) に並び、それぞれの中で、今のセッションの
  // どれとも cwd が一致しないものが gone (sid ではなく cwd で比べる: 同じ場所で始め直した
  // セッションは居なくなったものに数えない)。repo / ws は cwd を
  // `repos/<host>/<owner>/<name>/<workspace>` の形で読んだもの。
  test("each other login's save, newest first, with its sessions whose cwd is not here now", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, OTHER_BOOT, [{ sid: SID_C, cwd: "/w/old" }], new Date("2026-12-01T00:00:00Z"));
    writeSaved(
      dir,
      EARLIER,
      [
        {
          sid: SID_A,
          cwd: "/h/repos/github.com/o/r/main",
          last_activity_at: "2026-12-14T01:00:00Z",
        },
        { sid: SID_B, cwd: "/w/b", last_activity_at: "2026-12-14T02:00:00Z", model: "m" },
        { sid: SID_C, cwd: "/w/here" },
      ],
      new Date("2026-12-14T02:30:00Z"),
    );
    // 自身のログインのファイルは一番新しくても含めない。
    writeSaved(dir, OWN, [{ sid: SID_C, cwd: "/w/x" }], new Date("2026-12-14T03:00:00Z"));
    const reply = await goneSessions(
      dir,
      OWN,
      [peer("dddddddd-0000-4000-8000-000000000004", "/w/here")],
      silent,
    );
    expect(reply).toEqual({
      ok: true,
      saves: [
        {
          login: EARLIER,
          saved_at: "2026-12-14T02:30:00.000Z",
          sessions: [
            // last_activity_at の新しい順。
            {
              sid: SID_B,
              cwd: "/w/b",
              last_activity_at: "2026-12-14T02:00:00Z",
              model: "m",
              repo: null,
              ws: null,
            },
            {
              sid: SID_A,
              cwd: "/h/repos/github.com/o/r/main",
              last_activity_at: "2026-12-14T01:00:00Z",
              repo: "o/r",
              ws: "main",
            },
          ],
        },
        {
          login: OTHER_BOOT,
          saved_at: "2026-12-01T00:00:00.000Z",
          sessions: [{ sid: SID_C, cwd: "/w/old", repo: null, ws: null }],
        },
      ],
    });
  });

  // 今のセッションが cwd を全部持っている保存も、居なくなったセッションが 0 件の保存として並ぶ。
  test("a save whose sessions are all here is listed with none", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, EARLIER, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-14T02:30:00Z"));
    const reply = await goneSessions(dir, OWN, [peer(SID_B, "/w/a")], silent);
    expect(reply.saves.map((save) => save.sessions)).toEqual([[]]);
  });

  // last_activity_at の無いセッションは、ある (どれだけ古くても) セッションの後に並ぶ。
  test("a session with no last_activity_at comes last", async () => {
    const dir = tmp("gone-");
    writeSaved(
      dir,
      EARLIER,
      [
        { sid: SID_A, cwd: "/w/a" },
        { sid: SID_B, cwd: "/w/b", last_activity_at: "2020-01-01T00:00:00Z" },
      ],
      new Date("2026-12-14T02:30:00Z"),
    );
    const reply = await goneSessions(dir, OWN, [], silent);
    expect(reply.saves[0]?.sessions.map((s) => s.sid)).toEqual([SID_B, SID_A]);
  });

  // 保存の形が peers の行そのままになる前のファイル (8 項目だけのもの、name と transcript_path を
  // 足したもの) も、PeerInfo の必須項目 (sid・cwd) を満たすので同じ読み取りで読める。
  test("files of the earlier shapes are read as they are", async () => {
    const dir = tmp("gone-");
    const earlier = (name: string, login: LoginIdentity, sessions: object[], at: string): void => {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, name);
      fs.writeFileSync(file, JSON.stringify({ login, saved_at: at, sessions }));
      fs.utimesSync(file, new Date(at), new Date(at));
    };
    const eight = {
      sid: SID_A,
      cwd: "/w/a",
      last_activity_at: "2026-12-14T01:00:00Z",
      context_used: 0.5,
      kind: "interactive",
      status: "idle",
      model: "m",
      effort: "high",
    };
    const moved = { ...eight, sid: SID_B, cwd: "/w/b", name: "n", transcript_path: "/t/x.jsonl" };
    const other = { bootsessionuuid: "11111111-1111-4111-8111-111111111111", asid: 1 };
    earlier(savedFileNameOf(other), other, [eight], "2026-12-14T02:00:00.000Z");
    expect((await goneSessions(dir, OWN, [], silent)).saves[0]?.sessions.map((s) => s.sid)).toEqual(
      [SID_A],
    );
    earlier(savedFileNameOf(other), other, [eight, moved], "2026-12-14T02:00:00.000Z");
    const reply = await goneSessions(dir, OWN, [], silent);
    expect(reply.saves[0]?.sessions.map((s) => [s.sid, s.name, s.transcript_path])).toEqual([
      [SID_A, undefined, undefined],
      [SID_B, "n", "/t/x.jsonl"],
    ]);
  });

  // 他のログインの保存が無い (初めてのログイン、ファイルの置き場が無い) と、保存の一覧が空
  // (webui は「記録が無い」と出す)。
  test("with no other login saved there is no save", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, OWN, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-14T03:00:00Z"));
    expect(await goneSessions(dir, OWN, [], silent)).toEqual({ ok: true, saves: [] });
    expect(await goneSessions(path.join(dir, "none"), OWN, [], silent)).toEqual({
      ok: true,
      saves: [],
    });
  });

  // macOS 以外 (自身のログインが無い) では、どれが他のログインか決められないので何も無い。
  test("off macOS there is nothing", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, EARLIER, [{ sid: SID_A, cwd: "/w/a" }], new Date("2026-12-14T02:30:00Z"));
    expect(await goneSessions(dir, undefined, [], silent)).toEqual({ ok: true, saves: [] });
  });

  // 読めない (形の違う) ファイルは一覧に入れず、読めなかったことはログに残す。
  test("a file that does not read is left out, and logged", async () => {
    const dir = tmp("gone-");
    writeSaved(dir, OTHER_BOOT, [{ sid: SID_C, cwd: "/w/c" }], new Date("2026-12-01T00:00:00Z"));
    const broken = path.join(dir, savedFileNameOf(EARLIER));
    fs.writeFileSync(broken, '{"sessions":"no"}');
    fs.utimesSync(broken, new Date("2026-12-14T02:30:00Z"), new Date("2026-12-14T02:30:00Z"));
    const warned: string[] = [];
    const reply = await goneSessions(dir, OWN, [], { warn: (msg) => warned.push(msg) });
    expect(reply.saves.map((save) => save.login)).toEqual([OTHER_BOOT]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(savedFileNameOf(EARLIER));
  });
});

describe("the gone_sessions op and the daemon's saves", () => {
  // webui の Show gones が開いた時に聞く op。user role のみ (セッションには答えない)。
  // 答えは daemon の state dir の login-sessions/ と、今 daemon が知っているセッションから。
  test("a user asks and is answered; a session is refused", async () => {
    const ctx = await startInProcessDaemon();
    try {
      ctx.daemon.login = createLoginWatch(
        () => ctx.daemon,
        OWN,
        async () => ({
          state: "known",
          asid: OWN.asid,
        }),
      );
      writeSaved(
        ctx.daemon.paths.loginSessions,
        EARLIER,
        [
          { sid: SID_A, cwd: "/w/a" },
          { sid: SID_B, cwd: "/w/b" },
        ],
        new Date("2026-12-14T02:30:00Z"),
      );
      const session = await sessionConn(ctx, SID_C, { cwd: "/w/b" });
      const user = await userConn(ctx);
      const one = { sid: SID_A, cwd: "/w/a", repo: null, ws: null };
      expect(await user.request({ op: "gone_sessions" })).toEqual({
        ok: true,
        saves: [{ login: EARLIER, saved_at: "2026-12-14T02:30:00.000Z", sessions: [one] }],
      });
      const refused = await session.request({ op: "gone_sessions" });
      expect(refused).toMatchObject({ ok: false, error: { code: "bad_request" } });
      // 行を消す op (user role のみ): 指定したログインのファイルから sid の行が消え、答えは
      // 消した後の一覧。居ない sid は何も変えない。空になった保存はファイルごと消える。
      expect(
        await session.request({ op: "gone_session_remove", login: EARLIER, sid: SID_A }),
      ).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(await user.request({ op: "gone_session_remove", login: EARLIER, sid: SID_A })).toEqual(
        {
          ok: true,
          saves: [{ login: EARLIER, saved_at: "2026-12-14T02:30:00.000Z", sessions: [] }],
        },
      );
      expect(readSaved(ctx.daemon.paths.loginSessions, EARLIER).sessions).toEqual([
        { sid: SID_B, cwd: "/w/b" },
      ]);
      expect(
        await user.request({ op: "gone_session_remove", login: EARLIER, sid: SID_C }),
      ).toMatchObject({ ok: true });
      expect(await user.request({ op: "gone_session_remove", login: EARLIER, sid: SID_B })).toEqual(
        { ok: true, saves: [] },
      );
      expect(fs.readdirSync(ctx.daemon.paths.loginSessions)).toEqual([]);
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });

  // daemon がセッションを知った (hello) ことが保存の契機になる: peers の行が変わると
  // daemon の SessionSaver に今のセッションが伝わり、待ちの後でそのセッションを自身の
  // ログインのファイルに保存する。
  test("a session's hello leads to a save of it as the daemon's login's", async () => {
    const ctx = await startInProcessDaemon();
    try {
      ctx.daemon.login = createLoginWatch(
        () => ctx.daemon,
        OWN,
        async () => ({
          state: "known",
          asid: OWN.asid,
        }),
      );
      const fires: (() => void)[] = [];
      ctx.daemon.sessionSaver = new SessionSaver({
        dir: ctx.daemon.paths.loginSessions,
        login: () => ({ own: ctx.daemon.login.own, current: ctx.daemon.login.current }),
        peers: () =>
          [...ctx.daemon.sessions.values()].map((s) => ({ sid: s.meta.sid, cwd: s.meta.cwd })),
        now: () => new Date("2026-12-14T03:00:00.000Z"),
        after: (_ms, fire) => {
          fires.push(fire);
          return { cancel: () => {} };
        },
        log: silent,
      });
      await sessionConn(ctx, SID_A, { cwd: "/w/a" });
      expect(fires.length).toBeGreaterThan(0);
      fires.at(-1)?.();
      await ctx.daemon.sessionSaver.save();
      expect(readSaved(ctx.daemon.paths.loginSessions, OWN).sessions).toEqual([
        { sid: SID_A, cwd: "/w/a" },
      ]);
    } finally {
      await stopInProcessDaemon(ctx);
    }
  });
});
