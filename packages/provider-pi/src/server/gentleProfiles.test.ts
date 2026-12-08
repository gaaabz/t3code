import { assert, describe, it } from "@effect/vitest";

import {
  applyResultFromFrame,
  bindingResultFromFrame,
  clearResultFromFrame,
  encodeGentleDesktopRequest,
  listResultFromFrame,
  GENTLE_PROFILE_UNAVAILABLE_FRAME,
  parseGentleDesktopWidget,
  type GentleDesktopResponse,
} from "./gentleProfiles.ts";

const widget = (value: unknown) => [JSON.stringify(value)];
const SCHEMA = "gentle-shell.desktop-rpc/v1";
const ok = (data: Record<string, unknown>) =>
  parseGentleDesktopWidget(
    widget({ schema: SCHEMA, kind: "response", requestId: "r", ok: true, data }),
  ) as GentleDesktopResponse;
const failed = (code: string) =>
  parseGentleDesktopWidget(
    widget({
      schema: SCHEMA,
      kind: "response",
      requestId: "r",
      ok: false,
      error: { code, message: `gentle-pi said ${code}` },
    }),
  ) as GentleDesktopResponse;

describe("gentle desktop rpc frames", () => {
  it("encodes a request as the gentle:desktop command", () => {
    const message = encodeGentleDesktopRequest("req-1", "apply_profile", {
      profile: "fast",
      mode: "session",
    });
    assert.isTrue(message.startsWith("/gentle:desktop "));
    assert.deepEqual(JSON.parse(message.slice("/gentle:desktop ".length)), {
      schema: SCHEMA,
      requestId: "req-1",
      method: "apply_profile",
      params: { profile: "fast", mode: "session" },
    });
  });

  it("parses responses and events and ignores anything else", () => {
    assert.deepEqual(ok({ kind: "live", profile: null, origin: null }), {
      kind: "response",
      requestId: "r",
      ok: true,
      data: { kind: "live", profile: null, origin: null },
    });
    assert.deepEqual(
      parseGentleDesktopWidget(
        widget({
          schema: SCHEMA,
          kind: "event",
          seq: 2,
          event: "profile_applied",
          data: { profile: "fast", mode: "session", source: "desktop" },
        }),
      ),
      {
        kind: "event",
        event: "profile_applied",
        data: { profile: "fast", mode: "session", source: "desktop" },
      },
    );
    assert.isUndefined(parseGentleDesktopWidget(["not json"]));
    assert.isUndefined(parseGentleDesktopWidget(widget({ schema: "other", kind: "response" })));
    assert.isUndefined(parseGentleDesktopWidget(undefined));
    assert.isUndefined(parseGentleDesktopWidget([]));
  });
});

describe("gentle profile result mapping", () => {
  it("maps an applied apply with its notes", () => {
    assert.deepEqual(
      applyResultFromFrame(
        ok({
          profile: "fast",
          mode: "session",
          status: "applied",
          notes: [{ level: "info", text: "bound" }],
        }),
      ),
      {
        status: "applied",
        profileName: "fast",
        mode: "session",
        notes: [{ level: "info", text: "bound" }],
      },
    );
  });

  it("relays a requested confirmation exactly", () => {
    assert.deepEqual(
      applyResultFromFrame(
        ok({
          profile: "fast",
          mode: "default",
          status: "confirmation_required",
          confirmation: { title: "Make default?", message: "Routes: a -> b", token: "sha-token" },
        }),
      ),
      {
        status: "confirmation_required",
        profileName: "fast",
        mode: "default",
        confirmation: { title: "Make default?", message: "Routes: a -> b", token: "sha-token" },
      },
    );
  });

  it.each([
    "unknown_profile",
    "profile_apply_busy",
    "profiles_unavailable",
    "invalid_request",
  ] as const)("surfaces %s as a typed failure", (code) => {
    assert.deepEqual(applyResultFromFrame(failed(code)), {
      status: "failed",
      error: code,
      message: `gentle-pi said ${code}`,
    });
    assert.deepEqual(bindingResultFromFrame(failed(code)), {
      status: "failed",
      error: code,
      message: `gentle-pi said ${code}`,
    });
    assert.deepEqual(clearResultFromFrame(failed(code)), {
      status: "failed",
      error: code,
      message: `gentle-pi said ${code}`,
    });
  });

  it("treats an unknown error code or a malformed success as profiles_unavailable", () => {
    assert.equal(
      (applyResultFromFrame(failed("internal_error")) as { error: string }).error,
      "profiles_unavailable",
    );
    assert.equal(
      (applyResultFromFrame(ok({ status: "mystery" })) as { error: string }).error,
      "profiles_unavailable",
    );
    assert.equal(
      (applyResultFromFrame(GENTLE_PROFILE_UNAVAILABLE_FRAME) as { error: string }).error,
      "profiles_unavailable",
    );
  });

  it("maps the binding to bound or unbound", () => {
    assert.deepEqual(
      bindingResultFromFrame(ok({ kind: "explicit", profile: "fast", origin: "session" })),
      { status: "ok", binding: { state: "bound", profileName: "fast" } },
    );
    assert.deepEqual(bindingResultFromFrame(ok({ kind: "live", profile: null, origin: null })), {
      status: "ok",
      binding: { state: "unbound", profileName: null },
    });
  });

  it("maps a clear with the binding it left", () => {
    assert.deepEqual(
      clearResultFromFrame(
        ok({
          status: "cleared",
          changed: true,
          binding: { kind: "live", profile: "current", origin: "global" },
        }),
      ),
      { status: "cleared", binding: { state: "bound", profileName: "current" } },
    );
  });

  it("maps the profiles store to names and the active profile", () => {
    assert.deepEqual(
      listResultFromFrame(
        ok({
          store: "profiles",
          status: "ok",
          value: { active: "fast", profiles: { fast: { a: {} }, deep: {} } },
        }),
      ),
      { status: "ok", profiles: [{ name: "fast" }, { name: "deep" }], activeProfileName: "fast" },
    );
    assert.deepEqual(listResultFromFrame(ok({ store: "profiles", status: "missing" })), {
      status: "ok",
      profiles: [],
      activeProfileName: null,
    });
    assert.deepEqual(
      listResultFromFrame(ok({ store: "profiles", status: "ok", value: { profiles: {} } })),
      { status: "ok", profiles: [], activeProfileName: null },
    );
  });

  it("reports an unreadable profiles store as profiles_unavailable", () => {
    assert.equal(
      (listResultFromFrame(ok({ store: "profiles", status: "invalid" })) as { error: string })
        .error,
      "profiles_unavailable",
    );
    assert.equal(
      (
        listResultFromFrame(ok({ store: "profiles", status: "ok", value: "x" })) as {
          error: string;
        }
      ).error,
      "profiles_unavailable",
    );
    assert.deepEqual(listResultFromFrame(failed("invalid_request")), {
      status: "failed",
      error: "invalid_request",
      message: "gentle-pi said invalid_request",
    });
  });
});
