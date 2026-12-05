import { ATTACHMENT_UPLOAD_URL_TTL_MS } from "@t3tools/contracts/assets";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as AssetSigner from "../../../assets/AssetSigner.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as Upload from "../../../assets/AttachmentUpload.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as RepoConcurrencyAdmission from "../../../peer/RepoConcurrencyAdmission.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { isThreadManagementError, threadManagementFailure } from "../../OrchestratorMcpService.ts";
import { dispatchFailure, newCommandId, readThread, unavailable } from "../../threadAccess.ts";
import { withResolvedAttachments } from "./references.ts";
import { AttachmentToolkit } from "./tools.ts";

/** The 24-hour sweep starts at upload completion, possibly one upload-URL lifetime after issue. */
const UPLOAD_OWNER_TTL_MS = 24 * 60 * 60 * 1000 + ATTACHMENT_UPLOAD_URL_TTL_MS;

const uploadOwner = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope) => scope.thread?.threadId ?? scope.requestNamespace),
);

export const layer = McpToolAccess.toLayer(
  AttachmentToolkit,
  Effect.gen(function* () {
    const assetSigner = yield* AssetSigner.AssetSigner;
    const admission = yield* Effect.serviceOption(
      RepoConcurrencyAdmission.RepoConcurrencyAdmission,
    );
    const uploadOwners = new Map<string, { readonly owner: string; readonly issuedAt: number }>();
    return {
      // A pending upload belongs to its caller until a send claims it, so
      // linked callers may stage the uploads their own sends need.
      t3_attachment_prepare_upload: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            const result = yield* Upload.issueAttachmentUploadUrl(input.upload).pipe(
              Effect.provideService(AssetSigner.AssetSigner, assetSigner),
              Effect.mapError(unavailable),
            );
            const now = yield* Clock.currentTimeMillis;
            for (const [id, entry] of uploadOwners) {
              if (now - entry.issuedAt > UPLOAD_OWNER_TTL_MS) uploadOwners.delete(id);
            }
            uploadOwners.set(result.attachmentId, { owner: yield* uploadOwner, issuedAt: now });
            const { origin } = yield* McpInvocationContext.McpInvocationContext;
            return origin === undefined
              ? result
              : { ...result, uploadUrl: `${origin}${result.relativeUrl}` };
          }),
        { linkedCallers: "allowed" },
      ),
      t3_attachment_discard: McpToolAccess.writes(
        (input) =>
          Effect.gen(function* () {
            if (uploadOwners.get(input.attachmentId)?.owner !== (yield* uploadOwner)) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Only the caller that prepared a pending upload can discard it.",
              });
            }
            yield* Upload.deletePendingAttachment(input.attachmentId);
            uploadOwners.delete(input.attachmentId);
            return {};
          }),
        { linkedCallers: "allowed" },
      ),
      t3_thread_send_attachments: McpToolAccess.writesThreads(
        (input) => [input.threadId],
        (input) =>
          Effect.gen(function* () {
            const context = yield* readThread(input.threadId, ["messages", "runs"]);
            const { caller, projection } = context;
            if (projection.thread.archivedAt !== null)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Unarchive the target thread before sending attachments.",
              });
            const commandId = yield* newCommandId();
            const messageId = MessageId.make(commandId);
            const wakeInput = {
              target: projection,
              senderThreadId: caller?.id,
              linkedCaller: context.scope.client?.linked === true,
              mode: "auto" as const,
            };
            // A linked environment's agent has no thread here; the link names it.
            const linkedSender =
              caller === undefined ? context.scope.client?.senderThread : undefined;
            const mayWakeImplementationThread =
              RepoConcurrencyAdmission.mayWakeImplementationThread(wakeInput);
            const wakesIdleImplementationThread =
              mayWakeImplementationThread &&
              RepoConcurrencyAdmission.wakesIdleImplementationThread(wakeInput);
            // A wake at a full cap is queued held for the repo-cap queue, never refused.
            const sent = yield* withResolvedAttachments(
              {
                requested: input.attachments,
                owned: projection.messages.flatMap((message) => message.attachments),
                context,
              },
              (attachments) =>
                RepoConcurrencyAdmission.withRepoSlotOrHold({
                  admission,
                  wakesIdleThread: wakesIdleImplementationThread,
                  retryAdmissionIfBecameIdle: mayWakeImplementationThread,
                  projectId: projection.thread.projectId,
                  wakeThreadId: projection.thread.id,
                  senderThreadId: caller?.id,
                  linkedSender,
                  use: (holdForRepoCap, options) =>
                    ThreadMessageIntake.sendToThread({
                      projectId: projection.thread.projectId,
                      threadId: projection.thread.id,
                      commandId,
                      messageId,
                      ...(caller === undefined
                        ? {
                            demandId: McpInvocationContext.demandWithoutCaller(
                              context.scope,
                              "thread-send-attachments",
                              projection.thread.id,
                              messageId,
                            ),
                          }
                        : { senderThreadId: caller.id }),
                      ...(linkedSender === undefined ? {} : { linkedSender }),
                      text: input.message ?? "",
                      attachments,
                      mode: "auto",
                      ...(holdForRepoCap ? { holdForRepoCap: true } : {}),
                      ...(options?.requireActive === true
                        ? { requireActiveRunForRepoCap: true }
                        : {}),
                      createdBy: "agent",
                      creationSource: "mcp",
                    }),
                  isAdmissionRequiredError: (error) =>
                    error._tag === "OrchestratorRepoCapAdmissionRequiredError",
                }).pipe(
                  Effect.mapError((error) =>
                    error._tag === "AttachmentClaimError"
                      ? new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: error.message,
                        })
                      : error._tag === "OrchestratorAutoRouteUnavailableError"
                        ? new OrchestratorMcpFailure({
                            code: "auto_mode_unavailable",
                            message: error.detail,
                          })
                        : isThreadManagementError(error)
                          ? threadManagementFailure(error)
                          : dispatchFailure(error),
                  ),
                ),
            );
            const result = sent.value;
            const queuedReason = RepoConcurrencyAdmission.repoCapQueuedReason(result.run, sent);
            return {
              threadId: projection.thread.id,
              messageId,
              runId: result.run.id,
              status: result.run.status,
              delivery: result.delivery,
              ...(queuedReason === undefined ? {} : { queuedReason }),
            };
          }),
      ),
    };
  }),
);
