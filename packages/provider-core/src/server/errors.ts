import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

export class ProviderDriverError extends Schema.TaggedError<ProviderDriverError>()(
  "ProviderDriverError",
  {
    driver: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider driver '${this.driver}' failed to create instance '${this.instanceId}': ${this.detail}`;
  }
}

export class ProviderCredentialError extends Schema.TaggedError<ProviderCredentialError>()(
  "ProviderCredentialError",
  {
    operation: Schema.Literals(["get", "set", "remove"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} stored provider credentials.`;
  }
}

/** The check ended without an answer. That says nothing about the account, so a retry can pass. */
export class WorkspaceFundingUnanswered extends Schema.TaggedError<WorkspaceFundingUnanswered>()(
  "WorkspaceFundingUnanswered",
  {
    probe: Schema.Literals([
      "claude_workspace",
      "codex_workspace",
      "codex_client",
      "codex_managed",
    ]),
    reason: Schema.Literals(["timeout", "defect", "probe_failed"]),
  },
) {
  override get message(): string {
    return `The ${this.probe} funding check gave no answer (${this.reason}).`;
  }
}
