// The wire's replies as their schemas say them (DR-0038): every op's reply,
// in the form the daemon sends it, reads back whole — nothing left out — and
// a reply whose fields are not of their types is a failure.
import { describe, expect, test } from "bun:test";
import { parseWith } from "../src/parse.ts";
import { REQUEST_OPS, type RequestOp } from "../src/request.ts";
import {
  type ErrorResponse,
  ErrorResponseSchema,
  type FsListResponse,
  type FsReadResponse,
  RESPONSE_SCHEMAS,
  type ResponseOf,
  type SessionStatusSnapshot,
} from "../src/index.ts";

/** A person's comment, as the comment ops answer with it (DR-0062 §7). */
const COMMENT_SAMPLE = {
  kind: "comment",
  author: "user",
  cid: "c7k2p",
  session_id: "s1",
  anchor: { kind: "message", uuid: "u-9", msg_start_with: "この関数は呼び出し側で null を返す" },
  body: "ここは undefined では?",
  written: { at: "2026-11-22T00:00:00.000Z", after_uuid: "u-9" },
  updated_at: "2026-11-22T00:00:00.000Z",
  btw: false,
  status: "draft",
} as const;

const SID = "11111111-2222-4333-8444-555555555555";
const QUEUED_DRAFT = {
  kind: "draft",
  id: "0f8d2c1e-6a3b-4c5d-8e9f-0a1b2c3d4e5f",
  session_id: SID,
  written: { at: "2026-11-22T00:00:00.000Z" },
  updated_at: "2026-11-22T00:00:00.000Z",
  text: "[FILE2] を見て",
  attachments: [{ n: 2, name: "a.png", path: "/state/sessions/s.att-x.png" }],
  status: "queued",
} as const;

/** As it travels: what the daemon's JSON.stringify writes, decoded. */
const wire = <T>(value: T): unknown => JSON.parse(JSON.stringify(value));

const PEER = {
  sid: SID,
  name: "n",
  cwd: "/w/x/main",
  vcs: {
    type: "jj",
    workspace: "main",
    branch: "main",
    remotes: [{ name: "origin", url: "git@github.com:kawaz/x.git" }],
  },
  repository: { host: "github.com", owner: "kawaz", name: "x", url: "https://github.com/kawaz/x" },
  transcript_path: "/c/projects/p/s.jsonl",
  repo_root: "/w/x",
  connected_at: "2026-10-09T00:00:00.000Z",
  last_activity_at: "2026-10-09T00:00:01.000Z",
  last_user_input_at: "2026-10-09T00:00:02.000Z",
  ccmsg_version: "0.157.0",
  protocol: { major: 3, minor: 1 },
  stale_client: {
    last_seen: "2026-10-09T00:00:03.000Z",
    version: "0.1.0",
    protocol: { major: 2, minor: 4 },
  },
} as const;

/** A snapshot with every part present, a tree nested two deep included. */
const SNAPSHOT: SessionStatusSnapshot = {
  todos: [
    { id: "1", subject: "a", status: "in_progress", owner: "me", blocked_by: ["2"], blocks: ["3"] },
  ],
  workflows: [
    {
      task_id: "t1",
      name: "wf",
      summary: "s",
      status: "completed",
      started_at: "2026-10-09T00:00:00.000Z",
      ended_at: "2026-10-09T00:01:00.000Z",
      run_id: "wf_12345678-abc",
      phases: [{ title: "p", done: 1, total: 2 }],
      agents: [
        {
          agent_id: "a1",
          label: "l",
          model: "m",
          agent_type: "Explore",
          state: "done",
          tokens: 10,
          tool_calls: 2,
          phase_index: 1,
          phase_title: "p",
          last_tool: "Read",
          result_preview: "r",
          error: "e",
          started_at: 1,
          duration_ms: 2,
        },
      ],
    },
  ],
  background: [
    {
      task_id: "b1",
      kind: "agent",
      description: "d",
      status: "running",
      started_at: "2026-10-09T00:00:00.000Z",
      ended_at: "2026-10-09T00:00:01.000Z",
      agent_type: "general-purpose",
    },
  ],
  context: { tokens: 100, model: "claude-x", effort: "high", timestamp: "2026-10-09T00:00:00Z" },
  teammates: [
    {
      name: "w",
      spawned: true,
      agent_type: "worker",
      color: "blue",
      spawned_at: "t0",
      last_sent_at: "t1",
      last_received_at: "t2",
      state: "idle",
      model: "claude-x[1m]",
    },
  ],
  agent_tree: {
    agents: [
      {
        agent_id: "x1",
        agent_type: "Explore",
        description: "d",
        spawn_depth: 0,
        kind: "subagent",
        state: "inactive",
        last_activity_ms: 5,
        children: [
          {
            agent_id: "x2",
            teammate_name: "w",
            color: "red",
            model: "m",
            team_name: "t",
            spawn_depth: 1,
            kind: "teammate",
            state: "active",
            children: [],
          },
        ],
      },
    ],
    workflows: [
      {
        workflow_id: "wf_12345678-abc",
        done: 1,
        total: 2,
        phases: [
          {
            index: 1,
            title: "p",
            done: 1,
            total: 1,
            members: [
              {
                agent_id: "w1",
                spawn_depth: 0,
                kind: "workflow_member",
                workflow_id: "wf_12345678-abc",
                state: "inactive",
                children: [],
              },
            ],
          },
        ],
        unassigned: [],
        last_activity_ms: 9,
      },
    ],
  },
  touched_files: [
    { path: "/etc/hosts", origin: "read" },
    { path: "src/main.ts", origin: "edit" },
    { path: "/tmp/a.png", origin: "attachment" },
  ],
  workspace_folders: [{ name: "x", path: "/w/x" }],
  api_error: { text: "API Error: 500", timestamp: "2026-10-09T00:00:00Z" },
};

/** A project's sections as the daemon answers them: every one filled. */
const AUTO_MODE_PROJECT = {
  environment: [],
  allow: ["Running the repo's own tests is fine"],
  soft_deny: ["Never push to main"],
  hard_deny: [],
};

const FS_READ: FsReadResponse = {
  ok: true,
  sid: SID,
  path: "a.txt",
  size: 3,
  truncated: false,
  binary: false,
  content: "abc",
  mtime: "2026-10-09T00:00:00.000Z",
};

const FS_LIST: FsListResponse = {
  ok: true,
  sid: SID,
  path: "",
  entries: [
    { name: "a.txt", type: "file", size: 3, mtime: "2026-10-09T00:00:00.000Z" },
    { name: "d", type: "dir" },
    { name: "l", type: "symlink" },
    { name: "ld", type: "symlink", target: "dir" },
    { name: "lf", type: "symlink", target: "file" },
    { name: "lo", type: "symlink", target: "other" },
    { name: "s", type: "other" },
  ],
};

/** Each op's replies, as the daemon sends them (typed, so a sample that is not
 * the op's reply does not compile). */
const SAMPLES: { readonly [Op in RequestOp]: readonly ResponseOf<Op>[] } = {
  hello: [
    { ok: true, version: "0.157.0", protocol: { major: 3, minor: 0 } },
    {
      ok: true,
      version: "0.157.0",
      protocol: { major: 3, minor: 2 },
      terminal_gateway_url: "https://t.example/",
      llm_usage_available: true,
      llm_stats_available: true,
      llm_status_available: true,
      sandbox_available: true,
      launch_available: true,
    },
  ],
  user_message: [
    { ok: true, outcome: "appended" },
    { ok: true, outcome: "not_delivered", reason: "not_running" },
    { ok: true, outcome: "not_delivered", reason: "session_changed" },
    { ok: true, outcome: "unconfirmed" },
  ],
  send_message: [
    { ok: true, results: [] },
    {
      ok: true,
      results: [
        { sid: SID, name: "n", cwd: "/w", outcome: "delivered" },
        { sid: SID, outcome: "unconfirmed" },
        { sid: SID, outcome: "not_delivered", reason: "no_module" },
        { sid: SID, outcome: "not_delivered", reason: "no_agent" },
      ],
    },
  ],
  peer_list: [
    { ok: true, peers: [] },
    { ok: true, peers: [{ sid: SID, name: "n", cwd: "/w", module: true, self: false }] },
  ],
  say_read: [{ ok: true, ids: ["toolu_01"] }],
  bookmark_set: [{ ok: true }],
  gone_sessions: [
    { ok: true, saves: [] },
    {
      ok: true,
      saves: [
        {
          login: { bootsessionuuid: "F43D1F64-B0CE-4F28-B399-0D881D03E2F0", asid: 100005 },
          saved_at: "2026-12-14T01:00:00.000Z",
          sessions: [
            {
              sid: SID,
              name: "n",
              cwd: "/home/u/repos/github.com/o/r/main",
              repo: "o/r",
              ws: "main",
              last_activity_at: "2026-12-14T00:59:00.000Z",
              context_used: 0.53,
              kind: "interactive",
              status: "idle",
              model: "claude-fable-5-2",
              effort: "high",
            },
            { sid: SID, cwd: "/tmp/x", repo: null, ws: null },
          ],
        },
        {
          login: { bootsessionuuid: "0A6C2B4E-1D3F-4A5B-8C7D-9E0F1A2B3C4D", asid: 100010 },
          saved_at: "2026-12-13T01:00:00.000Z",
          sessions: [],
        },
      ],
    },
  ],
  gone_session_remove: [
    { ok: true, saves: [] },
    {
      ok: true,
      saves: [
        {
          login: { bootsessionuuid: "F43D1F64-B0CE-4F28-B399-0D881D03E2F0", asid: 100005 },
          saved_at: "2026-12-14T01:00:00.000Z",
          sessions: [
            {
              sid: SID,
              name: "n",
              cwd: "/home/u/repos/github.com/o/r/main",
              repo: "o/r",
              ws: "main",
              last_activity_at: "2026-12-14T00:59:00.000Z",
              context_used: 0.53,
              kind: "interactive",
              status: "idle",
              model: "claude-fable-5-2",
              effort: "high",
            },
            { sid: SID, cwd: "/tmp/x", repo: null, ws: null },
          ],
        },
        {
          login: { bootsessionuuid: "0A6C2B4E-1D3F-4A5B-8C7D-9E0F1A2B3C4D", asid: 100010 },
          saved_at: "2026-12-13T01:00:00.000Z",
          sessions: [],
        },
      ],
    },
  ],
  bookmark_rows: [
    { ok: true, sid: SID, rows: [] },
    {
      ok: true,
      sid: SID,
      rows: [
        { uuid: "u1", lines: ['{"type":"user","uuid":"u1"}'] },
        { uuid: "a2", lines: ['{"type":"assistant","uuid":"a2"}', '{"type":"user","uuid":"u3"}'] },
      ],
    },
  ],
  prompt_rows: [
    { ok: true, sid: SID, rows: [] },
    { ok: true, sid: SID, rows: [{ uuid: "u1", lines: ['{"type":"user","uuid":"u1"}'] }] },
  ],
  notification_list: [
    { ok: true, sid: SID, says: [], permits: [] },
    {
      ok: true,
      sid: SID,
      says: [
        { tool_use_id: "toolu_01", ts: "2026-11-08T00:00:00.000Z", text: "main から" },
        {
          tool_use_id: "toolu_02",
          ts: "2026-11-08T00:00:01.000Z",
          text: "worker から",
          agent_id: "a1234567",
        },
      ],
      permits: [
        {
          tool_use_id: "toolu_03",
          ts: "2026-11-08T00:00:02.000Z",
          cwd: "/w",
          permit: {
            blocked: "`git push` が止められた",
            attachments: ["/w/a.json"],
            intents: [],
            commands: [{ command: "git push", description: "公開する" }],
            project_permissions: [{ add: "Bash(git push)" }, { remove: "Bash(old)" }],
          },
        },
      ],
    },
  ],
  permit_request: [{ ok: true }],
  permit_read: [{ ok: true, ids: ["toolu_01"] }],
  permit_attachment_read: [
    {
      ok: true,
      attachment: { path: "/w/a.json", read: true, content: "{}", bytes: 2, truncated: false },
    },
    { ok: true, attachment: { path: "/w/b", read: false, reason: "not_text" } },
  ],
  permit_settings_read: [
    {
      ok: true,
      attachment: { path: "/w/.claude/settings.local.json", read: false, reason: "missing" },
    },
  ],
  permit_permission_apply: [{ ok: true, changed: true, applied_at: "2026-11-08T07:00:00.000Z" }],
  permit_dismiss: [{ ok: true }],
  permit_grant: [{ ok: true }],
  subscribe: [{ ok: true, subscribed: true }],
  peers: [{ ok: true, peers: [PEER, { sid: SID, cwd: "" }] }],
  notify: [
    { ok: true, result: { sid: SID, outcome: "delivered" } },
    { ok: true, result: { sid: SID, outcome: "not_delivered", reason: "no_module" } },
  ],
  dir_tree: [
    {
      ok: true,
      entries: [
        {
          path: "/w",
          is_dir: true,
          children: [
            { path: "/w/a", is_dir: true, children: [] },
            { path: "/w/b", is_dir: true },
          ],
        },
      ],
    },
  ],
  session_launch: [
    { ok: true, session_id: SID, exit_code: 0, stdout: "o", stderr: "" },
    { ok: true, exit_code: 143, stdout: "", stderr: "" },
  ],
  session_tool: [
    {
      ok: true,
      outcome: "done",
      result: { op: "launch", session_id: SID, exit_code: 0, stdout: "o", stderr: "" },
    },
    {
      ok: true,
      outcome: "done",
      result: { op: "continue", exit_code: 143, stdout: "", stderr: "" },
    },
    {
      ok: true,
      outcome: "done",
      result: {
        op: "restart",
        restarted: true,
        session_id: SID,
        exit_code: 0,
        stdout: "",
        stderr: "",
      },
    },
    { ok: true, outcome: "done", result: { op: "stop", terminated: false } },
    { ok: true, outcome: "running" },
  ],
  agy_run: [
    { ok: true, agyid: "c1", seq: 1, ahead: 0, tmpdir: "/tmp/s/agy-x1" },
    { ok: true, agyid: "c1", seq: 2, ahead: 1 },
  ],
  agy_status: [
    { ok: true, agyid: "c1", process: "none", pending: 0, undelivered: [] },
    {
      ok: true,
      agyid: "c1",
      process: "running",
      pending: 1,
      undelivered: [1],
      result: { seq: 1, at: "2026-11-28T00:00:00.000Z", status: "SUCCESS", response: "r" },
      model: "m",
      usage_total: { input_tokens: 3 },
    },
    {
      ok: true,
      conversations: [{ agyid: "c1", created_at: "2026-11-28T00:00:00.000Z", pending: 0 }],
    },
  ],
  agy_abort: [{ ok: true, outcome: "no_turn" }],
  agy_models: [{ ok: true, models: ["carbon", "pro-orchestrator"], efforts: ["low", "medium"] }],
  conversation_wake: [
    { ok: true, woken: true },
    { ok: true, woken: false },
  ],
  watch_run: [{ ok: true, id: "w1", dir: "/s/watch/1-2", registered_at: 5 }],
  watch_abort: [{ ok: true, id: "w1" }],
  watch_status: [{ ok: true, watches: [{ id: "w1", phase: "waiting" }] }],
  watch_report: [
    { ok: true, stopped: [] },
    { ok: true, stopped: [{ id: "w1", reason: "user_abort" }] },
  ],
  agy_response_read: [{ ok: true, text: "全文" }],
  agy_step_output_read: [{ ok: true, text: "道具の出力の全文" }],
  session_kill: [{ ok: true, terminated: false }],
  session_restart: [
    { ok: true, restarted: true, session_id: SID, exit_code: 0, stdout: "o", stderr: "" },
    { ok: true, restarted: true, session_id: SID, exit_code: 2, stdout: "", stderr: "e" },
  ],
  watch_user_abort: [{ ok: true, id: "w1" }],
  session_rename: [
    { ok: true, title: "t", outcome: "renamed" },
    { ok: true, title: "t", outcome: "queued" },
  ],
  user_prompt: [
    { ok: true, outcome: "accepted" },
    { ok: true, outcome: "not_delivered", reason: "no_module" },
    { ok: true, outcome: "not_delivered", reason: "dialog" },
    { ok: true, outcome: "unconfirmed", received_at: "2026-11-22T01:00:00.000Z" },
  ],
  turn_abort: [{ ok: true }],
  comment_add: [
    { ok: true, comment: COMMENT_SAMPLE },
    {
      ok: true,
      comment: { ...COMMENT_SAMPLE, status: "sent" },
      outcome: { kind: "comment", id: "c7k2p", outcome: "sent" },
    },
    {
      ok: true,
      comment: { ...COMMENT_SAMPLE, send_error: "no_module" },
      outcome: {
        kind: "comment",
        id: "c7k2p",
        outcome: "not_delivered",
        reason: "no_module",
      },
    },
    {
      ok: true,
      comment: { ...COMMENT_SAMPLE, btw: true, status: "sent" },
      outcome: { kind: "comment", id: "c7k2p", outcome: "btw_started" },
    },
    {
      ok: true,
      comment: {
        ...COMMENT_SAMPLE,
        btw: true,
        send_error: "btw_start_failed",
      },
      outcome: {
        kind: "comment",
        id: "c7k2p",
        outcome: "not_delivered",
        reason: "btw_start_failed",
      },
    },
  ],
  comment_update: [{ ok: true, comment: COMMENT_SAMPLE }],
  comment_delete: [{ ok: true }],
  comment_btw_cancel: [{ ok: true }],
  comment_btw_retry: [
    {
      ok: true,
      comment: {
        ...COMMENT_SAMPLE,
        anchor: { kind: "timing" },
        btw: true,
        status: "sending",
      },
    },
  ],
  comment_resolve: [
    {
      ok: true,
      thread: {
        kind: "thread",
        session_id: "s1",
        root: "c7k2p",
        resolved_at: "2026-11-22T00:01:00.000Z",
        seen_cid: "c7k2p",
      },
    },
  ],
  read_mark_set: [{ ok: true }],
  queue_send: [
    {
      ok: true,
      results: [
        { kind: "comment", id: "c7k2p", outcome: "sent" },
        {
          kind: "comment",
          id: "c9q4r",
          outcome: "refused",
          reason: "not_sendable",
          status: "sent",
        },
        { kind: "comment", id: "c2v8d", outcome: "not_delivered", reason: "no_module" },
        { kind: "draft", id: QUEUED_DRAFT.id, outcome: "unconfirmed" },
        {
          kind: "draft",
          id: QUEUED_DRAFT.id,
          outcome: "refused",
          reason: "attachment_missing",
        },
        {
          kind: "draft",
          id: QUEUED_DRAFT.id,
          outcome: "refused",
          reason: "not_sendable",
          status: "sending",
        },
      ],
    },
  ],
  unconfirmed_settle: [{ ok: true }],
  prompt_queue_add: [{ ok: true, draft: QUEUED_DRAFT }],
  prompt_queue_update: [{ ok: true, draft: { ...QUEUED_DRAFT, send_error: "dialog" } }],
  prompt_queue_delete: [{ ok: true }],
  comment_reply: [{ ok: true, cid: "c8m1t", quote: "ここは undefined を返すのでは？" }],
  secret_put: [
    { ok: true, notice: { sid: "s1", outcome: "delivered" }, chars: 16, ttl_ms: 299_990 },
    { ok: true, notice: { sid: "s1", outcome: "not_delivered", reason: "no_module" }, chars: 16 },
  ],
  secret_take: [{ ok: true, value: "test-secret-0123\n" }],
  secret_discard: [{ ok: true }],
  secret_status: [{ ok: true }, { ok: true, held: { ttl_ms: 299_000, chars: 16 } }],
  userscript_read: [
    { ok: true },
    { ok: true, source: "export async function userscript(util: unknown) {}\n" },
  ],
  userscript_write: [{ ok: true }],
  project_auto_mode_read: [
    {
      ok: true,
      key: "repo:github.com/kawaz/claude-ccmsg",
      label: "github.com/kawaz/claude-ccmsg",
      project: AUTO_MODE_PROJECT,
      user: {
        config_dir_name: ".claude-personal",
        autoMode: { soft_deny: ["Never push to main"], allow: ["Reading the docs is fine"] },
        defaults_dropped: ["allow"],
      },
      builtin_version: "/opt/claude/2.1.330:1763800000000",
    },
    {
      ok: true,
      key: "cwd:/work/scratch",
      label: "/work/scratch",
      project: AUTO_MODE_PROJECT,
      user: { unavailable: "config dir が分からない" },
    },
  ],
  project_auto_mode_write: [{ ok: true, project: AUTO_MODE_PROJECT }],
  auto_mode_defaults_read: [
    {
      ok: true,
      version: "/opt/claude/2.1.330:1763800000000",
      label: "2.1.330 (Claude Code)",
      defaults: { environment: ["e"], allow: ["a"], soft_deny: ["s"], hard_deny: ["h"] },
    },
  ],
  userscript_delete: [{ ok: true }],
  userscript_load: [{ ok: true }, { ok: true, js: "export async function userscript(util) {}\n" }],
  request_override: [
    { ok: true, delivery: "no_module" },
    { ok: true, delivery: "applied" },
    { ok: true, delivery: "unconfirmed" },
  ],
  sidecar_reply: [{ ok: true }],
  module_hello: [{ ok: true }],
  session_facts: [{ ok: true }],
  session_env: [{ ok: true, pid: 42, env: { PATH: "/bin", HOME: "/h" } }],
  session_launcher_config: [{ ok: true, root_dirs: ["/w"] }],
  // Raw spellings, as the session's sources spell them, and nothing at all
  // for a session no source names a value of.
  session_runs_as: [
    { ok: true, model: "claude-mythos-5-2", effort: "low" },
    { ok: true, model: "mythos[1m]" },
    { ok: true },
  ],
  llm_usage: [
    {
      ok: true,
      generated_at: 1,
      credentials: [
        {
          name: "main",
          type: "claude_oauth",
          support: "observed",
          auth: {
            status: "relogin_required",
            reason: "r",
            observed_at: 2,
            login_url: "https://g.example/login",
          },
          snapshot: {
            observed_at: 3,
            overage: { status: "rejected", disabled_reason: "out_of_credits" },
            windows: {
              "5h": { utilization: 0.13, status: "allowed", reset: 4, window_seconds: 18000 },
              "7d": { utilization: 1.01, status: "rejected", expired: true },
            },
          },
          limits: [
            {
              kind: "weekly_scoped",
              percent: 47,
              severity: "normal",
              resets_at: 5,
              model: "Fable",
              is_active: true,
              window_seconds: 604800,
            },
          ],
          probe_error: "timeout",
        },
        { name: "relay", support: "upstream_dependent" },
      ],
    },
  ],
  llm_stats: [
    {
      ok: true,
      generated_at: 1,
      days: {
        "2026-10-09": {
          credentials: {
            main: {
              "claude-x": {
                requests: 1,
                tokens: {
                  input: 2,
                  output: 3,
                  "input.cache_creation": 4,
                  "input.cache_read": 5,
                },
                usd: 0.5,
              },
            },
            "-": { "claude-y": {} },
          },
          total_usd: 0.5,
        },
      },
    },
  ],
  claude_update: [{ ok: true, version: "2.1.312", exit_code: 0 }],
  llm_status: [
    {
      ok: true,
      schema_version: 1,
      generated_at: 1,
      overall: { severity: "critical", service_counts: { ok: 1, critical: 1 } },
      services: [
        {
          id: "anthropic",
          name: "Anthropic",
          severity: "critical",
          routes: ["main"],
          official: {
            state: "major_outage",
            source: "statuspage_v2",
            source_url: "https://status.example/",
            observed_at: 2,
            stale: false,
            components: [{ id: "c1", name: "API", state: "major_outage" }],
            incidents: [
              {
                id: "i1",
                name: "Elevated errors",
                state: "investigating",
                impact: "major",
                created_at: 3,
                updated_at: 4,
                url: "https://status.example/i1",
                latest_update: "u",
                scope: "page",
              },
            ],
            error: "e",
          },
          observed: {
            state: "failing",
            observed_at: 5,
            expires_at: 6,
            last_success_at: 7,
            last_failure: { at: 8, kind: "upstream_http", status: 529 },
          },
        },
        { id: "other", name: "other", severity: "ok", routes: [] },
      ],
    },
  ],
  fs_list: [FS_LIST],
  fs_read: [FS_READ, { ...FS_READ, binary: true, content: "", truncated: true }],
  fs_read_external: [{ ...FS_READ, path: "/etc/hosts" }],
  fs_list_workspace: [{ ...FS_LIST, path: "/w/x" }],
  fs_read_workspace: [{ ...FS_READ, path: "/w/x/a.txt" }],
  fs_create: [{ ok: true, sid: SID, path: "a.md" }],
  fs_delete: [{ ok: true, sid: SID, path: "/w/x/a.md" }],
  fs_edit: [{ ok: true, sid: SID, path: "a.md", size: 3, mtime: "2026-10-09T00:00:00.000Z" }],
  fs_stat_batch: [
    {
      ok: true,
      results: [
        { kind: "contained", path: "a.ts" },
        null,
        { kind: "workspace", path: "/w/y/b.ts" },
        { kind: "external", path: "/etc/hosts" },
      ],
    },
  ],
  fs_find: [
    {
      ok: true,
      sid: SID,
      hits: [
        { path: "a.ts", type: "file" },
        { path: "d", type: "dir" },
        { path: "l", type: "symlink" },
      ],
      truncated: true,
    },
  ],
  sandbox_grant: [
    { ok: true, gid: "g1", token: "t1", url: "https://g1.sandbox.example/a.html", exp: 1 },
  ],
  sandbox_grant_svg: [
    { ok: true, gid: "g2", token: "t2", url: "https://g2.sandbox.example/t2/figure.svg", exp: 1 },
  ],
  sandbox_revoke: [{ ok: true }],
  transcript_read: [
    { ok: true, sid: SID, lines: ['{"type":"user"}'], start: 0, end: 16, size: 16 },
  ],
  session_search: [
    {
      ok: true,
      hits: [
        {
          sid: SID,
          config_dir: "/c",
          file: "/c/projects/p/s.jsonl",
          cwd: "/w",
          repo: "kawaz/x",
          ws: "main",
          latest_match_at: "t0",
          updated_at: "t1",
          size: 10,
          matches: [
            { role: "user", text: "find me", timestamp: "t0" },
            { role: "agent", text: "found" },
          ],
          title: "t",
          model: "claude-x[1m]",
          effort: "medium",
        },
        {
          sid: SID,
          config_dir: "/c",
          file: "/c/projects/p/s2.jsonl",
          cwd: null,
          repo: null,
          ws: null,
          latest_match_at: "t0",
          updated_at: "t1",
          size: 10,
          matches: [],
          title: null,
        },
      ],
      files_total: 3,
      files_searched: 1,
      oldest_searched_mtime: "t1",
      ended_by: "timeout",
    },
  ],
  fork_origin: [
    { ok: true, origin: { sid: SID, boundary_uuid: "u1", copied: 12 } },
    { ok: true, origin: null },
  ],
  session_dump_file: [{ ok: true, path: "/t/a.txt", bytes: 100 }],
  session_dump_adjust: [{ ok: true, path: "/t/a-adjusted-20261213-120500.txt", bytes: 80 }],
  agents: [
    {
      ok: true,
      agents: [
        {
          pid: 1,
          cwd: "/w",
          kind: "interactive",
          startedAt: 2,
          sessionId: SID,
          name: "n",
          status: "busy",
          waitingFor: "dialog open",
          config_dir: "/c",
          turn: { state: "responding", since: "2026-10-09T00:00:00.000Z" },
          hyoui_session_id: "h1",
        },
      ],
      polled_at: "2026-10-09T00:00:00.000Z",
    },
    { ok: true, agents: [], polled_at: null },
  ],
  transcript_subscribe: [{ ok: true, sid: SID, size: 100 }],
  transcript_unsubscribe: [{ ok: true, sid: SID }],
  transcript_push: [{ ok: true }],
  event_samples: [{ ok: true }],
  client_trace: [{ ok: true, sid: SID, written: 3 }],
  session_status: [
    { ok: true, sid: SID, ...SNAPSHOT },
    { ok: true, sid: SID, todos: [], workflows: [], background: [] },
  ],
  session_status_subscribe: [{ ok: true, sid: SID, ...SNAPSHOT }],
  session_status_unsubscribe: [{ ok: true, sid: SID }],
  session_errors: [
    { ok: true, errors: [{ sid: SID, text: "Prompt is too long", timestamp: "t" }] },
  ],
  ping: [
    {
      ok: true,
      pong: true,
      version: "0.157.0",
      protocol: { major: 3, minor: 2 },
      uptime: 1.5,
      pid: 2,
      clients: 4,
      exe: "/bin/bun",
      script: "/p/run.ts",
      http: ["127.0.0.1:8642"],
      httpAllow: ["127.0.0.0/8"],
      network: "online",
    },
    {
      ok: true,
      pong: true,
      version: "0.200.0",
      uptime: 1.5,
      pid: 2,
      clients: 4,
      http: ["127.0.0.1:8642"],
      httpAllow: ["127.0.0.0/8"],
      webui_url: "https://ccmsg.a.example.com",
      webui_urls: ["https://ccmsg.a.example.com", "https://ccmsg.v6.example.com"],
      claude_version: { version: "2.1.312", observed_at: 1_793_000_000_000 },
      network: "online",
    },
  ],
  translate: [
    {
      ok: true,
      results: [
        { ok: true, text: "こんにちは" },
        { ok: false, error: "notInstalled" },
      ],
    },
  ],
  shutdown: [{ ok: true, stopping: true }],
};

describe("RESPONSE_SCHEMAS", () => {
  test("answers every op a request names, and no other", () => {
    expect(Object.keys(RESPONSE_SCHEMAS).toSorted()).toEqual([...REQUEST_OPS].toSorted());
  });

  function readsBackWhole<Op extends RequestOp>(op: Op): void {
    expect(SAMPLES[op].length).toBeGreaterThan(0);
    for (const sample of SAMPLES[op]) {
      expect(parseWith(RESPONSE_SCHEMAS[op], wire(sample))).toEqual({ ok: true, value: sample });
    }
  }

  for (const op of REQUEST_OPS) {
    test(`${op}: what the daemon sends reads back whole`, () => readsBackWhole(op));
  }

  test("the correlation envelope is not part of an op's reply", () => {
    expect(
      parseWith(RESPONSE_SCHEMAS.say_read, { ok: true, ids: ["toolu_01"], request_id: "q1" }),
    ).toEqual({
      ok: true,
      value: { ok: true, ids: ["toolu_01"] },
    });
  });
});

describe("a reply that is not the op's", () => {
  const failure = (op: RequestOp, value: object): string => {
    const read = parseWith(RESPONSE_SCHEMAS[op], value);
    expect(read.ok).toBe(false);
    return read.ok ? "" : read.failure.summary;
  };

  test("a field of another type names the field", () => {
    expect(failure("translate", { ok: true, results: 1 })).toStartWith("results: ");
    expect(failure("ping", { ...SAMPLES.ping[0], network: "flaky" })).toStartWith("network: ");
    expect(
      failure("ping", { ...SAMPLES.ping[0], claude_version: { version: "2.1.312" } }),
    ).toStartWith("claude_version.observed_at");
    // The update's exit code is 0 on a success reply; anything else is
    // claude_update_failed, never this reply.
    expect(failure("claude_update", { ok: true, version: "2.1.312", exit_code: 1 })).toStartWith(
      "exit_code",
    );
    expect(failure("translate", { ok: true })).toStartWith("results: ");
    expect(failure("translate", { ok: true, results: [{ ok: "maybe" }] })).toStartWith("results.0");
  });

  test("an ErrorResponse is not a success reply", () => {
    expect(failure("ping", { ok: false, error: { code: "bad_request", msg: "m" } })).toContain(
      "ok",
    );
  });

  test("an outcome no op answers with is a failure", () => {
    expect(failure("user_prompt", { ok: true, outcome: "maybe" })).toContain("outcome");
    expect(failure("user_prompt", { ok: true, outcome: "not_delivered", reason: "x" })).toContain(
      "reason",
    );
  });

  test("a tree node deep in the snapshot is read too", () => {
    const [node] = SNAPSHOT.agent_tree?.agents ?? [];
    const broken = {
      ok: true,
      sid: SID,
      ...SNAPSHOT,
      agent_tree: {
        workflows: [],
        agents: [{ ...node, children: [{ agent_id: 1 }] }],
      },
    };
    expect(failure("session_status", broken)).toContain("agent_tree.agents.0.children.0");
  });
});

describe("ErrorResponseSchema", () => {
  test("reads the error a daemon sends for any op", () => {
    const error: ErrorResponse = {
      ok: false,
      error: { code: "invalid_args", msg: "op 'translate': texts: ..." },
    };
    expect(parseWith(ErrorResponseSchema, wire(error))).toEqual({ ok: true, value: error });
  });

  test("an error without its code or message is a failure", () => {
    expect(parseWith(ErrorResponseSchema, { ok: false, error: { code: "x" } }).ok).toBe(false);
    expect(parseWith(ErrorResponseSchema, { ok: false }).ok).toBe(false);
    expect(parseWith(ErrorResponseSchema, { ok: true, error: { code: "x", msg: "y" } }).ok).toBe(
      false,
    );
  });
});

describe("records", () => {
  test("a value of another type in a record is a failure", () => {
    expect(parseWith(RESPONSE_SCHEMAS.session_env, { ok: true, pid: 1, env: { A: 1 } }).ok).toBe(
      false,
    );
    expect(
      parseWith(RESPONSE_SCHEMAS.llm_status, {
        ok: true,
        overall: { severity: "ok", service_counts: { ok: "1" } },
        services: [],
      }).ok,
    ).toBe(false);
  });
});
