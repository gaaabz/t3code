// Gentle-ai profile binding for Pi threads resolved through gentle-pi's
// desktop RPC. T3 never owns profile authority; this carries the state to
// clients so web/desktop/mobile can display it without touching the host
// filesystem.
import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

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
