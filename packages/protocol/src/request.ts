// The wire's requests (client -> daemon), as one schema (DR-0038).
//
// A client (the CLI, the webui, a session) writes one JSON request per line
// to the daemon's socket or WebSocket. Each request names its operation in
// `op` and carries the correlation id the reply echoes (`request_id`). The
// shape of every op is a schema in a request-*.ts file beside this one, by
// topic; this file joins them into the one request a line holds and reads a
// line with it, so the daemon handles a typed request or a typed reason it
// cannot.
//
// A field the daemon does not read is left out of the typed request rather
// than refused (`v.object`, not `v.strictObject`). ccmsg owns both ends of the
// wire, and the clients and the daemon of one host change together (DR-0002
// §4): what a client of another build may send is checked once, by hello's
// `protocol`, which refuses a client of another major with a reply that says
// so. Refusing unknown fields would answer that client's hello, which may
// carry a field this daemon has never heard of, with a field error instead of
// the version it speaks. The fields the daemon reads are all typed, so a
// field it does not read can do nothing.
import * as v from "valibot";
import {
  AgyAbortRequestSchema,
  AgyModelsRequestSchema,
  AgyRunRequestSchema,
  AgyStatusRequestSchema,
} from "./agy.ts";
import { ConversationWakeRequestSchema } from "./conversation-wake.ts";
import {
  WatchAbortRequestSchema,
  WatchReportRequestSchema,
  WatchRunRequestSchema,
  WatchStatusRequestSchema,
} from "./watch.ts";
import { AgyResponseReadRequestSchema, AgyStepOutputReadRequestSchema } from "./agy-view.ts";
import { unknownOpText } from "./module-op.ts";
import { JsonTextSchema, type ParseFailure, parseWith, type Output } from "./parse.ts";
import { HelloRequestSchema, OtherMajorHelloRequestSchema } from "./request-sessions.ts";
import {
  SecretDiscardRequestSchema,
  SecretPutRequestSchema,
  SecretStatusRequestSchema,
  SecretTakeRequestSchema,
} from "./secret.ts";
import {
  CommentAddRequestSchema,
  CommentBtwCancelRequestSchema,
  CommentBtwRetryRequestSchema,
  CommentDeleteRequestSchema,
  CommentResolveRequestSchema,
  ReadMarkSetRequestSchema,
  CommentUpdateRequestSchema,
  PromptQueueAddRequestSchema,
  PromptQueueDeleteRequestSchema,
  PromptQueueUpdateRequestSchema,
  QueueSendRequestSchema,
  UnconfirmedSettleRequestSchema,
} from "./comments.ts";
import { CommentReplyRequestSchema } from "./comment-reply.ts";
import {
  AutoModeDefaultsReadRequestSchema,
  ProjectAutoModeReadRequestSchema,
  ProjectAutoModeWriteRequestSchema,
} from "./project-auto-mode.ts";
import {
  UserscriptDeleteRequestSchema,
  UserscriptLoadRequestSchema,
  UserscriptReadRequestSchema,
  UserscriptWriteRequestSchema,
} from "./userscript.ts";
import { BookmarkRowsRequestSchema, BookmarkSetRequestSchema } from "./bookmarks.ts";
import { GoneSessionRemoveRequestSchema, GoneSessionsRequestSchema } from "./gone-sessions.ts";
import { PromptRowsRequestSchema } from "./prompt-rows.ts";
import {
  AgentsRequestSchema,
  DirTreeRequestSchema,
  ForkOriginRequestSchema,
  NotifyRequestSchema,
  PeerListRequestSchema,
  PermitAttachmentReadRequestSchema,
  PermitPermissionApplyRequestSchema,
  PermitReadRequestSchema,
  PermitRequestRequestSchema,
  PermitSettingsReadRequestSchema,
  PermitDismissRequestSchema,
  PermitGrantRequestSchema,
  SendMessageRequestSchema,
  PeersRequestSchema,
  NotificationListRequestSchema,
  SayReadRequestSchema,
  SessionDumpAdjustRequestSchema,
  SessionDumpFileRequestSchema,
  SessionEnvRequestSchema,
  SessionErrorsRequestSchema,
  UserPromptRequestSchema,
  UserMessageRequestSchema,
  RequestOverrideRequestSchema,
  TurnAbortRequestSchema,
  SessionKillRequestSchema,
  SessionRestartRequestSchema,
  SessionLaunchRequestSchema,
  SessionToolRequestSchema,
  SessionLauncherConfigRequestSchema,
  SessionRunsAsRequestSchema,
  SessionRenameRequestSchema,
  WatchUserAbortRequestSchema,
  SessionSearchRequestSchema,
  SessionStatusRequestSchema,
  SessionStatusSubscribeRequestSchema,
  SessionStatusUnsubscribeRequestSchema,
  ModuleHelloRequestSchema,
  SessionFactsRequestSchema,
  SidecarReplyRequestSchema,
  SubscribeRequestSchema,
} from "./request-sessions.ts";
import {
  FsCreateRequestSchema,
  FsDeleteRequestSchema,
  FsEditRequestSchema,
  FsFindRequestSchema,
  FsListRequestSchema,
  FsListWorkspaceRequestSchema,
  FsReadExternalRequestSchema,
  FsReadRequestSchema,
  FsReadWorkspaceRequestSchema,
  FsStatBatchRequestSchema,
  SandboxGrantRequestSchema,
  SandboxGrantSvgRequestSchema,
  SandboxRevokeRequestSchema,
} from "./request-files.ts";
import {
  ClientTraceRequestSchema,
  TranscriptReadRequestSchema,
  TranscriptSubscribeRequestSchema,
  TranscriptUnsubscribeRequestSchema,
  TranscriptPushRequestSchema,
} from "./request-transcripts.ts";
import {
  ClaudeUpdateRequestSchema,
  LlmStatsRequestSchema,
  LlmStatusRequestSchema,
  LlmUsageRequestSchema,
  PingRequestSchema,
  ShutdownRequestSchema,
  TranslateRequestSchema,
} from "./request-host.ts";
import { EventSamplesRequestSchema } from "./event-samples.ts";

export * from "./request-sessions.ts";
export * from "./request-files.ts";
export * from "./request-transcripts.ts";
export * from "./request-host.ts";

/** Correlation envelope every request carries (DR-0029 addendum). The daemon
 * echoes `request_id` on the matching reply, so a client pairs request and
 * reply by id and never by arrival order — which is what lets the daemon run
 * the requests of one connection concurrently instead of through a FIFO.
 *
 * Uniqueness only has to hold among one connection's in-flight requests; a
 * monotonic counter per socket is enough, and ids may be reused once settled.
 * A line whose frame does not read (not JSON, no `request_id`, no `op`) is the
 * one class of reply that carries no id — a client can only log those, never
 * settle a caller with them.
 *
 * A missing id is a `bad_request`, with no path that serves the older protocol
 * instead: breaking those clients was the deliberate choice (DR-0029 追補 /
 * DR-0002 §4 設計意図), and a `subscribe` predating this envelope is fixed by
 * restarting it. */
export const RequestEnvelopeSchema = v.object({
  request_id: v.pipe(v.string(), v.nonEmpty("Expected a request id, not an empty string")),
});
export type RequestEnvelope = Output<typeof RequestEnvelopeSchema>;

/** Every op's request but hello's, which comes in a shape per major. */
const OP_REQUEST_SCHEMAS = [
  SendMessageRequestSchema,
  PeerListRequestSchema,
  SayReadRequestSchema,
  NotificationListRequestSchema,
  BookmarkSetRequestSchema,
  BookmarkRowsRequestSchema,
  GoneSessionsRequestSchema,
  GoneSessionRemoveRequestSchema,
  PromptRowsRequestSchema,
  PermitRequestRequestSchema,
  PermitReadRequestSchema,
  PermitAttachmentReadRequestSchema,
  PermitSettingsReadRequestSchema,
  PermitPermissionApplyRequestSchema,
  PermitDismissRequestSchema,
  PermitGrantRequestSchema,
  SubscribeRequestSchema,
  PeersRequestSchema,
  NotifyRequestSchema,
  DirTreeRequestSchema,
  SessionLaunchRequestSchema,
  SessionToolRequestSchema,
  AgyRunRequestSchema,
  AgyStatusRequestSchema,
  AgyAbortRequestSchema,
  AgyModelsRequestSchema,
  ConversationWakeRequestSchema,
  WatchRunRequestSchema,
  WatchAbortRequestSchema,
  WatchStatusRequestSchema,
  WatchReportRequestSchema,
  AgyResponseReadRequestSchema,
  AgyStepOutputReadRequestSchema,
  SessionKillRequestSchema,
  SessionRestartRequestSchema,
  SessionRenameRequestSchema,
  WatchUserAbortRequestSchema,
  UserPromptRequestSchema,
  UserMessageRequestSchema,
  RequestOverrideRequestSchema,
  TurnAbortRequestSchema,
  SecretPutRequestSchema,
  SecretTakeRequestSchema,
  SecretDiscardRequestSchema,
  SecretStatusRequestSchema,
  UserscriptReadRequestSchema,
  UserscriptWriteRequestSchema,
  UserscriptLoadRequestSchema,
  UserscriptDeleteRequestSchema,
  CommentAddRequestSchema,
  CommentUpdateRequestSchema,
  CommentDeleteRequestSchema,
  CommentResolveRequestSchema,
  ReadMarkSetRequestSchema,
  CommentBtwCancelRequestSchema,
  CommentBtwRetryRequestSchema,
  QueueSendRequestSchema,
  UnconfirmedSettleRequestSchema,
  PromptQueueAddRequestSchema,
  PromptQueueUpdateRequestSchema,
  PromptQueueDeleteRequestSchema,
  CommentReplyRequestSchema,
  ProjectAutoModeReadRequestSchema,
  ProjectAutoModeWriteRequestSchema,
  AutoModeDefaultsReadRequestSchema,
  SidecarReplyRequestSchema,
  ModuleHelloRequestSchema,
  SessionFactsRequestSchema,
  SessionEnvRequestSchema,
  SessionLauncherConfigRequestSchema,
  SessionRunsAsRequestSchema,
  LlmUsageRequestSchema,
  LlmStatsRequestSchema,
  LlmStatusRequestSchema,
  ClaudeUpdateRequestSchema,
  FsListRequestSchema,
  FsReadRequestSchema,
  FsReadExternalRequestSchema,
  FsListWorkspaceRequestSchema,
  FsReadWorkspaceRequestSchema,
  FsCreateRequestSchema,
  FsDeleteRequestSchema,
  FsEditRequestSchema,
  FsStatBatchRequestSchema,
  FsFindRequestSchema,
  SandboxGrantRequestSchema,
  SandboxGrantSvgRequestSchema,
  SandboxRevokeRequestSchema,
  TranscriptReadRequestSchema,
  SessionSearchRequestSchema,
  ForkOriginRequestSchema,
  SessionDumpFileRequestSchema,
  SessionDumpAdjustRequestSchema,
  AgentsRequestSchema,
  TranscriptSubscribeRequestSchema,
  TranscriptUnsubscribeRequestSchema,
  TranscriptPushRequestSchema,
  EventSamplesRequestSchema,
  ClientTraceRequestSchema,
  SessionStatusRequestSchema,
  SessionStatusSubscribeRequestSchema,
  SessionStatusUnsubscribeRequestSchema,
  SessionErrorsRequestSchema,
  PingRequestSchema,
  TranslateRequestSchema,
  ShutdownRequestSchema,
] as const;

/** Every request shape the daemon serves, before the correlation envelope,
 * told apart by `op`. A hello of another major is not one of them: it is read
 * apart (`readRequest`), to be refused. Use `Request` (the wire form) unless
 * you specifically mean "the body a caller composes". */
export const RequestBodySchema = v.variant(
  "op",
  [HelloRequestSchema, ...OP_REQUEST_SCHEMAS],
  // Names the op rather than listing every op this daemon serves: the list is
  // long enough to be clipped from the refusal, and the sender needs to know
  // which op was not served.
  (issue) => unknownOpMessage(String(issue.input)),
);

/** The ops this daemon no longer serves under the name an earlier build sent,
 * each with the op it is now, or `null` for one taken away. A session keeps
 * the module of the plugin it started with (DR-0035 §3), so a long-lived one
 * sends these to a daemon of a later build; the refusal tells it what came of
 * the op and that a restart loads the plugin of the daemon's build. Not
 * served under the old name: a renamed op is moved, not aliased (DR-0039
 * Consequences). */
export const RETIRED_OPS: ReadonlyMap<string, RequestOp | null> = new Map<string, RequestOp | null>(
  [
    ["peer_send", "send_message"],
    ["session_input", "user_prompt"],
    ["agent_input", "user_message"],
    ["message_send", null],
    ["address_send", null],
    ["agy_wake", "conversation_wake"],
  ],
);

const RESTART_ADVICE =
  "送ったのは古い版の ccmsg (起動時の plugin の hooks module、または開いたままの webui)。セッションを再起動すると最新の plugin が載る (webui はページを読み込み直す)";

/** Why an op is not served, for the op name `op`: what became of it when an
 * earlier build served it, and that it is unknown otherwise. */
function unknownOpMessage(op: string): string {
  const now = RETIRED_OPS.get(op);
  if (now === undefined) return unknownOpText(op);
  return now === null
    ? `\`${op}\` は削除された (セッションへの送信は send tool)。${RESTART_ADVICE}`
    : `\`${op}\` は \`${now}\` に改名された。${RESTART_ADVICE}`;
}

export type RequestBody = Output<typeof RequestBodySchema>;

/** A request on the wire: one of the bodies above plus its correlation id.
 * The intersection distributes over the union, so `req.op` still narrows. */
export type Request = RequestBody & RequestEnvelope;

/** The ops a request can name. */
export type RequestOp = RequestBody["op"];

/** Every op, in the order the request schema lists them. */
export const REQUEST_OPS: readonly RequestOp[] = [
  HelloRequestSchema.entries.op.literal,
  ...OP_REQUEST_SCHEMAS.map((option) => option.entries.op.literal),
];

/** A request as a caller composes it: the body without the correlation
 * envelope, which the client's transport stamps on the way out. Distributive
 * so each member of the union keeps its own discriminated `op`. */
export type RequestBodyOf<T> = T extends unknown ? Omit<T, "request_id"> : never;
export type RequestInput = RequestBodyOf<Request>;

// --- reading a request line -------------------------------------------------

// A line is read in two layers, each once. The frame is the wire's framing:
// the correlation id a reply is sent under and the op the line names. The
// request is the op's shape, read from the same decoded value. A line whose
// frame does not read has no id to answer under; a line whose frame reads but
// whose request does not is answered under its id, so the asker is settled.

/** The frame every request line has, whatever its op. */
export const RequestFrameSchema = v.object({
  ...RequestEnvelopeSchema.entries,
  op: v.string(),
});
export type RequestFrame = Output<typeof RequestFrameSchema>;

/** A request the daemon serves, with its correlation id. */
const RequestSchema = v.intersect([RequestBodySchema, RequestEnvelopeSchema]);

/** A hello of another major, with its correlation id. */
const OtherMajorHelloLineSchema = v.object({
  ...OtherMajorHelloRequestSchema.entries,
  ...RequestEnvelopeSchema.entries,
});
export type OtherMajorHelloLine = Output<typeof OtherMajorHelloLineSchema>;

/** Whether a hello names another major than the daemon's: what tells a hello
 * to refuse from one to read whole. */
const OtherMajorProtocolSchema = v.object({
  protocol: OtherMajorHelloRequestSchema.entries.protocol,
});

/** One request line, as read:
 *
 * - `request`: the typed request
 * - `other_major_hello`: a hello of a major this daemon does not speak
 *   (DR-0002 §4), read only as far as its refusal needs; answered under
 *   `hello.request_id` with the version the daemon speaks, not served
 * - `invalid_request`: the frame reads but the request does not (an op this
 *   daemon does not serve, a field of another type); answered under
 *   `frame.request_id`
 * - `invalid_frame`: not JSON, or no `request_id` / `op`; answered under no id */
export type RequestRead =
  | { readonly kind: "request"; readonly request: Request }
  | { readonly kind: "other_major_hello"; readonly hello: OtherMajorHelloLine }
  | {
      readonly kind: "invalid_request";
      readonly frame: RequestFrame;
      readonly failure: ParseFailure;
    }
  | { readonly kind: "invalid_frame"; readonly failure: ParseFailure };

/** Read one request line: its frame, then its request. A sender's value can
 * hold any number of wrong parts, so each read stops at the first. */
export function readRequest(line: string): RequestRead {
  const json = parseWith(JsonTextSchema, line);
  if (!json.ok) return { kind: "invalid_frame", failure: json.failure };
  const decoded = json.value;
  const frame = parseWith(RequestFrameSchema, decoded, { firstIssue: true });
  if (!frame.ok) return { kind: "invalid_frame", failure: frame.failure };
  // The rest of a hello of another major is that major's shape: only what
  // the refusal needs is read of it.
  if (frame.value.op === "hello" && parseWith(OtherMajorProtocolSchema, decoded).ok) {
    const hello = parseWith(OtherMajorHelloLineSchema, decoded, { firstIssue: true });
    return hello.ok
      ? { kind: "other_major_hello", hello: hello.value }
      : { kind: "invalid_request", frame: frame.value, failure: hello.failure };
  }
  const request = parseWith(RequestSchema, decoded, { firstIssue: true });
  return request.ok
    ? { kind: "request", request: request.value }
    : { kind: "invalid_request", frame: frame.value, failure: request.failure };
}
