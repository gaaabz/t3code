import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  GentleProfileApplyInput,
  GentleProfileApplyResult,
  GentleProfileApplied,
  GentleProfileBindingResult,
  GentleProfileClearResult,
  GentleProfileErrorCode,
  GentleProfileListResult,
  GentleProfileThreadApplyResult,
  GentleProfileThreadListResult,
} from "./gentleProfile.ts";

const decode = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownSync(schema as never) as (value: unknown) => S["Type"];

describe("gentle profile contracts", () => {
  it("accepts an apply input with an optional confirmation token", () => {
    expect(decode(GentleProfileApplyInput)({ profileName: "fast", mode: "session" })).toEqual({
      profileName: "fast",
      mode: "session",
    });
    expect(
      decode(GentleProfileApplyInput)({
        profileName: "fast",
        mode: "default",
        confirmation: "token",
      }),
    ).toEqual({ profileName: "fast", mode: "default", confirmation: "token" });
  });

  it("rejects an apply input with an unknown mode or an empty profile", () => {
    expect(() =>
      decode(GentleProfileApplyInput)({ profileName: "fast", mode: "global" }),
    ).toThrow();
    expect(() => decode(GentleProfileApplyInput)({ profileName: "  ", mode: "session" })).toThrow();
  });

  it("names every typed error gentle-pi can return", () => {
    for (const code of [
      "unknown_profile",
      "profile_apply_busy",
      "profiles_unavailable",
      "invalid_request",
    ]) {
      expect(decode(GentleProfileErrorCode)(code)).toBe(code);
    }
    expect(() => decode(GentleProfileErrorCode)("internal_error")).toThrow();
  });

  it("decodes applied, relayed confirmation and failed apply results", () => {
    const decodeResult = decode(GentleProfileApplyResult);
    expect(
      decodeResult({
        status: "applied",
        profileName: "fast",
        mode: "session",
        notes: [{ level: "info", text: "bound" }],
      }).status,
    ).toBe("applied");
    expect(
      decodeResult({
        status: "confirmation_required",
        profileName: "fast",
        mode: "default",
        confirmation: { title: "Make default", message: "Routes change", token: "abc" },
      }),
    ).toMatchObject({ status: "confirmation_required", confirmation: { token: "abc" } });
    expect(
      decodeResult({ status: "failed", error: "profile_apply_busy", message: "busy" }),
    ).toEqual({ status: "failed", error: "profile_apply_busy", message: "busy" });
  });

  it("decodes binding and clear results", () => {
    expect(
      decode(GentleProfileBindingResult)({
        status: "ok",
        binding: { state: "bound", profileName: "fast" },
      }).status,
    ).toBe("ok");
    expect(
      decode(GentleProfileClearResult)({
        status: "cleared",
        binding: { state: "unbound", profileName: null },
      }).status,
    ).toBe("cleared");
    expect(() =>
      decode(GentleProfileClearResult)({
        status: "failed",
        error: "not_a_code",
        message: "x",
      }),
    ).toThrow();
  });

  it("decodes a profile list with the active profile or a typed failure", () => {
    const decodeList = decode(GentleProfileListResult);
    expect(
      decodeList({
        status: "ok",
        profiles: [{ name: "fast" }, { name: "deep" }],
        activeProfileName: "fast",
      }),
    ).toEqual({
      status: "ok",
      profiles: [{ name: "fast" }, { name: "deep" }],
      activeProfileName: "fast",
    });
    expect(decodeList({ status: "ok", profiles: [], activeProfileName: null }).status).toBe("ok");
    expect(
      decodeList({ status: "failed", error: "profiles_unavailable", message: "x" }).status,
    ).toBe("failed");
    expect(() =>
      decodeList({ status: "ok", profiles: [{ name: " " }], activeProfileName: null }),
    ).toThrow();
  });

  it("decodes the profile_applied event", () => {
    expect(decode(GentleProfileApplied)({ profileName: "fast", mode: "default" })).toEqual({
      profileName: "fast",
      mode: "default",
    });
  });

  it("tells a client why a thread has no profile surface, without a failure code", () => {
    for (const reason of ["unsupported_provider", "session_not_running"]) {
      expect(decode(GentleProfileThreadListResult)({ status: "unavailable", reason })).toEqual({
        status: "unavailable",
        reason,
      });
      expect(decode(GentleProfileThreadApplyResult)({ status: "unavailable", reason }).status).toBe(
        "unavailable",
      );
    }
    expect(() =>
      decode(GentleProfileThreadListResult)({ status: "unavailable", reason: "unknown_profile" }),
    ).toThrow();
  });
});
