// Gentle-ai profile binding for Pi threads resolved through gentle-pi's
// desktop RPC. T3 never owns profile authority; this carries the state to
// clients so web/desktop/mobile can display it without touching the host
// filesystem.
import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A profile name as known by gentle-pi's profiles store. */
export const GentleProfileName = TrimmedNonEmptyString;
export type GentleProfileName = typeof GentleProfileName.Type;

export const GentleProfileBindingState = Schema.Literals(["bound", "unbound", "unavailable"]);
export type GentleProfileBindingState = typeof GentleProfileBindingState.Type;

/**
 * The gentle-ai profile bound to a thread's Pi session.
 * `bound`: gentle-pi reports a profile; `unbound`: Pi is available but no
 * profile is set; `unavailable`: gentle-pi could not report (not Pi, RPC
 * down). `profileName` is null unless state is "bound".
 */
export const GentleProfileBinding = Schema.Struct({
  state: GentleProfileBindingState,
  profileName: Schema.NullOr(GentleProfileName),
});
export type GentleProfileBinding = typeof GentleProfileBinding.Type;

export const GentleProfileApplyMode = Schema.Literals(["default", "session"]);
export type GentleProfileApplyMode = typeof GentleProfileApplyMode.Type;

export const GentleProfileErrorCode = Schema.Literals([
  "unknown_profile",
  "profile_apply_busy",
  "profiles_unavailable",
  "invalid_request",
]);
export type GentleProfileErrorCode = typeof GentleProfileErrorCode.Type;

export const GentleProfileFailure = Schema.Struct({
  status: Schema.Literal("failed"),
  error: GentleProfileErrorCode,
  message: Schema.String,
});
export type GentleProfileFailure = typeof GentleProfileFailure.Type;

export const GentleProfileApplyInput = Schema.Struct({
  profileName: GentleProfileName,
  mode: GentleProfileApplyMode,
  confirmation: Schema.optional(TrimmedNonEmptyString),
});
export type GentleProfileApplyInput = typeof GentleProfileApplyInput.Type;

export const GentleProfileNote = Schema.Struct({
  level: Schema.Literals(["info", "warning", "error"]),
  text: Schema.String,
});
export type GentleProfileNote = typeof GentleProfileNote.Type;

export const GentleProfileConfirmation = Schema.Struct({
  title: Schema.String,
  message: Schema.String,
  token: TrimmedNonEmptyString,
});
export type GentleProfileConfirmation = typeof GentleProfileConfirmation.Type;

export const GentleProfileApplyResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["applied", "not_applied"]),
    profileName: GentleProfileName,
    mode: GentleProfileApplyMode,
    notes: Schema.Array(GentleProfileNote),
  }),
  Schema.Struct({
    status: Schema.Literal("confirmation_required"),
    profileName: GentleProfileName,
    mode: GentleProfileApplyMode,
    confirmation: GentleProfileConfirmation,
  }),
  GentleProfileFailure,
]);
export type GentleProfileApplyResult = typeof GentleProfileApplyResult.Type;

export const GentleProfileBindingResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ok"), binding: GentleProfileBinding }),
  GentleProfileFailure,
]);
export type GentleProfileBindingResult = typeof GentleProfileBindingResult.Type;

export const GentleProfileClearResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["cleared", "unchanged", "not_cleared"]),
    binding: GentleProfileBinding,
  }),
  GentleProfileFailure,
]);
export type GentleProfileClearResult = typeof GentleProfileClearResult.Type;

export const GentleProfileApplied = Schema.Struct({
  profileName: GentleProfileName,
  mode: GentleProfileApplyMode,
});
export type GentleProfileApplied = typeof GentleProfileApplied.Type;

export const GentleProfileSummary = Schema.Struct({ name: GentleProfileName });
export type GentleProfileSummary = typeof GentleProfileSummary.Type;

export const GentleProfileListResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    profiles: Schema.Array(GentleProfileSummary),
    activeProfileName: Schema.NullOr(GentleProfileName),
  }),
  GentleProfileFailure,
]);
export type GentleProfileListResult = typeof GentleProfileListResult.Type;

export const GentleProfileUnavailableReason = Schema.Literals([
  "unsupported_provider",
  "session_not_running",
]);
export type GentleProfileUnavailableReason = typeof GentleProfileUnavailableReason.Type;

export const GentleProfileUnavailable = Schema.Struct({
  status: Schema.Literal("unavailable"),
  reason: GentleProfileUnavailableReason,
});
export type GentleProfileUnavailable = typeof GentleProfileUnavailable.Type;

export const GentleProfileThreadInput = Schema.Struct({ threadId: ThreadId });
export type GentleProfileThreadInput = typeof GentleProfileThreadInput.Type;

export const GentleProfileApplyThreadInput = Schema.Struct({
  threadId: ThreadId,
  ...GentleProfileApplyInput.fields,
});
export type GentleProfileApplyThreadInput = typeof GentleProfileApplyThreadInput.Type;

export const GentleProfileThreadListResult = Schema.Union([
  ...GentleProfileListResult.members,
  GentleProfileUnavailable,
]);
export type GentleProfileThreadListResult = typeof GentleProfileThreadListResult.Type;

export const GentleProfileThreadBindingResult = Schema.Union([
  ...GentleProfileBindingResult.members,
  GentleProfileUnavailable,
]);
export type GentleProfileThreadBindingResult = typeof GentleProfileThreadBindingResult.Type;

export const GentleProfileThreadApplyResult = Schema.Union([
  ...GentleProfileApplyResult.members,
  GentleProfileUnavailable,
]);
export type GentleProfileThreadApplyResult = typeof GentleProfileThreadApplyResult.Type;

export const GentleProfileThreadClearResult = Schema.Union([
  ...GentleProfileClearResult.members,
  GentleProfileUnavailable,
]);
export type GentleProfileThreadClearResult = typeof GentleProfileThreadClearResult.Type;

export class GentleProfileRequestError extends Schema.TaggedError<GentleProfileRequestError>()(
  "GentleProfileRequestError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to reach the gentle profile surface for thread ${this.threadId}.`;
  }
}
