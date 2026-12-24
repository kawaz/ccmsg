// UDS + HTTP/WS server + wire protocol dispatch + delivery (DR-0003, DR-0004).
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as v from "valibot";
import {
  DEFAULT_HTTP_ALLOW,
  DEFAULT_HTTP_BIND,
  ErrorCode,
  LLM_STATS_DAYS_MAX,
  LLM_STATS_DAYS_MIN,
  VERSION,
  PROTOCOL_VERSION,
  DIRECT_DELIVERY_DAEMON_SENDER,
  TOOL_REPLY_WAIT_MS,
  type LaunchInput,
  type LaunchRunsAs,
  namedRunsAs,
  continueLaunch,
  sessionOutcomeNotice,
  type SessionCall,
  type SessionToolResult,
  type SpelledRunsAs,
  isSessionIdShape,
  readRequest,
  resolvePaths,
  type AgentInfo,
  type ClaudeVersion,
  type Identity,
  type LlmStatusReport,
  type LoginIdentity,
  type PingResponse,
  type RunLogins,
  type Paths,
  type PeerInfo,
  type HelloRequest,
  type OtherMajorHelloLine,
  type ProtocolVersion,
  type ClaimedProtocol,
  claimedProtocol,
  formatProtocol,
  type RequestOp,
  type ResponseBody,
  type RestartingStreamEvent,
  type Request,
  type SayUnreadStreamEvent,
  type StreamEvent,
  type SessionIdentity,
  type SessionRepository,
  type SessionVcs,
  type SessionFacts,
  type SessionInputReadiness,
  type StaleClientInfo,
  type JsonValue,
  btwPrompt,
  errorText,
  type WatchRecord,
  type WatchStatus,
  WatchStatusSchema,
  watchPlanOf,
  takesAgentWatches,
  watchAgentSpecProblem,
  watchSpecProblem,
  watchStatusOf,
  otherMajorCcmsgVersion,
  parseWith,
  pushedPersonInput,
  TranscriptRowTimestampLineSchema,
  migrateLegacyConfigFiles,
  type AutoModeSections,
  ProjectAutoModeChangeSchema,
  type ProjectKey,
  AGY_EFFORTS,
  sameLogin,
} from "@ccmsg/protocol";
import { Logger } from "./log.ts";
import { wireLine } from "./wire-line.ts";
import { TraceWriter } from "./trace.ts";
import { loadConfig, writeConfigTypesFile, type ResolvedCcmsgConfig } from "./config.ts";
import { btwRunsAs, lastRowUuid, type BtwTarget } from "./btw.ts";
import {
  askBtwFork,
  BTW_DESCRIBE_DEADLINE_MS,
  BTW_FORK_DEADLINE_MS,
  type BtwForkDeps,
} from "./btw-fork.ts";
import { CommentStore, promptTextOfLine, randomCid, type BtwStart } from "./comments.ts";
import { dirTree } from "./dir-tree.ts";
import {
  fsList,
  fsListWorkspace,
  fsCreate,
  fsDelete,
  fsEdit,
  fsRead,
  fsReadExternal,
  fsReadWorkspace,
  fsStatBatch,
  realpathOrSelf,
  validateRepoRoot,
} from "./fs-access.ts";
import { fsFind } from "./fs-find.ts";
import { launchSession, type SessionLaunchOutcome } from "./session-launch.ts";
import { pruneLaunchOutputs } from "./launch-output.ts";
import { SESSION_ENV_CLEAN, SESSION_ENV_KEEP, withoutEnvPatterns } from "./env-patterns.ts";
import { createForkOriginCache } from "./fork-origin.ts";
import { AgyTrees } from "./agy-tree.ts";
import {
  type AgyScopeOf,
  agyTranscriptFile,
  listAgyConversations,
  readAgyResponse,
  readAgyStepOutput,
  readAgyTranscript,
} from "./agy-view.ts";
import {
  AgyTranscriptFollows,
  readTranscriptFrom,
  transcriptLineEnd,
  watchTranscript,
} from "./agy-transcript-follow.ts";
import { findVerifiedProcess, productionKillDeps, sessionKill } from "./session-kill.ts";
import { sessionResumeLaunch } from "./session-resume.ts";
import {
  productionSessionRenameDeps,
  renameSession,
  validateRenameTitle,
} from "./session-rename.ts";
import { productionEnvDeps, sessionEnv } from "./session-env.ts";
import {
  readSessionLaunchContext,
  sessionSearch,
  SessionSearchRuns,
  type SessionLaunchContext,
} from "./session-search.ts";
import { carriedRunsAs, sessionSpelledRunsAs } from "./session-runs-as.ts";
import { isValidSid } from "./virtual-sessions.ts";
import { restartSession, type RestartAsk, type SessionRestartOutcome } from "./session-restart.ts";
import {
  AUTO_RESTART_REQUESTER,
  AutoRestartPatrol,
  claudeVersionOfOutput,
  readInstalledModuleVersion,
  transcriptHoldsWork,
  type PatrolSession,
  type StartedAutoRestart,
} from "./auto-restart.ts";
import { dumpSession, writeSessionDumpFile } from "./session-dump.ts";
import { fetchLlmUsage } from "./llm-usage.ts";
import { fetchLlmStats, isValidDays } from "./llm-stats.ts";
import { fetchLlmStatus, LlmStatusRefresher } from "./llm-status.ts";
import {
  createSessionErrorsStore,
  sessionErrorEntries,
  sessionErrorFold,
  type SessionErrorsStore,
} from "./session-errors.ts";
import {
  createSessionUserInputStore,
  lastUserInputAt,
  sessionUserInputFold,
  type SessionUserInputStore,
} from "./session-user-input.ts";
import { sessionActivityFold } from "./session-activity.ts";
import { createNetworkWatch, fileNetworkSource, type NetworkWatch } from "./network-watch.ts";
import { holdTestLifeline, type TestLifeline } from "./test-lifeline.ts";
import { createKeyedSerial, createSerial, type KeyedSerial, type Serial } from "./serial.ts";
import { moveOldEventSamples, takeEventSamples } from "./event-samples.ts";
import {
  createSessionWakeState,
  forgetWoken,
  recordWoken,
  wakesForOnline,
  type SessionWakeState,
} from "./session-wake.ts";
import {
  createSessionStatusStore,
  getSessionStatus,
  refreshInputReadiness,
  refreshProcessEnded,
  refreshSessionStatus,
  refreshWatches,
  grantWrittenFile,
  turnOf,
  sessionStatusFold,
  sessionStatusUnsubscribeAll,
  stopAllSessionStatus,
  subscribeSessionStatus,
  unsubscribeSessionStatus,
  type OneShotLineReader,
  type SessionStatusStore,
} from "./session-status.ts";
import { deriveLocation, type LocationRead, timedLocationIo } from "./repo-derive.ts";
import { fsProbeSpec, probeFs } from "./fs-probe.ts";
import { normalizeConfigDir } from "./config-dir.ts";
import { parentPid } from "./process-info.ts";
import { socketPeerAsid, socketPeerPid } from "./peer-pid.ts";
import {
  type GuiAsidRead,
  LoginWatch,
  loginOverrideOf,
  ownLogin,
  readUsersGuiAsid,
  type CurrentLoginRead,
} from "./login-identity.ts";
import { sessionOfProcess } from "./process-session.ts";
import { PeerInjector } from "./peer-inject.ts";
import { createMidIssuer } from "./mid-issuer.ts";
import {
  actOnPushedRows,
  createRowEffects,
  keepRowEffectsOf,
  type RowEffects,
  type RowSpeech,
} from "./row-effects.ts";
import { bashCommandsEnded } from "./bash-command-rows.ts";
import { createSpeaker, sayCommandOf, type Speaker } from "./say-speech.ts";
import {
  loadSayUnreadStore,
  dropSayReadOf,
  markSaysRead,
  sayList,
  sayScan,
  sayUnreadFold,
  agentSays,
  takeAgentSaysOf,
  type SayUnreadStore,
  unreadSays,
} from "./say-unread.ts";
import { readPermitAttachment } from "./permit-attachment.ts";
import { attachmentDir } from "./attachment.ts";
import {
  findPermit,
  hasItem,
  loadPermitStore,
  markPermitApplied,
  markPermitDismissed,
  markPermitGranted,
  permitRuleSet,
  fixPermitRuleSets,
  markPermitsRead,
  permitFold,
  permitList,
  permitScan,
  permitStateEvent,
  permitStateSessions,
  dropPermitStateOf,
  type PermitStore,
  type SeenPermit,
} from "./permit-state.ts";
import { sessionSweep } from "./session-sweep.ts";
import {
  bookmarkRows,
  bookmarksEvent,
  loadBookmarkStore,
  setBookmark,
  type BookmarkStore,
} from "./bookmarks.ts";
import { goneSessions, removeGoneSession, SessionSaver } from "./gone-sessions.ts";
import { createPromptRowsStore, promptRows, type PromptRowsStore } from "./prompt-rows.ts";
import {
  applyProjectPermission,
  createKeyedQueue,
  createSettingsDiffNotifier,
  projectSettingsPath,
  type SettingsDiffNotifier,
} from "./project-permissions.ts";
import { liveRuns, readSessionsDir, realpathOrUndefined, RUNS_SCAN_MS } from "./session-runs.ts";
import { lateScanText } from "./time-budget.ts";
import {
  lateResult,
  listPeers,
  type NoticeDeps,
  type PeerDeps,
  type SendMessageDeps,
  sendNotice,
  sendToPeers,
  wakeSession,
  type WakeDeps,
} from "./send-message.ts";
import { USER_MESSAGE_DEADLINE_MS, userMessage } from "./user-message.ts";
import {
  AGENT_SEND_DEADLINE_MS,
  agentSend,
  type AgentSendDeps,
  type AgentSendTry,
} from "./agent-send.ts";
import { EMPTY_WAKE_TEXT } from "@ccmsg/protocol/sidecar";
import { agyRefusalText, type AgyRunResponse } from "@ccmsg/protocol/agy";
import { type AgyAnswer, type AgyDelivery, AgyConversations, type AgyTo } from "./agy.ts";
import { hostProcessView } from "./agy-host-processes.ts";
import { AGY_OFFERED_SERIES, AgyModels, agyEffortsOf } from "./agy-models.ts";
import { abortTurn, productionTurnAbortDeps } from "./turn-abort.ts";
import { inputReadiness, productionInputDeps, userPrompt } from "./user-prompt.ts";
import {
  callSidecar,
  isProcessAlive,
  productionSidecarDeps,
  SidecarReplies,
} from "./sidecar-call.ts";
import { type SidecarRun, SidecarRuns } from "./sidecar-runs.ts";
import { SessionFactsStore } from "./session-facts.ts";
import { AgentActivity } from "./agent-activity.ts";
import {
  namedFields,
  overrideOfFacts,
  productionRequestOverrideDeps,
  RequestOverrideStates,
  SessionOverrides,
  sendRequestOverride,
} from "./request-override.ts";
import {
  adoptTranscriptPath,
  resolveTranscript,
  scanTranscriptLines,
  transcriptRead,
} from "./transcript.ts";
import { isLater, readTranscriptFacts, type TranscriptFacts } from "./transcript-facts.ts";
import {
  agentRefOf,
  createTranscriptRelayStore,
  type FollowedTimeline,
  relayPushed,
  relayPushedToAgent,
  relayRefold,
  relayRetarget,
  relaySubscribe,
  relaySubscribeAgent,
  relaySubscriberCount,
  relayUnsubscribe,
  relayUnsubscribeAll,
  relaysCaughtUp,
  stopAllRelays,
  relayAfterCatchUp,
  relayHasRead,
  syncLiveRelays,
  type TranscriptRelayStore,
} from "./transcript-relay.ts";
import {
  agentsKey,
  agentsPollEnabled,
  pollAgents,
  createAgentsPoller,
  resolvePollIntervalMs,
  detectConfigDirs,
  servedConfigDirs,
  startAgentsPoller,
  stopAgentsPoller,
  type AgentsPoll,
  type AgentsPoller,
  type AgentsScope,
} from "./agents.ts";
import { isIgnoredGatewayItem, LlmRequestCache, parseLlmRequestEvent } from "./llm-events.ts";
import { type WebhookSource } from "./webhook.ts";
import { releaseDaemonResources } from "./daemon-shutdown.ts";
import {
  createSecretStore,
  type SecretStore,
  SecretValue,
  secretNoticeText,
} from "./secret-store.ts";
import { createUserscriptStore, type UserscriptStore } from "./userscript.ts";
import { AutoModeDefaultsCache } from "./auto-mode-defaults.ts";
import {
  type LaunchSettingsOutcome,
  prepareLaunchSettings,
  ProjectAutoModeStore,
  projectOf,
  type ProjectPlace,
  readUserAutoMode,
  sectionsOf,
} from "./project-auto-mode.ts";
import { tryAcquireLock, type LockHandle } from "./flock.ts";
import {
  productionClaudeUpdateDeps,
  runClaudeUpdate,
  runCommandUntil,
  type ClaudeUpdateDeps,
} from "./claude-update.ts";
import { dumpDirOf, runDumpAdjust, type DumpAdjustDeps } from "./session-dump-adjust.ts";
import { userTempDir } from "./user-temp-dir.ts";
import {
  type HttpApp,
  type HttpFallback,
  type HttpListener,
  startHttpListener,
  webuiUrlsOf,
} from "./http.ts";
import {
  compileSandboxOrigin,
  createSandboxGrants,
  mintSandboxGrant,
  mintSandboxSvgGrant,
  revokeSandboxGrant,
  type SandboxGrants,
  type SandboxOrigin,
} from "./sandbox.ts";
import { parseAllowList, type Cidr } from "./ip-allowlist.ts";
import { createOriginsFile } from "./origins-file.ts";
import { fetchTailscaleServeOrigins, resolveStatusTimeoutMs } from "./tailscale-origin.ts";
import { createTranslateService, type TranslateService } from "./translate-helper.ts";
import { WatchFiles } from "./watch-files.ts";
import {
  endedOwners,
  type ListedProcess,
  sameOwner,
  type WatchActivity,
  type WatchEntry,
  type WatchLiveRun,
  type WatchMove,
  type WatchNote,
  type WatchOwner,
  type WatchRunner,
  WatchRegistry,
  type WatchStopReason,
} from "./watch-registry.ts";
import { readWatchSaved, WATCH_SAVED_FILE, writeWatchSaved } from "./watch-saved.ts";

/**
 * A connection abstracted over its transport. UDS and HTTP/WS conns both boil down
 * to "can accept a line of wire protocol"; dispatch/delivery/subscribe never touch
 * the transport directly (DR-0004 §2 seam).
 */
export interface Conn {
  write(line: string): void;
  identity: Identity | null;
  subscribed: boolean;
  /** Log-only label for one socket, unique within this daemon process (`c12`).
   * Present on WS connections, which are the ones the daemon log has to tell
   * apart: several browsers hold one each at a time, and without it a `hello`
   * line and the `ws closed` line that ends the same connection cannot be
   * paired. UDS conns carry no label — the session they hello as names them. */
  id?: string;
  /** The process at the other end of the connection, as the kernel tells
   * it (peer-pid.ts): read at the first call and kept, as a connection's
   * other end does not change. Present on daemon.sock's connections, the
   * transport whose peer can be told; undefined when the read fails. */
  peerPid?: () => number | undefined;
  /** The macOS audit session of the process at the other end, as the kernel
   * tells it (peer-pid.ts, DR-0074 §7), read when the connection opened.
   * Present on daemon.sock's connections whose peer's can be read. */
  peerAsid?: number;
  /** The module run a module's pipe named (module_hello): its Claude Code
   * process, checked from the kernel, as the tool watch's registrations are
   * tied to it (DR-0077 §18). Present once a name was taken. */
  moduleRun?: WatchRunner;
  /** The protocol the connection named as a session (a session role's
   * hello, or module_hello): whether a module takes the requests of the tool
   * watch's `owner: "cwd"` moves (DR-0077 §18), and whether a refusal of its
   * op's arguments says its module is older than the daemon (DR-0002 §4).
   * Present once such a hello was served. */
  sessionProtocol?: ProtocolVersion;
}

interface SessionEntry {
  meta: {
    sid: string;
    cwd: string;
    /** present iff hello announced a transcript_path that validated (DR-0009). */
    transcript_path?: string;
    /** present iff hello announced a repo_root that validated (DR-0008 addendum). */
    repo_root?: string;
    /** present iff the cwd is under a jj / git checkout. */
    vcs?: SessionVcs;
    /** present iff the daemon derived the forge repository from cwd. */
    repository?: SessionRepository;
  };
  /** Normalized CLAUDE_CONFIG_DIR this session runs under, when a hello
   * announced one. Deliberately outside `meta`: it exists to find the
   * session's harness state files (peer injection, the config dirs a
   * send_message reads), and `meta` is copied verbatim onto the wire (peers,
   * ev:"peers") where a bare config dir path would be noise nobody reads. */
  configDir?: string;
  /** ccmsg build / protocol version the latest hello for this sid announced
   * (PeerInfo.ccmsg_version / .protocol). Outside `meta` for the same reason
   * configDir is. */
  ccmsgVersion?: string;
  clientProtocol?: ProtocolVersion;
  /** ISO time this entry was first created in this daemon process; a later
   * hello for the same sid reuses the existing entry and never touches this
   * (DR: webui session-list ordering wants a stable "connected since", not a
   * value that jumps on every reconnect). Only forgetting the sid (see
   * forgetSession) followed by a fresh hello resets it. */
  connectedAt: string;
  /** ISO time the session last did something (DR-0053 §3): the latest of the times of the transcript's rows of the conversation, read when the daemon first knew the session (fromTranscript) and as the reading of a live session's transcript folds them (session-activity.ts), the pushes of its agents' rows and of the person's inputs, and the requests by which the session worked since (ACTIVITY_OPS, stamped at handleOneRequest's end). Unset while neither has said anything. Never moves back: a read older than what the daemon holds is not taken. */
  lastActivityAt?: string;
  /** The whole read of the session's transcript (transcript-facts.ts), queued once the daemon knows the session and where its transcript is, and done once per entry (queueTranscriptFacts). Absent until queued, and again after a read that found no file there yet or whose file the entry no longer names, so that the next event queues it again. */
  fromTranscript?: { state: "queued" } | { state: "read"; facts: TranscriptFacts };
}

interface Listener {
  stop(closeActiveConnections?: boolean): void;
}

export interface Daemon {
  paths: Paths;
  /** User configuration is parsed once at daemon startup (DR-0018 LN-Q4). */
  config: ResolvedCcmsgConfig;
  version: string;
  startTime: number;
  connections: Set<Conn>;
  sessions: Map<string, SessionEntry>;
  subscribers: Set<Conn>;
  log: Logger;
  lock: LockHandle;
  server: Listener | null;
  httpListeners: HttpListener[];
  /** The origins the webui is opened at from elsewhere, the first being the
   * one links use (http.ts webuiUrlsOf), read when asked; empty while no HTTP
   * listener serves it. */
  webuiUrls: () => Promise<string[]>;
  /** raw CCMSG_HTTP_ALLOW entries currently in effect, for status/ping display. */
  httpAllow: string[];
  shuttingDown: boolean;
  /** DaemonHost.env. */
  env: Readonly<Record<string, string | undefined>>;
  /** DaemonHost.home. */
  home: string;
  /** The launch commands running now (DR-0018 §3.5): `launch_max_concurrency` bounds
   * them, and a shutdown waits for them, each ending by its own deadline. */
  launches: Set<Promise<unknown>>;
  /** The outcomes of tools' requests that ended after their reply (a
   * `session_tool` call, an `agy_run` run), on their way into the asking
   * conversations (DR-0018 §3.7, DR-0066 §6): a shutdown waits for them
   * after the launches. */
  toolNotices: Set<Promise<void>>;
  /** agy's conversations through the tool `agy` (DR-0066), kept in
   * `<stateDir>/agy/`. */
  agy: AgyConversations;
  /** The tabs that follow an agy conversation's Timeline (DR-0066 §12):
   * read on as `agy` reads the conversation's output. */
  agyTranscripts: AgyTranscriptFollows<Conn>;
  /** The descendants of the agy conversations, kept as a part of the
   * starting session's state (DR-0072 §8): what its status shows of them and
   * what the Timeline's reads of a conversation are allowed by. */
  agyTrees: AgyTrees;
  /** agy's models, the series and efforts the tool `agy` offers (DR-0066
   * §3), kept in `<stateDir>/agy-models.json`. */
  agyModels: AgyModels;
  /** The agents rows, read from Claude Code's state files (agents.ts). */
  agentsPoller: AgentsPoller;
  /** Sessions the agents poll has listed, keyed by sid, valued by the config
   * dir whose poll listed them (syncSessionsFromAgents): these are forgotten
   * once they vanish from that dir's answer. A session only a hello
   * registered is forgotten once a round begun after the hello does not list
   * it (forgetUnlistedHellos). */
  agentsSeen: Map<string, string>;
  /** What the latest round of the agents poll read (takeAgentsRound), for
   * whether a session's processes have all ended (processEndedOf, DR-0080
   * §1). Null before the first round, after a round that did not read every
   * served dir whole, and for good with the poll off. */
  agentsRound: AgentsRound | null;
  /** When a restart saw each session's process gone (ms), keyed by sid: a poll
   * round begun at or before it may list the session still, and does not
   * register it again (syncSessionsFromAgents). An entry goes once a round
   * begun after it has been read. */
  restartedAt: Map<string, number>;
  /** The daemon's reading of each session's jsonl on its module's pushes,
   * for the Timelines the webui follows and the daemon's own folds
   * (transcript-relay.ts, DR-0045 §2 – §5). */
  transcriptRelay: TranscriptRelayStore;
  /** component-boundary timestamps for transcript latency diagnosis, from the
   * daemon's own file check through the browser points posted via
   * `client_trace`. See docs/runbooks/transcript-latency-trace.md. */
  trace: TraceWriter;
  /** folded transcript status subscriptions per sid (DR-0020 Phase 1). */
  sessionStatus: SessionStatusStore;
  /** api_error fold across every live session, for the sidebar's error
   * section. */
  sessionErrors: SessionErrorsStore;
  sessionUserInputs: SessionUserInputStore;
  /** sessionErrorEntries() as of the last `ev:"session_errors"` broadcast —
   * same "don't push an unchanged list" guard as peersSnapshot. */
  sessionErrorsSnapshot: string;
  /** Host network online/offline transitions, the trigger for waking sessions
   * stalled on an API error. Null where no monitor could be started. */
  networkWatch: NetworkWatch | null;
  /** The test run this daemon lives no longer than (test-lifeline.ts). Null
   * outside tests. */
  testLifeline: TestLifeline | null;
  /** Which stalls have already been woken, so a flapping link pokes each
   * stopped session at most once per stall. */
  sessionWake: SessionWakeState;
  /** Live capability grants for the sandbox origin (DR-0030 §4.1). Memory
   * only — a restart is the intended way to invalidate every outstanding
   * preview URL. */
  sandboxGrants: SandboxGrants;
  /** `config.sandbox_origin_template` compiled into a host matcher, or null
   * when unconfigured/malformed — which is also what turns the whole sandbox
   * surface off (no hello capability, no mint, no Host branch). */
  sandboxOrigin: SandboxOrigin | null;
  /** Memoized fork-seam resolutions (fork-origin.ts), keyed by transcript
   * identity so a live session's appends don't re-trigger the sweep. */
  forkOrigins: ReturnType<typeof createForkOriginCache>;
  /** The session_search each connection runs now (session-search.ts). */
  sessionSearches: SessionSearchRuns<Conn>;
  /** Persistent macOS Translation.framework helper (DR-0023). */
  translator: TranslateService;
  /** peersCompareKey() as of the last `ev:"peers"` broadcast
   * (docs/issue/archive/2026-07-12-peers-live-update-protocol.md) — lets
   * maybeBroadcastPeers skip a push when a hello re-send (or any other
   * registerSession/removeConn call) didn't actually change the peers list.
   * "" before the first push. */
  peersSnapshot: string;
  /** peersActivityKey() as of the last `ev:"peers"` broadcast: the sessions' `last_activity_at` as the tabs hold them (maybeBroadcastPeers). */
  peersActivitySnapshot: string;
  /** The push waiting to carry `last_activity_at`s that moved alone, while one waits. */
  peersActivityPush: { cancel(): void } | null;
  /** Run `fire` once when the window of that push (PEERS_ACTIVITY_PUSH_MS) has passed. The real clock's timer; a test hands its own, so that when the window ends is the test's to say. */
  afterActivityWindow: (fire: () => void) => { cancel(): void };
  /** The whole reads of the transcripts of the sessions the daemon comes to know (queueTranscriptFacts), one at a time in the order queued. */
  transcriptFactsReads: Serial;
  /** The session names (`PeerInfo.name`) the agents rows give, by sid, as of
   * the poll's latest change. Moved before the registry is synced to those
   * rows, so a session the rows register is pushed with its name already —
   * the poller's cache moves only after that push. */
  sessionNames: Map<string, string>;
  /** agentsKey() of the rows the last `ev:"agents"` push carried, with what
   * the modules say of them (agentsWithModule) — lets maybeBroadcastAgents
   * skip a push when neither the rows nor a terminal or turn changed. Starts
   * as the key of no rows, as the poller's cache does. */
  agentsSnapshot: string;
  /** Out-of-date ccmsg clients seen per sid (PeerInfo.stale_client), including
   * the ones whose hello was refused — those never reach `sessions`, so this
   * is the only record that they tried. Keyed by the sid the refused hello
   * claimed; a hello speaking the current generation deletes its own entry. */
  staleClients: Map<string, StaleClientInfo>;
  /** Latest LLM gateway request per conversation series, for the webui's
   * prompt-cache ring (llm-events.ts). Filled by the gateway posting to
   * `/webhook/llm-gateway`; with no such webhook configured it stays empty and
   * no ev:"llm_requests" is ever sent. */
  llmRequests: LlmRequestCache;
  /** Re-reads the gateway's status endpoint after one of its request events
   * reports a 529 (llm-status.ts), and pushes the result to user-role
   * subscribers. Null when no `llm_status_url` is configured — there is then
   * nothing to read, and the events are still folded into llmRequests. */
  llmStatusRefresher: LlmStatusRefresher | null;
  /** Producers allowed to POST to `/webhook/<source>`, keyed by that path
   * segment (webhook.ts). Built at startup from config + token files, so a
   * source whose token could not be read simply isn't here — and its route
   * 404s. */
  webhooks: Map<string, WebhookSource>;
  /** Direct messages handed to a session through its peer messaging socket
   * (peer-inject.ts). */
  peerInjector: PeerInjector;
  /** The line send_message requests stand in until their deliveries are
   * asked for (send-message.ts sendToPeers). */
  sendOrder: Serial;
  /** Issues the mid of each message this daemon sends into a peer socket
   * (mid-issuer.ts). */
  issueDirectMid: () => string;
  /** The daemon's voice: the says and the requests for permission are
   * spoken one after another (say-speech.ts, DR-0045 §6). */
  speaker: Speaker;
  /** How long a request a tool's hook waits on (`send_message`,
   * `session_tool`, `agy_run`) is worked on before it is answered `running`
   * (TOOL_REPLY_WAIT_MS; shorter in tests). */
  toolWaitMs: number;
  /** The tool calls acted on, from the rows the modules push (row-effects.ts,
   * DR-0045 §6). */
  rowEffects: RowEffects;
  /** The says of the live sessions and which the person has read
   * (say-unread.ts, DR-0045 §7). */
  sayUnread: SayUnreadStore;
  /** The last ev:"say_unread" sent, as its JSON: a push only when the set
   * moved. */
  sayUnreadSnapshot: string;
  /** The last ev:"agent_says" sent, as its JSON, the same way. */
  agentSaysSnapshot: string;
  /** The requests for the person's permission found in the transcripts, and
   * which the person has acted on, kept in `<stateDir>/permit-state.json`
   * (permit-state.ts, DR-0040 §4, §5). */
  permits: PermitStore;
  /** The last ev:"permit_state" sent, as its JSON: a push only when it
   * moved. */
  permitStateSnapshot: string;
  /** The person's bookmarks of Timeline items, kept in
   * `<stateDir>/bookmarks.json`, and the rows of them read so far
   * (bookmarks.ts, DR-0058). */
  bookmarks: BookmarkStore;
  /** The rows of the sessions' transcripts that may be the person's
   * prompts, read so far (prompt-rows.ts, DR-0058 §11). */
  promptRows: PromptRowsStore;
  /** The applies of project permissions, one at a time per settings file
   * (project-permissions.ts, DR-0040 §12). */
  settingsQueue: <T>(file: string, task: () => Promise<T>) => Promise<T>;
  /** The writes into a session's directory of event samples, one at a time
   * per session (event-samples.ts, DR-0070 §6). */
  eventSamplesQueue: KeyedSerial<string>;
  /** Tells a session what the person's presses did to its settings file,
   * once per burst (DR-0040 §12). */
  settingsDiffNotifier: SettingsDiffNotifier;
  /** The secrets the person handed to sessions, memory only (secret-store.ts,
   * DR-0052 §4). */
  secrets: SecretStore;
  /** The person's userscript for the webui, in the config dir
   * (userscript.ts, DR-0057). */
  userscripts: UserscriptStore;
  /** Requests to a session's hooks module waiting for its sidecar_reply
   * (sidecar-call.ts, DR-0035 §3). */
  sidecarReplies: SidecarReplies;
  /** The live runs of each session, as their modules' pipes (module_hello)
   * named them on connections still open, and where each takes requests
   * (sidecar-runs.ts):
   * where user_prompt writes, and what input readiness is judged from. */
  sidecarRuns: SidecarRuns;
  /** The tool watch's registrations, and which process runs each
   * (watch-registry.ts, DR-0077 §17). */
  watches: WatchRegistry;
  /** The tool watch's daemon-side work on each registration that starts it
   * in a run (a move: the stop where it was, then the start; a start again),
   * by id, each after the one before (DR-0077 §18): the tail of the chain. */
  watchOps: Map<string, Promise<void>>;
  /** The directories of the tool watch's files, and their removal an hour
   * after their process ended (watch-files.ts, DR-0077 §19). */
  watchFiles: WatchFiles;
  /** A test's: whether to drop a line written on a module's pipe, as if its
   * connection were gone (the request is not written). Unset in a daemon
   * that runs. */
  dropPipeWrite?: (line: string) => boolean;
  /** What each session's hooks module last said of its session
   * (session-facts.ts, session_facts). */
  sessionFacts: SessionFactsStore;
  /** Whether each session's agents are active, from the agents its hooks
   * module's facts name running a turn (agent-activity.ts, DR-0025 §2). */
  agentActivity: AgentActivity;
  /** The session override a person set for each session, memory only
   * (request-override.ts, request_override, DR-0041 §3). */
  sessionOverrides: SessionOverrides;
  /** What each session's hooks module last said its overrides put on the
   * main thread's requests (request-override.ts, DR-0041 §5). */
  requestOverrides: RequestOverrideStates;
  /** When the agents poll last finished a round: the next round began after
   * this, which is what lets it say a run named before it has no process. */
  agentsRoundAt: number;
  /** This host's Claude Code version as the last claude_update read it, and
   * when (DR-0043 §6, §8). Memory only: a restarted daemon has none, and the
   * webui falls back to the version of the session started last. */
  claudeVersion: ClaudeVersion | null;
  /** The daemon's own macOS login and its latest read of the login the user
   * is logged in at now (login-identity.ts, DR-0074 §8, §9). */
  login: LoginWatch;
  /** Saves the sessions the daemon knows as its own login's, for the
   * `gone_sessions` of a later login (gone-sessions.ts, DR-0082). */
  sessionSaver: SessionSaver;
  /** The claude_update running now, if any: a second one is refused rather
   * than started beside it. */
  claudeUpdateRunning: boolean;
  /** Where claude_update finds and runs `claude` (claude-update.ts). */
  claudeUpdateDeps: ClaudeUpdateDeps;
  /** Where session_dump_adjust finds and runs `claude -p` / `agy -p`
   * (session-dump-adjust.ts, DR-0081 §4). */
  dumpAdjustDeps: DumpAdjustDeps;
  /** The `$TMPDIR` in the environment of session `sid`'s process, read the
   * way session_env reads it; undefined when there is no live process or it
   * has none. Where session_dump_file writes (DR-0081 §3). */
  sessionTmpdir: (sid: string) => Promise<string | undefined>;
  /** The dumps session_dump_file wrote since this daemon started, each to the
   * sid it dumped: the only inputs session_dump_adjust takes (DR-0081 §3),
   * and the sid whose external read allowlist the adjusted file joins. */
  writtenDumps: Map<string, string>;
  /** Each project's autoMode, `<configDir>/project-auto-mode.json`
   * (project-auto-mode.ts, DR-0063). */
  projectAutoMode: ProjectAutoModeStore;
  /** The built-in defaults of autoMode's lists, by the version of the PATH's
   * claude (auto-mode-defaults.ts, DR-0063 §7). */
  autoModeDefaults: AutoModeDefaultsCache;
  /** The comments on the sessions' Timelines and the tabs that look at each
   * session (comments.ts, DR-0062). */
  comments: CommentStore;
  /** The daemon's own restarts of the sessions left idle on an older version
   * (auto-restart.ts, DR-0079), and the last of each session. */
  autoRestart: AutoRestartPatrol;
  /** Ends the host once a graceful shutdown (the `shutdown` op, a signal) has
   * released everything: the daemon process exits. */
  exit: () => void;
}

/** What the host of a daemon hands it: where it keeps its files, the
 * configuration read at startup, and the resources the host holds for it. */
export interface DaemonHost {
  paths: Paths;
  config: ResolvedCcmsgConfig;
  log: Logger;
  lock: LockHandle;
  /** raw CCMSG_HTTP_ALLOW entries in effect, for status/ping display. */
  httpAllow: string[];
  /** The daemon's environment: what a launch command inherits (cleaned), and
   * the CLAUDE_CONFIG_DIR whose settings give the form's default efforts. */
  env: Readonly<Record<string, string | undefined>>;
  /** The daemon user's HOME: where the daemon looks for Claude Code's config
   * dirs (`<home>/.claude*`, detectConfigDirs) and what it reckons the default
   * state dir from (servedConfigDirs). The daemon itself never asks the OS for
   * it; the host of a running daemon passes `os.homedir()` (startDaemon, which
   * also resolves `paths` from the OS's HOME through resolvePaths). */
  home: string;
  exit: () => void;
}

/** Where the daemon keeps its agy conversations (DR-0066 §4). */
function agyDirOf(daemon: Pick<Daemon, "paths">): string {
  return path.join(daemon.paths.stateDir, "agy");
}

/** The HOME agy runs with: the daemon's environment as agy is given it (the
 * config's `clean_env` / `keep_env`), which is where agy keeps its own
 * conversations. */
function agyHomeOf(daemon: Pick<Daemon, "config" | "env">): string | undefined {
  const agy = daemon.config.agy;
  const env = agy ? withoutEnvPatterns(daemon.env, agy.clean_env, agy.keep_env) : daemon.env;
  return env.HOME;
}

/** The scope of the Timeline of a session's reads of agy conversations: the
 * conversations it started and their descendants, as the daemon keeps them
 * (agy-tree.ts). */
function agyScopeOf(daemon: Pick<Daemon, "agyTrees">): AgyScopeOf {
  return (sid, agyid) => daemon.agyTrees.scope(sid, agyid);
}

/** A daemon's state before anything listens, polls or watches: what
 * startDaemon starts its transports and background work on. */
export function createDaemon(host: DaemonHost): Daemon {
  const { paths, config, log } = host;
  const trace = new TraceWriter(paths.trace);
  const agyModels = new AgyModels({
    file: path.join(paths.stateDir, "agy-models.json"),
    config: host.config.agy,
    offered: AGY_OFFERED_SERIES,
    baseEnv: host.env,
    now: Date.now,
    log: { info: (msg) => log.info(msg), error: (msg) => log.error(msg) },
  });
  const watchFiles = new WatchFiles({
    root: path.join(paths.stateDir, "watch"),
    now: Date.now,
    after: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return { cancel: () => clearTimeout(timer) };
    },
    log,
  });
  const watchSavedFile = path.join(paths.stateDir, "watch", WATCH_SAVED_FILE);
  const daemon: Daemon = {
    paths,
    config,
    version: VERSION,
    startTime: Date.now(),
    connections: new Set(),
    sessions: new Map(),
    subscribers: new Set(),
    log,
    lock: host.lock,
    server: null,
    httpListeners: [],
    webuiUrls: async () => [],
    httpAllow: host.httpAllow,
    shuttingDown: false,
    env: host.env,
    home: host.home,
    launches: new Set(),
    toolNotices: new Set(),
    agy: new AgyConversations({
      dir: agyDirOf({ paths }),
      config: host.config.agy,
      baseEnv: host.env,
      now: Date.now,
      log: { info: (msg) => log.info(msg), error: (msg) => log.error(msg) },
      deliver: (to, mark, text) => deliverAgyResponse(daemon, to, mark, text),
      wrote: (agyid) => {
        daemon.agyTranscripts.wrote(agyid);
        void daemon.agyTrees.wrote(agyid);
      },
      recorded: (agyid, createdBy, running) => {
        daemon.agyTrees.recorded(agyid, createdBy, running);
        refreshSessionStatus(daemon.sessionStatus, daemon.sessions, createdBy, log);
      },
      processes: hostProcessView(),
      models: agyModels,
    }),
    agyTranscripts: new AgyTranscriptFollows<Conn>({
      fileOf: (sid, agyid) => agyTranscriptFile(agyScopeOf(daemon), sid, agyid),
      size: transcriptLineEnd,
      read: readTranscriptFrom,
      watch: (target, changed) =>
        watchTranscript(target, changed, { error: (msg) => log.error(msg) }),
      push: (conn, sid, agyid, read) => send(conn, { ev: "transcript", sid, agyid, ...read }),
      log: { error: (msg) => log.error(msg) },
    }),
    agyTrees: new AgyTrees({
      agyDir: agyDirOf({ paths }),
      agyHome: () => agyHomeOf(daemon),
      changed: (sid) => refreshSessionStatus(daemon.sessionStatus, daemon.sessions, sid, log),
      log: { error: (msg) => log.error(msg) },
    }),
    agyModels,
    agentsPoller: createAgentsPoller(),
    agentsSeen: new Map(),
    agentsRound: null,
    restartedAt: new Map(),
    transcriptRelay: createTranscriptRelayStore(log, {
      trace,
      folds: [
        (sid) => sessionStatusFold(daemon.sessionStatus, daemon.sessions, sid, log),
        (sid) => sessionErrorFold(daemon.sessionErrors, sid, () => broadcastSessionErrors(daemon)),
        (sid) =>
          sessionUserInputFold(daemon.sessionUserInputs, sid, () => maybeBroadcastPeers(daemon)),
        (sid) =>
          sessionActivityFold(
            (at) => movedActivity(daemon, sid, at),
            () => maybeBroadcastPeers(daemon),
          ),
        (sid) => sayUnreadFold(daemon.sayUnread, sid, () => broadcastSayUnread(daemon)),
        (sid) => permitFold(daemon.permits, sid, () => permitsMoved(daemon)),
      ],
    }),
    trace,
    sessionStatus: createSessionStatusStore(host.home, {
      inputReadiness: (sid) => readinessOf(daemon, sid),
      facts: (sid) => daemon.sessionFacts.get(sid),
      agentStateOf: (sid) => daemon.agentActivity.stateOf(sid),
      agyConversations: async (sid) =>
        daemon.agyTrees.withDescendants(sid, await listAgyConversations(agyDirOf(daemon), sid)),
      // A session that is not live has its says and its requests for
      // permission found on the read that answers its status, which a tab
      // opening it asks for (DR-0045 §7, DR-0040 §5).
      oneShotReader: (sid) =>
        bothReaders(
          sayScan(daemon.sayUnread, sid, () => broadcastSayUnread(daemon)),
          permitScan(daemon.permits, sid, () => permitsMoved(daemon)),
        ),
      watches: (sid) => watchStatusesOfSession(daemon, sid),
      autoRestart: (sid) => daemon.autoRestart.lastOf(sid),
      processEnded: (sid, configDir) =>
        processEndedOf(
          daemon.agentsRound,
          sid,
          configDir,
          daemon.sidecarRuns.liveOf(sid).length > 0,
        ),
    }),
    sessionErrors: createSessionErrorsStore(),
    sessionUserInputs: createSessionUserInputStore(),
    sessionErrorsSnapshot: "",
    networkWatch: null,
    testLifeline: null,
    sessionWake: createSessionWakeState(),
    sandboxGrants: createSandboxGrants(),
    sandboxOrigin: compileSandboxOrigin(config.sandbox_origin_template),
    forkOrigins: createForkOriginCache(),
    sessionSearches: new SessionSearchRuns(),
    translator: createTranslateService(),
    peersSnapshot: "",
    peersActivitySnapshot: "",
    peersActivityPush: null,
    afterActivityWindow: (fire) => {
      const timer = setTimeout(fire, PEERS_ACTIVITY_PUSH_MS);
      return { cancel: () => clearTimeout(timer) };
    },
    transcriptFactsReads: createSerial(),
    sessionNames: new Map(),
    agentsSnapshot: agentsKey([]),
    staleClients: new Map(),
    llmRequests: new LlmRequestCache(),
    llmStatusRefresher: null,
    webhooks: new Map(),
    peerInjector: new PeerInjector(),
    sendOrder: createSerial(),
    issueDirectMid: createMidIssuer(),
    speaker: createSpeaker({
      command: sayCommandOf(config.say_command, host.env),
      dictionaryFile: paths.sayDictionary,
      // The daemon's webui URLs once its HTTP is up (startDaemon).
      webuiUrl: async () => (await daemon.webuiUrls())[0],
      log,
    }),
    rowEffects: createRowEffects(),
    toolWaitMs: TOOL_REPLY_WAIT_MS,
    sayUnread: loadSayUnreadStore(paths.sayRead, log, () => new Date()),
    sayUnreadSnapshot: "",
    agentSaysSnapshot: "",
    permits: loadPermitStore(paths.permitState, log, () => new Date()),
    permitStateSnapshot: "",
    bookmarks: loadBookmarkStore(paths.bookmarks, log),
    promptRows: createPromptRowsStore(),
    settingsQueue: createKeyedQueue(),
    eventSamplesQueue: createKeyedSerial(),
    settingsDiffNotifier: createSettingsDiffNotifier((sid, text) => {
      void tellSettingsDiff(daemon, sid, text);
    }),
    secrets: createSecretStore(),
    userscripts: createUserscriptStore({ source: paths.userscript, built: paths.userscriptBuilt }),
    sidecarReplies: new SidecarReplies(),
    sessionFacts: new SessionFactsStore(),
    agentActivity: new AgentActivity({
      now: Date.now,
      after: (ms, fn) => {
        const timer = setTimeout(fn, ms);
        timer.unref();
        return { cancel: () => clearTimeout(timer) };
      },
      wentInactive: (sid) =>
        refreshSessionStatus(daemon.sessionStatus, daemon.sessions, sid, daemon.log),
    }),
    sessionOverrides: new SessionOverrides(),
    requestOverrides: new RequestOverrideStates(),
    sidecarRuns: new SidecarRuns({
      isAlive: isProcessAlive,
      now: Date.now,
    }),
    watches: new WatchRegistry({
      now: Date.now,
      newId: newWatchId,
      dirOf: (owner) => {
        try {
          return watchFiles.ensure(owner);
        } catch (e) {
          log.warn(`watch: the directory of ${String(owner.pid)} is not made: ${errorText(e)}`);
          return undefined;
        }
      },
      save: (saved) => writeWatchSaved(watchSavedFile, saved, log),
      saved: readWatchSaved(watchSavedFile, log),
      // The Status tabs' lists of them (DR-0077 §21).
      changed: () => refreshWatches(daemon.sessionStatus, daemon.sessions, log),
    }),
    watchFiles,
    watchOps: new Map(),
    agentsRoundAt: Date.now(),
    claudeVersion: null,
    login: createLoginWatch(
      () => daemon,
      loginOverrideOf(host.env) ?? ownLogin(),
      readUsersGuiAsid,
    ),
    sessionSaver: new SessionSaver({
      dir: paths.loginSessions,
      // Read through the daemon: a test gives the daemon a login of its own.
      login: () => ({ own: daemon.login.own, current: daemon.login.current }),
      peers: () => currentPeers(daemon),
      now: () => new Date(),
      after: (ms, fire) => {
        const timer = setTimeout(fire, ms);
        return { cancel: () => clearTimeout(timer) };
      },
      log,
    }),
    comments: new CommentStore({
      stateDir: paths.stateDir,
      now: () => new Date(),
      newCid: randomCid,
      newDraftId: () => crypto.randomUUID(),
      uploadDir: attachmentDir(),
      log,
      lastRowUuid: async (sid) => {
        const resolved = await resolveTranscript(daemon.sessions, sid, {
          virtualConfigDirs: () => homeConfigDirs(daemon),
        });
        return resolved.ok ? lastRowUuid(resolved.file) : undefined;
      },
      sendPrompt: async (sid, text) => {
        const { tries: _tries, ...outcome } = await userPrompt(
          { sid, text },
          productionInputDeps(daemon.sidecarReplies, daemon.sidecarRuns),
        );
        return outcome;
      },
      landedPrompts: (sid, since) => landedPromptsOf(daemon, sid, since),
      startBtw: (sid, question, stop) => startCommentBtw(daemon, sid, question, stop),
    }),
    claudeUpdateRunning: false,
    claudeUpdateDeps: productionClaudeUpdateDeps(host.env),
    dumpAdjustDeps: {
      which: (command) => Bun.which(command, { PATH: host.env.PATH ?? "" }),
      // In a launch command's environment, as auto_mode_defaults_read's
      // claude (DR-0063 §7): no session's variables but the config dir.
      run: (argv, stdin, cwd, deadline) => {
        const launcher = daemon.config.session_launcher;
        const env = withoutEnvPatterns(
          host.env,
          launcher?.clean_env ?? SESSION_ENV_CLEAN,
          launcher?.keep_env ?? SESSION_ENV_KEEP,
        );
        return runCommandUntil(
          argv,
          { env, cwd, ...(stdin !== undefined ? { stdin } : {}) },
          deadline,
        );
      },
      now: () => Date.now(),
    },
    sessionTmpdir: async (sid) => {
      try {
        const read = await sessionEnv(
          sid,
          productionEnvDeps({ ...productionKillDeps, configDirs: () => scopeDirsOf(daemon, sid) }),
        );
        return read.found ? read.env.TMPDIR : undefined;
      } catch {
        // ps failing to read the process: no TMPDIR to go by.
        return undefined;
      }
    },
    writtenDumps: new Map(),
    projectAutoMode: new ProjectAutoModeStore(paths.projectAutoMode),
    autoModeDefaults: new AutoModeDefaultsCache({
      which: () => Bun.which("claude", { PATH: host.env.PATH ?? "" }),
      // In a launch command's environment (DR-0063 §7): clean_env / keep_env
      // of the config as it is when claude runs, their defaults without a
      // session_launcher.
      run: (argv, deadline) => {
        const launcher = daemon.config.session_launcher;
        const env = withoutEnvPatterns(
          host.env,
          launcher?.clean_env ?? SESSION_ENV_CLEAN,
          launcher?.keep_env ?? SESSION_ENV_KEEP,
        );
        return productionClaudeUpdateDeps(env).run(argv, deadline);
      },
      now: () => Date.now(),
    }),
    autoRestart: createAutoRestartPatrol(() => daemon),
    exit: host.exit,
  };
  return daemon;
}

const nowIso = (): string => new Date().toISOString();

/** The person's prompts of session `sid`'s transcript written at or after
 * `since` (ms since the epoch): what a sent comment is looked for in
 * (DR-0062 §11). The rows prompt_rows reads, read on from where its last read
 * of the file stopped. */
async function landedPromptsOf(
  daemon: Daemon,
  sid: string,
  since: number,
): Promise<{ uuid: string; text: string; at: string }[]> {
  const resolved = await resolveTranscript(daemon.sessions, sid, {
    virtualConfigDirs: () => homeConfigDirs(daemon),
  });
  if (!resolved.ok) return [];
  const stat = await fs.promises.stat(resolved.file);
  const rows = await promptRows(
    daemon.promptRows,
    sid,
    { path: resolved.file, dev: stat.dev, ino: stat.ino, size: stat.size },
    (start, take) => scanTranscriptLines(resolved.file, undefined, take, { start }),
    since,
  );
  return rows.flatMap((row) => {
    const [line] = row.lines;
    const text = line === undefined ? null : promptTextOfLine(line);
    if (line === undefined || text === null) return [];
    const head = parseWith(TranscriptRowTimestampLineSchema, line);
    return [{ uuid: row.uuid, text, at: head.ok ? (head.value.timestamp ?? "") : "" }];
  });
}

/** A session's hello that took longer than this is logged with what it spent
 * the time on. A hello takes a few tens of ms with a real home's config dirs
 * to search, so one past this holds the requests behind it up. */
export const HELLO_SLOW_MS = 500;

/** What a session's hello spent on each of its reads, in ms: the location's
 * one by one, and how late a 0 ms timer set as the hello began fired (a late
 * one says the event loop did not turn; reads that are slow while it fired on
 * time were waiting on the file system). */
export interface HelloReads {
  transcript: number;
  cwd: number;
  repoRoot: number;
  location: number;
  locationReads: readonly LocationRead[];
  timerLateMs: number;
}

/** The log line for a session's hello that took HELLO_SLOW_MS or more: the
 * whole, and each of its reads (the rest is the registry and the turns of the
 * event loop between them); undefined for one that did not. */
export function slowHelloText(sid: string, totalMs: number, took: HelloReads): string | undefined {
  if (totalMs < HELLO_SLOW_MS) return undefined;
  const ms = (n: number): string => `${String(Math.round(n))} ms`;
  const reads = took.locationReads.map((r) => `${r.op} ${r.path} ${ms(r.ms)}`).join(", ");
  return (
    `hello ${sid} took ${ms(totalMs)}: transcript search ${ms(took.transcript)}, ` +
    `cwd ${ms(took.cwd)}, repo root ${ms(took.repoRoot)}, location ${ms(took.location)} ` +
    `(${reads}); a 0 ms timer set as it began fired ${ms(took.timerLateMs)} late`
  );
}

/** How late a 0 ms timer set now fires: read when the work it was set beside
 * is done (a timer that has not fired by then is late by all that time). */
function timerLateness(): () => number {
  const set = performance.now();
  let firedAt: number | undefined;
  const timer = setTimeout(() => {
    firedAt = performance.now();
  }, 0);
  return () => {
    clearTimeout(timer);
    return (firedAt ?? performance.now()) - set;
  };
}

/** The settings file of the project of `cwd` for a start
 * (DR-0063 §4). */
function launchSettingsFor(daemon: Daemon, cwd: string): Promise<LaunchSettingsOutcome> {
  return prepareLaunchSettings(
    {
      file: daemon.paths.projectAutoMode,
      dir: daemon.paths.launchSettingsDir,
      now: () => new Date(),
    },
    cwd,
  );
}

/** Start a launch for `requester` (`user` or a session's sid), held in
 * `daemon.launches` until it ends, or say why it is not started: the daemon
 * is shutting down (a shutdown waits for the launches running and takes no
 * more), or launch_max_concurrency launches are running. With no launcher
 * there is nothing to hold back: launchSession says so. */
function startLaunch(
  daemon: Daemon,
  requester: string,
  launch: LaunchInput,
):
  | { ok: true; running: Promise<SessionLaunchOutcome> }
  | { ok: false; code: ErrorCode; msg: string } {
  const launcher = daemon.config.session_launcher;
  if (launcher !== undefined && daemon.shuttingDown) {
    return {
      ok: false,
      code: ErrorCode.launch_busy,
      msg: "the daemon is shutting down; ask again once it is back",
    };
  }
  if (launcher !== undefined && daemon.launches.size >= launcher.launch_max_concurrency) {
    return {
      ok: false,
      code: ErrorCode.launch_busy,
      msg: `${String(daemon.launches.size)} launches are running (launch_max_concurrency); ask again once one ends`,
    };
  }
  // The current login is read again before a session is started (DR-0074 §9).
  if (launcher !== undefined) void daemon.login.refresh();
  const running = (async () =>
    launchSession(
      {
        launcher,
        requester,
        baseEnv: daemon.env,
        launchesDir: daemon.paths.launches,
        launchSettings: (cwd) => launchSettingsFor(daemon, cwd),
        log: daemon.log,
      },
      launcher === undefined ? launch : await withResumedRunsAs(daemon, launch),
    ))();
  daemon.launches.add(running);
  return { ok: true, running: running.finally(() => daemon.launches.delete(running)) };
}

/** Start a restart of session `sid` (DR-0028 「restart」) for `requester`
 * (`user` or the asking session's sid, CCMSG_LAUNCH_REQUESTED_BY), held in
 * `daemon.launches` from the first check to its outcome, so the in-flight
 * bound and a shutdown's wait cover the stop as well as the launch; or say
 * why it is not started, as startLaunch does. */
function startRestart(
  daemon: Daemon,
  requester: string,
  sid: string,
  ask: RestartAsk,
  beforeStop?: (pid: number) => Promise<string | undefined>,
):
  | { ok: true; running: Promise<SessionRestartOutcome> }
  | { ok: false; code: ErrorCode; msg: string } {
  const launcher = daemon.config.session_launcher;
  if (launcher !== undefined && daemon.shuttingDown) {
    return {
      ok: false,
      code: ErrorCode.launch_busy,
      msg: "the daemon is shutting down; ask again once it is back",
    };
  }
  if (launcher !== undefined && daemon.launches.size >= launcher.launch_max_concurrency) {
    return {
      ok: false,
      code: ErrorCode.launch_busy,
      msg: `${String(daemon.launches.size)} launches are running (launch_max_concurrency); ask again once one ends`,
    };
  }
  // The current login is read again before the session is started again
  // (DR-0074 §9).
  if (launcher !== undefined) void daemon.login.refresh();
  const running = restartSession(sid, ask, {
    launcher,
    kill: { ...productionKillDeps, configDirs: () => scopeDirsOf(daemon, sid) },
    runsAs: () => runsAsOfSession(daemon, sid),
    ...(beforeStop !== undefined ? { beforeStop } : {}),
    stopped: (resume) => {
      daemon.restartedAt.set(sid, Date.now());
      forgetSession(daemon, sid);
      maybeBroadcastPeers(daemon);
      dropResumedOverride(daemon, sid, resume);
    },
    launchSettings: (cwd) => launchSettingsFor(daemon, cwd),
    launch: (launch, settings) =>
      launchSession(
        {
          launcher,
          requester,
          baseEnv: daemon.env,
          launchesDir: daemon.paths.launches,
          launchSettings: (cwd) => launchSettingsFor(daemon, cwd),
          log: daemon.log,
        },
        launch,
        settings,
      ),
    log: daemon.log,
  });
  daemon.launches.add(running);
  return { ok: true, running: running.finally(() => daemon.launches.delete(running)) };
}

/** Stop session `sid`'s process as session_kill does (DR-0028: fresh pid,
 * argv[0] check, two SIGTERMs; SIGKILL only on `force`), forgetting it once
 * it is seen gone. */
async function stopSession(
  daemon: Daemon,
  sid: string,
  force: boolean,
): Promise<{ found: true; terminated: boolean } | { found: false; msg: string }> {
  const killed = await sessionKill(
    sid,
    { ...productionKillDeps, configDirs: () => scopeDirsOf(daemon, sid) },
    { force },
  );
  if (killed.found && killed.terminated) {
    forgetSession(daemon, sid);
    maybeBroadcastPeers(daemon);
  }
  return killed;
}

// --- the daemon's own restarts (DR-0079) ---------------------------------------

/** How long one read of `claude --version` may take (A5): a binary that does
 * not answer leaves the Claude Code axis unread for the round. */
const CLAUDE_VERSION_READ_MS = 10_000;

/** The patrol of DR-0079 over this daemon's state, on the real clock. */
function createAutoRestartPatrol(daemonOf: () => Daemon): AutoRestartPatrol {
  return new AutoRestartPatrol({
    now: Date.now,
    after: (ms, fire) => {
      const timer = setTimeout(() => void fire(), ms);
      timer.unref();
      return { cancel: () => clearTimeout(timer) };
    },
    canStart: () => {
      const daemon = daemonOf();
      const launcher = daemon.config.session_launcher;
      return (
        !daemon.shuttingDown &&
        launcher !== undefined &&
        daemon.launches.size < launcher.launch_max_concurrency
      );
    },
    sessions: () => patrolSessions(daemonOf()),
    installedModule: readInstalledModuleVersion,
    installedClaude: () => installedClaudeVersion(daemonOf()),
    holdsWork: (sid, startedAt, now) => sessionHoldsWork(daemonOf(), sid, startedAt, now),
    freshProcesses: (sid) => freshProcessesOf(daemonOf(), sid),
    restart: (sid, beforeStop) => startAutoRestart(daemonOf(), sid, beforeStop),
    recorded: (sid) => {
      const daemon = daemonOf();
      refreshSessionStatus(daemon.sessionStatus, daemon.sessions, sid, daemon.log);
    },
    log: {
      info: (msg) => daemonOf().log.info(msg),
      error: (msg) => daemonOf().log.error(msg),
    },
  });
}

/** The processes of the agents rows as the patrol judges them (DR-0079 §7 –
 * §9), the current login read again first (A18). */
async function patrolSessions(daemon: Daemon): Promise<PatrolSession[]> {
  await daemon.login.refresh();
  const rows = daemon.agentsPoller.cache.agents;
  const processes = new Map<string, number>();
  for (const row of rows) processes.set(row.sessionId, (processes.get(row.sessionId) ?? 0) + 1);
  const parked = new Set(daemon.watches.parkedSessions());
  return rows.map((row) => {
    const sid = row.sessionId;
    const facts = daemon.sessionFacts.get(sid);
    // The run the module of this process named, the latest when it named
    // more than one (the module loaded again).
    const run = daemon.sidecarRuns.liveOf(sid).findLast((r) => r.pid === row.pid);
    return {
      sid,
      pid: row.pid,
      kind: row.kind,
      startedAt: row.startedAt,
      ...(row.status !== undefined ? { status: row.status } : {}),
      configDir: row.config_dir,
      ...(row.version !== undefined ? { claudeVersion: row.version } : {}),
      ...(run !== undefined
        ? {
            module: {
              plugin: run.ccmsgPlugin,
              ...(run.ccmsgVersion !== undefined ? { version: run.ccmsgVersion } : {}),
            },
          }
        : {}),
      ...(facts?.turn !== undefined ? { turn: facts.turn } : {}),
      subagents: facts?.subagents?.length ?? 0,
      processes: processes.get(sid) ?? 1,
      watches: parked.has(sid) || watchesOfSession(daemon, sid).length > 0,
      otherLogin: runsInOtherLogin(daemon, run?.asid),
    };
  });
}

/** Whether a run of login `asid` is in another login than the one a launch
 * of the daemon's starts in (A18): the daemon's own and the current login
 * must be the same, and the run's that one. Off macOS (no login of the
 * daemon's) there is no other. A current login that cannot be told, none, or
 * a run whose login was not read counts as another. */
function runsInOtherLogin(daemon: Daemon, asid: number | undefined): boolean {
  const own = daemon.login.own;
  if (own === undefined) return false;
  const current = daemon.login.current;
  if (current === undefined || current === null || !sameLogin(own, current)) return true;
  return asid !== current.asid;
}

/** The version of the claude the daemon's PATH names (A5), read anew. */
async function installedClaudeVersion(daemon: Daemon): Promise<string | undefined> {
  const deps = daemon.claudeUpdateDeps;
  const claude = deps.which();
  if (claude === null) return undefined;
  const read = await deps.run([claude, "--version"], deps.now() + CLAUDE_VERSION_READ_MS);
  if (read.kind !== "exited" || read.code !== 0) return undefined;
  return claudeVersionOfOutput(read.stdout);
}

/** Whether session `sid`'s transcript holds work of its process started at
 * `startedAt` (transcriptHoldsWork); a transcript that is not found or does
 * not read holds the session out. */
async function sessionHoldsWork(
  daemon: Daemon,
  sid: string,
  startedAt: number,
  now: number,
): Promise<boolean> {
  const resolved = await resolveTranscript(daemon.sessions, sid, {
    virtualConfigDirs: () => homeConfigDirs(daemon),
  });
  if (!resolved.ok) return true;
  try {
    return await transcriptHoldsWork(resolved.file, startedAt, now);
  } catch {
    return true;
  }
}

/** The processes of session `sid` as `sessions/<pid>.json` records them in
 * every config dir the daemon reaches, read afresh, each with its status
 * (DR-0079 §10). A dir that does not read whole counts as one more process:
 * what it holds cannot be told, and the patrol stops nothing then. */
async function freshProcessesOf(
  daemon: Daemon,
  sid: string,
): Promise<{ pid: number; status?: string }[]> {
  const processes: { pid: number; status?: string }[] = [];
  for (const dir of sessionScope(daemon).dirs) {
    const read = await readSessionsDir(dir, isProcessAlive);
    if (read.unread !== undefined) processes.push({ pid: 0 });
    for (const record of read.live) {
      if (record.sessionId !== sid) continue;
      processes.push({
        pid: record.pid,
        ...(record.status !== undefined ? { status: record.status } : {}),
      });
    }
  }
  return processes;
}

/** Restart `sid` for the patrol (A15): session_restart's way, asked by the
 * daemon, with no prompt, model or effort, `beforeStop` asked right before
 * the process is stopped. */
function startAutoRestart(
  daemon: Daemon,
  sid: string,
  beforeStop: (pid: number) => Promise<string | undefined>,
): StartedAutoRestart {
  const started = startRestart(daemon, AUTO_RESTART_REQUESTER, sid, {}, beforeStop);
  if (!started.ok) return { ok: false, msg: started.msg };
  return {
    ok: true,
    running: started.running.then((outcome) => {
      if (!outcome.ok) return { failure: `${outcome.code}: ${outcome.msg}` };
      const code = outcome.response.exit_code;
      return code === 0 ? {} : { failure: `the launch command exited ${String(code)}` };
    }),
  };
}

/** What a call of the tool `session` came to: its result, or why it failed. */
type SessionCallOutcome =
  | { ok: true; result: SessionToolResult }
  | { ok: false; code: ErrorCode; msg: string };

/** A call of the tool `session` started, or why it was not. */
type StartedSessionCall =
  | { ok: true; running: Promise<SessionCallOutcome> }
  | { ok: false; code: ErrorCode; msg: string };

/** A launch's outcome as the tool `session`'s result of `op`. */
function launchCallOutcome(
  op: "launch" | "continue" | "resume",
  outcome: SessionLaunchOutcome,
): SessionCallOutcome {
  if (!outcome.ok) return outcome;
  const { ok: _ok, ...run } = outcome.response;
  return { ok: true, result: { op, ...run } };
}

/** Start the tool `session`'s call for the asking session `requester`
 * (DR-0078), each op by the daemon's own way of doing it: a launch and a
 * continue as session_launch, a resume as session_launch of the stopped
 * session where its transcript says it ran (sessionResumeLaunch), a restart as
 * session_restart, a stop as session_kill without SIGKILL. What is refused
 * before anything is done is said here; the rest is the running work's. */
async function startSessionCall(
  daemon: Daemon,
  requester: string,
  call: SessionCall,
): Promise<StartedSessionCall> {
  const launched = (
    op: "launch" | "continue" | "resume",
    launch: LaunchInput,
  ): StartedSessionCall => {
    const started = startLaunch(daemon, requester, launch);
    if (!started.ok) return started;
    return { ok: true, running: started.running.then((ended) => launchCallOutcome(op, ended)) };
  };
  switch (call.op) {
    case "launch":
      return launched("launch", call.launch);
    case "continue":
      return launched("continue", continueLaunch(call));
    case "resume": {
      const sid = call.session_id;
      const resume = await sessionResumeLaunch(sid, call.prompt, {
        process: () =>
          findVerifiedProcess(sid, {
            ...productionKillDeps,
            configDirs: () => [
              ...new Set([...scopeDirsOf(daemon, sid), ...homeConfigDirs(daemon)]),
            ],
          }),
        transcript: async () => {
          const resolved = await resolveTranscript(daemon.sessions, sid, {
            virtualConfigDirs: () => homeConfigDirs(daemon),
          });
          return resolved.ok ? resolved.file : undefined;
        },
      });
      if (!resume.ok) return resume;
      return launched("resume", resume.launch);
    }
    case "restart": {
      const started = startRestart(daemon, requester, call.session_id, { prompt: call.prompt });
      if (!started.ok) return started;
      return {
        ok: true,
        running: started.running.then((ended): SessionCallOutcome => {
          if (!ended.ok) return ended;
          const { ok: _ok, ...run } = ended.response;
          return { ok: true, result: { op: "restart", ...run } };
        }),
      };
    }
    case "stop": {
      const sid = call.session_id;
      return {
        ok: true,
        running: stopSession(daemon, sid, false).then(
          (killed): SessionCallOutcome =>
            killed.found
              ? { ok: true, result: { op: "stop", terminated: killed.terminated } }
              : { ok: false, code: ErrorCode.not_found, msg: killed.msg },
        ),
      };
    }
  }
}

/** Whether `call` stops the asking session `sid` itself: its process goes,
 * and with it the conversation that asked (DR-0078 統括の判断 C). */
function stopsTheAsker(call: SessionCall, sid: string): boolean {
  return (call.op === "restart" || call.op === "stop") && call.session_id === sid;
}

/** What session `sid` runs as now, as spelled (session-runs-as.ts): the
 * facts its hooks module sent, over the tail of its transcript (the connected
 * session's, else the one found under the home's config dirs). What
 * `session_runs_as` answers. */
async function spelledRunsAsOfSession(daemon: Daemon, sid: string): Promise<SpelledRunsAs> {
  const resolved = await resolveTranscript(daemon.sessions, sid, {
    virtualConfigDirs: () => homeConfigDirs(daemon),
  });
  return sessionSpelledRunsAs(
    daemon.sessionFacts.get(sid),
    resolved.ok ? resolved.file : undefined,
    daemon.log,
  );
}

/** What a btw of session `sid` runs as (DR-0060 §6): the model the id it
 * answered as (btwModelOf), the effort as the session spells it. */
async function btwTargetOf(daemon: Daemon, sid: string): Promise<BtwTarget> {
  const resolved = await resolveTranscript(daemon.sessions, sid, {
    virtualConfigDirs: () => homeConfigDirs(daemon),
  });
  const transcript = resolved.ok ? resolved.file : undefined;
  let answered: SessionLaunchContext = {};
  if (transcript !== undefined) {
    try {
      answered = await readSessionLaunchContext(transcript);
    } catch (e) {
      daemon.log.warn(`btw: the tail of ${transcript} was not read: ${errorText(e)}`);
    }
  }
  const runsAs = btwRunsAs(daemon.sessionFacts.get(sid), answered);
  return { model: runsAs.model, effort: runsAs.effort };
}

/** Ask the fork of a btw comment of session `sid` (DR-0062 §14) of its
 * module (askBtwFork), asked `question`; it runs on the session's model and
 * effort, which its answer names (btwTargetOf's). */
async function startCommentBtw(
  daemon: Daemon,
  sid: string,
  question: string,
  stop: AbortSignal,
): Promise<BtwStart> {
  const target = await btwTargetOf(daemon, sid);
  const model = target.model === "" ? undefined : target.model;
  const runsAt = target.effort === "" ? undefined : target.effort;
  return {
    fork: askBtwFork(sid, btwPrompt(question), stop, btwForkDeps(daemon)),
    ...(model !== undefined ? { model } : {}),
    ...(runsAt !== undefined ? { effort: runsAt } : {}),
  };
}

/** How a btw's fork is asked of the session's module (btw-fork.ts). */
function btwForkDeps(daemon: Daemon): BtwForkDeps {
  return {
    ...productionSidecarDeps(daemon.sidecarReplies),
    runs: daemon.sidecarRuns,
    describeDeadlineMs: BTW_DESCRIBE_DEADLINE_MS,
    forkDeadlineMs: BTW_FORK_DEADLINE_MS,
    log: (msg) => daemon.log.info(msg),
  };
}

/** What session `sid` runs as now in the launch's vocabulary: what a restart
 * or a resume fills the fields it leaves out with. */
async function runsAsOfSession(daemon: Daemon, sid: string): Promise<LaunchRunsAs> {
  return namedRunsAs(await spelledRunsAsOfSession(daemon, sid));
}

/** `launch` with what the session it resumes runs as in the model and effort
 * it leaves out (DR-0018 §3.2, carriedRunsAs), whether it forks or not: claude
 * resumes without `--model` on the settings' model, not the session's. A
 * launch that resumes nothing (a new session, a continue, whose session is
 * claude's to choose) is left as it is, and so is a field what the session
 * runs as names none of (logged). */
async function withResumedRunsAs(daemon: Daemon, launch: LaunchInput): Promise<LaunchInput> {
  const sid = launch.resume;
  if (sid === undefined || (launch.model !== undefined && launch.effort !== undefined)) {
    return launch;
  }
  const { carried, unread } = carriedRunsAs(launch, await runsAsOfSession(daemon, sid));
  if (unread.length > 0) {
    daemon.log.info(
      `resume-runs-as: ${sid} runs as no ${unread.join(" or ")} that a launch can name; ` +
        "left to the launch command",
    );
  }
  return { ...launch, ...carried };
}

/** What the person's presses did to a session's project settings, into the
 * session's conversation from the daemon (DR-0040 §12). A notice that does
 * not arrive (the session ended, has no module) is logged. */
async function tellSettingsDiff(daemon: Daemon, sid: string, text: string): Promise<void> {
  const result = await sendNotice(
    { from: DIRECT_DELIVERY_DAEMON_SENDER, sid, text },
    noticeDeps(daemon),
  );
  daemon.log.info(
    `permit_permission_apply: told ${sid} the settings diff: ${result.outcome}` +
      (result.outcome === "not_delivered" ? ` (${result.reason})` : ""),
  );
}

/** The words an agy run that was answered `running` is told by once it is
 * taken or refused (DR-0066 §6): what the tool would have answered. */
function agyRunOutcomeNotice(answered: AgyAnswer<AgyRunResponse>): string {
  if (!answered.ok) {
    return `ccmsg の agy の run が終わり、受け付けなかった: ${agyRefusalText(answered.code, answered.msg)}`;
  }
  const { ok: _ok, ...taken } = answered.value;
  return `ccmsg の agy の run を受け付けた: ${JSON.stringify(taken)}`;
}

/** Tell the conversation that asked (the subagent `agentId` when it asked)
 * what became of a tool's request answered `running` (`op`'s), by notify
 * from the daemon (DR-0018 §3.7): to the main thread by a notice, to a
 * subagent the way send's `agent_id` goes; one that does not reach it is
 * logged. */
async function tellLateOutcome(
  daemon: Daemon,
  op: "session_tool" | "agy_run",
  to: { sid: string; agentId?: string },
  text: string,
): Promise<void> {
  const from = DIRECT_DELIVERY_DAEMON_SENDER;
  const results =
    to.agentId === undefined
      ? [await sendNotice({ from, sid: to.sid, text }, noticeDeps(daemon))]
      : await sendToPeers(
          { from, to: { session_id: to.sid }, agentId: to.agentId, text },
          sendMessageDeps(daemon),
        );
  for (const result of results) {
    daemon.log.info(
      `${op}: told ${to.sid}${to.agentId !== undefined ? ` agent ${to.agentId}` : ""}: ${result.outcome}` +
        (result.outcome === "not_delivered" ? ` (${result.reason})` : ""),
    );
  }
  if (results.length === 0) daemon.log.info(`${op}: ${to.sid} is not running: not told`);
}

/** `work`'s outcome when it settles within the wait a tool's hook can take
 * (Daemon.toolWaitMs, TOOL_REPLY_WAIT_MS), `late` when it has not: `work`
 * goes on either way (DR-0071 Q12). */
async function withinToolWait<T>(
  daemon: Daemon,
  work: Promise<T>,
): Promise<{ late: false; value: T } | { late: true }> {
  const late = Promise.withResolvers<{ late: true }>();
  const timer = setTimeout(() => late.resolve({ late: true }), daemon.toolWaitMs);
  try {
    return await Promise.race([
      work.then((value) => ({ late: false as const, value })),
      late.promise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Keep `told`, the telling of a late outcome, for a shutdown to wait for,
 * and log it when it fails. */
function keepToolNotice(daemon: Daemon, op: string, told: Promise<void>): void {
  daemon.toolNotices.add(told);
  void told
    .catch((e: unknown) => daemon.log.error(`${op}: telling failed: ${errorText(e)}`))
    .finally(() => daemon.toolNotices.delete(told));
}

/** How long a notice.append waits for the module's answer: as an agent
 * send's, the write and the reply on the module's pipe. */
const AGY_APPEND_DEADLINE_MS = AGENT_SEND_DEADLINE_MS;

/** One response of an agy conversation into the conversation that asked
 * (DR-0066 §7): the module of a run of the session appends it under `mark`
 * (`notice.append`). A waiting teammate's or an ended subagent's append is
 * refused; the module keeps the text for the turn its wake starts (K15).
 * Whether the conversation is woken is the module's to tell (K16): it wakes
 * a subagent / teammate itself, and asks conversation_wake for the main one.
 * Delivered once the append went (or the module kept the text). */
async function deliverAgyResponse(
  daemon: Daemon,
  to: AgyTo,
  mark: string,
  text: string,
): Promise<AgyDelivery> {
  const appended = await appendAgyResponse(daemon, to, mark, text);
  return appended.ok ? { delivered: true } : { delivered: false, reason: appended.reason };
}

/** Ask the runs of the session in turn to append the response, stopping at
 * the first that answers. */
async function appendAgyResponse(
  daemon: Daemon,
  to: AgyTo,
  mark: string,
  text: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const deps = productionSidecarDeps(daemon.sidecarReplies);
  for (const run of daemon.sidecarRuns.liveOf(to.sid)) {
    const call = await callSidecar(
      run.to,
      to.sid,
      "notice.append",
      { ...(to.agentId !== undefined ? { agentId: to.agentId } : {}), mark, text },
      AGY_APPEND_DEADLINE_MS,
      deps,
    );
    if (call.write === "not_written") continue;
    const answer =
      call.reply?.ok === true && call.reply.value.ok ? call.reply.value.result : undefined;
    // No answer: a module from before notice.append drops the line unanswered.
    if (answer === undefined) return { ok: false, reason: "notice.append unanswered" };
    if (answer.outcome === "appended") return { ok: true };
    // not_running: the module keeps it for the agent's turn.start (K15).
    if (answer.reason === "not_running" && to.agentId !== undefined) return { ok: true };
    return { ok: false, reason: `notice.append ${answer.reason}` };
  }
  return {
    ok: false,
    reason: daemon.sessions.has(to.sid) ? "no_module" : "ended",
  };
}

/** The request `dispatch` is currently answering, for the connection it came
 * in on. Async-local rather than a parameter because every reply already flows
 * through `send`/`sendErr`, and threading an id through all ~55 dispatch cases
 * (plus the helpers they call, which reply on their own) would put the same
 * value in every signature in this file.
 *
 * Design rationale: the alternative to a request-scoped store is a field on
 * Conn, which the FIFO removal below rules out — several requests of one
 * connection are now in flight at once, so "the id this connection is
 * answering" is not a property of the connection. */
const activeRequest = new AsyncLocalStorage<{
  conn: Conn;
  requestId: string;
}>();

/** Whether a frame answers a request: a reply carries `ok`, and no push
 * does. */
function isReply(frame: ResponseBody | StreamEvent): frame is ResponseBody {
  return "ok" in frame;
}

/** Write one reply or push to `conn`. */
export function send(conn: Conn, frame: ResponseBody | StreamEvent): void {
  // Stamp the correlation id on the way out, so no dispatch case has to
  // remember to. Only the reply going back to the connection that asked gets
  // one: a broadcast reaching other connections while this request runs is
  // nobody's answer.
  const active = activeRequest.getStore();
  const line =
    active && active.conn === conn && isReply(frame)
      ? wireLine({ ...frame, request_id: active.requestId })
      : wireLine(frame);
  try {
    conn.write(line);
  } catch {
    // transport may be closing; delivery is best-effort
  }
}

function sendErr(conn: Conn, code: string, msg: string): void {
  send(conn, { ok: false, error: { code, msg } });
}

/** A comment op of the person's (DR-0062 §9), answered on `conn`. */
async function handleCommentOp(
  daemon: Daemon,
  conn: Conn,
  req: Extract<
    Request,
    {
      op:
        | "comment_add"
        | "comment_update"
        | "comment_delete"
        | "comment_resolve"
        | "read_mark_set"
        | "comment_btw_cancel"
        | "comment_btw_retry"
        | "queue_send"
        | "unconfirmed_settle"
        | "prompt_queue_add"
        | "prompt_queue_update"
        | "prompt_queue_delete";
    }
  >,
): Promise<void> {
  const sid = req.session_id;
  // The comments are on a session's transcript (DR-0062 §2): a session the
  // daemon finds none of has nothing to comment on.
  const transcript = await resolveTranscript(daemon.sessions, sid, {
    virtualConfigDirs: () => homeConfigDirs(daemon),
  });
  if (!transcript.ok) {
    sendErr(conn, ErrorCode.session_not_found, `no transcript of session ${sid} is found`);
    return;
  }
  switch (req.op) {
    case "comment_add": {
      const added = await daemon.comments.add(sid, {
        anchor: req.anchor,
        body: req.body,
        btw: req.btw,
        attachments: req.attachments,
        sendNow: req.send_now,
      });
      if (!added.ok) return sendErr(conn, added.code, added.msg);
      send(conn, { ok: true, ...added.value });
      return;
    }
    case "comment_update": {
      const updated = await daemon.comments.update(sid, {
        cid: req.cid,
        seenUpdatedAt: req.seen_updated_at,
        body: req.body,
        btw: req.btw,
        attachments: req.attachments,
      });
      if (!updated.ok) return sendErr(conn, updated.code, updated.msg);
      send(conn, { ok: true, comment: updated.value });
      return;
    }
    case "comment_delete": {
      const deleted = await daemon.comments.delete(sid, {
        cid: req.cid,
        seenUpdatedAt: req.seen_updated_at,
      });
      if (!deleted.ok) return sendErr(conn, deleted.code, deleted.msg);
      send(conn, { ok: true });
      return;
    }
    case "comment_resolve": {
      const resolved = await daemon.comments.resolve(sid, {
        cid: req.cid,
        resolved: req.resolved,
        seenCid: req.seen_cid,
      });
      if (!resolved.ok) return sendErr(conn, resolved.code, resolved.msg);
      send(conn, { ok: true, thread: resolved.value });
      return;
    }
    case "read_mark_set": {
      // DR-0068 §4: the person's read mark on a response, kept with the
      // comments. Nothing goes to the session.
      const marked = await daemon.comments.setReadMark(sid, { uuid: req.uuid, read: req.read });
      if (!marked.ok) return sendErr(conn, marked.code, marked.msg);
      send(conn, { ok: true });
      return;
    }
    case "comment_btw_cancel": {
      const canceled = await daemon.comments.btwCancel(sid, req.cid);
      if (!canceled.ok) return sendErr(conn, canceled.code, canceled.msg);
      send(conn, { ok: true });
      return;
    }
    case "comment_btw_retry": {
      const asked = await daemon.comments.btwRetry(sid, req.cid);
      if (!asked.ok) return sendErr(conn, asked.code, asked.msg);
      send(conn, { ok: true, comment: asked.value });
      return;
    }
    case "queue_send": {
      // Slow reply: it waits for the session's sends before it and for the
      // hooks module's answer (DR-0062 §11). Other requests run beside it.
      const sent = await daemon.comments.send(sid, req.items);
      if (!sent.ok) return sendErr(conn, sent.code, sent.msg);
      send(conn, { ok: true, results: sent.value });
      return;
    }
    case "unconfirmed_settle": {
      const settled =
        req.item.kind === "comment"
          ? await daemon.comments.settle(sid, {
              cid: req.item.cid,
              action: req.action,
              seenUpdatedAt: req.seen_updated_at,
            })
          : await daemon.comments.settleDraft(sid, {
              id: req.item.id,
              action: req.action,
              seenUpdatedAt: req.seen_updated_at,
            });
      if (!settled.ok) return sendErr(conn, settled.code, settled.msg);
      send(conn, { ok: true });
      return;
    }
    case "prompt_queue_add": {
      const added = await daemon.comments.queueAdd(sid, {
        text: req.text,
        attachments: req.attachments,
      });
      if (!added.ok) return sendErr(conn, added.code, added.msg);
      send(conn, { ok: true, draft: added.value });
      return;
    }
    case "prompt_queue_update": {
      const updated = await daemon.comments.queueUpdate(sid, {
        id: req.id,
        seenUpdatedAt: req.seen_updated_at,
        text: req.text,
        attachments: req.attachments,
      });
      if (!updated.ok) return sendErr(conn, updated.code, updated.msg);
      send(conn, { ok: true, draft: updated.value });
      return;
    }
    case "prompt_queue_delete": {
      const deleted = await daemon.comments.queueDelete(sid, {
        id: req.id,
        seenUpdatedAt: req.seen_updated_at,
      });
      if (!deleted.ok) return sendErr(conn, deleted.code, deleted.msg);
      send(conn, { ok: true });
      return;
    }
  }
}

// --- identity / registry ---------------------------------------------------

/** What the hello announced about the ccmsg build behind it. Passed alongside
 * the identity rather than folded into it: it describes the *client process*,
 * not the session, and two connections of one session can legitimately run
 * different builds (a subscribe started before an upgrade, plus a fresh hook
 * invocation after it) — the latest hello is simply what the peer reports. */
interface ClientBuild {
  version?: string;
  protocol?: ProtocolVersion;
}

function registerSession(daemon: Daemon, id: SessionIdentity, client: ClientBuild): void {
  let entry = daemon.sessions.get(id.sid);
  // latest hello wins for the location metadata. transcript_path is the one
  // exception (DR-0009 addendum): unlike the location, it is adoptTranscriptPath's
  // disk lookup (or the CCMSG_TRANSCRIPT_PATH override) — and most hellos
  // omit it (every CLI run but one given the override). A hello that omits
  // transcript_path preserves whatever was already adopted instead of
  // clearing it — otherwise every such hello would silently kill the webui's
  // Timeline view for a session that never stopped having a transcript.
  //
  // repo_root (DR-0008 addendum) and the branch ride the same per-hello
  // payload as cwd (the session state file `sidecar begin` writes, read fresh
  // by the CLI's resolveIdentity), so they move as one: a hello either states
  // where the session is or says nothing about it. What the daemon derives
  // from that cwd (vcs, which carries the announced branch, and repository)
  // moves with them.
  //
  // Stating nothing is what a caller that cannot know does (DR-0003 §3
  // 「所在の正本」) — the location comes from fixed sources, and a `post` run
  // from a Bash tool that `cd`'d elsewhere has none of them — so an empty cwd
  // preserves the whole registered location rather than replacing it with
  // blanks. A hello that does state a location replaces the whole group at once, with
  // no preserve-on-omit within the group: a session that moved to a plain
  // checkout with no workspace layer must lose its repo_root, or fs-access
  // keeps scoping it to a stale, wider containment root.
  const transcriptPath = id.transcript_path ?? entry?.meta.transcript_path;
  const location =
    id.cwd !== ""
      ? {
          cwd: id.cwd,
          ...(id.repo_root ? { repo_root: id.repo_root } : {}),
          ...(id.vcs ? { vcs: id.vcs } : {}),
          ...(id.repository ? { repository: id.repository } : {}),
        }
      : {
          cwd: entry?.meta.cwd ?? "",
          ...(entry?.meta.repo_root ? { repo_root: entry.meta.repo_root } : {}),
          ...(entry?.meta.vcs ? { vcs: entry.meta.vcs } : {}),
          ...(entry?.meta.repository ? { repository: entry.meta.repository } : {}),
        };
  const meta = {
    sid: id.sid,
    ...location,
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
  };
  // A process's CLAUDE_CONFIG_DIR cannot change while it runs, so a hello that
  // omits it is telling us nothing new — an older CLI, or one invoked from a
  // subprocess whose environment lost the variable. Preserve what an earlier
  // hello for this sid established (transcript_path's rule, for the same
  // reason: silently dropping it would make the session unreachable by peer
  // injection mid-session).
  const configDir = id.config_dir ?? entry?.configDir;
  const isNewEntry = !entry;
  const previousLocation = { cwd: entry?.meta.cwd, repo_root: entry?.meta.repo_root };
  const previousTranscriptPath = entry?.meta.transcript_path;
  if (
    previousTranscriptPath !== undefined &&
    transcriptPath !== undefined &&
    previousTranscriptPath !== transcriptPath
  ) {
    daemon.log.info(
      `session hello: transcript_path changed sid=${id.sid} from=${previousTranscriptPath} to=${transcriptPath}`,
    );
    relayRetarget(daemon.transcriptRelay, id.sid, transcriptPath);
  }
  if (!entry) {
    entry = { meta, ...(configDir ? { configDir } : {}), connectedAt: nowIso() };
    daemon.sessions.set(id.sid, entry);
  } else {
    entry.meta = meta;
    entry.configDir = configDir;
  }
  // Latest hello wins outright, with no preserve-on-omit: an omitted field is
  // itself the report — a client from before this session's hello carried
  // either one — and the peer row says so rather than showing the last
  // connection's answer as if it were this one's.
  entry.ccmsgVersion = client.version;
  entry.clientProtocol = client.protocol;
  if (
    !isNewEntry &&
    (location.cwd !== previousLocation.cwd || location.repo_root !== previousLocation.repo_root)
  ) {
    // What the Status fold classifies external files against moved.
    relayRefold(daemon.transcriptRelay, id.sid);
  }
  if (isNewEntry) refreshInputReadiness(daemon.sessionStatus, daemon.sessions, daemon.log);
  // The `owner: "cwd"` registrations its Status lists are those of its cwd
  // (DR-0077 §21).
  if (isNewEntry || location.cwd !== previousLocation.cwd) {
    refreshWatches(daemon.sessionStatus, daemon.sessions, daemon.log);
  }
  // Every way the daemon comes to know a session ends here (the agents poll and a hello alike), and so does a hello that names the transcript of a session that had none: the transcript is read whole once the daemon knows where it is.
  queueTranscriptFacts(daemon, entry);
  // Push ev:"peers" on: new sid registration (entry was just created above) or a
  // hello that actually changed cwd/vcs/transcript_path/repo_root (entry.meta
  // reassigned above). maybeBroadcastPeers itself no-ops a same-content re-hello via
  // its JSON snapshot compare (docs/issue/archive/2026-07-12-peers-live-update-protocol.md)
  // — this call site doesn't need to distinguish "new" from "updated" from "unchanged".
  maybeBroadcastPeers(daemon);
}

/** Drop `sid` from the registry once its session is known to have ended.
 *
 * Design rationale: a session's connections say nothing about whether it is
 * alive — a Claude Code session talks to the daemon only for the moment a
 * `ccmsg` command runs, so an entry outlives every connection of its session.
 * The end signals are the harness's register no longer listing the session
 * (syncSessionsFromAgents), or not listing a session only a hello registered
 * (forgetUnlistedHellos), and `session_kill` terminating the process.
 * Callers push ev:"peers" themselves. */
function forgetSession(daemon: Daemon, sid: string): void {
  if (!daemon.sessions.delete(sid)) return;
  daemon.sessionFacts.forget(sid);
  daemon.agentActivity.forget(sid);
  daemon.requestOverrides.forget(sid);
  refreshReadiness(daemon);
}

/** How long the daemon waits for a module to answer `session.facts`: the
 * write, then the module's reply on its pipe (a few ms). */
const SESSION_FACTS_ASK_MS = 5_000;

/** Hold `facts` as `sid`'s unless they are older than the ones held, and push
 * the session's status for them. */
function takeSessionFacts(daemon: Daemon, sid: string, facts: SessionFacts): void {
  const before = daemon.sessionFacts.get(sid)?.turn;
  if (!daemon.sessionFacts.take(sid, facts)) return;
  daemon.agentActivity.take(
    sid,
    (facts.subagents ?? []).map((agent) => agent.id),
  );
  // A turn ended: what was sent before it began and is not seen in the
  // transcript is unconfirmed (DR-0062 P35).
  if (before?.state === "responding" && facts.turn?.state === "idle") {
    void daemon.comments.turnEnded(sid, before.since);
  }
  adoptSessionOverride(daemon, sid, facts);
  takeRequestOverrides(daemon, sid, facts);
  refreshSessionStatus(daemon.sessionStatus, daemon.sessions, sid, daemon.log);
  const { agents, polledAt } = daemon.agentsPoller.cache;
  maybeBroadcastAgents(daemon, agents, polledAt);
  // The peers row's model and effort are the facts' when they name a model (withModelEffort).
  maybeBroadcastPeers(daemon);
}

/** Ask the module behind `run` for its facts (`session.facts`). A module
 * without the op (an older plugin) logs the request and answers nothing,
 * which leaves the session as it was. */
async function askSessionFacts(daemon: Daemon, run: SidecarRun): Promise<void> {
  const call = await callSidecar(
    run.to,
    run.sid,
    "session.facts",
    {},
    SESSION_FACTS_ASK_MS,
    productionSidecarDeps(daemon.sidecarReplies),
  );
  if (call.write === "not_written" || call.reply === undefined) return;
  if (!call.reply.ok) {
    daemon.log.warn(
      `session.facts from ${run.sid}.${run.runId} not read: ${call.reply.failure.summary}`,
    );
    return;
  }
  if (call.reply.value.ok) takeSessionFacts(daemon, run.sid, call.reply.value.result);
}

/** Hand the session override held for `run`'s session to the run's module
 * (DR-0041 §3): a module started again, or one the daemon did not know of,
 * has none of it. A session without one sends nothing, and a module that
 * does not know the op answers nothing, which leaves the run as it was. */
async function resendSessionOverride(daemon: Daemon, run: SidecarRun): Promise<void> {
  if (!daemon.sessionOverrides.has(run.sid)) return;
  const sent = await sendRequestOverride(
    run.sid,
    daemon.sessionOverrides.get(run.sid),
    [run],
    productionRequestOverrideDeps(productionSidecarDeps(daemon.sidecarReplies)),
  );
  daemon.log.info(
    `request-override -> ${run.sid}.${run.runId} (named): ${sent.delivery}` +
      ` tries=[${sent.tries.map((t) => `${t.id} ${t.result}`).join(", ")}]`,
  );
}

/** Take back the session override `sid`'s module reports it holds, when the
 * daemon has not settled `sid`'s yet (SessionOverrides.adopt): a daemon
 * started again forgot what a person set, and without it a person's next
 * change of one field would hand the module an override without the other,
 * and a run that names itself would be handed none. */
function adoptSessionOverride(daemon: Daemon, sid: string, facts: SessionFacts): void {
  const reported = overrideOfFacts(facts);
  if (daemon.sessionOverrides.adopt(sid, reported)) {
    daemon.log.info(
      `request-override <- ${sid}: ${JSON.stringify(reported)} adopted from its facts`,
    );
  }
}

/** Take out of `sid`'s session override the fields its restart resumes it
 * with (DR-0041 §3, DR-0028 step 3): the resumed session runs those values as
 * its own, so the override is no longer needed there, and handed again to the
 * resumed run it would win over a model the person chose for the restart and
 * over the terminal's `/model` without a mark. The stopped run's module went
 * with its process and the resumed one starts with none, so no module is
 * told. A field the launch leaves to the launch command keeps its override. */
function dropResumedOverride(daemon: Daemon, sid: string, resume: LaunchInput): void {
  const patch = {
    ...(resume.model !== undefined ? { model: null } : {}),
    ...(resume.effort !== undefined ? { effort: null } : {}),
  };
  if (namedFields(patch).length === 0) return;
  const before = daemon.sessionOverrides.get(sid);
  const after = daemon.sessionOverrides.change(sid, patch);
  if (before.model !== after.model || before.effort !== after.effort) {
    daemon.log.info(
      `request-override -> ${sid}: ${JSON.stringify(after)} (the restart resumes it with ` +
        `${namedFields(patch).join(" and ")} of its own)`,
    );
  }
}

/** Push the overrides of every session to one connection
 * (ev:"request_overrides"), a fresh subscriber's catch-up. */
function sendRequestOverrides(daemon: Daemon, conn: Conn): void {
  send(conn, { ev: "request_overrides", sessions: daemon.requestOverrides.snapshot() });
}

/** Take what `sid`'s module says its overrides put on the requests, and push
 * each override whose values changed to every user-role subscriber
 * (ev:"request_override"). Never to a session. */
function takeRequestOverrides(daemon: Daemon, sid: string, facts: SessionFacts): void {
  if (facts.request_override === undefined) return;
  for (const change of daemon.requestOverrides.take(sid, facts.request_override)) {
    for (const sub of daemon.subscribers) {
      if (sub.identity?.role !== "user") continue;
      send(sub, {
        ev: "request_override",
        session_id: change.sid,
        target: change.target,
        model: change.model,
        effort: change.effort,
      });
    }
  }
}

/** The sessions whose hooks module has a run named: those the daemon reads
 * the lines of (DR-0045 §3). */
function liveSids(daemon: Daemon): string[] {
  return [...daemon.sessions.keys()].filter((sid) => daemon.sidecarRuns.liveOf(sid).length > 0);
}

/** Push whether a person's input can reach each session, where it moved:
 * the peer rows and the session statuses being followed, and the terminals
 * the agents rows carry, which come from the same runs. Called when a run is
 * named or goes, and when a session is registered or forgotten. The same
 * moments make a session live or not (DR-0045 §3). */
function refreshReadiness(daemon: Daemon): void {
  const live = liveSids(daemon);
  syncLiveRelays(daemon.transcriptRelay, daemon.sessions, live);
  keepRowEffectsOf(daemon.rowEffects, live);
  maybeBroadcastPeers(daemon);
  refreshInputReadiness(daemon.sessionStatus, daemon.sessions, daemon.log);
  const { agents, polledAt } = daemon.agentsPoller.cache;
  maybeBroadcastAgents(daemon, agents, polledAt);
}

/** The agents poll's rows with what the session's hooks module says of them
 * (DR-0035 §3):
 * - the terminal (`hyoui_session_id`) the live run tied to the row's process
 *   named (module_hello). The terminal is what the module names, read the
 *   same way the module reads it to press Enter, so a row whose process no
 *   run is tied to carries none: its session has no module (input_readiness
 *   `no_module`), or its module has not named the run yet.
 * - whether the session answers a turn (`turn`, session_facts). A session no
 *   module has said anything of carries none, and the sidebar says so rather
 *   than reading it off another source. */
function agentsWithModule(daemon: Daemon, agents: readonly AgentInfo[]): AgentInfo[] {
  return agents.map((agent) => {
    const terminal = daemon.sidecarRuns
      .liveOf(agent.sessionId)
      .find((run) => run.pid === agent.pid && run.hyouiSessionId !== undefined)?.hyouiSessionId;
    const turn = turnOf(daemon.sessionFacts.get(agent.sessionId));
    return {
      ...agent,
      ...(terminal !== undefined ? { hyoui_session_id: terminal } : {}),
      ...(turn !== undefined ? { turn } : {}),
    };
  });
}

/** Push the agents rows (agentsWithModule) to every user subscriber when
 * they differ from the last push: the poll's rows changed, a run was named,
 * tied to a process, or went, or a module said its session started or ended
 * a turn. Nothing before the first poll, as the
 * subscribe catch-up sends nothing then. */
function maybeBroadcastAgents(
  daemon: Daemon,
  agents: readonly AgentInfo[],
  polledAt: string | null,
): void {
  if (polledAt === null) return;
  const rows = agentsWithModule(daemon, agents);
  const key = agentsKey(rows);
  if (key === daemon.agentsSnapshot) return;
  daemon.agentsSnapshot = key;
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user")
      send(sub, { ev: "agents", agents: rows, polled_at: polledAt });
  }
}

/** `sid`'s input readiness (user-prompt.ts inputReadiness), judged from the
 * runs its module named. */
function readinessOf(daemon: Daemon, sid: string): SessionInputReadiness {
  return inputReadiness(sid, {
    runs: daemon.sidecarRuns,
    isRunning: (running) => daemon.sessions.has(running),
  });
}

/** Bring the session registry in line with the harness's register of live
 * sessions (DR-0034 「セッションの登録は harness の登録簿から導出する」).
 *
 * A listed sid the daemon does not know is registered from the row alone —
 * cwd canonicalized and the location derived exactly as a hello that announced only
 * a cwd would be. A sid already registered keeps what its hello established:
 * a hello speaks for the session itself and knows more (branch, repo_root,
 * the announced transcript) than a row does.
 *
 * A sid that was listed and is no longer listed by a config dir that answered
 * this round has ended, and is forgotten. A dir that failed to answer says
 * nothing, so its sessions are left alone.
 *
 * The rows' names (`PeerInfo.name`) are taken first, for every sid the
 * registry holds, however it was registered. */
export async function syncSessionsFromAgents(daemon: Daemon, poll: AgentsPoll): Promise<void> {
  // A round begun before a restart saw the process gone lists the session as
  // it was; registering it from that would bring back the session the restart
  // took out, and the resume that follows is refused as a running session.
  for (const [sid, at] of daemon.restartedAt) {
    if (poll.begunAt > at) daemon.restartedAt.delete(sid);
  }
  daemon.sessionNames = sessionNamesOf(poll.agents);
  const answered = new Set(poll.answeredDirs);
  const listed = new Map<string, AgentInfo>();
  for (const agent of poll.agents) {
    if (!agent.sessionId) continue;
    listed.set(agent.sessionId, agent);
  }
  for (const [sid, configDir] of daemon.agentsSeen) {
    if (listed.has(sid) || !answered.has(configDir)) continue;
    daemon.agentsSeen.delete(sid);
    if (daemon.sessions.has(sid)) forgetSession(daemon, sid);
  }
  for (const [sid, agent] of listed) {
    if (daemon.restartedAt.has(sid)) continue;
    daemon.agentsSeen.set(sid, agent.config_dir);
    if (daemon.sessions.has(sid)) continue;
    const cwd = agent.cwd ? await realpathOrSelf(agent.cwd) : "";
    const derived = await deriveLocation(cwd);
    const transcriptPath = await adoptTranscriptPath(sid, undefined, () => [agent.config_dir]);
    const configDir = normalizeConfigDir(agent.config_dir);
    // A hello may have registered this sid while the lookups above yielded.
    if (daemon.sessions.has(sid) || !daemon.agentsSeen.has(sid)) continue;
    registerSession(
      daemon,
      {
        role: "session",
        sid,
        cwd,
        ...(derived.vcs ? { vcs: derived.vcs } : {}),
        ...(derived.repository ? { repository: derived.repository } : {}),
        ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
        ...(configDir ? { config_dir: configDir } : {}),
      },
      {},
    );
  }
  // A forgotten session and a name that moved both change the list;
  // maybeBroadcastPeers pushes only when it did.
  maybeBroadcastPeers(daemon);
}

/** What one round of the agents poll read, as processEndedOf judges by it:
 * a round that read every config dir the daemon serves whole (agentsRoundOf). */
export interface AgentsRound {
  /** The config dirs the daemon serves for every session in them
   * (servedDirs), as realpaths: all of them read whole by the round. */
  served: ReadonlySet<string>;
  /** The sessions known to have a process since the round: those it listed
   * a process of, in any config dir, those with a live run of their hooks
   * module as it was taken, and those whose module named a run since
   * (module_hello). A run that went since leaves its session here until the
   * next round: its going is no end of the process. */
  live: Set<string>;
}

/** The round `poll` read, as an AgentsRound, or null when it did not read
 * every dir of `served` (servedDirs) whole: a process of a session may be in
 * a dir that did not read, so the round says nothing of whether one has
 * ended. A dir read only for the sessions that announced it (sessionScope)
 * lists no other session of it, so it is no dir of `served`. */
export function agentsRoundOf(poll: AgentsPoll, served: readonly string[]): AgentsRound | null {
  const answered = new Set(poll.answeredDirs.map((dir) => normalizeConfigDir(dir) ?? dir));
  if (!served.every((dir) => answered.has(dir))) return null;
  return {
    served: new Set(served),
    live: new Set(poll.agents.map((agent) => agent.sessionId)),
  };
}

/** Whether every process of `sid` has ended (DR-0080 §1): the latest round
 * that read every served dir whole (`round`) has `configDir` (the realpath of
 * the config dir its transcript is in) among them and listed no process of
 * the session in any dir, and no run of the session's hooks module is live
 * now (`hasLiveRun`: its process runs, wherever it is recorded). False while
 * that cannot be told: no such round yet (or the poll off), or the transcript
 * in a dir the daemon does not serve. */
export function processEndedOf(
  round: AgentsRound | null,
  sid: string,
  configDir: string,
  hasLiveRun: boolean,
): boolean {
  return round !== null && round.served.has(configDir) && !round.live.has(sid) && !hasLiveRun;
}

/** Take a round of the agents poll for the Status of the sessions followed
 * (DR-0080 §1): each whose `process_ended` it moves is pushed. A round that
 * did not read every served dir whole leaves nothing to judge by (no session
 * is ended), and a session shown as ended is pushed as not. */
export async function takeAgentsRound(daemon: Daemon, poll: AgentsPoll): Promise<void> {
  const round = agentsRoundOf(poll, servedDirs(daemon));
  if (round !== null) {
    for (const sid of daemon.sessions.keys()) {
      if (daemon.sidecarRuns.liveOf(sid).length > 0) round.live.add(sid);
    }
  }
  daemon.agentsRound = round;
  await refreshProcessEnded(daemon.sessionStatus, daemon.sessions, daemon.log);
}

/** Forget the sessions only a hello registered that one round of the agents
 * poll — begun at `begunAt` or later, answered by `answeredDirs` — should
 * have listed and did not (DR-0034 §5). A sid the poll has listed is forgotten by syncSessionsFromAgents once
 * it vanishes; one it never listed has only the poll's silence to go by.
 *
 * The round has to have begun after the hello: a session that started just
 * before saying hello may not be in a round already under way. And the
 * session's config dir has to have answered — any dir, for a hello that named
 * none: a dir that failed to answer says nothing. A sid forgotten here comes
 * back with its next hello. */
export function forgetUnlistedHellos(
  daemon: Daemon,
  answeredDirs: readonly string[],
  begunAt: number,
): void {
  const answered = new Set(answeredDirs);
  for (const [sid, entry] of daemon.sessions) {
    if (daemon.agentsSeen.has(sid) || Date.parse(entry.connectedAt) >= begunAt) continue;
    const dirAnswered =
      entry.configDir === undefined ? answered.size > 0 : answered.has(entry.configDir);
    if (dirAnswered) forgetSession(daemon, sid);
  }
}

/** Give a registry-derived session its transcript once the harness writes
 * one (DR-0034 §5). A session registered before anything was typed into it
 * has no `<sid>.jsonl` yet, and its agents row need not change when the first
 * prompt creates it, so this runs on every round rather than only when the
 * rows change. */
async function resolvePendingTranscripts(daemon: Daemon, poll: AgentsPoll): Promise<void> {
  let changed = false;
  for (const agent of poll.agents) {
    const entry = daemon.sessions.get(agent.sessionId);
    if (!entry) continue;
    if (entry.meta.transcript_path) {
      // A transcript that was not there when it was last looked at.
      queueTranscriptFacts(daemon, entry);
      continue;
    }
    const found = await adoptTranscriptPath(agent.sessionId, undefined, () => [agent.config_dir]);
    const current = daemon.sessions.get(agent.sessionId);
    if (found && current && !current.meta.transcript_path) {
      current.meta.transcript_path = found;
      queueTranscriptFacts(daemon, current);
      changed = true;
    }
  }
  if (changed) maybeBroadcastPeers(daemon);
}

/** Queue the whole read of `entry`'s transcript (DR-0053 §1, §2), when the daemon knows where it is and has not queued it for this entry yet: once per entry, so a session forgotten and listed again is read again, and one whose transcript moves (relayRetarget) after the read landed is not. The reads run one at a time in the order queued, and each one's values are pushed as it lands (takeTranscriptFacts).
 *
 * Called again on the events that already come (the session's hello, its `transcript_push`, a round of the agents poll); it queues nothing while a read waits or has landed. Two reads leave the entry unread, so that the next of those events queues it again: a file not there yet (a session nothing has been typed into: Claude Code creates it with the first prompt), and a read whose file the entry no longer names (its transcript moved while the read waited or ran: the values of the old file are not the session's now). */
function queueTranscriptFacts(daemon: Daemon, entry: SessionEntry): void {
  const file = entry.meta.transcript_path;
  if (file === undefined || entry.fromTranscript !== undefined) return;
  entry.fromTranscript = { state: "queued" };
  const sid = entry.meta.sid;
  void daemon.transcriptFactsReads(async () => {
    // A session forgotten while it waited has no row to fill.
    if (daemon.shuttingDown || daemon.sessions.get(sid) !== entry) return;
    const read = entry.meta.transcript_path === file ? await readTranscriptFacts(file) : undefined;
    if (daemon.shuttingDown || daemon.sessions.get(sid) !== entry) return;
    if (read === undefined || entry.meta.transcript_path !== file) {
      entry.fromTranscript = undefined;
      queueTranscriptFacts(daemon, entry);
      return;
    }
    if (read.kind === "missing") {
      entry.fromTranscript = undefined;
      return;
    }
    if (read.kind === "failed") {
      daemon.log.warn(`transcript facts ${sid}: ${file} not read: ${read.reason}`);
      entry.fromTranscript = { state: "read", facts: {} };
      return;
    }
    if (read.unreadableLines > 0) {
      daemon.log.warn(
        `transcript facts ${sid}: ${String(read.unreadableLines)} lines of ${file} did not read; the rest were read`,
      );
    }
    takeTranscriptFacts(daemon, entry, read.facts);
  });
}

/** Hold what `entry`'s transcript said and push the peers rows with it now, without waiting for the activity push (DR-0053 §2). The last activity is taken only when it is later than the one held: a request the session made while the file was read is newer than anything in it. */
function takeTranscriptFacts(daemon: Daemon, entry: SessionEntry, facts: TranscriptFacts): void {
  entry.fromTranscript = { state: "read", facts };
  if (facts.lastActivityAt !== undefined && isLater(facts.lastActivityAt, entry.lastActivityAt)) {
    entry.lastActivityAt = facts.lastActivityAt;
  }
  maybeBroadcastPeers(daemon, "now");
}

/** What the read of `sid`'s transcript found, once it is done. */
function transcriptFactsOf(daemon: Daemon, sid: string): TranscriptFacts | undefined {
  const read = daemon.sessions.get(sid)?.fromTranscript;
  return read?.state === "read" ? read.facts : undefined;
}

export function removeConn(daemon: Daemon, conn: Conn): void {
  daemon.connections.delete(conn);
  daemon.subscribers.delete(conn);
  // The connection that named a run (a module's pipe) closing is its run
  // going.
  if (daemon.sidecarRuns.leave(conn)) refreshReadiness(daemon);
  sessionStatusUnsubscribeAll(daemon.sessionStatus, conn);
  daemon.agyTranscripts.unsubscribeAll(conn);
  daemon.comments.unwatchAll(conn);
  daemon.sessionSearches.stop(conn);
  for (const timeline of relayUnsubscribeAll(daemon.transcriptRelay, conn)) {
    logTranscriptSubscription(daemon, conn, "unsubscribe", timeline, "conn closed");
  }
}

/** One line per change in who follows a Timeline (`transcript_subscribe`),
 * the session's or one of its agents', with how many connections follow it
 * afterwards. */
function logTranscriptSubscription(
  daemon: Daemon,
  conn: Conn,
  op: "subscribe" | "unsubscribe",
  timeline: FollowedTimeline,
  result: string,
): void {
  const { sid, agent } = timeline;
  const subscribers = relaySubscriberCount(daemon.transcriptRelay, sid, agent);
  const agentPart =
    agent === null
      ? ""
      : ` agent=${[agent.run_id, agent.agent_id, agent.teammate].filter((s) => s !== undefined).join("/")}`;
  daemon.log.info(
    `transcript ${op} ${conn.id ?? "c?"} sid=${sid}${agentPart}: ${result} subscribers=${String(subscribers)}`,
  );
}

/** File the "this sid has an out-of-date ccmsg client" record the session list
 * renders. Called where a session's hello is refused for speaking a major
 * this daemon does not speak (refuseOtherMajor), which a client naming no
 * `major.minor` is (`UNANNOUNCED_PROTOCOL_MAJOR`).
 *
 * The record is overwritten rather than accumulated — a refused subscribe
 * retries every few seconds, and "still trying as of `last_seen`" is the whole
 * signal; a counter would only turn one stale process into a number that keeps
 * moving. Pushing `ev:"peers"` is the caller's job: the caller refuses the
 * hello, so it never reaches the registerSession that normally pushes. */
function markStaleClient(
  daemon: Daemon,
  sid: string,
  client: { version?: string; protocol: ClaimedProtocol },
): void {
  // An id that is not a session id's shape names no session to warn about.
  if (!isSessionIdShape(sid)) return;
  daemon.staleClients.set(sid, {
    last_seen: nowIso(),
    ...(client.version ? { version: client.version } : {}),
    protocol: client.protocol,
  });
}

/** A hello's diagnostic string as it may appear in the log, or undefined when
 * it says nothing usable. These fields arrive verbatim from a browser, so they
 * are held to the shape the webui sends (a short word or two joined by `/`)
 * rather than trusted: anything else would let a caller write its own lines
 * into daemon.log. */
function logToken(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.slice(0, 40);
  return /^[A-Za-z0-9._/-]+$/.test(trimmed) ? trimmed : undefined;
}

/** Who a hello of another major speaks for, as the transport reads a hello
 * it serves (the WebSocket pins every hello to the user role, dropping its
 * sid): its role, and its sid when it keeps one. A hello that names no role
 * is taken at its sid alone. The hello is put in the served shape only to
 * pass through the transport's reading; the protocol it is given there is
 * the daemon's own and is never read — what the client announced is filed
 * from the hello itself. */
function otherMajorSender(
  hello: OtherMajorHelloLine,
  readHello: HelloReading,
): Pick<HelloRequest, "role" | "sid"> {
  const read = readHello({
    op: "hello",
    role: hello.role ?? "session",
    ...(hello.sid !== undefined ? { sid: hello.sid } : {}),
    protocol: PROTOCOL_VERSION,
  });
  return { role: read.role, ...(read.sid !== undefined ? { sid: read.sid } : {}) };
}

/** Refuse a hello of another major. A client speaking another major is
 * refused, not adapted to: ccmsg evolves per host, all at once (DR-0002 §4).
 * Announcing no `major.minor` is not a way out of this check — it means major
 * `UNANNOUNCED_PROTOCOL_MAJOR` and is compared like any other value. The rest
 * of the hello is not read: its shape is its major's, and the answer it needs
 * is which version to run. A session's hello files the stale client against
 * its sid. */
function refuseOtherMajor(
  daemon: Daemon,
  conn: Conn,
  hello: OtherMajorHelloLine,
  readHello: HelloReading,
): void {
  const announced = claimedProtocol(hello.protocol);
  const sender = otherMajorSender(hello, readHello);
  if (sender.role === "session" && sender.sid) {
    const version = otherMajorCcmsgVersion(hello);
    markStaleClient(daemon, sender.sid, {
      ...(version ? { version } : {}),
      protocol: announced,
    });
    maybeBroadcastPeers(daemon);
  }
  sendErr(
    conn,
    ErrorCode.bad_request,
    `client speaks protocol ${formatProtocol(announced)}, this daemon speaks ${formatProtocol(PROTOCOL_VERSION)}`,
  );
}

/** What a hello claims about its own build: `ccmsg_version`, and the protocol
 * version it speaks. An empty version names none. */
function readClientBuild(hello: Pick<HelloRequest, "ccmsg_version" | "protocol">): ClientBuild {
  const version = hello.ccmsg_version;
  return { ...(version ? { version } : {}), protocol: hello.protocol };
}

/** `last_user_input_at` for one sid, as a spreadable fragment so an unknown
 * value omits the field rather than sending null (PeerInfo's contract: absent
 * means "the daemon has not folded one", which clients sort last). */
function withUserInput(daemon: Daemon, sid: string): { last_user_input_at?: string } {
  // The live fold's when it has one; the whole read of the transcript fills a session that has none (no module, not named yet). Both judge rows with classifyUserInputRow (DR-0053 §4).
  const at =
    lastUserInputAt(daemon.sessionUserInputs, sid) ??
    transcriptFactsOf(daemon, sid)?.lastUserInputAt;
  return at ? { last_user_input_at: at } : {};
}

/** The model and effort of one sid's peers row (DR-0053 §4): its hooks module's facts when they name a model (live, and newest), else what the whole read of its transcript found. Taken as a pair from one source: an effort read from another source than the model names a combination the session may never have run as. */
function withModelEffort(daemon: Daemon, sid: string): Pick<PeerInfo, "model" | "effort"> {
  const facts = daemon.sessionFacts.get(sid);
  const engine =
    facts?.model !== undefined
      ? { model: facts.model, effort: facts.effort }
      : transcriptFactsOf(daemon, sid)?.engine;
  if (engine === undefined) return {};
  return {
    model: engine.model,
    ...(engine.effort !== undefined ? { effort: engine.effort } : {}),
  };
}

/** Compute the peers list exactly as the `peers` op returns it (every session
 * the daemon knows, see forgetSession) — shared by that op and the ev:"peers"
 * push below so the two never drift apart. */
function currentPeers(daemon: Daemon): PeerInfo[] {
  return [...daemon.sessions.values()].map((s) => peerInfoOf(daemon, s));
}

/** One session's row of currentPeers. */
function peerInfoOf(daemon: Daemon, s: SessionEntry): PeerInfo {
  return {
    ...s.meta,
    ...withName(daemon, s.meta.sid),
    connected_at: s.connectedAt,
    ...(s.lastActivityAt ? { last_activity_at: s.lastActivityAt } : {}),
    ...withUserInput(daemon, s.meta.sid),
    ...withModelEffort(daemon, s.meta.sid),
    ...withContextUsed(daemon, s.meta.sid),
    ...withProcessState(daemon, s.meta.sid),
    ...clientBuildFields(daemon, s),
    ...withReadiness(daemon, s.meta.sid),
    ...withTerminal(daemon, s.meta.sid),
    ...withLogin(daemon, s.meta.sid),
  };
}

/** `hyoui_session_id` for one sid: the terminal its live run that started
 * last among those naming one named (DR-0035 §3), the value
 * agentsWithModule gives the row of that run's process. In peersCompareKey:
 * it moves only when a run is named or goes, and refreshReadiness re-enters
 * maybeBroadcastPeers at both. */
function withTerminal(daemon: Daemon, sid: string): Pick<PeerInfo, "hyoui_session_id"> {
  const terminal = daemon.sidecarRuns
    .liveOf(sid)
    .findLast((run) => run.hyouiSessionId !== undefined)?.hyouiSessionId;
  return terminal !== undefined ? { hyoui_session_id: terminal } : {};
}

/** `login` for one sid (DR-0074 §7): the `asid` of its live run that started
 * last among those whose `asid` was read, with the daemon's own
 * `bootsessionuuid` (every process alive in one boot reads the same). In
 * peersCompareKey: like withTerminal, it moves only when a run is named or
 * goes. */
function withLogin(daemon: Daemon, sid: string): Pick<PeerInfo, "login"> {
  const own = daemon.login.own;
  if (own === undefined) return {};
  const asid = daemon.sidecarRuns.liveOf(sid).findLast((run) => run.asid !== undefined)?.asid;
  return asid !== undefined ? { login: { bootsessionuuid: own.bootsessionuuid, asid } } : {};
}

/** The daemon's own login and its latest read of the current login, as the
 * hello and ping replies carry them (DR-0074 §12). */
function loginFields(daemon: Daemon): Pick<PingResponse, "login" | "current_login"> {
  const own = daemon.login.own;
  const current = daemon.login.current;
  return {
    ...(own !== undefined ? { login: own } : {}),
    ...(current !== undefined ? { current_login: current } : {}),
  };
}

/** The logins a module_hello's reply carries (DR-0074 §18): the session's
 * process's, read from the connection the run named itself on (the pipe is
 * a child of the session's process, §7), with the daemon's own and its
 * latest read of the current login. */
function runLoginFields(daemon: Daemon, conn: Conn): RunLogins {
  const own = daemon.login.own;
  const asid = conn.peerAsid;
  return {
    ...(own !== undefined && asid !== undefined
      ? { session_login: { bootsessionuuid: own.bootsessionuuid, asid } }
      : {}),
    ...loginFields(daemon),
  };
}

/** `context_used` for one sid: `tokens / window` of its hooks module's facts, to 2 decimals. Not in peersCompareKey: it moves with every reply, and a push of the whole list for it would follow every turn of every session; a `peers` reply reads it as of now, and any push carries it as of then. */
function withContextUsed(daemon: Daemon, sid: string): Pick<PeerInfo, "context_used"> {
  const context = daemon.sessionFacts.get(sid)?.context;
  if (context?.tokens === undefined) return {};
  return { context_used: Math.round((context.tokens / context.window) * 100) / 100 };
}

/** `kind`, `status` and `status_updated_at` for one sid, from the agents rows (Claude Code's `sessions/<pid>.json`, read by the agents poll): of the row whose status was written last when the session runs in several processes. Not in peersCompareKey for the same reason as withContextUsed: `status` flips between busy and idle with every turn, and the agents rows (ev:"agents") already push it. */
function withProcessState(
  daemon: Daemon,
  sid: string,
): Pick<PeerInfo, "kind" | "status" | "status_updated_at"> {
  let latest: AgentInfo | undefined;
  for (const agent of daemon.agentsPoller.cache.agents) {
    if (agent.sessionId !== sid) continue;
    if (latest === undefined || (agent.statusUpdatedAt ?? -1) > (latest.statusUpdatedAt ?? -1)) {
      latest = agent;
    }
  }
  if (latest === undefined) return {};
  return {
    kind: latest.kind,
    ...(latest.status !== undefined ? { status: latest.status } : {}),
    ...(latest.statusUpdatedAt !== undefined
      ? { status_updated_at: new Date(latest.statusUpdatedAt).toISOString() }
      : {}),
  };
}

/** Ask the speaker for a speech of session `sid`, with the session's peers
 * row as of now when the daemon holds it (say-command.md). */
function speakFor(daemon: Daemon, sid: string, speech: RowSpeech): void {
  const entry = daemon.sessions.get(sid);
  daemon.speaker.speak({
    ...speech,
    sessionId: sid,
    session: entry !== undefined ? peerInfoOf(daemon, entry) : undefined,
  });
}

/** `name` for one sid, from the agents rows (Daemon.sessionNames). Shared by
 * `currentPeers` and `peersCompareKey`, so a `/rename` is a change worth
 * pushing. */
function withName(daemon: Daemon, sid: string): Pick<PeerInfo, "name"> {
  const name = daemon.sessionNames.get(sid);
  return name !== undefined ? { name } : {};
}

/** The names the agents rows give, by sid: the first row of a sid that names
 * one (a sid has one row per process, and its processes share the session's
 * name). */
function sessionNamesOf(agents: readonly AgentInfo[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const agent of agents) {
    if (agent.name && !names.has(agent.sessionId)) names.set(agent.sessionId, agent.name);
  }
  return names;
}

/** `input_readiness` for one sid. */
function withReadiness(daemon: Daemon, sid: string): Pick<PeerInfo, "input_readiness"> {
  return { input_readiness: readinessOf(daemon, sid) };
}

/** The build half of a peer row: what its latest hello announced, plus the
 * stale-client warning when some client of this sid is out of date. Shared by
 * `currentPeers` and `peersCompareKey` so a stale record appearing (or being
 * cleared) is always a change worth pushing. */
function clientBuildFields(
  daemon: Daemon,
  s: SessionEntry,
): Pick<PeerInfo, "ccmsg_version" | "protocol" | "stale_client"> {
  const stale = daemon.staleClients.get(s.meta.sid);
  return {
    ...(s.ccmsgVersion ? { ccmsg_version: s.ccmsgVersion } : {}),
    ...(s.clientProtocol !== undefined ? { protocol: s.clientProtocol } : {}),
    ...(stale ? { stale_client: stale } : {}),
  };
}

/** Where send_message and peer_list read the sessions they match from: the
 * live runs of the sessions the daemon reaches, read afresh. A config dir not
 * read in time adds none, and a record that does not read adds no run, which
 * a send reports as a session that is not running: the log says that it was
 * the read. */
function peerDeps(daemon: Daemon): PeerDeps {
  return {
    runs: async () => {
      const scope = sessionScope(daemon);
      const runs = await liveRuns(scope.dirs, isProcessAlive, RUNS_SCAN_MS, {
        late: (scan) => {
          daemon.log.warn(`session runs: not read in time, left out: ${lateScanText(scan)}`);
        },
        unread: (sessionsDir, reasons) => {
          daemon.log.warn(
            `session runs: ${sessionsDir} not read whole, left out: ${reasons.join("; ")}`,
          );
        },
      });
      return runs.filter((run) => scope.has(run.configDir, run.sid));
    },
    realpath: realpathOrUndefined,
    hasModule: (sid) => daemon.sidecarRuns.liveOf(sid).length > 0,
  };
}

/** How a send's message or a notice reaches a session's conversation: the
 * session's runs as peerDeps reads them, and each run's peer socket in turn
 * behind what was sent to it before (DR-0034 §2). */
function noticeDeps(daemon: Daemon): NoticeDeps {
  return {
    ...peerDeps(daemon),
    readiness: (sid) => readinessOf(daemon, sid),
    issueMid: daemon.issueDirectMid,
    deliver: (run, frame) => daemon.peerInjector.deliver(run.configDir, run.sid, frame, run.pid),
    inOrder: daemon.sendOrder,
    log: (line) => daemon.log.info(line),
  };
}

/** What a send needs besides a notice's: sending to a subagent or teammate
 * through the session's module (DR-0039 §3). What Claude Code said of a send
 * it did not deliver goes to the log, not to the sender's model. */
function sendMessageDeps(daemon: Daemon): SendMessageDeps {
  return {
    ...noticeDeps(daemon),
    sendToAgent: async (sid, agentId, text, from) => {
      const { tries, ...outcome } = await agentSend(
        { sid, agentId, text, from },
        agentSendDeps(daemon),
      );
      daemon.log.info(
        `agent-send -> ${sid} ${agentId}: ${outcome.outcome}` +
          (outcome.outcome === "not_delivered" ? ` (${outcome.reason})` : "") +
          ` tries=[${triesText(tries)}]`,
      );
      return outcome;
    },
  };
}

/** How an agent send or wake asks the session's modules. */
function agentSendDeps(daemon: Daemon): AgentSendDeps {
  return {
    ...productionSidecarDeps(daemon.sidecarReplies),
    deadlineMs: AGENT_SEND_DEADLINE_MS,
    runs: daemon.sidecarRuns,
    isRunning: (running) => daemon.sessions.has(running),
  };
}

/** The tries of an agent send or wake, for the log. */
function triesText(tries: readonly AgentSendTry[]): string {
  return tries
    .map(
      (t) =>
        `${t.id} ${t.to} ${t.result}` +
        (t.message !== undefined ? ` ${JSON.stringify(t.message)}` : ""),
    )
    .join(", ");
}

/** How a wake reaches a session's conversation: the session's runs as
 * peerDeps reads them, each run's peer socket written bare, in turn with
 * what was sent to it before. */
function wakeDeps(daemon: Daemon): WakeDeps {
  return {
    ...peerDeps(daemon),
    deliverBare: (run, text) =>
      daemon.peerInjector.deliverBare(run.configDir, run.sid, text, run.pid),
    inOrder: daemon.sendOrder,
    log: (line) => daemon.log.info(line),
  };
}

/** The `.claude*` dirs of the daemon's HOME (detectConfigDirs), read anew on
 * each call: where it looks for a session's transcript it has no path for,
 * and the config dirs the daemon at the default state dir serves. */
function homeConfigDirs(daemon: Daemon): string[] {
  return detectConfigDirs(daemon.home);
}

/** The historical fallback of the fs reads (FsAccessOptions.virtual): the
 * daemon's HOME, and its `.claude*` dirs read anew on each lookup. */
function fsVirtualOf(daemon: Daemon): {
  home: string;
  configDirs: () => string[];
} {
  return { home: daemon.home, configDirs: () => homeConfigDirs(daemon) };
}

/** The config dirs this daemon serves (servedConfigDirs), each as a realpath
 * as the registry keeps them. */
function servedDirs(daemon: Daemon): string[] {
  return servedConfigDirs(daemon.paths.stateDir, daemon.env, daemon.home, () =>
    homeConfigDirs(daemon),
  ).flatMap((dir) => {
    const normalized = normalizeConfigDir(dir);
    return normalized !== undefined ? [normalized] : [];
  });
}

/** The sessions this daemon reaches (DR-0034 §2): every session of each
 * config dir it serves, and each session that announced its config dir to it
 * (hello) in that dir, alone. A session announcing a dir the daemon does not
 * serve says it is one of this daemon's; the sessions beside it said nothing
 * of the kind, so a daemon started for a test reaches the test's session and
 * not the ones someone is working in. Each dir as a realpath, as the registry
 * keeps them, so one dir is read once. */
export function sessionScope(daemon: Daemon): AgentsScope {
  const every = new Set(servedDirs(daemon));
  const alone = new Map<string, Set<string>>();
  for (const { configDir, meta } of daemon.sessions.values()) {
    if (configDir === undefined || every.has(configDir)) continue;
    const sids = alone.get(configDir) ?? new Set<string>();
    sids.add(meta.sid);
    alone.set(configDir, sids);
  }
  return {
    dirs: [...every, ...alone.keys()],
    has: (configDir, sid) => every.has(configDir) || alone.get(configDir)?.has(sid) === true,
  };
}

/** The config dirs in which `sid` is one of the sessions this daemon reaches:
 * where session_kill and session_env look its process up. */
function scopeDirsOf(daemon: Daemon, sid: string): string[] {
  const scope = sessionScope(daemon);
  return scope.dirs.filter((dir) => scope.has(dir, sid));
}

/** The subset of currentPeers() compared to decide whether anything worth a push now actually changed. `last_activity_at` is compared apart (peersActivityKey): a working session moves it with every row that goes into its conversation, several a second in a turn, and a push of every row's would send the whole list that often to every tab. `connected_at` stays in: it's stable across re-hellos for the same still-open sid (registerSession never touches it) and only differs across a genuine full-disconnect-then-rejoin. */
function peersCompareKey(daemon: Daemon): string {
  return JSON.stringify(
    [...daemon.sessions.values()].map((s) => {
      // `stale_client.last_seen` is deliberately dropped here: a refused client retries every few seconds, and comparing its timestamp would turn one stale process into an endless push loop. Whether a warning is showing, and what it says, is what a client re-renders on — the exact instant of the last attempt only has to be right in a `peers` reply, which reads it live.
      const { stale_client: stale, ...build } = clientBuildFields(daemon, s);
      return {
        ...s.meta,
        ...withName(daemon, s.meta.sid),
        connected_at: s.connectedAt,
        // Transcript-derived (the live fold, the whole read) and the module's facts, so these change without any registry mutation: the fold's onChange, the read landing and the facts arriving are what re-enter maybeBroadcastPeers for them, and these fields are what stop that re-entry from being a no-op push.
        ...withUserInput(daemon, s.meta.sid),
        ...withModelEffort(daemon, s.meta.sid),
        ...withReadiness(daemon, s.meta.sid),
        ...withTerminal(daemon, s.meta.sid),
        ...withLogin(daemon, s.meta.sid),
        ...build,
        ...(stale ? { stale_client: { version: stale.version, protocol: stale.protocol } } : {}),
      };
    }),
  );
}

/** The sessions' `last_activity_at`, compared apart from peersCompareKey (maybeBroadcastPeers). */
function peersActivityKey(daemon: Daemon): string {
  return JSON.stringify(
    [...daemon.sessions.values()].map((s) => [s.meta.sid, s.lastActivityAt ?? null]),
  );
}

/** Push the current prompt-cache snapshot to one connection. Sent as the full
 * per-sid set (not just the request that arrived) so this same call serves
 * both the live update and a fresh subscriber's catch-up — see
 * LlmRequestsStreamEvent for why the catch-up matters. */
function sendLlmRequests(daemon: Daemon, conn: Conn): void {
  send(conn, { ev: "llm_requests", requests: daemon.llmRequests.snapshot() });
}

/** Relay one gateway request event to every user-role subscriber (webui-only,
 * same posture as ev:"peers"). Unconditional: unlike peers, each event moves a
 * countdown's start instant, so there is no "unchanged" case to suppress. */
function broadcastLlmRequests(daemon: Daemon): void {
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") sendLlmRequests(daemon, sub);
  }
}

/** Push the unread says to one connection (ev:"say_unread"): the full set,
 * so the same call serves a fresh subscriber's catch-up and the live
 * update. */
function sendSayUnread(daemon: Daemon, conn: Conn): void {
  send(conn, sayUnreadEvent(daemon));
  send(conn, { ev: "agent_says", says: agentSays(daemon.sayUnread) });
}

/** The ev:"say_unread" of now. */
function sayUnreadEvent(daemon: Daemon): SayUnreadStreamEvent {
  return { ev: "say_unread", says: unreadSays(daemon.sayUnread) };
}

/** Push the unread says to every user-role subscriber when they moved.
 * Never to a session: see SayUnreadStreamEvent. Not while shutting down:
 * closing the folds empties the set, which the tabs would show until the
 * next daemon sends its own. */
function broadcastSayUnread(daemon: Daemon): void {
  if (daemon.shuttingDown) return;
  const event = sayUnreadEvent(daemon);
  const key = JSON.stringify(event);
  if (key !== daemon.sayUnreadSnapshot) {
    daemon.sayUnreadSnapshot = key;
    for (const sub of daemon.subscribers) {
      if (sub.identity?.role === "user") send(sub, event);
    }
  }
  const ofAgents = agentSays(daemon.sayUnread);
  const agentKey = JSON.stringify(ofAgents);
  if (agentKey === daemon.agentSaysSnapshot) return;
  daemon.agentSaysSnapshot = agentKey;
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, { ev: "agent_says", says: ofAgents });
  }
}

/** Remove `<stateDir>/permit-requests.json`, where the daemon kept the
 * requests for permission before the transcripts became where they are
 * (DR-0040 §4): nothing reads it, and it holds the commands agents asked to
 * run. Once, at the start; said in the log when there was one. */
export async function removeRequestRecordsFile(daemon: Daemon): Promise<void> {
  const file = path.join(daemon.paths.stateDir, "permit-requests.json");
  try {
    await fs.promises.rm(file);
    daemon.log.info(`permit-requests: removed ${file}`);
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ENOENT") return;
    daemon.log.warn(`permit-requests: ${file}: ${errorText(e)}`);
  }
}

/** The sessions whose process is running now, by one listing of the
 * served config dirs (`claude agents --json`), or null when the listing
 * found none (it could not list, or nothing runs). */
async function runningSessions(daemon: Daemon): Promise<Set<string> | null> {
  const poll = await pollAgents(sessionScope(daemon), daemon.log);
  if (poll.agents.length === 0) return null;
  return new Set(poll.agents.map((agent) => agent.sessionId));
}

/** Drop the person's state (the says read, the requests for permission read,
 * granted and applied) of the sessions that are not live, at the start
 * (DR-0045 §7, DR-0040 §4): a session whose process `running` does not list.
 * Nothing is dropped when `running` lists none (null). A transcript stays
 * for as long as Claude Code keeps it, so its being there tells nothing. */
export async function pruneNotificationState(
  daemon: Daemon,
  running: () => Promise<ReadonlySet<string> | null> = () => runningSessions(daemon),
): Promise<void> {
  let live: ReadonlySet<string> | null;
  try {
    live = await running();
  } catch (e) {
    daemon.log.warn(
      `notification state: the running sessions could not be listed: ${errorText(e)}`,
    );
    return;
  }
  if (live === null) return;
  const sids = new Set([
    ...daemon.sayUnread.read.sessions(),
    ...permitStateSessions(daemon.permits),
  ]);
  const gone = new Set([...sids].filter((sid) => !live.has(sid)));
  if (gone.size === 0) return;
  await dropSayReadOf(daemon.sayUnread, gone);
  await dropPermitStateOf(daemon.permits, gone);
  daemon.log.info(
    `notification state: dropped the state of ${String(gone.size)} of ${String(sids.size)} sessions not running`,
  );
  broadcastSayUnread(daemon);
  broadcastPermitState(daemon);
}

/** The refusal of a permit op naming no request the daemon finds. */
function noPermitText(sid: string, id: string): string {
  return `no permit request with id ${id} in session ${sid}`;
}

/** Push the person's state of the requests for permission to one
 * connection (ev:"permit_state"): the full state, so the same call serves a
 * fresh subscriber's catch-up and the live update. */
function sendPermitState(daemon: Daemon, conn: Conn): void {
  send(conn, permitStateEvent(daemon.permits));
}

/** Push the state of the requests for permission to every user-role
 * subscriber when it moved. Never to a session: the asking session knows it
 * asked. Not while shutting down, as broadcastSayUnread. */
function broadcastPermitState(daemon: Daemon): void {
  if (daemon.shuttingDown) return;
  const event = permitStateEvent(daemon.permits);
  const key = JSON.stringify(event);
  if (key === daemon.permitStateSnapshot) return;
  daemon.permitStateSnapshot = key;
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, event);
  }
}

/** The requests the daemon holds may have moved (a reader found some, or
 * read on): tell the tabs, and fix the rules to write for the project
 * permissions of the ones found (DR-0040 §12), telling the tabs again when
 * any were fixed. */
function permitsMoved(daemon: Daemon): void {
  broadcastPermitState(daemon);
  void fixPermitRuleSets(daemon.permits, daemon.home).then((fixed) => {
    if (fixed) broadcastPermitState(daemon);
  });
}

/** Push project `key`'s autoMode as just written to every user-role
 * subscriber (DR-0063 §7). Never to a session. */
function broadcastProjectAutoMode(
  daemon: Daemon,
  key: ProjectKey,
  project: AutoModeSections,
): void {
  if (daemon.shuttingDown) return;
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, { ev: "project_auto_mode", key, project });
  }
}

/** The project of session `sid` and its config dir, as the daemon knows
 * them (DR-0063 §7): its cwd and config dir as the agents row, else its
 * hello, says. Undefined when no cwd is known, or the one known names no
 * project (a hello that named none is an empty cwd). */
async function sessionProjectOf(
  daemon: Daemon,
  sid: string,
): Promise<(ProjectPlace & { configDir: string | undefined }) | undefined> {
  const agent = daemon.agentsPoller.cache.agents.find((a) => a.sessionId === sid);
  const entry = daemon.sessions.get(sid);
  const cwd = agent?.cwd ?? entry?.meta.cwd;
  if (cwd === undefined || cwd === "") return undefined;
  const place = await projectOf(cwd);
  if (place === undefined) return undefined;
  return { ...place, configDir: agent?.config_dir ?? entry?.configDir };
}

/** Push every session's bookmarks to every user-role subscriber (DR-0058).
 * Never to a session: a bookmark is the person's. */
function broadcastBookmarks(daemon: Daemon): void {
  if (daemon.shuttingDown) return;
  const event = bookmarksEvent(daemon.bookmarks);
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, event);
  }
}

/** Both of a one-shot read's readers, given each line in turn. */
function bothReaders(a: OneShotLineReader, b: OneShotLineReader): OneShotLineReader {
  return {
    take(line) {
      a.take(line);
      b.take(line);
    },
    done() {
      a.done();
      b.done();
    },
  };
}

/** The request for permission `id` of session `sid`: the one the daemon
 * holds, or, when it holds none of the session's yet (its Timeline was not
 * opened since the daemon started), the one the whole read of the session's
 * transcripts finds. Undefined when there is none. */
async function permitOf(daemon: Daemon, sid: string, id: string): Promise<SeenPermit | undefined> {
  const held = findPermit(daemon.permits, sid, id);
  if (held !== undefined) return held;
  const resolved = await resolveTranscript(daemon.sessions, sid, {
    virtualConfigDirs: () => homeConfigDirs(daemon),
  });
  if (!resolved.ok) return undefined;
  await permitList(daemon.permits, sid, sessionSweep(resolved.file), () => permitsMoved(daemon));
  return findPermit(daemon.permits, sid, id);
}

/** Tell every user-role subscriber that a bash mode command ended in `sid`
 * (DR-0040 §11). Never to a session, as ev:"permit_state". */
function broadcastBashCommandEnded(daemon: Daemon, sid: string, command: string): void {
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, { ev: "bash_command_ended", sid, command });
  }
}

/** Push one status report to every user-role subscriber. Unsolicited, like
 * ev:"llm_requests": the report only ever changes because the daemon just
 * re-read it, and the screens that draw it (the header badge, the service
 * strip) are host-wide rather than tied to whoever asked. */
export function broadcastLlmStatus(daemon: Daemon, report: LlmStatusReport): void {
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, { ev: "llm_status", report });
  }
}

/** Push the Claude Code version the daemon just read to every user-role
 * subscriber (DR-0043 §8): every tab shows it at once, not only the one that
 * asked for the update. Never to a session. */
function broadcastClaudeVersion(daemon: Daemon, observed: ClaudeVersion): void {
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, { ev: "claude_version", ...observed });
  }
}

/** The daemon's LoginWatch over `own` and `readGuiAsid` (DR-0074 §8, §9):
 * each read that differs from the one before is logged and pushed to the
 * webui. `daemonOf` gives the daemon the watch belongs to, which createDaemon
 * makes with it. A test gives a read of its own. */
export function createLoginWatch(
  daemonOf: () => Daemon,
  own: LoginIdentity | undefined,
  readGuiAsid: () => Promise<GuiAsidRead>,
): LoginWatch {
  return new LoginWatch({
    own,
    readGuiAsid,
    changed: (current) => broadcastCurrentLogin(daemonOf(), current),
    log: { info: (msg) => daemonOf().log.info(msg) },
  });
}

/** Push the daemon's new read of the current login to every user-role
 * subscriber (DR-0074 §9, §12), and on every hooks module's pipe the daemon
 * took a name on, whose module decides its note from it (§18). Nothing goes
 * into a conversation from here (§16). */
function broadcastCurrentLogin(daemon: Daemon, current: CurrentLoginRead): void {
  const event = {
    ev: "current_login",
    ...(current !== undefined ? { current_login: current } : {}),
  } as const;
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, event);
  }
  for (const conn of daemon.connections) {
    if (conn.moduleRun !== undefined) writeOnPipe(daemon, conn, wireLine(event));
  }
}

/** Wire the webhook-driven re-read to the configured endpoint, or leave it
 * off when there is none. Not a refresh: the gateway refreshes its own
 * sources on the same 529 it reported (gateway DR-0021 §5), so asking it to
 * refresh again would only make this read wait on status pages that are
 * already being fetched. */
export function createStatusRefresher(daemon: Daemon): LlmStatusRefresher | null {
  const statusUrl = daemon.config.llm_status_url;
  if (!statusUrl) return null;
  return new LlmStatusRefresher({
    fetch: () => fetchLlmStatus(statusUrl),
    onReport: (report) => broadcastLlmStatus(daemon, report),
    onError: (msg) => daemon.log.info(`llm status re-read after upstream failure failed: ${msg}`),
  });
}

/** An item of any kind whose `status` is 529, read alone. */
const UpstreamOverloadSchema = v.object({ status: v.literal(529) });

/** True for an event reporting the one upstream failure that means "this
 * provider is refusing traffic right now" (gateway DR-0021 §2: 401/403/429 are
 * credential problems and general 5xx can be synthesized by a relay). Read off
 * the raw item rather than the parsed one: an event whose client sent no
 * session id is dropped by the parser but is just as good a signal that the
 * upstream is failing. */
function reportsUpstreamOverload(item: JsonValue): boolean {
  return parseWith(UpstreamOverloadSchema, item).ok;
}

/** Fold a posted batch of gateway request events into the cache and push the
 * result. Called from the webhook handler; exported for the tests that drive
 * the fold without an HTTP layer.
 *
 * Out-of-order and duplicate deliveries need no special handling here: two
 * gateway processes (stable and unstable) may both report the same call, and
 * the cache already ignores an event that is not newer than what that series
 * holds. One broadcast per batch, not per event — a batch is one observation
 * of the world as far as a subscriber is concerned. */
export function recordLlmRequests(daemon: Daemon, items: readonly JsonValue[], log: Logger): void {
  let accepted = 0;
  let dropped = 0;
  // Independent of whether the events parse: an outage is exactly the moment
  // the status report changes, and it is the one change no client can
  // anticipate. The refresher collapses the burst.
  if (items.some(reportsUpstreamOverload)) daemon.llmStatusRefresher?.trigger();
  for (const item of items) {
    // Event kinds ccmsg has no use for travel in the same batch (the gateway's
    // `response`, `keepalive_paused` and `cache_keepalive`, llm-events.ts
    // IgnoredGatewayItemSchema). Skipping them silently is the point:
    // they are well-formed events this daemon simply does not consume, and
    // counting them as dropped would log a line per batch about nothing.
    if (isIgnoredGatewayItem(item)) continue;
    const info = parseLlmRequestEvent(item);
    if (!info) {
      dropped += 1;
      continue;
    }
    daemon.llmRequests.record(info);
    accepted += 1;
  }
  if (dropped > 0) {
    // Not an error for the sender to retry — an event with no usable session
    // id or timestamp is one ccmsg can never place, however many times it
    // arrives. Logged so a gateway change that breaks the schema is visible.
    log.info(`webhook llm-gateway: dropped ${dropped} unusable event(s)`);
  }
  if (accepted > 0) broadcastLlmRequests(daemon);
}

/** Read each configured webhook's token and pair it with its handler. A source
 * whose token file cannot be read is left out entirely rather than registered
 * with an empty token — an unreadable secret must fail closed (404), never
 * open. */
function buildWebhookSources(daemon: Daemon, log: Logger): Map<string, WebhookSource> {
  const sources = new Map<string, WebhookSource>();
  const configured = daemon.config.webhooks;
  if (!configured) return sources;
  for (const [source, entry] of Object.entries(configured)) {
    let token: string;
    try {
      token = fs.readFileSync(entry.token_file, "utf-8").trim();
    } catch (e) {
      log.error(`webhook ${source}: token file unreadable (${String(e)}); endpoint disabled`);
      continue;
    }
    if (token === "") {
      log.error(`webhook ${source}: token file is empty; endpoint disabled`);
      continue;
    }
    if (source !== "llm-gateway") {
      // Configured but nothing here knows what to do with its payloads.
      log.error(`webhook ${source}: no handler for this source; endpoint disabled`);
      continue;
    }
    sources.set(source, {
      token,
      handle: (items) => recordLlmRequests(daemon, items, log),
    });
    log.info(`webhook ${source}: enabled`);
  }
  return sources;
}

/** How long the `last_activity_at`s that moved alone wait for their push (DR-0053 §5). Every activity in the window goes in the one push, so a tab gets at most one push of the list per window however many sessions work, and holds a value at most this much behind the daemon's. 5 s is half the Sessions list's 10 s redraw of the idle time (SessionList's TICK_MS): the time shown is behind by no more than one redraw. */
export const PEERS_ACTIVITY_PUSH_MS = 5_000;

/** Push ev:"peers" (user-role subscribers only, DR-0009-agents' precedent for webui-only push events) to every subscriber, when what the tabs hold differs from the daemon's. Called on the events that can change it (a registration or a hello's change, a session forgotten, a name, a fold or the transcript read or the module's facts moving a value, a session's activity), so it stays event-driven, unlike the agents poller: the one timer it sets is armed by an activity and fires once.
 *
 * A change of peersCompareKey is pushed at once; a hello re-send with an unchanged location/transcript_path pushes nothing (docs/issue/archive/2026-07-12-peers-live-update-protocol.md). A change of `last_activity_at` alone (peersActivityKey) is pushed when the window (`afterActivityWindow`) that the first such change opened has passed, together with all that came in between, unless `activity` is "now" (the transcript read landing: the values the reader waits for). Any push carries every row as it is then, so it also takes the activities waiting (DR-0053 §5). */
function maybeBroadcastPeers(daemon: Daemon, activity: "now" | "batched" = "batched"): void {
  const key = peersCompareKey(daemon);
  const activityKey = peersActivityKey(daemon);
  const changed = key !== daemon.peersSnapshot;
  const activityChanged = activityKey !== daemon.peersActivitySnapshot;
  if (!changed && !activityChanged) return;
  // The rows moved: the sessions are saved once they settle (DR-0082 §1).
  daemon.sessionSaver.note(daemon.sessions.keys());
  if (!changed && activity === "batched") {
    if (daemon.peersActivityPush === null && !daemon.shuttingDown) {
      daemon.peersActivityPush = daemon.afterActivityWindow(() => {
        daemon.peersActivityPush = null;
        maybeBroadcastPeers(daemon, "now");
      });
    }
    return;
  }
  daemon.peersSnapshot = key;
  daemon.peersActivitySnapshot = activityKey;
  if (daemon.peersActivityPush !== null) {
    daemon.peersActivityPush.cancel();
    daemon.peersActivityPush = null;
  }
  const peers = currentPeers(daemon);
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, { ev: "peers", peers });
  }
}

/** Push ev:"session_errors" when the list actually differs from the last one
 * sent — a transcript event that leaves the error state alone (the common
 * case, since every appended line is examined) must not produce a push. */
function broadcastSessionErrors(daemon: Daemon): void {
  const errors = sessionErrorEntries(daemon.sessionErrors);
  const key = JSON.stringify(errors);
  if (key === daemon.sessionErrorsSnapshot) return;
  daemon.sessionErrorsSnapshot = key;
  for (const sub of daemon.subscribers) {
    if (sub.identity?.role === "user") send(sub, { ev: "session_errors", errors });
  }
}

/** The link state `ping` reports: whether a recovery could wake anything, and
 * what the daemon currently believes about the host's connectivity. */
function networkState(daemon: Daemon): PingResponse["network"] {
  const watch = daemon.networkWatch;
  if (!watch?.enabled) return "off";
  if (watch.online === undefined) return "unknown";
  return watch.online ? "online" : "offline";
}

/** Poke every session that is stopped on an API error, once per stall, after
 * the host comes back online (DR-0039 §9): the wake goes into the session's
 * conversation the way a notice does, which starts the stalled session's next
 * turn. A stall is counted as woken from the moment its wake is asked for, so
 * a link that flaps while it is on its way does not send a second; a wake
 * that did not arrive is uncounted again, and a later recovery can still wake
 * that stall. Returns once every wake has come to its outcome. */
export async function wakeStalledSessions(daemon: Daemon): Promise<void> {
  const wakes = wakesForOnline(daemon.sessionWake, sessionErrorEntries(daemon.sessionErrors));
  const results = await Promise.all(
    wakes.map(async (wake) => {
      recordWoken(daemon.sessionWake, wake);
      const result = await sendNotice(
        { from: DIRECT_DELIVERY_DAEMON_SENDER, sid: wake.sid, text: wake.text },
        noticeDeps(daemon),
      );
      if (result.outcome === "not_delivered") forgetWoken(daemon.sessionWake, wake);
      return result;
    }),
  );
  for (const result of results) {
    daemon.log.info(
      `network online: wake ${result.sid}: ${result.outcome}` +
        (result.outcome === "not_delivered" ? ` (${result.reason})` : ""),
    );
  }
}

// --- request dispatch ------------------------------------------------------

// fs_list/fs_read/fs_read_external/transcript_read require hello too
// (DR-0008 / DR-0024 / DR-0009): the
// containment/lookup check itself doesn't depend on the *caller's* identity —
// it only cares about the target sid's registered state. Requiring hello here
// is defense in depth: it keeps every op that touches session state on one
// uniform "must identify first" rule rather than special-casing these as the
// sole unauthenticated readers of another session's filesystem/transcript.
const IDENTITY_OPS: ReadonlySet<RequestOp> = new Set<RequestOp>([
  "send_message",
  "peer_list",
  "user_message",
  "say_read",
  "notification_list",
  "bookmark_set",
  "bookmark_rows",
  "gone_sessions",
  "gone_session_remove",
  "prompt_rows",
  "permit_request",
  "comment_reply",
  "permit_read",
  "permit_attachment_read",
  "permit_settings_read",
  "permit_permission_apply",
  "permit_dismiss",
  "permit_grant",
  "subscribe",
  "notify",
  "dir_tree",
  "session_launch",
  "session_kill",
  "watch_user_abort",
  "session_restart",
  "session_rename",
  "user_prompt",
  "request_override",
  "turn_abort",
  "secret_put",
  "secret_take",
  "secret_discard",
  "secret_status",
  "userscript_read",
  "userscript_write",
  "userscript_load",
  "userscript_delete",
  "project_auto_mode_read",
  "project_auto_mode_write",
  "auto_mode_defaults_read",
  "sidecar_reply",
  "session_facts",
  "session_launcher_config",
  "session_runs_as",
  "fs_list",
  "fs_read",
  "fs_read_external",
  "fs_list_workspace",
  "fs_read_workspace",
  "fs_create",
  "fs_delete",
  "fs_edit",
  "fs_stat_batch",
  "fs_find",
  "transcript_read",
  "session_search",
  "fork_origin",
  "session_dump_file",
  "session_dump_adjust",
  "agy_response_read",
  "agy_step_output_read",
  "agents",
  "transcript_subscribe",
  "transcript_unsubscribe",
  "transcript_push",
  "event_samples",
  "client_trace",
  "session_status",
  "session_status_subscribe",
  "session_status_unsubscribe",
  "session_errors",
  "translate",
]);

/** One `client_trace` batch covers one tail delivery, which has three boundaries.
 * The margin absorbs future points without letting a client append unbounded
 * lines to trace.jsonl. */
const CLIENT_TRACE_MAX_POINTS = 8;

/** How a transport reads a hello: the hello as the client sent it, or what
 * the transport makes of it (the WebSocket pins every hello to the user role,
 * http.ts). */
export type HelloReading = (hello: HelloRequest) => HelloRequest;

/** Start handling one request line. Requests of the same connection run
 * concurrently: a reply carries the `request_id` of the request it answers
 * (see RequestEnvelope), so a client settles it by id and an op that awaits IO
 * does not hold back the cheap ops queued behind it. Each request swallows
 * its own failure so one rejected op cannot take down the connection. */
export function handleRequest(
  daemon: Daemon,
  conn: Conn,
  line: string,
  readHello: HelloReading = (hello) => hello,
): void {
  void handleOneRequest(daemon, conn, line, readHello).catch((e: unknown) => {
    daemon.log.error(`request handling failed: ${String(e)}`);
  });
}

/** Refuse a hello because the shutdown has begun (DR-0002 §4), whatever its
 * major: a client that sent this daemon a shutdown reconnects once the
 * socket stops answering, but stops waiting for that after a few seconds
 * while a shutdown can wait far longer (launches, agy runs). Refused, it
 * waits for this daemon to exit instead of using it. */
function refuseShuttingDownHello(
  daemon: Daemon,
  conn: Conn,
  sender: Pick<HelloRequest, "role" | "sid">,
): void {
  const who =
    sender.role === "user"
      ? "user"
      : sender.sid !== undefined && sender.sid !== ""
        ? sender.sid
        : "a session that named no sid";
  daemon.log.info(`hello from ${who} refused: the daemon is shutting down`);
  sendErr(
    conn,
    ErrorCode.daemon_shutting_down,
    "the daemon is shutting down; run the command again once it has exited",
  );
}

async function handleOneRequest(
  daemon: Daemon,
  conn: Conn,
  line: string,
  readHello: HelloReading,
): Promise<void> {
  // Bytes that arrived before the disconnect but are read after it. Their
  // replies would be discarded (send() no-ops), but their registry writes
  // would not: hello would resurrect a session entry for a socket nobody
  // holds, and the subscribe ops would install watches with no reader.
  // Dropping the request is the same outcome as the bytes never arriving. A
  // request already running when the disconnect lands is cleaned up after
  // dispatch instead (see the end of this function).
  if (!daemon.connections.has(conn)) return;
  // The line is read once per layer (DR-0038): its frame, then its request.
  // A line whose frame reads is answered under its request_id even when its
  // request does not read, so the asker is settled; a line whose frame does
  // not read names no request, and its reply carries no id.
  const read = readRequest(line);
  if (read.kind === "other_major_hello") {
    const { hello } = read;
    // The shutdown is answered first: the client of another major that
    // replaces this daemon (it read the version by ping) waits for its exit.
    activeRequest.run({ conn, requestId: hello.request_id }, () =>
      daemon.shuttingDown
        ? refuseShuttingDownHello(daemon, conn, otherMajorSender(hello, readHello))
        : refuseOtherMajor(daemon, conn, hello, readHello),
    );
    return;
  }
  if (read.kind !== "request") {
    // The refusal goes to a client that may only log it somewhere nobody
    // looks (a session's hooks module, a browser console), so it is logged
    // here too, under the connection it came on.
    const why = clipRefusal(read.failure.summary);
    const id = conn.identity;
    const from = id === null ? "a connection without hello" : id.role === "user" ? "user" : id.sid;
    if (read.kind === "invalid_frame") {
      daemon.log.warn(`request from ${from} refused: ${why}`);
      sendErr(conn, ErrorCode.bad_request, why);
      return;
    }
    const { request_id: requestId, op } = read.frame;
    daemon.log.warn(`request ${logToken(op) ?? "?"} from ${from} refused: ${why}`);
    const older = olderModuleText(conn);
    activeRequest.run({ conn, requestId }, () =>
      sendErr(conn, ErrorCode.invalid_args, older === undefined ? why : `${why}。${older}`),
    );
    return;
  }
  const request = read.request;
  await activeRequest.run({ conn, requestId: request.request_id }, async () => {
    const req =
      request.op === "hello" ? { ...readHello(request), request_id: request.request_id } : request;
    if (req.op === "hello" && daemon.shuttingDown) {
      refuseShuttingDownHello(daemon, conn, req);
      return;
    }
    if (IDENTITY_OPS.has(req.op) && conn.identity === null) {
      sendErr(conn, ErrorCode.hello_required, `op '${req.op}' requires hello first`);
      return;
    }
    try {
      await dispatch(daemon, conn, req);
    } catch (e) {
      daemon.log.error(`op '${req.op}' failed: ${String(e)}`);
      sendErr(conn, "internal", String(e));
    }
  });
  // A request that started before the disconnect but finished after it can
  // still have written to the registries (hello registering a session,
  // subscribe installing a watch) — the entry guard above only sees requests
  // that arrived late. Repeat the teardown: it is idempotent, and this is the
  // only place that knows the op is now done touching them.
  if (!daemon.connections.has(conn)) removeConn(daemon, conn);
  // The single choke point for "this sid did something" (DR-0053 §3): a request of the session's own work (ACTIVITY_OPS) moves its last activity once it is done. The push that carries it waits (maybeBroadcastPeers).
  const id = conn.identity;
  if (id && id.role === "session" && ACTIVITY_OPS.has(request.op)) {
    if (movedActivity(daemon, id.sid, nowIso())) maybeBroadcastPeers(daemon);
  }
}

/** Move session `sid`'s last activity (DR-0053 §3) to `at` when that is later
 * than what it holds, answering whether it moved. Never back: a time read off
 * the transcript can be ahead of this daemon's clock. The push that carries a
 * move is the caller's (maybeBroadcastPeers). */
function movedActivity(daemon: Daemon, sid: string, at: string): boolean {
  const entry = daemon.sessions.get(sid);
  if (entry === undefined || !isLater(at, entry.lastActivityAt)) return false;
  entry.lastActivityAt = at;
  return true;
}

/** What a session's hello says of the session (role "session"), as the
 * daemon adopts it: the sid checked to be a session id, the config dir, the
 * transcript and the location read; or why the hello is refused. `took`
 * gets how long each read took. A hello on daemon.sock and a module's
 * module_hello read the session the same way. */
async function sessionIdentityOf(
  daemon: Daemon,
  req: Pick<
    HelloRequest,
    "sid" | "cwd" | "transcript_path" | "repo_root" | "branch" | "config_dir"
  >,
  took: HelloReads & { locationReads: LocationRead[] },
): Promise<SessionIdentity | string> {
  const { locationReads } = took;
  // A session is named by its Claude Code session id (a UUID). The sid
  // ends up in places other programs read — the session's state file, the
  // `from` of the envelope a recipient answers by — so
  // nothing else is taken as one.
  if (!req.sid || !isSessionIdShape(req.sid)) {
    return "session hello requires sid: a Claude Code session id (lowercase UUID)";
  }
  // The config dir is not validated beyond "absolute path, canonically
  // spelled": the value is compared with another session's announcement
  // and searched for this sid's own `projects/<project>/<sid>.jsonl`, the
  // shape an announced transcript_path is pinned to as well, and a
  // session that lies about it can at most mislabel its own view of who
  // is natively reachable.
  const configDir = normalizeConfigDir(req.config_dir);
  // Announced-and-validated path, else the session's own
  // projects/<sid>.jsonl found on disk, under the config dir the session
  // names first and the detected ones after it (DR-0009 §7): a session's
  // hello names no transcript (nothing tells the hooks module its path,
  // DR-0039 Consequences), its transcript is in its own config dir, and
  // that dir need not be one of `~/.claude*`.
  //
  // Design rationale: a hello that announces none keeps the path already
  // adopted for this sid (registerSession keeps it too) without searching
  // again. The search reads `projects/` of the config dirs until it finds
  // the file, and a session hellos again often (its module's name on every
  // pipe it opens, the CLI's hello with every command run in it).
  const adopted =
    req.transcript_path === undefined
      ? daemon.sessions.get(req.sid)?.meta.transcript_path
      : undefined;
  let lap = performance.now();
  const transcriptPath =
    adopted ??
    (await adoptTranscriptPath(req.sid, req.transcript_path, () =>
      configDir !== undefined ? [configDir, ...homeConfigDirs(daemon)] : homeConfigDirs(daemon),
    ));
  took.transcript = performance.now() - lap;
  lap = performance.now();
  // A session names its own cwd, so the spelling is whatever its shell
  // had (`/tmp/x` where the real directory is `/private/tmp/x`).
  // `repo_root` is realpath'd by validateRepoRoot before adoption, and
  // every containment check downstream compares against realpath'd
  // roots — so canonicalize cwd at adoption too, and the two halves of
  // `repo_root ?? cwd` stop disagreeing about how a path is spelled.
  // This matters most for sessions that never announce a repo_root:
  // there the raw cwd *is* the containment root the webui hands back to
  // the daemon. Unresolvable cwd keeps its literal spelling (fail-open,
  // same as before) and resolveRoot rejects it later as it always did.
  // Empty stays empty — that is the hello saying it cannot name the
  // session's location (DR-0003 §3 「所在の正本」), and realpath would
  // answer it with this daemon process's own working directory.
  const cwd = req.cwd ? await realpathOrSelf(req.cwd) : "";
  took.cwd = performance.now() - lap;
  lap = performance.now();
  const repoRoot = await validateRepoRoot(cwd, req.repo_root, daemon.home);
  took.repoRoot = performance.now() - lap;
  lap = performance.now();
  // vcs and repository are never announced: a hello that names a cwd
  // always derives them (a few small file reads, no spawn).
  // vcs.branch is the one part a hello also names: the announced branch
  // wins there, as it is the only source of a jj bookmark.
  // Fail-open: unresolvable stays absent and hello proceeds regardless.
  const derived = await deriveLocation(cwd, timedLocationIo(locationReads));
  took.location = performance.now() - lap;
  const vcs = derived.vcs && req.branch ? { ...derived.vcs, branch: req.branch } : derived.vcs;
  return {
    role: "session",
    sid: req.sid,
    cwd,
    ...(vcs ? { vcs } : {}),
    ...(derived.repository ? { repository: derived.repository } : {}),
    ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
    ...(repoRoot ? { repo_root: repoRoot } : {}),
    ...(configDir ? { config_dir: configDir } : {}),
  };
}

/** The requests by which a session works, which move its `last_activity_at` to when they are done (DR-0053 §3): what its agent asks of ccmsg (a message, a notice, the peers to send to, a launch, a request for permission). Each of these is a row of the session's transcript too. The rows going into its conversation (`transcript_push`) move it otherwise: the main thread's by their own times as the transcript's reading folds them (session-activity.ts), so the rows a restart writes beside the conversation do not count, and an agent's (in a file of its own) by the push's time (the `transcript_push` case). The rest is not the session working: a hello is a client connecting, `module_hello` and `sidecar_reply` are a session's hooks module naming its run (again whenever the daemon starts) and answering what the daemon asked, `session_facts` is what the module knows (also sent when a person changes an override from the webui), and the reads (ping, peers, read, ...) change nothing.
 *
 * Design rationale: a list of what counts rather than of what does not, so an op added later moves no one's idle time until it is put here. */
const ACTIVITY_OPS: ReadonlySet<RequestOp> = new Set<RequestOp>([
  "send_message",
  "notify",
  "peer_list",
  "session_tool",
  "agy_run",
  "agy_status",
  "agy_abort",
  "permit_request",
  "comment_reply",
]);

/** The longest account of a refused request's fields that goes into a reply
 * or the log. A failure quotes the value it refused, and that value is the
 * sender's: as large as the sender likes. */
const REFUSAL_MAX_CHARS = 400;

/** What a refusal of an op whose arguments do not read adds for a session
 * whose connection named an older minor of the daemon's major (DR-0002 §4):
 * the op is most likely in the shape of that module's version, which the
 * daemon does not take, and a newer module is what makes it work. Undefined
 * for any other connection. */
function olderModuleText(conn: Conn): string | undefined {
  const named = conn.identity?.role === "session" ? conn.sessionProtocol : undefined;
  if (
    named === undefined ||
    named.major !== PROTOCOL_VERSION.major ||
    named.minor >= PROTOCOL_VERSION.minor
  ) {
    return undefined;
  }
  return (
    `この module は daemon より古い版 (protocol ${formatProtocol(named)}、daemon は ${formatProtocol(PROTOCOL_VERSION)}) なので、引数の形が合わない。` +
    "/reload-plugins かセッションの再起動で module を新しくする"
  );
}

function clipRefusal(summary: string): string {
  return summary.length <= REFUSAL_MAX_CHARS
    ? summary
    : `${summary.slice(0, REFUSAL_MAX_CHARS)}… (${summary.length - REFUSAL_MAX_CHARS} more characters)`;
}

/** A module's pipe names its run (module_hello, DR-0071 §3–§4): the session
 * is the one the pipe's parent process runs, as its `sessions/<pid>.json`
 * says; a name that does not match it is refused as `unknown_peer`. Taken,
 * the connection hellos as the session (with where the name says it is) and
 * holds the run's name until it closes. Named again on the same connection
 * (the session's id changed: /clear, /resume), the same process is read
 * again: the pid is read once per connection, its file at every name.
 *
 * The parent's file is looked for in the config dirs the daemon reaches, and
 * in the dir the name gives: a session's hello on daemon.sock adds its own
 * dir to the reach (sessionScope), and so does this name, so it is not
 * refused for coming before its session's first hello (`ccmsg sidecar
 * begin`, which starts beside it). Only the session the parent's own record
 * names is taken, wherever it was found. */
async function nameModuleRun(
  daemon: Daemon,
  conn: Conn,
  req: Extract<Request, { op: "module_hello" }>,
): Promise<void> {
  const pid = conn.peerPid?.();
  if (pid === undefined) {
    sendErr(
      conn,
      ErrorCode.unknown_peer,
      "the process at the other end of the socket cannot be told",
    );
    return;
  }
  const harness = parentPid(pid);
  if (harness === undefined) {
    sendErr(conn, ErrorCode.unknown_peer, `the parent of process ${String(pid)} cannot be read`);
    return;
  }
  const scope = sessionScope(daemon);
  const named = normalizeConfigDir(req.config_dir);
  // The named dir is searched whichever session its record names: a record
  // of another session than the name's is refused below as a mismatch.
  const reach: AgentsScope =
    named === undefined
      ? scope
      : {
          dirs: scope.dirs.includes(named) ? scope.dirs : [...scope.dirs, named],
          has: (configDir, sid) => configDir === named || scope.has(configDir, sid),
        };
  const session = await sessionOfProcess(reach, harness);
  if ("why" in session) {
    daemon.log.warn(`module_hello ${req.sid} refused: ${session.why}`);
    sendErr(conn, ErrorCode.unknown_peer, session.why);
    return;
  }
  if (session.sid !== req.sid) {
    const why = `process ${String(harness)} runs session ${session.sid}, not ${req.sid} (its id may have just changed: /clear, /resume)`;
    daemon.log.warn(`module_hello refused: ${why}`);
    sendErr(conn, ErrorCode.unknown_peer, why);
    return;
  }
  daemon.staleClients.delete(req.sid);
  const helloStarted = performance.now();
  const timerLate = timerLateness();
  const took: HelloReads & { locationReads: LocationRead[] } = {
    transcript: 0,
    cwd: 0,
    repoRoot: 0,
    location: 0,
    locationReads: [],
    timerLateMs: 0,
  };
  const identity = await sessionIdentityOf(
    daemon,
    {
      sid: req.sid,
      config_dir: session.configDir,
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      ...(req.repo_root !== undefined ? { repo_root: req.repo_root } : {}),
      ...(req.branch !== undefined ? { branch: req.branch } : {}),
    },
    took,
  );
  if (typeof identity === "string") {
    sendErr(conn, ErrorCode.invalid_args, identity);
    return;
  }
  // The connection may have closed while the files were read: nothing is
  // registered for a pipe nobody holds (handleOneRequest's teardown would
  // undo the identity, not the run).
  if (!daemon.connections.has(conn)) return;
  conn.identity = identity;
  registerSession(daemon, identity, readClientBuild(req));
  took.timerLateMs = timerLate();
  const slow = slowHelloText(identity.sid, performance.now() - helloStarted, took);
  if (slow !== undefined) daemon.log.warn(slow);
  const run = daemon.sidecarRuns.announce(
    conn,
    {
      sid: identity.sid,
      runId: req.run_id,
      startedAt: req.started_at,
      configDir: session.configDir,
      ...(req.hyoui_session_id !== undefined ? { hyouiSessionId: req.hyoui_session_id } : {}),
      ...(conn.peerAsid !== undefined ? { asid: conn.peerAsid } : {}),
      ...(req.ccmsg_version !== undefined ? { ccmsgVersion: req.ccmsg_version } : {}),
      ccmsgPlugin: req.ccmsg_plugin,
    },
    { pid: harness, write: (line: string) => writeOnPipe(daemon, conn, line) },
  );
  daemon.log.info(
    `module ${run.sid}.${run.runId} named pid=${String(harness)} pipe=${String(pid)}` +
      (run.asid !== undefined ? ` asid=${String(run.asid)}` : "") +
      (run.hyouiSessionId !== undefined ? " terminal" : " no terminal") +
      `; live runs of the session: ${String(daemon.sidecarRuns.liveOf(run.sid).length)}`,
  );
  const runner: WatchRunner = {
    owner: { pid: harness, startedAt: session.startedAt },
    sid: run.sid,
    runId: run.runId,
  };
  conn.moduleRun = runner;
  conn.sessionProtocol = req.protocol;
  // The reply goes out before the facts are asked: the module reads the name
  // as taken before the first of the requests on its pipe. It carries the
  // logins the module decides its note on a process left in another login by
  // (DR-0074 §18).
  send(conn, { ok: true, ...runLoginFields(daemon, conn), protocol: PROTOCOL_VERSION });
  refreshReadiness(daemon);
  // A live run is a process of the session (DR-0080 §1). Only its naming is
  // taken here: a run going is no end of the process, which the next round
  // of the agents poll tells.
  daemon.agentsRound?.live.add(run.sid);
  void refreshProcessEnded(daemon.sessionStatus, daemon.sessions, daemon.log);
  void startMovedWatches(daemon, runner, req.protocol);
  handOverCwdWatches(daemon);
  // Asked at every name (DR-0071 Q5): a daemon started again has none of the
  // facts the module sent before.
  void askSessionFacts(daemon, run);
  void resendSessionOverride(daemon, run);
}

// --- the tool watch (DR-0077 §17–§19) -------------------------------------------

/** How long the daemon waits for a module's answer to watch.start /
 * watch.stop: inside the tool's hook budget (TOOL_REPLY_WAIT_MS) for the
 * stop an `abort` waits on. */
const WATCH_MODULE_REQUEST_MS = 5_000;

/** A registration's id: `w`, the time in base 36, and 6 random hex digits
 * (WatchIdSchema). */
function newWatchId(): string {
  return `w${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

/** The live run `runner` names, where its module takes requests. */
function liveRunOf(daemon: Daemon, runner: WatchRunner): SidecarRun | undefined {
  return daemon.sidecarRuns.liveOf(runner.sid).find((run) => run.runId === runner.runId);
}

/** The cwd of session `sid` (realpath'd), as `peers` and its Status have it:
 * the cwd an `owner: "cwd"` registration of its runs belongs to, and the one
 * its runs may take one of (DR-0077 §18). Empty while the daemon does not know
 * it.
 *
 * Design rationale: read from the session, not from the name of the run's
 * pipe. A new session's module names itself before its state file is written,
 * so with no cwd, and `ccmsg sidecar begin` says the cwd in a hello on a
 * connection of its own (DR-0071 Q4). A session has one location, the last
 * one said (DR-0003 §3), so two processes of a session (DR-0077 §9) are both
 * there. */
function sessionCwdOf(daemon: Daemon, sid: string): string {
  return daemon.sessions.get(sid)?.meta.cwd ?? "";
}

/** One of the tool watch's ops, asked by the module run `runner` on `conn`.
 * The registrations in reach are those its process runs and the `owner:
 * "cwd"` ones of its session's cwd (統括の判断). The tool's calls of a run
 * its process no longer runs under (a load of the module replaced) are
 * refused, and so are those of a process while another holds the same
 * session (§9, 統括の判断). */
async function serveWatchOp(
  daemon: Daemon,
  conn: Conn,
  runner: WatchRunner,
  req: Extract<Request, { op: "watch_run" | "watch_abort" | "watch_status" | "watch_report" }>,
): Promise<void> {
  if (req.op !== "watch_report") {
    if (!daemon.watches.mayCall(runner)) {
      sendErr(conn, ErrorCode.conflict, WATCH_RUN_REPLACED);
      return;
    }
    const other = daemon.watches.otherHolder(runner);
    if (other !== undefined) {
      sendErr(conn, ErrorCode.conflict, watchHeldElsewhere(other));
      return;
    }
  }
  switch (req.op) {
    case "watch_run": {
      const agentProblem = req.agent_id !== undefined ? watchAgentSpecProblem(req.spec) : undefined;
      if (agentProblem !== undefined) {
        sendErr(conn, ErrorCode.invalid_args, agentProblem);
        return;
      }
      const place = sessionCwdOf(daemon, runner.sid);
      if (req.spec.owner === "cwd" && place === "") {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          'このセッションの cwd を ccmsg が知らないので、owner "cwd" では登録できない',
        );
        return;
      }
      const problem = watchSpecProblem(req.spec, Date.now());
      if (problem !== undefined) {
        sendErr(conn, ErrorCode.invalid_args, problem);
        return;
      }
      let dir: string;
      try {
        dir = daemon.watchFiles.ensure(runner.owner);
      } catch (e) {
        sendErr(conn, "internal", `the watch's directory is not made: ${errorText(e)}`);
        return;
      }
      const record = daemon.watches.register(req.spec, req.cwd, dir, runner, place, req.agent_id);
      const by =
        req.agent_id !== undefined
          ? `${runner.sid}.${runner.runId} (agent ${req.agent_id})`
          : `${runner.sid}.${runner.runId}`;
      daemon.log.info(`watch ${record.id} registered by ${by}`);
      send(conn, {
        ok: true,
        id: record.id,
        dir,
        registered_at: record.registered_at,
        ...(req.agent_id !== undefined ? { agent_id: req.agent_id } : {}),
      });
      return;
    }
    case "watch_status": {
      const records = watchesInReach(daemon, runner).filter(
        (record) => req.id === undefined || record.id === req.id,
      );
      if (req.id !== undefined && records.length === 0) {
        sendErr(conn, ErrorCode.not_found, watchNotFound(req.id));
        return;
      }
      send(conn, { ok: true, watches: records.map((record) => watchStatusOf(record)) });
      return;
    }
    case "watch_abort": {
      if (!watchesInReach(daemon, runner).some((record) => record.id === req.id)) {
        sendErr(conn, ErrorCode.not_found, watchNotFound(req.id));
        return;
      }
      await abortWatch(daemon, req.id, "abort");
      send(conn, { ok: true, id: req.id });
      return;
    }
    case "watch_report": {
      // A report of a load replaced, of a registration another process runs,
      // or of one stopped is not taken; the module is told which of its
      // records were stopped, and stops them (DR-0077 §17).
      const { refused, stopped, endedMoving } = daemon.watches.report(
        runner,
        req.running,
        req.ended,
        sessionCwdOf(daemon, runner.sid),
      );
      if (refused.length > 0) {
        daemon.log.warn(
          `watch_report of ${runner.sid}.${runner.runId}: not taken: ${refused.join(", ")}`,
        );
      }
      // Ended where they were moving from before the stop reached it (§8):
      // not started where they moved (gone), or stopped there without a word.
      for (const entry of endedMoving ?? []) {
        void queueWatchOp(daemon, entry.record.id, () => stopWatch(daemon, entry, "moved"));
      }
      send(conn, { ok: true, stopped: [...stopped] });
      return;
    }
  }
}

/** The registrations the run `runner` reaches (統括の判断): those its process
 * runs, then the `owner: "cwd"` ones of its session's cwd (run by another
 * session, or by none). */
function watchesInReach(daemon: Daemon, runner: WatchRunner): WatchRecord[] {
  return withCwdWatches(
    daemon,
    daemon.watches.ofOwner(runner.owner).map((entry) => entry.record),
    sessionCwdOf(daemon, runner.sid),
  );
}

/** `records`, then the `owner: "cwd"` registrations of `cwd` not among them
 * (none when the cwd is not known). */
function withCwdWatches(daemon: Daemon, records: WatchRecord[], cwd: string): WatchRecord[] {
  if (cwd === "") return records;
  for (const { record } of daemon.watches.ofCwd(cwd)) {
    if (!records.some((known) => known.id === record.id)) records.push(record);
  }
  return records;
}

/** The registrations session `sid`'s Status lists, and its stop reaches
 * (DR-0077 §21, 統括の判断): those the runs of the session run, then the
 * `owner: "cwd"` ones of its cwd, as the tool's `status` and `abort` reach
 * them from a run of it. */
function watchesOfSession(daemon: Daemon, sid: string): WatchRecord[] {
  return withCwdWatches(
    daemon,
    daemon.watches.ofSession(sid).map((entry) => entry.record),
    sessionCwdOf(daemon, sid),
  );
}

/** watchesOfSession as the tool's `status` answers each (watchStatusOf),
 * read for the Status tab. */
function watchStatusesOfSession(daemon: Daemon, sid: string): WatchStatus[] {
  return watchesOfSession(daemon, sid).flatMap((record) => {
    const read = parseWith(WatchStatusSchema, watchStatusOf(record));
    return read.ok ? [read.value] : [];
  });
}

/** Stop registration `id` and remove it, for the tool's `abort` or the Web
 * UI's stop (`user_abort`, DR-0077 §21): the module that runs it is told to
 * stop it with `reason`, and adds the text that it ended; one no run runs (an
 * `owner: "cwd"` one parked) goes at once, with nothing to tell. Not queued
 * on the registration's work (queueWatchOp): the tool answers inside its
 * hook budget, and a start queued meanwhile finds it gone (startWatchIn). */
async function abortWatch(
  daemon: Daemon,
  id: string,
  reason: "abort" | "user_abort",
): Promise<void> {
  const entry = daemon.watches.get(id);
  if (entry === undefined) {
    daemon.watches.removeParked(id);
    return;
  }
  daemon.watches.remove(id, reason);
  await stopWatch(daemon, entry, reason);
}

function watchNotFound(id: string): string {
  return `登録 ${id} は、このセッションが実行している登録と、同じ cwd の owner "cwd" の登録に無い`;
}

const WATCH_RUN_REPLACED =
  "このプロセスの module は読み込み直されているので、前の読み込みからは使えない";

function watchHeldElsewhere(other: WatchOwner): string {
  return `同じセッションの watch の登録を別のプロセス (pid ${String(other.pid)}) が実行しているので、このプロセスからは使えない (そのプロセスが終わると使える)`;
}

/** Tell the module that runs `entry` to stop it (watch.stop), ended for
 * `reason`. The registration is already removed: a module this does not
 * reach goes on running it, and its next report brings the record back. The
 * tool's `abort` is asked by the module that runs it, which stops it on the
 * answer as well. */
async function stopWatch(
  daemon: Daemon,
  entry: WatchEntry,
  reason: WatchStopReason,
): Promise<void> {
  const run = liveRunOf(daemon, entry.runner);
  if (run === undefined) {
    daemon.log.info(`watch ${entry.record.id} removed; no run of its process to stop it`);
    return;
  }
  const call = await callSidecar(
    run.to,
    entry.runner.sid,
    "watch.stop",
    { id: entry.record.id, reason },
    WATCH_MODULE_REQUEST_MS,
    productionSidecarDeps(daemon.sidecarReplies),
  );
  const answer = call.write === "not_written" ? undefined : call.reply;
  daemon.log.info(
    `watch ${entry.record.id} stopped (${reason}): ` +
      (answer?.ok === true && answer.value.ok ? answer.value.result.outcome : "unanswered"),
  );
}

/** The module run `runner` was named, or is a run a parked registration
 * may go to: the registrations its process ran under an earlier load of the
 * module, and the parked ones it takes (movedTo, those its module of
 * `protocol` takes, takesWatch), are its now, and it is asked to start each
 * (watch.start, §18). One it could not be asked of is parked again, for the
 * next name or the next round of the agents poll. */
async function startMovedWatches(
  daemon: Daemon,
  runner: WatchRunner,
  protocol: ProtocolVersion | undefined,
): Promise<void> {
  await Promise.all(
    daemon.watches
      .movedTo(runner, { takes: (record) => takesWatch(protocol, record) })
      .map((entry) =>
        queueWatchOp(daemon, entry.record.id, () => startWatchIn(daemon, runner, entry.record.id)),
      ),
  );
}

/** Run `op` on registration `id` after the work queued on it before
 * (watchOps). Never rejects. */
function queueWatchOp(daemon: Daemon, id: string, op: () => Promise<void>): Promise<void> {
  const before = daemon.watchOps.get(id) ?? Promise.resolve();
  const done = before
    .then(op)
    .catch((e: unknown) => daemon.log.error(`watch ${id}: ${errorText(e)}`));
  daemon.watchOps.set(id, done);
  void done.then(() => {
    if (daemon.watchOps.get(id) === done) daemon.watchOps.delete(id);
  });
  return done;
}

/** Ask the run `runner` to start registration `id` (watch.start), its copy
 * as it is now, when it is still there and `runner` still runs it: one
 * stopped (`abort`), moved on, or ended since this was queued is not
 * started. One it could not be asked of is parked for its process, for its
 * next name or the next round of the agents poll (§18). */
async function startWatchIn(daemon: Daemon, runner: WatchRunner, id: string): Promise<void> {
  const entry = daemon.watches.get(id);
  if (
    entry === undefined ||
    !sameOwner(entry.runner.owner, runner.owner) ||
    entry.runner.runId !== runner.runId
  ) {
    daemon.log.info(`watch ${id} not started in ${runner.sid}.${runner.runId}: it is not its now`);
    return;
  }
  const run = liveRunOf(daemon, runner);
  if (run === undefined) {
    daemon.watches.release(runner, entry.record.id);
    return;
  }
  const call = await callSidecar(
    run.to,
    runner.sid,
    "watch.start",
    { record: entry.record },
    WATCH_MODULE_REQUEST_MS,
    productionSidecarDeps(daemon.sidecarReplies),
  );
  if (call.write === "not_written") daemon.watches.release(runner, entry.record.id);
  const answer = call.write === "not_written" ? undefined : call.reply;
  daemon.log.info(
    `watch ${entry.record.id} started again in ${runner.sid}.${runner.runId}: ` +
      (answer?.ok === true && answer.value.ok ? answer.value.result.outcome : "unanswered"),
  );
}

/** How lately a session's agent worked (`last_activity_at`, DR-0053 §3) for
 * it to be told a move of its cwd's registrations ahead, or called off
 * (DR-0077 §8). Fixed; `handoff_delay` is not it (統括の判断). */
const WATCH_NOTE_ACTIVE_MS = 5 * 60_000;

/** Whether session `sid`'s agent worked within WATCH_NOTE_ACTIVE_MS, or
 * whether that is not known yet: an older time, or none, is the session's
 * only once the read of its transcript landed (or it has none), as it is
 * not after the daemon started again (DR-0053 §1). */
function activityOf(daemon: Daemon, sid: string): WatchActivity {
  const entry = daemon.sessions.get(sid);
  if (entry === undefined) return "unknown";
  const ms = entry.lastActivityAt === undefined ? Number.NaN : Date.parse(entry.lastActivityAt);
  if (Number.isFinite(ms) && Date.now() - ms <= WATCH_NOTE_ACTIVE_MS) return "recent";
  if (entry.meta.transcript_path === undefined || entry.fromTranscript?.state === "read") {
    return "idle";
  }
  return "unknown";
}

/** The first protocol whose module takes a registration it did not make
 * itself (another process's of its session, one of its cwd moved to it): it
 * reads `message.match` and `message.buffer` (DR-0077 §1), and knows
 * watch.stop's `"moved"` and watch.note (§18). */
const WATCH_MODULE_PROTOCOL = { major: 2, minor: 46 } as const;

/** The first protocol whose module takes a registration with
 * `extends.after` and no debounce wait: it adds the after of the read the
 * selected message was cut in (`match.after_in_read`, `after_end`, §15).
 * One of an earlier protocol would send the notice without them. */
const WATCH_AFTER_IN_READ_PROTOCOL = { major: 2, minor: 49 } as const;

/** Whether `protocol` is `least` or later (of the same major). */
function protocolAtLeast(
  protocol: ProtocolVersion,
  least: { readonly major: number; readonly minor: number },
): boolean {
  return protocol.major === least.major && protocol.minor >= least.minor;
}

/** Whether a module that named `protocol` may take `record`, a registration
 * it did not make itself (W25): it takes watches (takesWatches); when
 * `record` has after with no debounce wait, it is of
 * WATCH_AFTER_IN_READ_PROTOCOL or later; and when a subagent or a teammate
 * registered `record`, it is of WATCH_AGENT_PROTOCOL or later. */
function takesWatch(protocol: ProtocolVersion | undefined, record: WatchRecord): boolean {
  if (!takesWatches(protocol) || protocol === undefined) return false;
  if (record.agent_id !== undefined && !takesAgentWatches(protocol)) {
    return false;
  }
  const { match } = watchPlanOf(record.spec, record.registered_at);
  if (match.after === 0 || !match.after_in_read) return true;
  return protocolAtLeast(protocol, WATCH_AFTER_IN_READ_PROTOCOL);
}

/** Whether a module that named `protocol` may take a registration it did
 * not make itself. One of an earlier version refuses a record whose spec
 * has `match` or `buffer` (its schema does not know them), and the
 * registration would stay bound to a run that does not run it; and one
 * before 2.42 would not stop an `owner: "cwd"` one when it moves on, and
 * would run it beside the session it moved to. */
function takesWatches(protocol: ProtocolVersion | undefined): boolean {
  return (
    protocol !== undefined &&
    protocol.major === WATCH_MODULE_PROTOCOL.major &&
    protocol.minor >= WATCH_MODULE_PROTOCOL.minor
  );
}

/** One round of the `owner: "cwd"` registrations (DR-0077 §8, §18, §20):
 * over the runs that may take one (each process's current run on a live
 * pipe, of a module that takes them, with its session's cwd), they move, and
 * the texts of their moves are added. A run of an earlier module is left
 * out: nothing moves to it, and it is told nothing. Asked when a run may
 * have become one that takes them (a module names itself, a session's hello
 * moves its cwd) and at each round of the agents poll. */
function handOverCwdWatches(daemon: Daemon): void {
  const runs: WatchLiveRun[] = [];
  for (const conn of daemon.connections) {
    const runner = conn.moduleRun;
    if (runner === undefined || !daemon.watches.isCurrent(runner)) continue;
    const protocol = conn.sessionProtocol;
    if (!takesWatches(protocol)) continue;
    if (liveRunOf(daemon, runner) === undefined) continue;
    const cwd = sessionCwdOf(daemon, runner.sid);
    if (cwd !== "") runs.push({ runner, cwd, takes: (record) => takesWatch(protocol, record) });
  }
  const round = daemon.watches.handOffByCwd(runs, (sid) => activityOf(daemon, sid));
  for (const move of round.moves) void moveWatch(daemon, move);
  for (const note of round.notes) void noteWatch(daemon, note);
}

/** A registration moved to another session of its cwd (§8), queued after
 * the work on it before: stopped in the run it left, when it ran there (its
 * module ends it without a word), then started in the run it moved to, if
 * that run still runs it once the stop was answered. */
function moveWatch(daemon: Daemon, move: WatchMove): Promise<void> {
  const { entry, from } = move;
  const { id } = entry.record;
  daemon.log.info(
    `watch ${id} moves to ${entry.runner.sid}.${entry.runner.runId}` +
      (from !== undefined ? ` from ${from.sid}.${from.runId}` : ""),
  );
  return queueWatchOp(daemon, id, async () => {
    if (from !== undefined)
      await stopWatch(daemon, { record: entry.record, runner: from }, "moved");
    await startWatchIn(daemon, entry.runner, id);
  });
}

/** Add `note.text` to the conversation of the run `note.to` without
 * starting a turn (watch.note, §20). Not added when the run's pipe is gone. */
async function noteWatch(daemon: Daemon, note: WatchNote): Promise<void> {
  const run = liveRunOf(daemon, note.to);
  if (run === undefined) {
    daemon.log.info(`watch: a note to ${note.to.sid} not added: no run to add it`);
    daemon.watches.noteNotAdded(note);
    return;
  }
  const call = await callSidecar(
    run.to,
    note.to.sid,
    "watch.note",
    { text: note.text },
    WATCH_MODULE_REQUEST_MS,
    productionSidecarDeps(daemon.sidecarReplies),
  );
  const answer = call.write === "not_written" ? undefined : call.reply;
  const outcome = answer?.ok === true && answer.value.ok ? answer.value.result.outcome : undefined;
  daemon.log.info(`watch: a note to ${note.to.sid}.${note.to.runId}: ${outcome ?? "unanswered"}`);
  // Made again at the next name or round of the poll (§20).
  if (outcome !== "appended") daemon.watches.noteNotAdded(note);
}

/** One round of the agents poll: the removals of the watch's files that
 * failed are tried again, and the processes that ran a registration or
 * own a directory of the watch's files and have ended. Their `"session_proc"`
 * registrations end with them (W10), their `"session_id"` and `"cwd"` ones
 * are parked, and their files are removed an hour later (§19); a move of a
 * cwd's registrations to one of them that was told ahead is told called off
 * (§8). Each session with a parked registration then gives it to a run of
 * the session in a living process (§9, §18), when there is one, and the
 * `owner: "cwd"` registrations take their round (§8). */
export function endWatchesOfEndedProcesses(daemon: Daemon, rows: readonly ListedProcess[]): void {
  daemon.watchFiles.retryRemovals();
  daemon.watches.flush();
  const owners = [...daemon.watches.owners()];
  for (const owner of daemon.watchFiles.liveOwners()) {
    if (!owners.some((known) => sameOwner(known, owner))) owners.push(owner);
  }
  const now = Date.now();
  for (const owner of endedOwners(owners, rows, isProcessAlive)) {
    for (const note of daemon.watches.movesCalledOff(owner, (sid) => activityOf(daemon, sid))) {
      void noteWatch(daemon, note);
    }
    for (const gone of daemon.watches.processEnded(owner)) {
      daemon.log.info(`watch ${gone.record.id} ended with its process ${String(owner.pid)}`);
    }
    daemon.watchFiles.ended(owner, now);
  }
  handOverParkedWatches(daemon);
  handOverCwdWatches(daemon);
}

/** Each session with a parked registration: its runs that may take it,
 * each the run its process runs registrations under now, on a live pipe,
 * asked in the order their processes started (movedTo). A run takes the
 * parked registrations held for its own process (ones a run of it could not
 * be asked to start), and the session's other parked ones when no other
 * process holds the session (§9): of several processes, the first started
 * that may. */
function handOverParkedWatches(daemon: Daemon): void {
  for (const sid of daemon.watches.parkedSessions()) {
    const runners: { runner: WatchRunner; protocol: ProtocolVersion | undefined }[] = [];
    for (const conn of daemon.connections) {
      const runner = conn.moduleRun;
      if (runner?.sid !== sid || !daemon.watches.isCurrent(runner)) continue;
      if (!takesWatches(conn.sessionProtocol)) continue;
      if (liveRunOf(daemon, runner) === undefined) continue;
      runners.push({ runner, protocol: conn.sessionProtocol });
    }
    runners.sort((a, b) => a.runner.owner.startedAt - b.runner.owner.startedAt);
    for (const { runner, protocol } of runners) void startMovedWatches(daemon, runner, protocol);
  }
}

/** Write `line` on a module's pipe, the connection `conn`: false when the
 * connection is gone, so the request is not written (the module never saw
 * it). A connection that is closing drops what is queued, as any push. */
function writeOnPipe(daemon: Daemon, conn: Conn, line: string): boolean {
  if (!daemon.connections.has(conn)) return false;
  if (daemon.dropPipeWrite?.(line) === true) return false;
  try {
    conn.write(line);
    return true;
  } catch {
    return false;
  }
}

async function dispatch(daemon: Daemon, conn: Conn, req: Request): Promise<void> {
  switch (req.op) {
    case "hello": {
      // A hello of another major never reaches here: it is answered before
      // its fields are read (refuseOtherMajor).
      const client = readClientBuild(req);
      // Served, so whatever this sid was flagged for is over. registerSession's
      // own push below carries the cleared warning out.
      if (req.role === "session" && req.sid) daemon.staleClients.delete(req.sid);
      const helloStarted = performance.now();
      const timerLate = timerLateness();
      const locationReads: LocationRead[] = [];
      const took: HelloReads & { locationReads: LocationRead[] } = {
        transcript: 0,
        cwd: 0,
        repoRoot: 0,
        location: 0,
        locationReads,
        timerLateMs: 0,
      };
      let newId: Identity;
      if (req.role === "user") {
        newId = { role: "user" };
        const nav = logToken(req.nav_type);
        const ua = logToken(req.ua);
        daemon.log.info(
          `webui ${conn.id ?? "c?"} hello ccmsg_version=${client.version ?? "?"}` +
            (nav ? ` nav=${nav}` : "") +
            (ua ? ` ua=${ua}` : ""),
        );
      } else {
        const read = await sessionIdentityOf(daemon, req, took);
        if (typeof read === "string") {
          sendErr(conn, ErrorCode.invalid_args, read);
          return;
        }
        newId = read;
      }
      conn.identity = newId;
      // pushes ev:"peers" itself.
      if (newId.role === "session") {
        conn.sessionProtocol = req.protocol;
        const cwdBefore = sessionCwdOf(daemon, newId.sid);
        registerSession(daemon, newId, client);
        // Its runs may take the registrations of the cwd it is at now: a new
        // session's cwd is said here, after its module named itself.
        if (sessionCwdOf(daemon, newId.sid) !== cwdBefore) handOverCwdWatches(daemon);
        took.timerLateMs = timerLate();
        const slow = slowHelloText(newId.sid, performance.now() - helloStarted, took);
        if (slow !== undefined) daemon.log.warn(slow);
      }
      // user role の hello にだけ terminal_gateway_url を返す
      // (docs/issue/archive/2026-07-21-webui-terminal-tab-embed.md):
      // session role は Terminal タブを持たないので不要。未設定なら省略し、
      // webui は Terminal タブを出さない。
      const terminalGatewayUrl =
        newId.role === "user" ? daemon.config.terminal_gateway_url : undefined;
      // 同じ理由で llm_usage_url の「設定済みか」だけを user role に返す。URL
      // 自体を渡さないのは fetch するのが daemon 側だから (CORS 無しの
      // endpoint を browser から読めない) — webui は Usage メニューを出すか
      // 否かの判断にしか使わない。
      const llmUsageAvailable = newId.role === "user" && !!daemon.config.llm_usage_url;
      // 使用量 (llm_stats_url) も同じ扱い。usage とは独立に設定できるので
      // capability も独立に返す — 片方だけ設定した環境で、設定していない方の
      // セクションが「押せば必ずエラー」の状態で出るのを防ぐ。
      const llmStatsAvailable = newId.role === "user" && !!daemon.config.llm_stats_url;
      // upstream service status (gateway 側 DR-0021) も同じ扱い。status を返せる
      // gateway かどうかは usage を返せるかと独立 (古い gateway は usage だけ)
      // なので capability も独立に返す。
      const llmStatusAvailable = newId.role === "user" && !!daemon.config.llm_status_url;
      // sandbox origin (DR-0030 §7.1) も同じ流儀。template 自体は返さない —
      // client が触るのは sandbox_grant が組み立てた完成 URL だけなので、
      // 「導線を出してよいか」だけ渡せば足りる。未設定 (= canddy の sandbox
      // ドメインが前段に無い環境) では webui が導線を一切出さない。
      const sandboxAvailable = newId.role === "user" && daemon.sandboxOrigin !== null;
      // 起動 (DR-0018 §3.4) も同じ流儀の capability。launcher が設定されて
      // いなければ、新規フォームも Timeline の fork も launcher_not_configured
      // しか返せない。
      const launchAvailable = newId.role === "user" && !!daemon.config.session_launcher;
      // ja(plamo) の翻訳サーバ (DR-0049) は terminal_gateway_url と同じく URL
      // そのものを user role にだけ返す — fetch するのはブラウザで、daemon は
      // 中継しない。
      const translatePlamoUrl =
        newId.role === "user" ? daemon.config.translate_plamo_url : undefined;
      // A person's hello (the webui's, the CLI's) is one of the moments the
      // current login is read again (DR-0074 §9): a tab kept open across a
      // logout and a login reconnects, and its reply carries the new read.
      if (newId.role === "user") await daemon.login.refresh();
      send(conn, {
        ok: true,
        version: daemon.version,
        protocol: PROTOCOL_VERSION,
        ...(terminalGatewayUrl ? { terminal_gateway_url: terminalGatewayUrl } : {}),
        ...(llmUsageAvailable ? { llm_usage_available: true } : {}),
        ...(llmStatsAvailable ? { llm_stats_available: true } : {}),
        ...(llmStatusAvailable ? { llm_status_available: true } : {}),
        ...(sandboxAvailable ? { sandbox_available: true } : {}),
        ...(launchAvailable ? { launch_available: true } : {}),
        ...(translatePlamoUrl ? { translate_plamo_url: translatePlamoUrl } : {}),
        ...loginFields(daemon),
      });
      return;
    }

    case "ping": {
      const webuiUrls = await daemon.webuiUrls();
      const webuiUrl = webuiUrls[0];
      send(conn, {
        ok: true,
        pong: true,
        version: daemon.version,
        protocol: PROTOCOL_VERSION,
        uptime: (Date.now() - daemon.startTime) / 1000,
        pid: process.pid,
        clients: daemon.connections.size,
        // provenance (DR-0009-agents addendum): which bun executable and entry
        // script this running daemon actually is, so version skew across faces
        // (e.g. ~/.claude-personal vs a work overlay) is observable.
        exe: process.execPath,
        script: Bun.main,
        home: daemon.home,
        http: daemon.httpListeners.map((l) => l.address),
        httpAllow: daemon.httpAllow,
        ...(webuiUrl !== undefined ? { webui_url: webuiUrl } : {}),
        webui_urls: webuiUrls,
        ...(daemon.claudeVersion !== null ? { claude_version: daemon.claudeVersion } : {}),
        network: networkState(daemon),
        ...loginFields(daemon),
      });
      return;
    }

    case "send_message": {
      // Session role only: the sender is the session whose `send` tool was
      // called (DR-0039 §3), and becomes the envelope's from.
      const id = conn.identity;
      if (id?.role !== "session") {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          "send_message is sent by a session; a person's input reaches a session through user_prompt",
        );
        return;
      }
      // Waits for every run's write and refusal window (DR-0034 §2), the
      // sessions in parallel and each session's runs one at a time behind
      // what was sent to it before; other requests on this connection run on
      // meanwhile. The `send` tool's hook waits on the answer, so a delivery
      // not ended within the tool's wait is answered unconfirmed for the
      // session it named and goes on; its results are logged (DR-0071 Q12).
      // With an agent id the text goes to that subagent through the session's
      // module, as user_message's does (DR-0039 §3).
      const sending = sendToPeers(
        {
          from: id.sid,
          to: req.to,
          ...(req.agent_id !== undefined ? { agentId: req.agent_id } : {}),
          text: req.text,
        },
        sendMessageDeps(daemon),
      );
      const sent = await withinToolWait(daemon, sending);
      if (!sent.late) {
        send(conn, { ok: true, results: sent.value });
        return;
      }
      send(conn, {
        ok: true,
        results: [await lateResult(req.to.session_id, sendMessageDeps(daemon))],
      });
      void sending.then(
        (results) =>
          daemon.log.info(
            `send_message from ${id.sid}: ended after its answer: ${results.map((r) => `${r.sid} ${r.outcome}`).join(", ") || "no session"}`,
          ),
        (e: unknown) =>
          daemon.log.error(`send_message from ${id.sid}: failed after its answer: ${errorText(e)}`),
      );
      return;
    }

    case "peer_list": {
      const id = conn.identity;
      if (id?.role !== "session") {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          "peer_list is asked by a session; a person reads peers",
        );
        return;
      }
      const filter = req.cwd_prefix !== undefined ? { cwd_prefix: req.cwd_prefix } : {};
      send(conn, { ok: true, peers: await listPeers(id.sid, filter, peerDeps(daemon)) });
      return;
    }

    case "permit_request": {
      // 許可依頼は止められたエージェント自身が出す (session role 限定)。
      // 依頼は caller 自身のものなので、caller がセッションを名指す余地はない。
      // daemon は受けたことを答えるだけで、依頼の中身は持たない: 依頼は caller の
      // transcript の permit の行で、TL はその行から描き、読み上げはその行の
      // push が起こす (DR-0040 §4・§6)。
      if (conn.identity?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, "op 'permit_request' requires session role");
        return;
      }
      daemon.log.info(
        `permit_request: by=${conn.identity.sid} attachments=${String(req.permit.attachments?.length ?? 0)} intents=${String(req.permit.intents?.length ?? 0)} commands=${String(req.permit.commands?.length ?? 0)} project_permissions=${String(req.permit.project_permissions?.length ?? 0)}`,
      );
      send(conn, { ok: true });
      return;
    }

    case "permit_attachment_read": {
      // 添付は人がバブルで開いた時に読む (user role 限定)。読めるのは依頼した
      // セッションがその依頼で名指したパスだけで、webui から任意のパスは
      // 読めない (DR-0040 §3、DR-0024 §3.2 と同じ信頼の形)。
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'permit_attachment_read' requires user role");
        return;
      }
      const seen = await permitOf(daemon, req.sid, req.tool_use_id);
      if (seen === undefined) {
        sendErr(conn, ErrorCode.invalid_args, noPermitText(req.sid, req.tool_use_id));
        return;
      }
      if (!seen.permit.attachments.includes(req.path)) {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          `permit request ${req.tool_use_id} names no attachment ${req.path}`,
        );
        return;
      }
      send(conn, { ok: true, attachment: await readPermitAttachment(req.path) });
      return;
    }

    case "permit_settings_read": {
      // 設定ファイルは人がバブルの区画を開いた時に読む (user role 限定)。読める
      // のは依頼の行の cwd の .claude/settings.local.json だけ (DR-0040 §12)。
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'permit_settings_read' requires user role");
        return;
      }
      const seen = await permitOf(daemon, req.sid, req.tool_use_id);
      if (seen === undefined) {
        sendErr(conn, ErrorCode.invalid_args, noPermitText(req.sid, req.tool_use_id));
        return;
      }
      if (seen.permit.project_permissions.length === 0) {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          `permit request ${req.tool_use_id} asks for no project permission`,
        );
        return;
      }
      send(conn, {
        ok: true,
        attachment: await readPermitAttachment(projectSettingsPath(seen.cwd)),
      });
      return;
    }

    case "permit_permission_apply": {
      // 人が settings の項目の「適用」か「削除」を押した (user role 限定)。
      // 書く・消すのは依頼の行にある項目の rule の組 (symlink の組なら全部を
      // 1 回で) だけを、その行の cwd の設定ファイルにだけ。任意の文字列を書く
      // 口にしない (DR-0040 §12)。同じファイルへの適用は 1 つずつ。add の項目は
      // 適用で run、削除で dismiss (最後の操作が勝つ)。remove の項目は削除で
      // run で、適用 (書き戻し) は無い。
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'permit_permission_apply' requires user role");
        return;
      }
      const seen = await permitOf(daemon, req.sid, req.tool_use_id);
      if (seen === undefined) {
        sendErr(conn, ErrorCode.invalid_args, noPermitText(req.sid, req.tool_use_id));
        return;
      }
      const permission = seen.permit.project_permissions[req.index];
      // The rules fixed when the request was found (DR-0040 §12); fixed here
      // when the apply comes first.
      if (permitRuleSet(daemon.permits, req.tool_use_id, req.index) === undefined) {
        await fixPermitRuleSets(daemon.permits, daemon.home);
      }
      const rules = permitRuleSet(daemon.permits, req.tool_use_id, req.index);
      if (permission === undefined || rules === undefined) {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          `permit request ${req.tool_use_id} has no project permission at ${String(req.index)}`,
        );
        return;
      }
      if (!("add" in permission) && req.change === "add") {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          `permit request ${req.tool_use_id}'s project permission at ${String(req.index)} asks to remove a rule: it is not added back`,
        );
        return;
      }
      const file = projectSettingsPath(seen.cwd);
      const applied = await daemon.settingsQueue(file, () =>
        applyProjectPermission(file, req.change === "add" ? { add: rules } : { remove: rules }),
      );
      if (applied.kind !== "applied") {
        daemon.log.warn(`permit_permission_apply: ${file}: ${applied.kind}: ${applied.reason}`);
        sendErr(
          conn,
          applied.kind === "unreadable"
            ? ErrorCode.settings_unreadable
            : ErrorCode.settings_write_failed,
          applied.kind === "unreadable"
            ? `${file} does not read as settings, so nothing was written: ${applied.reason}`
            : `${file} could not be written: ${applied.reason}`,
        );
        return;
      }
      const at = nowIso();
      // Answered once the state is in the file, so a restart right after
      // does not show the item otherwise. 適用 and 削除 alike run the item
      // (DR-0040 §12).
      await markPermitApplied(daemon.permits, req.sid, req.tool_use_id, req.index, at);
      broadcastPermitState(daemon);
      if (applied.changed) {
        daemon.settingsDiffNotifier.applied(req.sid, file, applied.before, applied.after);
      }
      daemon.log.info(
        `permit_permission_apply: id=${req.tool_use_id} index=${String(req.index)} ${req.change}=${String(rules.length)} changed=${String(applied.changed)} file=${file}`,
      );
      send(conn, { ok: true, changed: applied.changed, applied_at: at });
      return;
    }

    case "permit_dismiss": {
      // 人が依頼の項目の 1 つに「やらない」を押した (user role 限定)。daemon が
      // 人の状態に持つだけで、依頼したセッションには何も送らない。項目が全部
      // 済む (実行・適用・やらない) と依頼は未読から外れる (DR-0040 §4)。
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'permit_dismiss' requires user role");
        return;
      }
      const seen = await permitOf(daemon, req.sid, req.tool_use_id);
      if (seen === undefined) {
        sendErr(conn, ErrorCode.invalid_args, noPermitText(req.sid, req.tool_use_id));
        return;
      }
      if (!hasItem(seen, req.kind, req.index)) {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          `permit request ${req.tool_use_id} has no ${req.kind} item at ${String(req.index)}`,
        );
        return;
      }
      // Answered once the state is in the file, as an apply is.
      const dismissed = await markPermitDismissed(
        daemon.permits,
        req.sid,
        req.tool_use_id,
        req.kind,
        req.index,
        req.dismissed,
        nowIso(),
      );
      if (dismissed) broadcastPermitState(daemon);
      send(conn, { ok: true });
      return;
    }

    case "permit_grant": {
      // 人が依頼全体の「許可する」で、選んだ (✅) intents と commands の許可の
      // 文を写した (user role 限定)。依頼を許可済み (既読でもある) にし、写した
      // 項目を run にする (DR-0040 §8)。
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'permit_grant' requires user role");
        return;
      }
      const seen = await permitOf(daemon, req.sid, req.tool_use_id);
      if (seen === undefined) {
        sendErr(conn, ErrorCode.invalid_args, noPermitText(req.sid, req.tool_use_id));
        return;
      }
      const missing = req.items.filter((item) => !hasItem(seen, item.kind, item.index));
      if (missing.length > 0) {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          `permit request ${req.tool_use_id} has no ${missing.map((item) => `${item.kind} item at ${String(item.index)}`).join(", ")}`,
        );
        return;
      }
      await markPermitGranted(daemon.permits, req.sid, req.tool_use_id, req.items, nowIso());
      broadcastPermitState(daemon);
      send(conn, { ok: true });
      return;
    }

    case "permit_read": {
      // 既読は webui のバブルの「既読」と 🔐 のフィルタの「全て既読」から立つ
      // (user role 限定、say_read と同じ理由。「許可する」は permit_grant)。
      // 知らない id は黙って ack せず、どれも既読にしない。ファイルに書いて
      // から答える (DR-0040 §5)。
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'permit_read' requires user role");
        return;
      }
      const marked = await markPermitsRead(daemon.permits, req.ids);
      if (marked.kind === "unknown") {
        sendErr(conn, ErrorCode.invalid_args, `no permit request with id ${marked.ids.join(", ")}`);
        return;
      }
      if (marked.kind === "read") broadcastPermitState(daemon);
      send(conn, { ok: true, ids: req.ids });
      return;
    }

    case "say_read": {
      // 既読は webui の 🔔 バブル上のボタンからだけ立つ (user role 限定):
      // 未読数は「kawaz がまだ見ていない say」の数であって、喋った session が
      // 自分で消せる意味の数ではない。既読はファイルに書いてから答える
      // (DR-0045 §7)。
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'say_read' requires user role");
        return;
      }
      const marked = await markSaysRead(daemon.sayUnread, req.ids);
      if (marked.kind === "unknown") {
        // 未読でも既読でもない id を黙って ack すると、未読数が減らないまま
        // "既読にした" と見える。どれも既読にせず落として気づかせる。
        sendErr(conn, ErrorCode.invalid_args, `no say with id ${marked.ids.join(", ")}`);
        return;
      }
      // 他タブの webui にも既読を伝える。二度目の ack は何も変えないので送らない。
      if (marked.kind === "read") broadcastSayUnread(daemon);
      send(conn, { ok: true, ids: req.ids });
      return;
    }

    case "notification_list": {
      // The 🔔 and 🔐 filters' every say and request of one session
      // (DR-0050 §5), for the person only, as say_read is. One read of the
      // session's transcripts serves both.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'notification_list' requires user role");
        return;
      }
      const resolved = await resolveTranscript(daemon.sessions, req.sid, {
        virtualConfigDirs: () => homeConfigDirs(daemon),
      });
      if (!resolved.ok) {
        sendErr(conn, resolved.code, resolved.msg);
        return;
      }
      // What the first ask finds may be unread ones nothing held yet (an
      // agent's say made while the daemon was down, the requests of a session
      // that is not live), so the tabs are told.
      const sweep = sessionSweep(resolved.file);
      const [says, permits] = await Promise.all([
        sayList(daemon.sayUnread, req.sid, sweep, () => broadcastSayUnread(daemon)),
        permitList(daemon.permits, req.sid, sweep, () => permitsMoved(daemon)),
      ]);
      if (says === null || permits === null) {
        sendErr(conn, ErrorCode.not_found, `transcript not found: ${req.sid}`);
        return;
      }
      send(conn, { ok: true, sid: req.sid, says, permits });
      return;
    }

    case "bookmark_set": {
      // A bookmark is the person's mark (DR-0058): the webui's ☆ only, as
      // say_read is. Written to the file before the answer; every tab is
      // told when it changed.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'bookmark_set' requires user role");
        return;
      }
      if (await setBookmark(daemon.bookmarks, req.sid, req.uuid, req.on)) {
        broadcastBookmarks(daemon);
      }
      send(conn, { ok: true });
      return;
    }

    case "gone_sessions": {
      // The webui's Show gones (DR-0082 §3), for the person only: read when
      // asked, never pushed.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'gone_sessions' requires user role");
        return;
      }
      send(
        conn,
        await goneSessions(
          daemon.paths.loginSessions,
          daemon.login.own,
          currentPeers(daemon),
          daemon.log,
        ),
      );
      return;
    }

    case "gone_session_remove": {
      // The webui's × on a row of Show gones (DR-0082 §7), for the person
      // only: the row goes off the previous login's file.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'gone_session_remove' requires user role");
        return;
      }
      try {
        send(
          conn,
          await removeGoneSession(
            daemon.paths.loginSessions,
            daemon.login.own,
            currentPeers(daemon),
            req.login,
            req.sid,
            daemon.log,
          ),
        );
      } catch (e) {
        sendErr(
          conn,
          ErrorCode.state_not_writable,
          `login-sessions: not written: ${e instanceof Error ? e.message : "unknown error"}`,
        );
      }
      return;
    }

    case "bookmark_rows": {
      // The ⭐ filter's rows of the bookmarks outside the loaded window
      // (DR-0058), for the person only. The session's own transcript, read
      // once for the bookmarks whose row has not been read whole yet.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'bookmark_rows' requires user role");
        return;
      }
      const resolved = await resolveTranscript(daemon.sessions, req.sid, {
        virtualConfigDirs: () => homeConfigDirs(daemon),
      });
      if (!resolved.ok) {
        sendErr(conn, resolved.code, resolved.msg);
        return;
      }
      let rows: Awaited<ReturnType<typeof bookmarkRows>>;
      try {
        rows = await bookmarkRows(daemon.bookmarks, req.sid, (take) =>
          scanTranscriptLines(resolved.file, undefined, take),
        );
      } catch (e) {
        sendErr(conn, ErrorCode.not_found, `transcript not readable: ${req.sid}: ${errorText(e)}`);
        return;
      }
      send(conn, { ok: true, sid: req.sid, rows });
      return;
    }

    case "prompt_rows": {
      // The 👤 filter's rows of the person's prompts outside the loaded window
      // (DR-0058 §11), and with `since` the ones the composer looks through
      // for what it sent (DR-0035 §5), for the person only. The session's own
      // transcript, read from where the last read of the same file stopped.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'prompt_rows' requires user role");
        return;
      }
      const resolved = await resolveTranscript(daemon.sessions, req.sid, {
        virtualConfigDirs: () => homeConfigDirs(daemon),
      });
      if (!resolved.ok) {
        sendErr(conn, resolved.code, resolved.msg);
        return;
      }
      let rows: Awaited<ReturnType<typeof promptRows>>;
      try {
        const stat = await fs.promises.stat(resolved.file);
        rows = await promptRows(
          daemon.promptRows,
          req.sid,
          { path: resolved.file, dev: stat.dev, ino: stat.ino, size: stat.size },
          (start, take) => scanTranscriptLines(resolved.file, undefined, take, { start }),
          req.since === undefined ? undefined : Date.parse(req.since),
        );
      } catch (e) {
        sendErr(conn, ErrorCode.not_found, `transcript not readable: ${req.sid}: ${errorText(e)}`);
        return;
      }
      send(conn, { ok: true, sid: req.sid, rows });
      return;
    }

    case "subscribe": {
      // The stream is the webui's (user role). What reaches a session goes
      // into its conversation (notify, the wake: DR-0039 §9), and a session
      // that still asks for a stream is running an older plugin, which a
      // restart replaces.
      if (conn.identity?.role !== "user") {
        sendErr(
          conn,
          ErrorCode.bad_request,
          "op 'subscribe' requires user role; a session receives notices in its conversation (restart the session to load the current ccmsg plugin)",
        );
        return;
      }
      conn.subscribed = true;
      daemon.subscribers.add(conn);
      send(conn, { ok: true, subscribed: true });
      // Catch-up for the agents list the poller already holds; later polls
      // and runs reach this conn through maybeBroadcastAgents.
      const { agents, polledAt } = daemon.agentsPoller.cache;
      if (polledAt !== null) {
        send(conn, {
          ev: "agents",
          agents: agentsWithModule(daemon, agents),
          polled_at: polledAt,
        });
      }
      // Catch-up for the windows that opened before this tab connected. Sent
      // only when something is live: an empty push would make a daemon with
      // no gateway configured look like one whose sessions all went cold.
      if (daemon.llmRequests.snapshot().length > 0) sendLlmRequests(daemon, conn);
      // Sent even when empty: a tab reconnecting to a restarted daemon still
      // holds the old daemon's unread says, and only this replaces them.
      sendSayUnread(daemon, conn);
      // Same reason as the unread says: sent even when empty.
      sendPermitState(daemon, conn);
      // Same reason again: a restarted daemon may have read another file.
      send(conn, bookmarksEvent(daemon.bookmarks));
      sendRequestOverrides(daemon, conn);
      return;
    }

    case "peers": {
      // Same settled-answer contract as `session_errors`: a session that
      // became live moments ago may still be catching up, and a peers list
      // whose ordering key fills in afterwards would sort wrong on first paint.
      if (conn.identity?.role === "user") await relaysCaughtUp(daemon.transcriptRelay);
      send(conn, { ok: true, peers: currentPeers(daemon) });
      return;
    }

    case "notify": {
      // Session role only (DR-0039 §9): the sender is the calling session,
      // stamped from the connection identity, never the request, and becomes
      // the envelope's from. Waits for the delivery as send_message does.
      const id = conn.identity;
      if (id?.role !== "session") {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          "notify is sent by a session; a person's input reaches a session through user_prompt",
        );
        return;
      }
      const result = await sendNotice(
        { from: id.sid, sid: req.sid ?? id.sid, text: req.text },
        noticeDeps(daemon),
      );
      send(conn, { ok: true, result });
      return;
    }

    case "session_launcher_config": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_launcher_config' requires user role");
        return;
      }
      const launcher = daemon.config.session_launcher;
      if (!launcher) {
        sendErr(conn, ErrorCode.launcher_not_configured, "session launcher is not configured");
        return;
      }
      send(conn, { ok: true, root_dirs: launcher.root_dirs });
      return;
    }

    case "session_runs_as": {
      // user role only: the webui's Status forms open on it (DR-0018 §3.9).
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_runs_as' requires user role");
        return;
      }
      const spelled = await spelledRunsAsOfSession(daemon, req.session_id);
      send(conn, { ok: true, ...spelled });
      return;
    }

    case "dir_tree": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'dir_tree' requires user role");
        return;
      }
      const result = await dirTree(
        daemon.config.session_launcher,
        req.roots,
        req.depth,
        req.filter,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "session_launch": {
      // Both roles (DR-0018 §3.8): what runs is the one command the config
      // names, and the caller chooses only the launch.
      const id = conn.identity;
      if (id === null) {
        sendErr(conn, ErrorCode.hello_required, "op 'session_launch' requires hello first");
        return;
      }
      const started = startLaunch(daemon, id.role === "user" ? "user" : id.sid, req.launch);
      if (!started.ok) {
        sendErr(conn, started.code, started.msg);
        return;
      }
      const outcome = await started.running;
      if (!outcome.ok) {
        sendErr(conn, outcome.code, outcome.msg);
        return;
      }
      send(conn, outcome.response);
      return;
    }

    case "session_tool": {
      // A session's tool `session` (DR-0078): answered within the wait its
      // hook can take (TOOL_REPLY_WAIT_MS, DR-0071 Q12); a call that takes
      // longer goes on, and its outcome goes into the asking conversation
      // when it ends, unless the call stopped that conversation's session.
      const id = conn.identity;
      if (id?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_tool' requires session role");
        return;
      }
      const { call } = req;
      const started = await startSessionCall(daemon, id.sid, call);
      if (!started.ok) {
        sendErr(conn, started.code, started.msg);
        return;
      }
      const within = await withinToolWait(daemon, started.running);
      if (within.late) {
        if (stopsTheAsker(call, id.sid)) {
          keepToolNotice(
            daemon,
            "session_tool",
            started.running.then((ended) =>
              daemon.log.info(
                `session_tool: ${call.op} of the asking session ${id.sid} ended (${ended.ok ? "ok" : ended.code}): not told`,
              ),
            ),
          );
        } else {
          const to = {
            sid: id.sid,
            ...(req.agent_id !== undefined ? { agentId: req.agent_id } : {}),
          };
          keepToolNotice(
            daemon,
            "session_tool",
            started.running.then((ended) =>
              tellLateOutcome(daemon, "session_tool", to, sessionOutcomeNotice(call, ended)),
            ),
          );
        }
        send(conn, { ok: true, outcome: "running" });
        return;
      }
      const outcome = within.value;
      if (!outcome.ok) {
        sendErr(conn, outcome.code, outcome.msg);
        return;
      }
      send(conn, { ok: true, outcome: "done", result: outcome.result });
      return;
    }

    case "session_kill": {
      // DR-0028: user role only. A session stops another only through its
      // tool `session` (`session_tool`), whose call goes through permission
      // (DR-0078).
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_kill' requires user role");
        return;
      }
      // Slow: up to 3s of kill grace (DR-0028). `force` takes the SIGKILL
      // escalation path.
      const killed = await stopSession(daemon, req.session_id, req.force === true);
      if (!killed.found) {
        // Unresolvable sid and a pid that failed the verification are the
        // same outcome for the caller: the session's process is not there
        // (anymore) — DR-0028 maps both to not_found, the msg says which.
        sendErr(conn, ErrorCode.not_found, killed.msg);
        return;
      }
      send(conn, { ok: true, terminated: killed.terminated });
      return;
    }

    case "watch_user_abort": {
      // The Web UI's stop of a registration of the tool watch (DR-0077 §21):
      // user role only, as session_kill. The registrations it reaches are
      // those the session's Status lists; it stops one as the tool's `abort`
      // does, with the reason the module's text of its end carries (WT-Q14).
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'watch_user_abort' requires user role");
        return;
      }
      if (!watchesOfSession(daemon, req.session_id).some((record) => record.id === req.id)) {
        sendErr(
          conn,
          ErrorCode.not_found,
          `登録 ${req.id} は、このセッションの Status の一覧 (実行している登録と、同じ cwd の owner "cwd" の登録) に無い`,
        );
        return;
      }
      daemon.log.info(`watch ${req.id} stopped from the Web UI of ${req.session_id}`);
      await abortWatch(daemon, req.id, "user_abort");
      send(conn, { ok: true, id: req.id });
      return;
    }

    case "session_restart": {
      // DR-0028 「restart」: user role only, as session_kill. Counted as one of
      // the launches from the first check to the reply, so the in-flight
      // bound and a shutdown's wait cover the stop as well as the launch.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_restart' requires user role");
        return;
      }
      const started = startRestart(daemon, "user", req.session_id, {
        prompt: req.prompt,
        model: req.model,
        effort: req.effort,
      });
      if (!started.ok) {
        sendErr(conn, started.code, started.msg);
        return;
      }
      const outcome = await started.running;
      if (!outcome.ok) {
        sendErr(conn, outcome.code, outcome.msg);
        return;
      }
      send(conn, outcome.response);
      return;
    }

    case "session_rename": {
      // user role only, same posture as session_kill (DR-0047): renaming a
      // session is the person's, and a session-role agent must not rename
      // its peers.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_rename' requires user role");
        return;
      }
      // Title validation happens before any module is asked so a malformed
      // title costs nothing but a synchronous invalid_args.
      const titleCheck = validateRenameTitle(req.title);
      if (!titleCheck.ok) {
        sendErr(conn, ErrorCode.invalid_args, titleCheck.msg);
        return;
      }
      const sid = req.session_id;
      // Slow reply: it waits for the modules' replies, up to
      // SESSION_RENAME_DEADLINE_MS (DR-0029).
      const { outcome, tries } = await renameSession(
        sid,
        titleCheck.title,
        productionSessionRenameDeps(
          productionSidecarDeps(daemon.sidecarReplies),
          daemon.sidecarRuns,
          (s) => daemon.sessions.has(s),
        ),
      );
      daemon.log.info(
        `session_rename: session_id=${sid} result=${outcome.ok ? outcome.outcome : outcome.code}` +
          ` tries=[${tries.map((t) => `${t.id} ${t.to} ${t.result}`).join(", ")}]`,
      );
      if (!outcome.ok) {
        sendErr(conn, outcome.code, outcome.msg);
        return;
      }
      send(conn, { ok: true, title: titleCheck.title, outcome: outcome.outcome });
      return;
    }

    case "user_prompt": {
      // user role only (DR-0035 §4): what this op puts into a session is
      // recorded as a person's typing, so no session-role agent may call it.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'user_prompt' requires user role");
        return;
      }
      // By this daemon's clock, the one the session's transcript rows are
      // written by (DR-0035 §5): an unconfirmed reply carries it.
      const receivedAt = new Date().toISOString();
      // Slow reply: it waits for the session's hooks module to reply, up to
      // USER_PROMPT_DEADLINE_MS. Other requests on this connection run on
      // meanwhile (DR-0029).
      // It goes in the session's line of sends with the comments sent
      // (DR-0062 P27): the module puts one prompt in at a time, so one from
      // outside the line would eat into the deadline of the one in it.
      const { tries, ...outcome } = await daemon.comments.inSendLine(req.session_id, () =>
        userPrompt(
          {
            sid: req.session_id,
            text: req.text,
            override: {
              ...(req.model !== undefined ? { model: req.model } : {}),
              ...(req.effort !== undefined ? { effort: req.effort } : {}),
            },
            ...(req.mode !== undefined ? { mode: req.mode } : {}),
          },
          productionInputDeps(daemon.sidecarReplies, daemon.sidecarRuns),
        ),
      );
      daemon.log.info(
        `session-input -> ${req.session_id}${req.mode !== undefined ? ` (${req.mode})` : ""}: ${outcome.outcome}` +
          (outcome.outcome === "not_delivered" ? ` (${outcome.reason})` : "") +
          ` tries=[${tries.map((t) => `${t.id} ${t.to} ${t.result}`).join(", ")}]`,
      );
      send(
        conn,
        outcome.outcome === "unconfirmed"
          ? { ok: true, ...outcome, received_at: receivedAt }
          : { ok: true, ...outcome },
      );
      return;
    }

    case "request_override": {
      // user role only (DR-0041 §3): what a session's requests run on is the
      // person's to change, not a session's, for itself or another.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'request_override' requires user role");
        return;
      }
      const sid = req.session_id;
      const patch = {
        ...(req.model !== undefined ? { model: req.model } : {}),
        ...(req.effort !== undefined ? { effort: req.effort } : {}),
      };
      const override = daemon.sessionOverrides.change(sid, patch);
      // The fields the change named go out of the one-shot override too
      // (DR-0041 §6.5): `null` returns a field to the session's own value.
      const named = namedFields(patch);
      const args = { ...override, ...(named.length > 0 ? { clear_once: named } : {}) };
      // Slow reply: it waits for the modules' replies, up to
      // REQUEST_OVERRIDE_DEADLINE_MS (DR-0029).
      const { delivery, tries } = await sendRequestOverride(
        sid,
        args,
        daemon.sidecarRuns.liveOf(sid),
        productionRequestOverrideDeps(productionSidecarDeps(daemon.sidecarReplies)),
      );
      daemon.log.info(
        `request-override -> ${sid}: ${JSON.stringify(args)} ${delivery}` +
          ` tries=[${tries.map((t) => `${t.id} ${t.to} ${t.result}`).join(", ")}]`,
      );
      send(conn, { ok: true, delivery });
      return;
    }

    case "turn_abort": {
      // user role only (DR-0044 §2): stopping a session's turn is the
      // person's, not a session's, for itself or another.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'turn_abort' requires user role");
        return;
      }
      const sid = req.session_id;
      // Slow reply: it waits for the modules' replies, up to
      // TURN_ABORT_DEADLINE_MS (DR-0029).
      const { outcome, tries } = await abortTurn(
        sid,
        productionTurnAbortDeps(
          productionSidecarDeps(daemon.sidecarReplies),
          daemon.sidecarRuns,
          (s) => daemon.sessions.has(s),
        ),
      );
      daemon.log.info(
        `turn_abort: session_id=${sid} result=${outcome.ok ? "aborted" : outcome.code}` +
          ` tries=[${tries.map((t) => `${t.id} ${t.to} ${t.result}`).join(", ")}]`,
      );
      if (!outcome.ok) {
        sendErr(conn, outcome.code, outcome.msg);
        return;
      }
      send(conn, { ok: true });
      return;
    }

    case "secret_put": {
      // user role only (DR-0052 §3): handing a secret to a session is the
      // person's.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'secret_put' requires user role");
        return;
      }
      const sid = req.session_id;
      // Wrapped at once, so nothing of the daemon holds the value as text
      // (DR-0052 §8). It takes the session's seat at once, what the session
      // held going, and is takeable before the notice's outcome is known
      // here (DR-0052 §4).
      const put = daemon.secrets.put(sid, new SecretValue(req.value));
      // Slow reply: it waits for the notice to come to its outcome (DR-0029).
      const notice = await sendNotice(
        { from: DIRECT_DELIVERY_DAEMON_SENDER, sid, text: secretNoticeText(put.id) },
        noticeDeps(daemon),
      );
      // No one knows the id of a secret whose notice did not arrive, so
      // nothing could take it: the seat is left empty (DR-0052 §5).
      if (notice.outcome === "not_delivered") daemon.secrets.drop(put.id);
      daemon.log.info(
        `secret_put: session_id=${sid} chars=${String(put.chars)} notice=${notice.outcome}` +
          (notice.outcome === "not_delivered" ? ` (${notice.reason}), dropped` : ", held"),
      );
      // What the webui counts the new value's 削除 down from.
      const held = notice.outcome === "not_delivered" ? undefined : daemon.secrets.status(sid);
      send(conn, {
        ok: true,
        notice,
        chars: put.chars,
        ...(held !== undefined ? { ttl_ms: held.ttl_ms } : {}),
      });
      return;
    }

    case "secret_take": {
      // user role only (DR-0052 §6): the CLI asks as the person's client,
      // and a reply on the session role's path would come back as a tool's
      // result, into the conversation.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'secret_take' requires user role");
        return;
      }
      const taken = daemon.secrets.take(req.id);
      if (taken === undefined) {
        sendErr(
          conn,
          ErrorCode.not_found,
          "no secret is held under this id: it expired (5 minutes after it was handed in), was replaced by a newer one, was deleted, or was never issued",
        );
        return;
      }
      daemon.log.info("secret_take: served");
      // The one place the value is made into text again (DR-0052 §8).
      send(conn, { ok: true, value: taken.reveal() });
      return;
    }

    case "secret_discard": {
      // user role only (DR-0052 §3): the webui's 削除.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'secret_discard' requires user role");
        return;
      }
      if (!daemon.secrets.discard(req.session_id)) {
        sendErr(conn, ErrorCode.not_found, "no secret is held for this session");
        return;
      }
      daemon.log.info(`secret_discard: session_id=${req.session_id}`);
      send(conn, { ok: true });
      return;
    }

    case "secret_status": {
      // user role only (DR-0052 §7): the webui's Status tab asks when it
      // comes to the front.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'secret_status' requires user role");
        return;
      }
      const held = daemon.secrets.status(req.session_id);
      send(conn, { ok: true, ...(held !== undefined ? { held } : {}) });
      return;
    }

    // DR-0062 §9: the comment ops are the person's (user role only): a
    // session's agent does not make or send the person's comments, nor mark
    // its responses read (DR-0068 §4).
    case "comment_add":
    case "comment_update":
    case "comment_delete":
    case "comment_resolve":
    case "read_mark_set":
    case "comment_btw_cancel":
    case "comment_btw_retry":
    case "queue_send":
    case "unconfirmed_settle":
    case "prompt_queue_add":
    case "prompt_queue_update":
    case "prompt_queue_delete": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, `op '${req.op}' requires user role`);
        return;
      }
      await handleCommentOp(daemon, conn, req);
      return;
    }

    case "comment_reply": {
      // DR-0062 §5, §9: the agent's reply to a comment, by its `comment_reply`
      // tool (session role only). The session is the caller: a reply answers
      // a comment its own conversation was given, so it names no session.
      const id = conn.identity;
      if (id?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, "op 'comment_reply' requires session role");
        return;
      }
      const replied = await daemon.comments.reply(id.sid, {
        cid: req.cid,
        body: req.body,
        toolUseId: req.tool_use_id,
      });
      if (!replied.ok) return sendErr(conn, replied.code, replied.msg);
      send(conn, { ok: true, ...replied.value });
      return;
    }

    // DR-0057 §6: user role only. The person's webui reads, saves and loads
    // it; a session's agent must not put code into the person's pages.
    case "userscript_read": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'userscript_read' requires user role");
        return;
      }
      const source = await daemon.userscripts.read();
      send(conn, { ok: true, ...(source !== null ? { source } : {}) });
      return;
    }

    case "userscript_write": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'userscript_write' requires user role");
        return;
      }
      const written = await daemon.userscripts.write(req.source);
      if (!written.ok) {
        daemon.log.info(
          `userscript_write: refused chars=${String(req.source.length)} problems=${String(written.problems.length)}`,
        );
        sendErr(conn, ErrorCode.userscript_invalid, written.problems.join("\n"));
        return;
      }
      daemon.log.info(`userscript_write: saved chars=${String(req.source.length)}`);
      send(conn, { ok: true });
      return;
    }

    case "userscript_load": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'userscript_load' requires user role");
        return;
      }
      const loaded = await daemon.userscripts.load();
      if (!loaded.ok) {
        daemon.log.info(`userscript_load: refused problems=${String(loaded.problems.length)}`);
        sendErr(conn, ErrorCode.userscript_invalid, loaded.problems.join("\n"));
        return;
      }
      send(conn, { ok: true, ...(loaded.js !== undefined ? { js: loaded.js } : {}) });
      return;
    }

    case "userscript_delete": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'userscript_delete' requires user role");
        return;
      }
      if (!(await daemon.userscripts.delete())) {
        sendErr(conn, ErrorCode.not_found, "no userscript is saved");
        return;
      }
      daemon.log.info("userscript_delete: deleted");
      send(conn, { ok: true });
      return;
    }

    // DR-0063 §7: user role only. The person's webui reads and changes a
    // project's autoMode; a session's agent must not widen its own project's
    // allow, nor run claude through the daemon.
    case "project_auto_mode_read": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'project_auto_mode_read' requires user role");
        return;
      }
      const place = await sessionProjectOf(daemon, req.session_id);
      if (place === undefined) {
        sendErr(
          conn,
          ErrorCode.session_not_found,
          `the daemon does not know the cwd of session ${req.session_id}`,
        );
        return;
      }
      const { key, label } = place;
      const [user, builtin] = await Promise.all([
        readUserAutoMode(place.configDir),
        daemon.autoModeDefaults.version(),
      ]);
      // The file is read last, right before the reply: a write that lands
      // while the rest is read is in it, so this reply is never older than
      // the push of that write.
      const read = await daemon.projectAutoMode.read();
      if (!read.ok) {
        sendErr(conn, ErrorCode.project_auto_mode_unreadable, read.msg);
        return;
      }
      send(conn, {
        ok: true,
        key,
        label,
        project: sectionsOf(read.file, key),
        user,
        ...(builtin !== undefined ? { builtin_version: builtin } : {}),
      });
      return;
    }

    case "project_auto_mode_write": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'project_auto_mode_write' requires user role");
        return;
      }
      const change = parseWith(ProjectAutoModeChangeSchema, {
        ...(req.index !== undefined ? { index: req.index } : {}),
        ...(req.before !== undefined ? { before: req.before } : {}),
        ...(req.text !== undefined ? { text: req.text } : {}),
      });
      if (!change.ok) {
        sendErr(conn, ErrorCode.invalid_args, change.failure.summary);
        return;
      }
      const place = await sessionProjectOf(daemon, req.session_id);
      if (place === undefined) {
        sendErr(
          conn,
          ErrorCode.session_not_found,
          `the daemon does not know the cwd of session ${req.session_id}`,
        );
        return;
      }
      const { key } = place;
      const written = await daemon.projectAutoMode.change(key, req.section, change.value);
      if (!written.ok) {
        daemon.log.info(
          `project_auto_mode_write: key=${JSON.stringify(key)} section=${req.section} error=${written.code}`,
        );
        sendErr(conn, written.code, written.msg);
        return;
      }
      if (written.changed) {
        daemon.log.info(
          `project_auto_mode_write: key=${JSON.stringify(key)} section=${req.section} entries=${String(written.project[req.section].length)}`,
        );
        broadcastProjectAutoMode(daemon, key, written.project);
      }
      send(conn, { ok: true, project: written.project });
      return;
    }

    case "auto_mode_defaults_read": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'auto_mode_defaults_read' requires user role");
        return;
      }
      const read = await daemon.autoModeDefaults.read(req.version);
      if (!read.ok) {
        sendErr(conn, read.code, read.msg);
        return;
      }
      send(conn, read);
      return;
    }

    case "user_message": {
      // user role only, as user_prompt: what it adds is recorded as the
      // person's, through the webui (DR-0039 §6).
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'user_message' requires user role");
        return;
      }
      const { tries, ...outcome } = await userMessage(
        { sid: req.session_id, agentId: req.agent_id, text: req.text },
        {
          ...productionSidecarDeps(daemon.sidecarReplies),
          deadlineMs: USER_MESSAGE_DEADLINE_MS,
          runs: daemon.sidecarRuns,
          isRunning: (sid) => daemon.sessions.has(sid),
        },
      );
      daemon.log.info(
        `agent-input -> ${req.session_id} ${req.agent_id}: ${outcome.outcome}` +
          (outcome.outcome === "not_delivered" ? ` (${outcome.reason})` : "") +
          ` tries=[${tries.map((t) => `${t.id} ${t.to} ${t.result}`).join(", ")}]`,
      );
      send(conn, { ok: true, ...outcome });
      return;
    }

    case "sidecar_reply": {
      // The replier is the one the request went to: a request written on a
      // module's pipe is answered on that pipe (DR-0071 Q3, Q6), under
      // whatever id the run is named by then (/clear, /resume).
      if (conn.identity?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, "op 'sidecar_reply' requires session role");
        return;
      }
      // A refused reply is logged: the module's own debug log is the only
      // other place it would show, and a late or misaddressed reply is what
      // explains a user_prompt that came back unconfirmed.
      const reply = req.reply;
      if (!daemon.sidecarReplies.take(reply, conn)) {
        daemon.log.warn(
          `sidecar_reply ${reply.id} from ${conn.identity.sid} refused: no request is waiting under that id for this session (answered already, past its wait, or sent elsewhere)`,
        );
        sendErr(
          conn,
          ErrorCode.not_found,
          `no request to this session's module is waiting under id ${reply.id}`,
        );
        return;
      }
      send(conn, { ok: true });
      return;
    }

    case "module_hello": {
      await nameModuleRun(daemon, conn, req);
      return;
    }

    case "session_facts": {
      // The sender is the session the facts are of: its hooks module asks
      // on its pipe, named as that session (module_hello).
      if (conn.identity?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_facts' requires session role");
        return;
      }
      takeSessionFacts(daemon, conn.identity.sid, req.facts);
      send(conn, { ok: true });
      return;
    }

    case "session_env": {
      // user role only, same posture as session_kill and the fs ops: a
      // session-role agent must not be able to read another session's
      // environment (which routinely holds that session's credentials).
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_env' requires user role");
        return;
      }
      const envRead = await sessionEnv(
        req.session_id,
        productionEnvDeps({
          ...productionKillDeps,
          configDirs: () => scopeDirsOf(daemon, req.session_id),
        }),
      );
      if (!envRead.found) {
        // Unresolvable sid and a pid that failed the verification are the
        // same outcome for the caller, exactly as in session_kill.
        sendErr(conn, ErrorCode.not_found, envRead.msg);
        return;
      }
      send(conn, { ok: true, pid: envRead.pid, env: envRead.env });
      return;
    }

    case "session_search": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_search' requires user role");
        return;
      }
      // The filesystem scan is read-only but slow; the reply comes back when
      // it finishes, which holds back nothing else on this conn. A lookup of
      // one whole session id stays out of the connection's latest-search
      // bookkeeping (SessionSearchRuns).
      const stop =
        req.sid !== undefined && isValidSid(req.sid)
          ? undefined
          : daemon.sessionSearches.begin(conn);
      try {
        const found = await sessionSearch(
          req,
          daemon.log,
          homeConfigDirs(daemon),
          stop ? { stop } : {},
        );
        if (!found.ok) sendErr(conn, found.code, found.msg);
        else send(conn, found.data);
      } finally {
        if (stop) daemon.sessionSearches.end(conn, stop);
      }
      return;
    }

    case "fork_origin": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fork_origin' requires user role");
        return;
      }
      // Same resolver transcript_read uses, so a historical sid is answerable
      // and no path ever comes from the client.
      const resolved = await resolveTranscript(daemon.sessions, req.sid, {
        virtualConfigDirs: () => homeConfigDirs(daemon),
      });
      if (!resolved.ok) {
        sendErr(conn, resolved.code, resolved.msg);
        return;
      }
      // Reading whole sibling transcripts is slow on the first ask for a
      // session; later asks are served from the memo.
      send(conn, { ok: true, origin: await daemon.forkOrigins.resolve(resolved.file, daemon.log) });
      return;
    }

    case "agy_response_read": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'agy_response_read' requires user role");
        return;
      }
      const read = await readAgyResponse(agyDirOf(daemon), req.agyid, req.seq);
      if (!read.ok) sendErr(conn, read.code, read.msg);
      else send(conn, { ok: true, text: read.value });
      return;
    }

    case "agy_step_output_read": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'agy_step_output_read' requires user role");
        return;
      }
      const read = await readAgyStepOutput(agyScopeOf(daemon), req.sid, req.agyid, req.step);
      if (!read.ok) sendErr(conn, read.code, read.msg);
      else send(conn, { ok: true, text: read.value });
      return;
    }

    case "session_dump_file": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_dump_file' requires user role");
        return;
      }
      // Same resolver transcript_read and fork_origin use, so a connected or a
      // historical sid is answerable and no path ever comes from the client.
      const dumpTarget = await resolveTranscript(daemon.sessions, req.sid, {
        virtualConfigDirs: () => homeConfigDirs(daemon),
      });
      if (!dumpTarget.ok) {
        sendErr(conn, dumpTarget.code, dumpTarget.msg);
        return;
      }
      // Dumping reads the whole transcript plus every agent transcript beside
      // it, so this is slow. The destination is the session process's TMPDIR,
      // else the user's temp directory (DR-0081 §3) — nothing here is
      // client-named.
      const dump = await dumpSession(req.sid, {
        transcriptFile: dumpTarget.file,
        ...(req.since !== undefined ? { since: req.since } : {}),
        ...(req.until !== undefined ? { until: req.until } : {}),
        ...(req.no_thinking === true ? { noThinking: true } : {}),
        ...(req.no_agent === true ? { noAgent: true } : {}),
      });
      // Written as text, not jsonl: this file is meant to be picked up and
      // read directly by whatever session inherits it, not parsed as
      // structured data (jsonl invites over-clever reads that burn context or
      // half-read the handoff).
      const dumpDir = dumpDirOf(await daemon.sessionTmpdir(req.sid), userTempDir());
      const dumpFile = writeSessionDumpFile(dump, { dir: dumpDir }, "text");
      daemon.writtenDumps.set(dumpFile, req.sid);
      // Files can open it wherever it landed, the user's temp directory
      // outside the session's root included (DR-0024 §4.3).
      grantWrittenFile(daemon.sessionStatus, req.sid, dumpFile);
      send(conn, { ok: true, path: dumpFile, bytes: fs.statSync(dumpFile).size });
      return;
    }

    case "session_dump_adjust": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_dump_adjust' requires user role");
        return;
      }
      // Waits for a whole model run (minutes); the concurrent dispatch keeps
      // it from holding up other ops (DR-0029).
      const adjusted = await runDumpAdjust(daemon.dumpAdjustDeps, {
        dump: req.path,
        written: daemon.writtenDumps,
        prompt: req.prompt,
        model: req.model,
      });
      if (!adjusted.ok) {
        sendErr(conn, adjusted.code, adjusted.msg);
        return;
      }
      // The dump's sid can open the adjusted file too (DR-0024 §4.3); the
      // dump being one the daemon wrote is what runDumpAdjust checked.
      const dumpSid = daemon.writtenDumps.get(req.path);
      if (dumpSid !== undefined) grantWrittenFile(daemon.sessionStatus, dumpSid, adjusted.path);
      send(conn, { ok: true, path: adjusted.path, bytes: adjusted.bytes });
      return;
    }

    case "fs_list": {
      const result = await fsList(daemon.sessions, req.sid, req.path, {
        virtual: conn.identity?.role === "user" ? fsVirtualOf(daemon) : undefined,
      });
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_read": {
      const result = await fsRead(daemon.sessions, req.sid, req.path, {
        virtual: conn.identity?.role === "user" ? fsVirtualOf(daemon) : undefined,
      });
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_read_external": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fs_read_external' requires user role");
        return;
      }
      const result = await fsReadExternal(daemon.sessions, daemon.sessionStatus, req.sid, req.path);
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_list_workspace": {
      // DR-0026: workspace-folder browsing is a viewer feature (kawaz opens
      // sibling repos from the ワークスペース section). A session AI has no
      // reason to reach outside its containment root through this op, so it's
      // user-role only — same posture as fs_read_external.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fs_list_workspace' requires user role");
        return;
      }
      const result = await fsListWorkspace(
        daemon.sessions,
        daemon.sessionStatus,
        req.sid,
        req.path,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_read_workspace": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fs_read_workspace' requires user role");
        return;
      }
      const result = await fsReadWorkspace(
        daemon.sessions,
        daemon.sessionStatus,
        req.sid,
        req.path,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_stat_batch": {
      // user-role only: fs_stat_batch is a viewer feature (the message-body
      // path linkifier). It reuses fs_read /
      // fs_read_external / fs_read_workspace's authorization surfaces through
      // fsResolveForServe, so no new trust boundary is introduced — sessions
      // (AI) have no reason to probe file existence via the daemon, they read
      // the filesystem directly through their own tool loop.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fs_stat_batch' requires user role");
        return;
      }
      const result = await fsStatBatch(
        daemon.sessions,
        daemon.sessionStatus,
        req.sid,
        req.paths,
        daemon.home,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_find": {
      // user-role only, same posture as fs_list_workspace / fs_stat_batch:
      // searching the tree is a viewer affordance. A session AI enumerates its
      // own filesystem through its own tool loop and has no reason to walk
      // another session's tree through the daemon.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fs_find' requires user role");
        return;
      }
      const result = await fsFind(
        daemon.sessions,
        daemon.sessionStatus,
        req.sid,
        req.kind,
        req.root,
        req.query,
        req.respect_gitignore,
        // Matches fs_list's own historical fallback: a historical (disconnected)
        // session's tree is browsable for user-role readers (DR-0021 §3.1), so
        // searching it must be too, or the search box would go dead exactly on
        // the sessions whose layout the user is least likely to remember.
        { virtual: fsVirtualOf(daemon) },
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_create": {
      // user-role only: fs_create is the symmetric partner of fs_edit under
      // the same authorization surfaces (contained | workspace). A session
      // (AI) creates files via its own tool loop, not through the daemon.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fs_create' requires user role");
        return;
      }
      const result = await fsCreate(
        daemon.sessions,
        daemon.sessionStatus,
        req.sid,
        req.path,
        req.kind,
        req.content,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_delete": {
      // user-role only: file deletion is a viewer feature,
      // gated behind an explicit confirm() dialog on the client side. A
      // session (AI) does not delete files via the daemon.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fs_delete' requires user role");
        return;
      }
      const result = await fsDelete(
        daemon.sessions,
        daemon.sessionStatus,
        req.sid,
        req.path,
        req.kind,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "fs_edit": {
      // user-role only: fs_edit is a viewer feature that overwrites arbitrary
      // text files under the same authorization surfaces the read ops use.
      // A session-role connection has no reason to overwrite files this way,
      // so the role gate is identical to fs_read_external / fs_read_workspace.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'fs_edit' requires user role");
        return;
      }
      const result = await fsEdit(
        daemon.sessions,
        daemon.sessionStatus,
        req.sid,
        req.path,
        req.kind,
        req.content,
        req.expected_mtime,
        req.expected_size,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "sandbox_grant": {
      // user-role only (DR-0030 §4.1), for the same reason every absolute-path
      // fs op is: this is a viewer affordance. A session (AI) reads files
      // through fs_read and has no browser to open a preview in.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'sandbox_grant' requires user role");
        return;
      }
      const result = await mintSandboxGrant(
        daemon.sandboxGrants,
        daemon.sandboxOrigin,
        daemon.sessions,
        daemon.sessionStatus,
        req.sid,
        req.path,
        req.kind,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, {
        ok: true,
        gid: result.grant.gid,
        token: result.grant.token,
        url: result.url,
        exp: result.grant.exp,
      });
      return;
    }

    case "sandbox_grant_svg": {
      // user-role only, as sandbox_grant: the webui's 実行 of an svg code
      // block (DR-0067 §2). The text is the webui's own; nothing is read.
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'sandbox_grant_svg' requires user role");
        return;
      }
      const result = mintSandboxSvgGrant(daemon.sandboxGrants, daemon.sandboxOrigin, req.content);
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, {
        ok: true,
        gid: result.grant.gid,
        token: result.grant.token,
        url: result.url,
        exp: result.grant.exp,
      });
      return;
    }

    case "sandbox_revoke": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'sandbox_revoke' requires user role");
        return;
      }
      // Unconditionally ok: see SandboxRevokeRequest's doc comment — an
      // unknown gid is indistinguishable from one that just expired, and
      // neither is something the caller can act on.
      revokeSandboxGrant(daemon.sandboxGrants, req.gid);
      send(conn, { ok: true });
      return;
    }

    case "transcript_read": {
      const wantsAgent =
        req.agent_id !== undefined || req.run_id !== undefined || req.teammate !== undefined;
      // DR-0025 §4: agent / teammate transcripts are a webui viewer
      // feature (drilldown UI, TL of subagents). A session (AI) does not
      // read its own subagents' transcripts, so refuse the extended shape
      // outside the user role — mirrors the role gate on `agents` /
      // `transcript_subscribe`.
      if ((wantsAgent || req.agyid !== undefined) && conn.identity?.role !== "user") {
        sendErr(
          conn,
          ErrorCode.bad_request,
          "transcript_read agent_id/run_id/teammate/agyid require user role",
        );
        return;
      }
      // DR-0073 §11: an agy conversation's Timeline reads agy's own
      // transcript of it, by the same byte-offset paging, for a conversation
      // `sid` started or one of its descendants (agy-view.ts's
      // agyTranscriptFile, DR-0073 §1).
      if (req.agyid !== undefined) {
        if (wantsAgent) {
          sendErr(
            conn,
            ErrorCode.invalid_args,
            "transcript_read agyid takes no agent_id/run_id/teammate",
          );
          return;
        }
        const read = await readAgyTranscript(agyScopeOf(daemon), req.sid, req.agyid, {
          before: req.before,
          after: req.after,
          maxBytes: req.max_bytes,
        });
        if (!read.ok) sendErr(conn, read.code, read.msg);
        else send(conn, { ok: true, ...read.value });
        return;
      }
      const result = await transcriptRead(
        daemon.sessions,
        req.sid,
        { before: req.before, after: req.after, maxBytes: req.max_bytes },
        {
          virtualConfigDirs:
            conn.identity?.role === "user" ? () => homeConfigDirs(daemon) : undefined,
          agentId: req.agent_id,
          runId: req.run_id,
          teammate: req.teammate,
        },
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    // user role only (webui-only op): the agents rows
    // result is not something a session (AI) needs to see.
    case "agents": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'agents' requires user role");
        return;
      }
      send(conn, {
        ok: true,
        agents: agentsWithModule(daemon, daemon.agentsPoller.cache.agents),
        polled_at: daemon.agentsPoller.cache.polledAt,
      });
      return;
    }

    // user role only, same rationale as "agents": which sessions are stopped
    // on an API error is a webui display concern.
    case "session_errors": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_errors' requires user role");
        return;
      }
      // A watch started moments ago may still be folding; the op contract is a
      // settled list, so wait for the scans already under way.
      await relaysCaughtUp(daemon.transcriptRelay);
      send(conn, { ok: true, errors: sessionErrorEntries(daemon.sessionErrors) });
      return;
    }

    // user role only, same posture as "agents"/"session_errors": the host's
    // credential quota is an operator's view, and a session-role agent has no
    // use for the standing of credentials it does not choose between.
    case "llm_usage": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'llm_usage' requires user role");
        return;
      }
      const usageUrl = daemon.config.llm_usage_url;
      if (!usageUrl) {
        sendErr(conn, ErrorCode.llm_usage_not_configured, "llm usage endpoint is not configured");
        return;
      }
      // Slow for session_search's reason: the upstream fetch can take seconds.
      // `refresh` reaches upstream as a real probe and can spend rate limit,
      // so it is passed through only when the client asked for it explicitly
      // (the webui's manual button, never its polling).
      const usage = await fetchLlmUsage(usageUrl, req.refresh === true);
      if (!usage.ok) sendErr(conn, usage.code, usage.msg);
      else send(conn, usage.data);
      return;
    }

    // Same role rationale as "llm_usage": what the host's credentials cost is
    // an operator's view, not something a session's agent has a use for.
    case "llm_stats": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'llm_stats' requires user role");
        return;
      }
      const statsUrl = daemon.config.llm_stats_url;
      if (!statsUrl) {
        sendErr(conn, ErrorCode.llm_stats_not_configured, "llm stats endpoint is not configured");
        return;
      }
      // Validated here rather than passed through: an out-of-range window is
      // the client's bug, and forwarding it would hide that behind an error
      // that looks like the gateway's.
      if (req.days !== undefined && !isValidDays(req.days)) {
        sendErr(
          conn,
          ErrorCode.invalid_args,
          `op 'llm_stats' days must be an integer in ${LLM_STATS_DAYS_MIN}..${LLM_STATS_DAYS_MAX}`,
        );
        return;
      }
      const stats = await fetchLlmStats(statsUrl, req.days);
      if (!stats.ok) sendErr(conn, stats.code, stats.msg);
      else send(conn, stats.data);
      return;
    }

    // Same role rationale again: which upstream providers are up is a property
    // of the host's gateway, and a session's agent neither chooses routes nor
    // has anywhere to show this.
    case "llm_status": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'llm_status' requires user role");
        return;
      }
      const statusUrl = daemon.config.llm_status_url;
      if (!statusUrl) {
        sendErr(conn, ErrorCode.llm_status_not_configured, "llm status endpoint is not configured");
        return;
      }
      // `refresh` makes the gateway re-read every configured status page, so
      // it is passed through only for the screen's own button — never for the
      // fetch a connecting client makes, and never for the webhook-driven
      // re-read (the gateway refreshes its sources on that trigger itself).
      const status = await fetchLlmStatus(statusUrl, req.refresh === true);
      if (!status.ok) sendErr(conn, status.code, status.msg);
      else send(conn, { ok: true, ...status.data });
      return;
    }

    case "translate": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'translate' requires user role");
        return;
      }
      // Translation.framework and helper process I/O are async; a thrown
      // helper failure is mapped to translate_helper_failed here rather than
      // falling through to the dispatch-wide `internal`.
      let translated;
      try {
        translated = await daemon.translator.translate(req.texts);
      } catch (error) {
        daemon.log.error(`op 'translate' failed: ${String(error)}`);
        sendErr(conn, ErrorCode.translate_helper_failed, String(error));
        return;
      }
      if (translated.ok) send(conn, { ok: true, results: translated.results });
      else sendErr(conn, translated.code, translated.msg);
      return;
    }

    // user role only, same rationale as "agents": live-tailing a transcript is a
    // webui viewer feature, not something a session needs from the wire protocol.
    case "transcript_subscribe": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'transcript_subscribe' requires user role");
        return;
      }
      // An agy conversation's Timeline (DR-0073 §11) is followed on agy's own
      // transcript of it (agy-transcript-follow.ts): its lines come as
      // ev:"transcript" with the same `agyid`, from the size in the reply.
      if (req.agyid !== undefined) {
        if (agentRefOf(req) !== null) {
          sendErr(
            conn,
            ErrorCode.invalid_args,
            "transcript_subscribe agyid takes no agent_id/run_id/teammate",
          );
          return;
        }
        const sid = req.sid;
        await daemon.agyTranscripts.subscribe(sid, req.agyid, conn, (answer) => {
          if (!answer.ok) sendErr(conn, answer.code, answer.msg);
          else send(conn, { ok: true, sid, size: answer.value.size });
        });
        return;
      }
      // An agent's Timeline (DR-0025 §4) is followed on its own transcript,
      // resolved and checked as transcript_read resolves it.
      const agent = agentRefOf(req);
      const result =
        agent === null
          ? relaySubscribe(daemon.transcriptRelay, daemon.sessions, req.sid, conn)
          : await relaySubscribeAgent(
              daemon.transcriptRelay,
              daemon.sessions,
              req.sid,
              agent,
              conn,
              () => daemon.connections.has(conn),
            );
      // Which tab followed which Timeline, and when it stopped: a Timeline that
      // does not move is told apart from one nobody follows only by this.
      logTranscriptSubscription(
        daemon,
        conn,
        "subscribe",
        { sid: req.sid, agent },
        result.ok ? "ok" : result.code,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, ...result.data });
      return;
    }

    case "transcript_unsubscribe": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'transcript_unsubscribe' requires user role");
        return;
      }
      if (req.agyid !== undefined) {
        daemon.agyTranscripts.unsubscribe(req.agyid, conn);
        send(conn, { ok: true, sid: req.sid });
        return;
      }
      const agent = agentRefOf(req);
      relayUnsubscribe(daemon.transcriptRelay, req.sid, conn, agent);
      logTranscriptSubscription(daemon, conn, "unsubscribe", { sid: req.sid, agent }, "ok");
      send(conn, { ok: true, sid: req.sid });
      return;
    }

    // The rows its hooks module saw go into the caller's conversation (DR-0045
    // §2). The jsonl is read on for the Timelines that follow it: the main
    // thread's rows for the session's, and an agent's rows (in its own file)
    // for that agent's (DR-0025 §4), not a `queue` row, which has no line.
    case "transcript_push": {
      if (conn.identity?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, "op 'transcript_push' requires session role");
        return;
      }
      const sid = conn.identity.sid;
      const pushed = req.rows;
      // The rows not read off the file yet are new: their tool calls are acted
      // on (DR-0045 §6). Told before the read below, which may reach them;
      // while a catch-up read is under way, once it has read the file to
      // where it stood (what it has read before that is only part of it, and
      // compaction pushes the rows it keeps again).
      relayAfterCatchUp(daemon.transcriptRelay, sid, () => {
        const fresh = pushed.filter((row) => !relayHasRead(daemon.transcriptRelay, sid, row.uuid));
        actOnPushedRows(daemon.rowEffects, sid, fresh, {
          speak: (speech) => speakFor(daemon, sid, speech),
        });
        // A bash mode command's row comes once it has ended: the tabs that
        // ran it from a request (「! で実行」, DR-0040 §11) learn it is done.
        // The new rows only, as above.
        for (const command of bashCommandsEnded(fresh)) {
          broadcastBashCommandEnded(daemon, sid, command);
        }
      });
      // A subagent's or teammate's say is the session's to read too (DR-0050
      // §10): its row is in the agent's own file, so the push is where it is
      // seen.
      if (takeAgentSaysOf(daemon.sayUnread, sid, req.rows, new Date().toISOString())) {
        broadcastSayUnread(daemon);
      }
      // The session working, at the push's time (DR-0053 §3): an agent's row
      // (its file is not the session's reading), and a person's input
      // (pushedPersonInput), which the module pushes as Claude Code takes it
      // into the conversation, so the push's time is when the conversation
      // moved, whether or not its line can be read (no file, a file that does
      // not read, a line written past the relay's wait, a catch-up under
      // way). An input already read (delivered again) moves nothing, and
      // every other main-thread row moves it by its line's time once read
      // (session-activity.ts): an assistant row pushed again after
      // `/compact`, with no new line, does not.
      const working = req.rows.some((row) =>
        row.agent_id !== undefined
          ? row.door !== "queue"
          : pushedPersonInput(row) && !relayHasRead(daemon.transcriptRelay, sid, row.uuid),
      );
      if (working && movedActivity(daemon, sid, nowIso())) maybeBroadcastPeers(daemon);
      const uuids = req.rows.flatMap((row) =>
        row.agent_id === undefined && row.door !== "queue" ? [row.uuid] : [],
      );
      if (uuids.length > 0) {
        relayPushed(daemon.transcriptRelay, daemon.sessions, sid, uuids);
        // A comment sent may be among them (DR-0062 §11).
        daemon.comments.rowsPushed(sid);
      }
      const agentUuids = new Map<string, string[]>();
      for (const row of req.rows) {
        if (row.agent_id === undefined || row.door === "queue") continue;
        agentUuids.set(row.agent_id, [...(agentUuids.get(row.agent_id) ?? []), row.uuid]);
      }
      for (const [agentId, ofAgent] of agentUuids) {
        relayPushedToAgent(daemon.transcriptRelay, sid, agentId, ofAgent);
      }
      // Rows went into the conversation, so its file is there now if it was not when last looked at (DR-0053 §1).
      const pushedFor = daemon.sessions.get(sid);
      if (pushedFor !== undefined) queueTranscriptFacts(daemon, pushedFor);
      send(conn, { ok: true });
      return;
    }

    // The samples of the engine's events the caller's hooks module wrote, a
    // module of an older version (DR-0070 §6), written into the session's
    // directory. One file at a time per session.
    case "event_samples": {
      if (conn.identity?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, "op 'event_samples' requires session role");
        return;
      }
      const sid = conn.identity.sid;
      const taken = await daemon.eventSamplesQueue(sid, () =>
        takeEventSamples(daemon.paths.stateDir, sid, req.path),
      );
      if (taken.ok) {
        // Each one taken says an older module is still running: the
        // receiver goes once none comes (issue 2026-12-09-remove-event-samples-op).
        daemon.log.info(`event_samples: session_id=${sid} taken from an older module`);
        send(conn, { ok: true });
        return;
      }
      const { failure } = taken;
      daemon.log.warn(
        `event_samples: session_id=${sid} ${req.path} not taken (${failure.kind}): ${clipRefusal(failure.message)}`,
      );
      sendErr(
        conn,
        failure.kind === "unreadable"
          ? ErrorCode.not_found
          : failure.kind === "invalid"
            ? ErrorCode.invalid_args
            : ErrorCode.state_not_writable,
        `${req.path}: ${clipRefusal(failure.message)}`,
      );
      return;
    }

    // The browser half of the transcript trace. The daemon can time everything up
    // to the wire write; ws_receive/store_dispatch/dom_commit only exist in the
    // tab, so the tab posts them back and they land in the same trace.jsonl,
    // correlated by (sid, start, end). User role only, like the tail ops it
    // annotates. Points are timestamped in the browser: a skewed client clock
    // shifts its own three points together, so browser-to-browser deltas stay
    // usable even when they don't line up with the daemon's clock.
    case "client_trace": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'client_trace' requires user role");
        return;
      }
      const points = req.points.slice(0, CLIENT_TRACE_MAX_POINTS);
      // Every point of a batch is queued in this turn, so they share one flush;
      // awaiting the last of them is awaiting the whole batch reaching disk,
      // which is what makes `written` an honest count rather than an intent.
      let written: Promise<void> | null = null;
      for (const point of points) {
        written = daemon.trace.write({
          ts: point.ts,
          comp: point.comp,
          edge: point.edge,
          kind: point.kind,
          sid: req.sid,
          start: req.start,
          end: req.end,
          size: req.size,
          elapsed_ms: req.elapsed_ms,
          sampled: req.sampled,
        });
      }
      if (written) await written;
      send(conn, { ok: true, sid: req.sid, written: points.length });
      return;
    }

    case "session_status": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_status' requires user role");
        return;
      }
      const result = await getSessionStatus(daemon.sessionStatus, daemon.sessions, req.sid);
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, sid: req.sid, ...result.data });
      return;
    }

    case "session_status_subscribe": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_status_subscribe' requires user role");
        return;
      }
      const result = await subscribeSessionStatus(
        daemon.sessionStatus,
        daemon.sessions,
        req.sid,
        conn,
      );
      if (!result.ok) {
        sendErr(conn, result.code, result.msg);
        return;
      }
      send(conn, { ok: true, sid: req.sid, ...result.data });
      // The tab looks at the session, whichever tab of it: its comments come
      // with the status (DR-0062 §10).
      void daemon.comments.watch(req.sid, conn);
      return;
    }

    case "session_status_unsubscribe": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'session_status_unsubscribe' requires user role");
        return;
      }
      unsubscribeSessionStatus(daemon.sessionStatus, req.sid, conn);
      daemon.comments.unwatch(req.sid, conn);
      send(conn, { ok: true, sid: req.sid });
      return;
    }

    // DR-0043 §6: user role only — a session's agent must not be able to
    // replace the binary every session on this host runs. Slow (the
    // download), and the connection's other requests run beside it.
    case "claude_update": {
      if (conn.identity?.role !== "user") {
        sendErr(conn, ErrorCode.bad_request, "op 'claude_update' requires user role");
        return;
      }
      if (daemon.claudeUpdateRunning) {
        daemon.log.info(
          `claude_update: exit_code=- version=- error=${ErrorCode.claude_update_busy}`,
        );
        sendErr(conn, ErrorCode.claude_update_busy, "a claude update is already running");
        return;
      }
      daemon.claudeUpdateRunning = true;
      const outcome = await runClaudeUpdate(daemon.claudeUpdateDeps).finally(() => {
        daemon.claudeUpdateRunning = false;
      });
      if (!outcome.ok) {
        daemon.log.info(
          `claude_update: exit_code=${outcome.exitCode ?? "-"} version=- error=${outcome.code}`,
        );
        sendErr(conn, outcome.code, outcome.msg);
        return;
      }
      daemon.log.info(`claude_update: exit_code=0 version=${outcome.version}`);
      const observed = { version: outcome.version, observed_at: outcome.observedAt };
      daemon.claudeVersion = observed;
      send(conn, { ok: true, version: outcome.version, exit_code: 0 });
      broadcastClaudeVersion(daemon, observed);
      return;
    }

    case "agy_models": {
      // The tool's choices, asked when the module registers it (DR-0066 §3).
      if (conn.identity?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, `op '${req.op}' requires session role`);
        return;
      }
      const series = await daemon.agyModels.list();
      if (series === undefined) {
        const why = daemon.agyModels.missing();
        sendErr(
          conn,
          daemon.config.agy === undefined
            ? ErrorCode.agy_not_configured
            : ErrorCode.agy_models_unavailable,
          why,
        );
        return;
      }
      const efforts = new Set([...series.values()].flatMap((s) => agyEffortsOf(s)));
      send(conn, {
        ok: true,
        models: [...series.keys()],
        efforts: AGY_EFFORTS.filter((e) => efforts.has(e)),
      });
      return;
    }

    case "conversation_wake": {
      // The asking session's main conversation stopped with a text the
      // module added not read (an agy response, a watch notice: DR-0066 §7,
      // K16, DR-0077 §16): the module asks, and only of its own session, the
      // wake of no content in its peer socket (K17).
      const id = conn.identity;
      if (id?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, `op '${req.op}' requires session role`);
        return;
      }
      const woken = await wakeSession({ sid: id.sid, text: EMPTY_WAKE_TEXT }, wakeDeps(daemon));
      daemon.log.info(`${req.op}: ${id.sid} ${woken ? "woken" : "not woken"}`);
      send(conn, { ok: true, woken });
      return;
    }

    case "watch_run":
    case "watch_abort":
    case "watch_status":
    case "watch_report": {
      // The tool watch (DR-0077 §17): asked by a module's pipe, as the run it
      // named, whose process the registrations are tied to.
      const runner = conn.moduleRun;
      if (conn.identity?.role !== "session" || runner === undefined) {
        sendErr(conn, ErrorCode.bad_request, `op '${req.op}' requires a module's named pipe`);
        return;
      }
      await serveWatchOp(daemon, conn, runner, req);
      return;
    }

    case "agy_run":
    case "agy_status":
    case "agy_abort": {
      // The tool `agy` (DR-0066 §3): session role only, the asking session
      // named by the connection.
      const id = conn.identity;
      if (id?.role !== "session") {
        sendErr(conn, ErrorCode.bad_request, `op '${req.op}' requires session role`);
        return;
      }
      if (req.op === "agy_run") {
        // agy's start (`init`, up to AGY_INIT_WAIT_MS) can outlast the wait
        // the tool's hook can take: a run not taken or refused by then is
        // answered `running`, and what became of it is told into the asking
        // conversation, as a late launch's (DR-0066 §6, DR-0071 Q12).
        const cwd =
          daemon.agentsPoller.cache.agents.find((a) => a.sessionId === id.sid)?.cwd ??
          daemon.sessions.get(id.sid)?.meta.cwd;
        const running = daemon.agy.run(
          {
            sid: id.sid,
            ...(req.agent_id !== undefined ? { agentId: req.agent_id } : {}),
            ...(cwd !== undefined ? { cwd } : {}),
            ...(req.tmpdir !== undefined ? { tmpdir: req.tmpdir } : {}),
          },
          req.run,
        );
        const within = await withinToolWait(daemon, running);
        if (within.late) {
          const to = {
            sid: id.sid,
            ...(req.agent_id !== undefined ? { agentId: req.agent_id } : {}),
          };
          keepToolNotice(
            daemon,
            "agy_run",
            running.then((ended) =>
              tellLateOutcome(daemon, "agy_run", to, agyRunOutcomeNotice(ended)),
            ),
          );
          send(conn, { ok: true, outcome: "running" });
          return;
        }
        const answered = within.value;
        if (!answered.ok) {
          daemon.log.info(`${req.op}: ${id.sid}: refused ${answered.code}: ${answered.msg}`);
          sendErr(conn, answered.code, answered.msg);
          return;
        }
        send(conn, answered.value);
        return;
      }
      const answered =
        req.op === "agy_status"
          ? await daemon.agy.status(id.sid, req.status)
          : await daemon.agy.abort(req.abort.agyid);
      if (!answered.ok) {
        daemon.log.info(`${req.op}: ${id.sid}: refused ${answered.code}: ${answered.msg}`);
        sendErr(conn, answered.code, answered.msg);
        return;
      }
      send(conn, answered.value);
      return;
    }

    case "shutdown": {
      send(conn, { ok: true, stopping: true });
      void shutdownDaemon(daemon, req.reason);
      return;
    }

    default: {
      // Every op the request schema reads has a case above; an unknown op is
      // answered before dispatch (refuseRequest).
      const unhandled: never = req;
      void unhandled;
      return;
    }
  }
}

// --- lifecycle -------------------------------------------------------------

/** Stop everything the daemon runs, tell every connection, release what can
 * block a successor, then end the host (`daemon.exit`). */
export async function shutdownDaemon(daemon: Daemon, reason?: string): Promise<void> {
  if (daemon.shuttingDown) return;
  daemon.shuttingDown = true;
  daemon.log.info(`graceful shutdown (${reason ?? ""})`);
  // The launches running are answered before anything stops: each ends by
  // its own deadline (launch_timeout_seconds, then SIGTERM), and its asker would
  // otherwise not know whether a session was started (DR-0018 §3.5).
  if (daemon.launches.size > 0) {
    daemon.log.info(`graceful shutdown: waiting for ${String(daemon.launches.size)} launches`);
    await Promise.allSettled(daemon.launches);
  }
  // agy's processes are let finish their turns, for the next daemon to read
  // (DR-0066 §10): the runs taken are answered, then their standard input
  // closes, no signal goes. Before the tellings below: a run answered
  // `running` while the shutdown waits for it is told among them. One that
  // fails is logged, and what follows still stops.
  try {
    await daemon.agy.shutdown();
  } catch (e) {
    daemon.log.error(`graceful shutdown: agy: ${errorText(e)}`);
  }
  // The tellings of what became of the tools' requests answered `running`:
  // their work (a launch, an agy run) is done by now.
  if (daemon.toolNotices.size > 0) {
    await Promise.allSettled(daemon.toolNotices);
  }
  // The btws running stop with the daemon, and their answers' last records
  // are on disk before the next daemon reads them (DR-0062 §8).
  await daemon.comments.stopBtws();
  // The comment lines written so far are on disk; a send still waiting on
  // its answer is read as unconfirmed by the next daemon (DR-0062 §8).
  await daemon.comments.written();
  daemon.testLifeline?.release();
  stopAgentsPoller(daemon.agentsPoller);
  daemon.autoRestart.stop();
  daemon.watchFiles.stop();
  daemon.settingsDiffNotifier.stop();
  daemon.agentActivity.stop();
  daemon.secrets.stop();
  daemon.translator.stop();
  stopAllRelays(daemon.transcriptRelay);
  stopAllSessionStatus(daemon.sessionStatus);
  daemon.agyTrees.close();
  if (daemon.peersActivityPush !== null) {
    daemon.peersActivityPush.cancel();
    daemon.peersActivityPush = null;
  }
  // The transcript reads still queued see the shutdown and read nothing; the one under way, if any, is let finish, so that no file is left open.
  await daemon.transcriptFactsReads(async () => {});
  daemon.networkWatch?.stop();
  daemon.llmStatusRefresher?.stop();
  daemon.login.stop();
  daemon.sessionSaver.stop();
  daemon.peerInjector.close();
  // The next daemon reads the state of the requests for permission at its
  // start, which comes once the lock is released below: the last change has
  // to be in the file by then.
  await daemon.permits.written;

  // Notify every connection — UDS and WS alike, `send` doesn't care which — before
  // tearing down either transport so both sides can receive the restarting frame.
  const ev: RestartingStreamEvent = { ev: "restarting", ...(reason ? { reason } : {}) };
  for (const conn of daemon.connections) send(conn, ev);

  // UDS disappearance is the sole boundary clients use to conclude that this
  // daemon has yielded. Release every resource that can block its successor
  // before closing UDS. The predecessor deliberately leaves the socket pathname:
  // after releasing the lock, unlinking it could delete a successor's newly bound
  // socket; the next lock holder owns the existing stale-socket cleanup at startup.
  await releaseDaemonResources({
    stopHttp: async () => {
      await Promise.allSettled(daemon.httpListeners.map((listener) => listener.stop()));
    },
    removePid: () => {
      try {
        fs.unlinkSync(daemon.paths.pid);
      } catch {
        // ignore
      }
    },
    releaseLock: () => daemon.lock.release(),
    stopUds: () => {
      try {
        daemon.server?.stop();
      } catch {
        // ignore
      }
    },
  });
  // The files the daemon writes are closed here, not left to the process
  // exit: a daemon hosted in a test process outlives its shutdown, and an
  // open FileHandle collected by GC is reported as an error.
  await daemon.trace.close();
  daemon.log.close();
  daemon.exit();
}

export interface StartOptions {
  foreground?: boolean;
  /** Non-/ws HTTP requests are delegated here (e.g. webui static/app routes);
   * 404 if absent. Told to prepare once an HTTP listener is up. */
  fallback?: HttpApp;
}

/** `CCMSG_HTTP_BIND` in `env` (DaemonHost.env): comma-separated `host:port` list, `off` to disable, default DEFAULT_HTTP_BIND (DR-0004 §3). */
function resolveHttpBinds(env: Readonly<Record<string, string | undefined>>): string[] {
  const raw = env.CCMSG_HTTP_BIND;
  if (raw === "off") return [];
  const spec = raw && raw.trim() !== "" ? raw : DEFAULT_HTTP_BIND;
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** `CCMSG_HTTP_ALLOW` in `env` (DaemonHost.env): comma-separated CIDR/IP source allowlist, default
 *  DEFAULT_HTTP_ALLOW (DR-0004 §3). Empty/whitespace-only falls back to the
 *  default rather than "allow nothing" — an explicit empty allowlist isn't a supported
 *  way to lock the transport down; use CCMSG_HTTP_BIND=off for that. */
function resolveHttpAllowSpec(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env.CCMSG_HTTP_ALLOW;
  return raw && raw.trim() !== "" ? raw : DEFAULT_HTTP_ALLOW;
}

/** `CCMSG_HTTP_ALLOW_ORIGIN` in `env` (DaemonHost.env): comma-separated extra allowed `Origin` values, on top of
 *  the request's own bind address (always implicitly allowed, see http.ts
 *  isAllowedOrigin). For a reverse proxy in front of this daemon (tailscale serve:
 *  `https://<machine>.<tailnet>.ts.net`) whose Origin doesn't match any bind literally
 *  (DR-0004 §3). Unset/empty = no extra origins. */
function resolveHttpAllowOrigin(env: Readonly<Record<string, string | undefined>>): Set<string> {
  const raw = env.CCMSG_HTTP_ALLOW_ORIGIN;
  if (!raw || raw.trim() === "") return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s !== ""),
  );
}

interface UdsConnState {
  conn: Conn;
  decoder: TextDecoder;
  buffer: string;
  /** Bytes not yet accepted by the kernel due to backpressure (DR-0008: fs_read
   *  responses can be hundreds of KB, well past the point tiny replies
   *  ever hit). `socket.write()` uses sendto(2) directly and returns a short
   *  count instead of blocking/queueing when the socket buffer is full — unlike
   *  Bun's higher-level `ws.send()` on the HTTP/WS side, nothing retries the
   *  remainder for us. `flushPending` below is that retry, driven by both the
   *  writer and the socket's own `drain` event. */
  pending: Buffer[];
}

function flushPending(socket: Bun.Socket<UdsConnState>): void {
  const state = socket.data;
  for (let chunk = state.pending[0]; chunk !== undefined; chunk = state.pending[0]) {
    let n: number;
    try {
      n = socket.write(chunk);
    } catch {
      // socket closing mid-flush; drop the rest, delivery is best-effort
      state.pending.length = 0;
      return;
    }
    if (n < 0) {
      // socket closed/shutting down (Bun: write() returns -1)
      state.pending.length = 0;
      return;
    }
    if (n === chunk.length) {
      state.pending.shift();
      continue;
    }
    // partial write: keep the unsent remainder at the front of the queue and
    // wait for the next `drain` event rather than busy-retrying here.
    state.pending[0] = chunk.subarray(n);
    break;
  }
  try {
    socket.flush();
  } catch {
    // socket may be closing; delivery is best-effort
  }
}

/** Accept the wire on the daemon's UNIX socket (`paths.sock`): each
 * connection's lines go to handleRequest, its writes back are queued past
 * backpressure, and its close removes it from the daemon. */
export function listenUds(daemon: Daemon): Listener {
  return Bun.listen<UdsConnState>({
    unix: daemon.paths.sock,
    socket: {
      open(socket) {
        let peer: { pid: number | undefined } | undefined;
        const peerAsid = socketPeerAsid(socket);
        const conn: Conn = {
          write(line) {
            const state = socket.data;
            state.pending.push(Buffer.from(line, "utf-8"));
            flushPending(socket);
          },
          identity: null,
          subscribed: false,
          peerPid: () => {
            peer ??= { pid: socketPeerPid(socket) };
            return peer.pid;
          },
          ...(peerAsid !== undefined ? { peerAsid } : {}),
        };
        socket.data = { conn, decoder: new TextDecoder(), buffer: "", pending: [] };
        daemon.connections.add(conn);
        // A process of another login than the daemon's connecting (a CLI or a
        // session started in a new login) is one of the moments the current
        // login is read again (DR-0074 §9).
        const own = daemon.login.own;
        if (peerAsid !== undefined && own !== undefined && peerAsid !== own.asid) {
          void daemon.login.refresh();
        }
      },
      drain(socket) {
        flushPending(socket);
      },
      data(socket, chunk) {
        const state = socket.data;
        state.buffer += state.decoder.decode(chunk, { stream: true });
        let idx: number;
        while ((idx = state.buffer.indexOf("\n")) >= 0) {
          const rawLine = state.buffer.slice(0, idx);
          state.buffer = state.buffer.slice(idx + 1);
          if (rawLine.trim() !== "") handleRequest(daemon, state.conn, rawLine);
        }
      },
      close(socket) {
        const state = socket.data;
        if (state) removeConn(daemon, state.conn);
      },
      error(_socket, err) {
        daemon.log.error(`socket error: ${String(err)}`);
      },
    },
  });
}

export async function startDaemon(opts: StartOptions = {}): Promise<void> {
  // The daemon's environment (DaemonHost.env): this process's, read here
  // once. Everything below reads its settings from it, as the daemon's own
  // work reads them from `daemon.env`.
  const env = process.env;
  const paths = resolvePaths(env);
  fs.mkdirSync(paths.stateDir, { recursive: true });
  const log = new Logger(paths.log, !!opts.foreground);

  const lock = tryAcquireLock(paths.lock);
  if (!lock) {
    log.info("another daemon holds the lock; exiting");
    if (opts.foreground) process.stderr.write("ccmsg: daemon already running\n");
    process.exit(0);
  }

  // stale socket left by a crashed predecessor: the lock holder is authoritative
  try {
    if (fs.existsSync(paths.sock)) fs.unlinkSync(paths.sock);
  } catch {
    // ignore
  }

  const httpAllowSpec = resolveHttpAllowSpec(env);
  let httpAllowCidrs: Cidr[];
  try {
    httpAllowCidrs = parseAllowList(httpAllowSpec);
  } catch (e) {
    const msg = `invalid CCMSG_HTTP_ALLOW: ${String(e)}`;
    log.error(msg);
    if (opts.foreground) process.stderr.write(`ccmsg: ${msg}\n`);
    lock.release();
    process.exit(1);
  }
  const httpAllow = httpAllowSpec
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

  migrateLegacyConfigFiles(paths, log);
  writeConfigTypesFile(paths.configDir, VERSION, log);
  // The daemon user's HOME, asked of the OS here and, for `paths`, in
  // resolvePaths above: the daemon takes it from its host (DaemonHost.home).
  const home = os.homedir();
  const loaded = await loadConfig(paths, log, home, env.PATH ?? "");
  if (!loaded.ok) {
    // A configuration that does not read stops the daemon rather than starting
    // it with parts left out (DR-0038 §6). The lines go to daemon.log (and to
    // stderr in the foreground); a CLI that spawned this daemon prints them.
    log.error("config does not read; the daemon does not start");
    for (const line of loaded.errors) log.error(line);
    lock.release();
    process.exit(1);
  }
  const daemon = createDaemon({
    paths,
    config: loaded.config,
    log,
    lock,
    httpAllow,
    env,
    home,
    exit: () => process.exit(0),
  });

  daemon.webhooks = buildWebhookSources(daemon, log);
  daemon.llmStatusRefresher = createStatusRefresher(daemon);
  // The removals of the watch's files whose process ended, written before
  // this daemon started (DR-0077 §19).
  daemon.watchFiles.scan();
  void removeRequestRecordsFile(daemon);
  // The listing of the running sessions it needs is the agents poll's.
  if (agentsPollEnabled(env)) void pruneNotificationState(daemon);

  if (agentsPollEnabled(env)) {
    startAgentsPoller(
      daemon.agentsPoller,
      resolvePollIntervalMs(env),
      () => sessionScope(daemon),
      log,
      async (poll, polledAt) => {
        await syncSessionsFromAgents(daemon, poll);
        maybeBroadcastAgents(daemon, poll.agents, polledAt);
      },
      async (poll) => {
        await resolvePendingTranscripts(daemon, poll);
        // Every round, not only when the rows change: a harness that died
        // leaves a run whose pipe may not have closed yet.
        const begunAfter = daemon.agentsRoundAt;
        daemon.agentsRoundAt = Date.now();
        const answeredDirs = poll.answeredDirs.map((dir) => normalizeConfigDir(dir) ?? dir);
        forgetUnlistedHellos(daemon, answeredDirs, begunAfter);
        const dropped = daemon.sidecarRuns.reconcile(begunAfter);
        for (const run of dropped) {
          daemon.log.info(
            `run ${run.sid}.${run.runId} dropped: its harness is gone (pid=${String(run.pid)})`,
          );
        }
        if (dropped.length > 0) refreshReadiness(daemon);
        endWatchesOfEndedProcesses(daemon, poll.agents);
        await takeAgentsRound(daemon, poll);
      },
    );
    // The patrol's sessions are the poll's rows (DR-0079 §6).
    daemon.autoRestart.start();
  }

  // `CCMSG_NETWORK_WATCH=off` turns the wake off — the switch exists for test
  // daemons, which would otherwise each carry a `route -n monitor` child and
  // hold api-error folds open with no user watching.
  if (env.CCMSG_NETWORK_WATCH !== "off") {
    const sourceFile = env.CCMSG_NETWORK_WATCH_FILE;
    daemon.networkWatch = createNetworkWatch({
      log,
      onOnline: () => {
        wakeStalledSessions(daemon).catch((e: unknown) => {
          log.info(`network online: wake failed: ${errorText(e)}`);
        });
      },
      ...(sourceFile ? fileNetworkSource(sourceFile) : {}),
      ...(env.CCMSG_NETWORK_WATCH_DEBOUNCE_MS
        ? { debounceMs: Number(env.CCMSG_NETWORK_WATCH_DEBOUNCE_MS) }
        : {}),
    });
  }

  // A daemon a test run spawned holds that run's lifeline before it accepts
  // anyone, so a client that reached it knows it is held; one whose run is
  // already gone shuts down without ever listening.
  const lifeline = env.CCMSG_TEST_LIFELINE;
  if (lifeline && lifeline !== "") {
    daemon.testLifeline = await holdTestLifeline(
      lifeline,
      paths.stateDir,
      () => void shutdownDaemon(daemon, "test run ended"),
    );
    if (daemon.shuttingDown) return;
  }

  // Launch outputs past their 7 days (DR-0018 §3.6) go before anyone can ask
  // for a launch that writes more.
  await pruneLaunchOutputs(paths.launches, Date.now(), log);
  // agy's conversations: the records past their lifetime go, and the
  // processes an earlier daemon started are read on (DR-0066 §4, §10).
  await daemon.agy.load();
  // agy's models: the kept list now, `agy models` read in the background
  // (DR-0066 §3).
  await daemon.agyModels.load();

  // The pid file must exist by the time the socket accepts: a client that
  // connects and then reads the pid (the upgrade test does exactly this) would
  // otherwise race the write below listen().
  fs.writeFileSync(paths.pid, `${process.pid}\n`);
  daemon.server = listenUds(daemon);
  // The current login: read now and every minute (DR-0074 §9).
  daemon.login.start();

  fs.chmodSync(paths.sock, 0o600);
  log.info(`listening on ${paths.sock} (v${VERSION})`);
  // A test's probe of this daemon's async file system operations (fs-probe.ts).
  const fsProbe = fsProbeSpec(env.CCMSG_TEST_FS_PROBE);
  if (fsProbe !== undefined) {
    void probeFs(paths.stateDir, fsProbe, log, () => daemon.shuttingDown);
  }
  // The event samples of the form the daemon kept before go into the
  // sessions' directories, in the background (DR-0070 §6).
  void moveOldEventSamples(
    paths.stateDir,
    daemon.eventSamplesQueue,
    log,
    () => daemon.shuttingDown,
  );

  const httpAllowOrigin = resolveHttpAllowOrigin(env);
  // Persisted extra origins (`ccmsg origins add`, origins-file.ts) — read
  // lazily by the listener on Origin-check misses, so additions apply to the
  // next request with no daemon restart and no env involved.
  const originsFile = createOriginsFile(paths.allowedOrigins, log);
  const { fallback } = opts;
  const serveFallback: HttpFallback | undefined =
    fallback !== undefined ? (req) => fallback.fetch(req) : undefined;
  const httpListeners: HttpListener[] = [];
  for (const bindSpec of resolveHttpBinds(env)) {
    try {
      const listener = startHttpListener(
        daemon,
        bindSpec,
        httpAllowCidrs,
        httpAllowOrigin,
        serveFallback,
        originsFile,
      );
      httpListeners.push(listener);
      log.info(`http listening on ${listener.address}`);
    } catch (e) {
      log.error(`failed to bind http ${bindSpec}: ${String(e)}`);
    }
  }
  daemon.httpListeners = httpListeners;
  if (httpListeners.length > 0) {
    daemon.webuiUrls = async () => webuiUrlsOf(httpAllowOrigin, await originsFile.get());
    // The fallback gets ready for its first request now that there is a
    // listener to bring one. A daemon with none (CCMSG_HTTP_BIND=off, every
    // bind failed) does not start it: the webui's build and compression take
    // the process's pool of threads for a second or more on a machine with
    // few cores, and every async file read the daemon makes waits for it.
    if (fallback !== undefined) {
      const preparing = performance.now();
      const took = (): string => `${String(Math.round(performance.now() - preparing))} ms`;
      fallback.prepare().then(
        () => log.info(`http: the fallback has prepared (${took()})`),
        (e: unknown) =>
          log.warn(`http: the fallback's prepare failed after ${took()}: ${String(e)}`),
      );
      log.info("http: the fallback is preparing for its first request");
    }
  }

  // Zero-config tailscale serve origin auto-allow (DR-0004 §3): best-effort, async,
  // never delays or blocks startup. `extraOrigins`/`httpAllowOrigin` is the very Set
  // instance each HTTP listener's closure already holds (see isAllowedOrigin in
  // http.ts) — mutating it after the fact is enough for future requests to see the
  // added origins, no wiring needed back into the listeners themselves.
  if (httpListeners.length > 0) {
    const boundPorts = new Set(
      httpListeners
        .map((l) => Number(l.address.slice(l.address.lastIndexOf(":") + 1)))
        .filter((p) => Number.isInteger(p)),
    );
    const tailscaleBin = env.CCMSG_TAILSCALE_BIN;
    void fetchTailscaleServeOrigins(boundPorts, {
      ...(tailscaleBin && tailscaleBin !== "" ? { bin: tailscaleBin } : {}),
      // Design rationale: production default stays 1000ms (DR-0004 best-effort contract —
      // never delay daemon startup waiting on tailscale). CCMSG_TAILSCALE_STATUS_TIMEOUT_MS
      // exists only so tests can widen the timeout past scheduler jitter on loaded runners.
      timeoutMs: resolveStatusTimeoutMs(1000, env),
      log,
    }).then((origins) => {
      for (const origin of origins) httpAllowOrigin.add(origin);
    });
  }

  process.on("SIGTERM", () => void shutdownDaemon(daemon, "signal"));
  process.on("SIGINT", () => void shutdownDaemon(daemon, "signal"));
}
