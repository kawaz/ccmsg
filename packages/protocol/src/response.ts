// The wire's replies (daemon -> client), by the op each answers (DR-0038).
//
// The daemon answers every request with one reply carrying back its
// `request_id`: either the op's own success shape (`ok: true`, a schema in a
// response-*.ts file beside this one, by topic) or an ErrorResponse
// (`ok: false`). This file joins them by op, so a client that knows which op
// it asked reads the reply with that op's schema (frame.ts).
//
// Fields the client does not know are left out rather than refused
// (`v.object`): ccmsg owns both ends of the wire, and a daemon of the same
// generation may add one.
import * as v from "valibot";
import {
  AgyAbortResponseSchema,
  AgyModelsResponseSchema,
  AgyRunReplySchema,
  AgyStatusResponseSchema,
} from "./agy.ts";
import { ConversationWakeResponseSchema } from "./conversation-wake.ts";
import {
  WatchAbortResponseSchema,
  WatchReportResponseSchema,
  WatchRunResponseSchema,
  WatchStatusResponseSchema,
} from "./watch.ts";
import { AgyResponseReadResponseSchema, AgyStepOutputReadResponseSchema } from "./agy-view.ts";
import type { Output } from "./parse.ts";
import type { RequestOp } from "./request.ts";
import type { ErrorResponse } from "./response-error.ts";
import {
  FsCreateResponseSchema,
  FsDeleteResponseSchema,
  FsEditResponseSchema,
  FsFindResponseSchema,
  FsListResponseSchema,
  FsReadResponseSchema,
  FsStatBatchResponseSchema,
  SandboxGrantResponseSchema,
  SandboxRevokeResponseSchema,
} from "./response-files.ts";
import {
  ClaudeUpdateResponseSchema,
  LlmStatsResponseSchema,
  LlmStatusResponseSchema,
  LlmUsageResponseSchema,
  PingResponseSchema,
  ShutdownResponseSchema,
  TranslateResponseSchema,
} from "./response-host.ts";
import { SessionLaunchResponseSchema } from "./launch.ts";
import { SessionToolResponseSchema } from "./session-tool.ts";
import { PeerListResponseSchema, SendMessageResponseSchema } from "./peer-tools.ts";
import {
  SecretDiscardResponseSchema,
  SecretPutResponseSchema,
  SecretStatusResponseSchema,
  SecretTakeResponseSchema,
} from "./secret.ts";
import {
  UserscriptDeleteResponseSchema,
  UserscriptLoadResponseSchema,
  UserscriptReadResponseSchema,
  UserscriptWriteResponseSchema,
} from "./userscript.ts";
import {
  CommentAddResponseSchema,
  CommentBtwCancelResponseSchema,
  CommentBtwRetryResponseSchema,
  CommentDeleteResponseSchema,
  CommentResolveResponseSchema,
  ReadMarkSetResponseSchema,
  CommentUpdateResponseSchema,
  PromptQueueAddResponseSchema,
  PromptQueueDeleteResponseSchema,
  PromptQueueUpdateResponseSchema,
  QueueSendResponseSchema,
  UnconfirmedSettleResponseSchema,
} from "./comments.ts";
import { CommentReplyResponseSchema } from "./comment-reply.ts";
import {
  AutoModeDefaultsReadResponseSchema,
  ProjectAutoModeReadResponseSchema,
  ProjectAutoModeWriteResponseSchema,
} from "./project-auto-mode.ts";
import {
  PermitAttachmentReadResponseSchema,
  PermitPermissionApplyResponseSchema,
  PermitReadResponseSchema,
  PermitRequestResponseSchema,
  PermitSettingsReadResponseSchema,
  PermitDismissResponseSchema,
  PermitGrantResponseSchema,
} from "./permit-request.ts";
import { BookmarkRowsResponseSchema, BookmarkSetResponseSchema } from "./bookmarks.ts";
import { GoneSessionsResponseSchema } from "./gone-sessions.ts";
import { PromptRowsResponseSchema } from "./prompt-rows.ts";
import {
  UserMessageResponseSchema,
  AgentsResponseSchema,
  DirTreeResponseSchema,
  ForkOriginResponseSchema,
  HelloResponseSchema,
  NotifyResponseSchema,
  PeersResponseSchema,
  NotificationListResponseSchema,
  SayReadResponseSchema,
  SessionDumpAdjustResponseSchema,
  SessionDumpFileResponseSchema,
  SessionEnvResponseSchema,
  SessionErrorsResponseSchema,
  UserPromptResponseSchema,
  RequestOverrideResponseSchema,
  TurnAbortResponseSchema,
  SessionKillResponseSchema,
  SessionRestartResponseSchema,
  SessionLauncherConfigResponseSchema,
  SessionRunsAsResponseSchema,
  SessionRenameResponseSchema,
  WatchUserAbortResponseSchema,
  SessionSearchResponseSchema,
  SessionStatusResponseSchema,
  SessionStatusSubscribeResponseSchema,
  SessionStatusUnsubscribeResponseSchema,
  ModuleHelloResponseSchema,
  SessionFactsResponseSchema,
  SidecarReplyResponseSchema,
  SubscribeAckSchema,
} from "./response-sessions.ts";
import {
  ClientTraceResponseSchema,
  TranscriptReadResponseSchema,
  TranscriptSubscribeResponseSchema,
  TranscriptUnsubscribeResponseSchema,
  TranscriptPushResponseSchema,
} from "./response-transcripts.ts";
import { EventSamplesResponseSchema } from "./event-samples.ts";

export * from "./response-sessions.ts";
export * from "./response-files.ts";
export * from "./response-transcripts.ts";
export * from "./response-host.ts";
export * from "./response-error.ts";

/** Each op's success reply. An op that answers with the same shape as
 * another names the same schema (fs_read_external, fs_read_workspace and
 * fs_read; fs_list_workspace and fs_list; session_status_subscribe and
 * session_status). */
export const RESPONSE_SCHEMAS = {
  hello: HelloResponseSchema,
  user_message: UserMessageResponseSchema,
  send_message: SendMessageResponseSchema,
  peer_list: PeerListResponseSchema,
  say_read: SayReadResponseSchema,
  notification_list: NotificationListResponseSchema,
  bookmark_set: BookmarkSetResponseSchema,
  bookmark_rows: BookmarkRowsResponseSchema,
  gone_sessions: GoneSessionsResponseSchema,
  gone_session_remove: GoneSessionsResponseSchema,
  prompt_rows: PromptRowsResponseSchema,
  permit_request: PermitRequestResponseSchema,
  permit_read: PermitReadResponseSchema,
  permit_attachment_read: PermitAttachmentReadResponseSchema,
  permit_settings_read: PermitSettingsReadResponseSchema,
  permit_permission_apply: PermitPermissionApplyResponseSchema,
  permit_dismiss: PermitDismissResponseSchema,
  permit_grant: PermitGrantResponseSchema,
  subscribe: SubscribeAckSchema,
  peers: PeersResponseSchema,
  notify: NotifyResponseSchema,
  dir_tree: DirTreeResponseSchema,
  session_launch: SessionLaunchResponseSchema,
  session_tool: SessionToolResponseSchema,
  agy_run: AgyRunReplySchema,
  agy_status: AgyStatusResponseSchema,
  agy_abort: AgyAbortResponseSchema,
  agy_models: AgyModelsResponseSchema,
  conversation_wake: ConversationWakeResponseSchema,
  watch_run: WatchRunResponseSchema,
  watch_abort: WatchAbortResponseSchema,
  watch_status: WatchStatusResponseSchema,
  watch_report: WatchReportResponseSchema,
  agy_response_read: AgyResponseReadResponseSchema,
  agy_step_output_read: AgyStepOutputReadResponseSchema,
  session_kill: SessionKillResponseSchema,
  session_restart: SessionRestartResponseSchema,
  session_rename: SessionRenameResponseSchema,
  watch_user_abort: WatchUserAbortResponseSchema,
  user_prompt: UserPromptResponseSchema,
  request_override: RequestOverrideResponseSchema,
  turn_abort: TurnAbortResponseSchema,
  secret_put: SecretPutResponseSchema,
  secret_take: SecretTakeResponseSchema,
  secret_discard: SecretDiscardResponseSchema,
  secret_status: SecretStatusResponseSchema,
  userscript_read: UserscriptReadResponseSchema,
  userscript_write: UserscriptWriteResponseSchema,
  userscript_load: UserscriptLoadResponseSchema,
  userscript_delete: UserscriptDeleteResponseSchema,
  comment_add: CommentAddResponseSchema,
  comment_update: CommentUpdateResponseSchema,
  comment_delete: CommentDeleteResponseSchema,
  comment_resolve: CommentResolveResponseSchema,
  read_mark_set: ReadMarkSetResponseSchema,
  comment_btw_cancel: CommentBtwCancelResponseSchema,
  comment_btw_retry: CommentBtwRetryResponseSchema,
  queue_send: QueueSendResponseSchema,
  unconfirmed_settle: UnconfirmedSettleResponseSchema,
  prompt_queue_add: PromptQueueAddResponseSchema,
  prompt_queue_update: PromptQueueUpdateResponseSchema,
  prompt_queue_delete: PromptQueueDeleteResponseSchema,
  comment_reply: CommentReplyResponseSchema,
  project_auto_mode_read: ProjectAutoModeReadResponseSchema,
  project_auto_mode_write: ProjectAutoModeWriteResponseSchema,
  auto_mode_defaults_read: AutoModeDefaultsReadResponseSchema,
  sidecar_reply: SidecarReplyResponseSchema,
  module_hello: ModuleHelloResponseSchema,
  session_facts: SessionFactsResponseSchema,
  session_env: SessionEnvResponseSchema,
  session_launcher_config: SessionLauncherConfigResponseSchema,
  session_runs_as: SessionRunsAsResponseSchema,
  llm_usage: LlmUsageResponseSchema,
  llm_stats: LlmStatsResponseSchema,
  llm_status: LlmStatusResponseSchema,
  claude_update: ClaudeUpdateResponseSchema,
  fs_list: FsListResponseSchema,
  fs_read: FsReadResponseSchema,
  fs_read_external: FsReadResponseSchema,
  fs_list_workspace: FsListResponseSchema,
  fs_read_workspace: FsReadResponseSchema,
  fs_create: FsCreateResponseSchema,
  fs_delete: FsDeleteResponseSchema,
  fs_edit: FsEditResponseSchema,
  fs_stat_batch: FsStatBatchResponseSchema,
  fs_find: FsFindResponseSchema,
  sandbox_grant: SandboxGrantResponseSchema,
  sandbox_grant_svg: SandboxGrantResponseSchema,
  sandbox_revoke: SandboxRevokeResponseSchema,
  transcript_read: TranscriptReadResponseSchema,
  session_search: SessionSearchResponseSchema,
  fork_origin: ForkOriginResponseSchema,
  session_dump_file: SessionDumpFileResponseSchema,
  session_dump_adjust: SessionDumpAdjustResponseSchema,
  agents: AgentsResponseSchema,
  transcript_subscribe: TranscriptSubscribeResponseSchema,
  transcript_unsubscribe: TranscriptUnsubscribeResponseSchema,
  transcript_push: TranscriptPushResponseSchema,
  event_samples: EventSamplesResponseSchema,
  client_trace: ClientTraceResponseSchema,
  session_status: SessionStatusResponseSchema,
  session_status_subscribe: SessionStatusSubscribeResponseSchema,
  session_status_unsubscribe: SessionStatusUnsubscribeResponseSchema,
  session_errors: SessionErrorsResponseSchema,
  ping: PingResponseSchema,
  translate: TranslateResponseSchema,
  shutdown: ShutdownResponseSchema,
} as const satisfies { readonly [Op in RequestOp]: v.GenericSchema };

/** The success reply to a request of `Op`, without the correlation envelope. */
export type ResponseOf<Op extends RequestOp> = Output<(typeof RESPONSE_SCHEMAS)[Op]>;

/** Either reply a request of `Op` can get. */
export type ReplyOf<Op extends RequestOp> = ResponseOf<Op> | ErrorResponse;

/** Every reply shape, before the correlation envelope. */
export type ResponseBody = ResponseOf<RequestOp> | ErrorResponse;

/** A reply on the wire: one of the bodies above, carrying back the
 * `request_id` of the request it answers.
 *
 * Optional in the type, required in the daemon's behaviour: the id is missing
 * only where no request could be identified (see RequestEnvelope) or where the
 * peer is a daemon predating the correlation envelope, and both are cases a
 * client handles as "cannot settle anyone", not as a normal reply. */
export type Response = ResponseBody & { request_id?: string };
