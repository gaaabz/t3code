import type {
  GentleProfileApplyResult,
  GentleProfileBinding,
  GentleProfileBindingResult,
  GentleProfileClearResult,
  GentleProfileErrorCode,
  GentleProfileFailure,
  GentleProfileListResult,
  GentleProfileNote,
} from "@t3tools/contracts/gentleProfile";
import * as Predicate from "effect/Predicate";

import { piRecordField, piRecordString } from "./rpc.ts";

export const PI_GENTLE_DESKTOP_COMMAND = "gentle:desktop";
export const PI_GENTLE_DESKTOP_WIDGET = "gentle-desktop-rpc";
const GENTLE_DESKTOP_SCHEMA = "gentle-shell.desktop-rpc/v1";
const UNAVAILABLE_MESSAGE = "Profiles owner unavailable for this session";

export type GentleDesktopResponse =
  | {
      readonly kind: "response";
      readonly requestId: string;
      readonly ok: true;
      readonly data: Record<string, unknown>;
    }
  | {
      readonly kind: "response";
      readonly requestId: string;
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

export type GentleDesktopFrame =
  | GentleDesktopResponse
  | {
      readonly kind: "event";
      readonly event: string;
      readonly data: Record<string, unknown>;
    };

export const GENTLE_PROFILE_UNAVAILABLE_FRAME: GentleDesktopResponse = {
  kind: "response",
  requestId: "",
  ok: false,
  error: { code: "profiles_unavailable", message: UNAVAILABLE_MESSAGE },
};

export function encodeGentleDesktopRequest(
  requestId: string,
  method: string,
  params: Record<string, unknown>,
): string {
  return `/${PI_GENTLE_DESKTOP_COMMAND} ${JSON.stringify({
    schema: GENTLE_DESKTOP_SCHEMA,
    requestId,
    method,
    params,
  })}`;
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function parseGentleDesktopWidget(lines: unknown): GentleDesktopFrame | undefined {
  if (!Array.isArray(lines) || typeof lines[0] !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines[0]);
  } catch {
    return undefined;
  }
  if (piRecordString(parsed, "schema") !== GENTLE_DESKTOP_SCHEMA) return undefined;
  const kind = piRecordString(parsed, "kind");
  if (kind === "event") {
    const event = piRecordString(parsed, "event");
    return event === undefined
      ? undefined
      : { kind, event, data: asRecord(piRecordField(parsed, "data")) ?? {} };
  }
  const requestId = piRecordString(parsed, "requestId");
  if (kind !== "response" || requestId === undefined) return undefined;
  if (piRecordField(parsed, "ok") === true) {
    return { kind, requestId, ok: true, data: asRecord(piRecordField(parsed, "data")) ?? {} };
  }
  const error = piRecordField(parsed, "error");
  return {
    kind,
    requestId,
    ok: false,
    error: {
      code: piRecordString(error, "code") ?? "profiles_unavailable",
      message: piRecordString(error, "message") ?? UNAVAILABLE_MESSAGE,
    },
  };
}

const ERROR_CODES: ReadonlySet<string> = new Set<GentleProfileErrorCode>([
  "unknown_profile",
  "profile_apply_busy",
  "profiles_unavailable",
  "invalid_request",
]);

const failure = (error: GentleProfileErrorCode, message: string): GentleProfileFailure => ({
  status: "failed",
  error,
  message,
});

const unavailable = (message = UNAVAILABLE_MESSAGE) => failure("profiles_unavailable", message);

function failureOf(frame: GentleDesktopResponse): GentleProfileFailure | undefined {
  if (frame.ok) return undefined;
  return ERROR_CODES.has(frame.error.code)
    ? failure(frame.error.code as GentleProfileErrorCode, frame.error.message)
    : unavailable(frame.error.message);
}

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

export function gentleBindingFromDesktop(data: unknown): GentleProfileBinding | undefined {
  const profile = piRecordField(data, "profile");
  if (nonEmpty(profile)) return { state: "bound", profileName: profile };
  return profile === null ? { state: "unbound", profileName: null } : undefined;
}

const parseMode = (value: unknown) => (value === "default" || value === "session" ? value : null);

const parseNotes = (value: unknown): ReadonlyArray<GentleProfileNote> =>
  (Array.isArray(value) ? value : []).flatMap((note) => {
    const level = piRecordField(note, "level");
    const text = piRecordField(note, "text");
    return (level === "info" || level === "warning" || level === "error") &&
      typeof text === "string"
      ? [{ level, text }]
      : [];
  });

export function applyResultFromFrame(frame: GentleDesktopResponse): GentleProfileApplyResult {
  const failed = failureOf(frame);
  if (failed !== undefined) return failed;
  if (!frame.ok) return unavailable();
  const profileName = piRecordField(frame.data, "profile");
  const mode = parseMode(piRecordField(frame.data, "mode"));
  const status = piRecordField(frame.data, "status");
  if (!nonEmpty(profileName) || mode === null) return unavailable("Malformed profile apply reply");
  if (status === "applied" || status === "not_applied") {
    return {
      status,
      profileName,
      mode,
      notes: parseNotes(piRecordField(frame.data, "notes")),
    };
  }
  if (status === "confirmation_required") {
    const confirmation = piRecordField(frame.data, "confirmation");
    const title = piRecordField(confirmation, "title");
    const message = piRecordField(confirmation, "message");
    const token = piRecordField(confirmation, "token");
    if (typeof title === "string" && typeof message === "string" && nonEmpty(token)) {
      return {
        status,
        profileName,
        mode,
        confirmation: { title, message, token },
      };
    }
  }
  return unavailable("Malformed profile apply reply");
}

export function bindingResultFromFrame(frame: GentleDesktopResponse): GentleProfileBindingResult {
  const failed = failureOf(frame);
  if (failed !== undefined) return failed;
  const binding = frame.ok ? gentleBindingFromDesktop(frame.data) : undefined;
  return binding === undefined
    ? unavailable("Malformed profile binding reply")
    : { status: "ok", binding };
}

export function clearResultFromFrame(frame: GentleDesktopResponse): GentleProfileClearResult {
  const failed = failureOf(frame);
  if (failed !== undefined) return failed;
  if (!frame.ok) return unavailable();
  const status = piRecordField(frame.data, "status");
  const binding = gentleBindingFromDesktop(piRecordField(frame.data, "binding"));
  if (
    (status === "cleared" || status === "unchanged" || status === "not_cleared") &&
    binding !== undefined
  ) {
    return { status, binding };
  }
  return unavailable("Malformed profile clear reply");
}

export function listResultFromFrame(frame: GentleDesktopResponse): GentleProfileListResult {
  const failed = failureOf(frame);
  if (failed !== undefined) return failed;
  if (!frame.ok) return unavailable();
  const status = piRecordField(frame.data, "status");
  if (status === "missing") return { status: "ok", profiles: [], activeProfileName: null };
  const value = asRecord(piRecordField(frame.data, "value"));
  const saved = asRecord(piRecordField(value, "profiles"));
  if (status !== "ok" || saved === undefined) return unavailable("Profiles store is not readable");
  const active = piRecordField(value, "active");
  return {
    status: "ok",
    profiles: Object.keys(saved)
      .filter(nonEmpty)
      .map((name) => ({ name })),
    activeProfileName: nonEmpty(active) ? active : null,
  };
}
