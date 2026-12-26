import {
  GentleProfileRequestError,
  type GentleProfileApplyInput,
} from "@t3tools/contracts/gentleProfile";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GentleProfileService from "./GentleProfileService.ts";

const threadId = ThreadId.make("thread-profile");
const providerThreadId = ProviderThreadId.make("provider-thread-profile");
const providerSessionId = ProviderSessionId.make("provider-session-profile");

const surfaceCalls = { apply: [] as Array<GentleProfileApplyInput>, clear: 0 };

const surface: ProviderAdapter.ProviderAdapterGentleProfile = {
  apply: (input) =>
    Effect.sync(() => {
      surfaceCalls.apply.push(input);
      if (input.profileName === "ghost") {
        return { status: "failed", error: "unknown_profile", message: "No such profile." } as const;
      }
      if (input.confirmation === undefined && input.profileName === "danger") {
        return {
          status: "confirmation_required",
          profileName: input.profileName,
          mode: input.mode,
          confirmation: { title: "Switch?", message: "Replaces tools.", token: "tok-1" },
        } as const;
      }
      return {
        status: "applied",
        profileName: input.profileName,
        mode: input.mode,
        notes: [],
      } as const;
    }),
  getBinding: Effect.succeed({
    status: "ok",
    binding: { state: "bound", profileName: "fast" },
  } as const),
  clear: Effect.sync(() => {
    surfaceCalls.clear += 1;
    return {
      status: "cleared",
      binding: { state: "unbound", profileName: null },
    } as const;
  }),
  listProfiles: Effect.succeed({
    status: "ok",
    profiles: [{ name: "fast" }, { name: "deep" }],
    activeProfileName: "fast",
  } as const),
  changes: Stream.empty,
};

function makeLayer(input: {
  readonly session: "surface" | "no-surface" | "stopped" | "none";
  readonly known?: boolean;
}) {
  const runtime = (
    input.session === "surface" ? { gentleProfile: surface } : {}
  ) as ProviderAdapter.ProviderAdapterSessionRuntime;
  return GentleProfileService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: () =>
            input.known === false
              ? Effect.fail(new Orchestrator.OrchestratorProjectionError({ threadId }))
              : Effect.succeed({
                  thread: { activeProviderThreadId: providerThreadId },
                  providerThreads: [
                    {
                      id: providerThreadId,
                      providerSessionId: input.session === "none" ? null : providerSessionId,
                    } as OrchestrationV2ProviderThread,
                  ],
                } as never),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () =>
            Effect.succeed(input.session === "stopped" ? Option.none() : Option.some(runtime)),
        }),
      ),
    ),
  );
}

const run = <A, E>(
  session: Parameters<typeof makeLayer>[0]["session"],
  use: (service: GentleProfileService.GentleProfileService["Service"]) => Effect.Effect<A, E>,
) =>
  GentleProfileService.GentleProfileService.pipe(
    Effect.flatMap(use),
    Effect.provide(makeLayer({ session })),
  );

describe("GentleProfileService", () => {
  it.effect("lists, reads and clears through the session's own surface", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* run("surface", (service) => service.list({ threadId })), {
        status: "ok",
        profiles: [{ name: "fast" }, { name: "deep" }],
        activeProfileName: "fast",
      });
      assert.deepEqual(yield* run("surface", (service) => service.get({ threadId })), {
        status: "ok",
        binding: { state: "bound", profileName: "fast" },
      });
      const before = surfaceCalls.clear;
      assert.deepEqual(yield* run("surface", (service) => service.clear({ threadId })), {
        status: "cleared",
        binding: { state: "unbound", profileName: null },
      });
      assert.equal(surfaceCalls.clear, before + 1);
    }),
  );

  it.effect("passes the mode through and relays a confirmation without confirming it", () =>
    Effect.gen(function* () {
      surfaceCalls.apply.length = 0;
      const first = yield* run("surface", (service) =>
        service.apply({ threadId, profileName: "danger", mode: "default" }),
      );
      assert.deepEqual(first, {
        status: "confirmation_required",
        profileName: "danger",
        mode: "default",
        confirmation: { title: "Switch?", message: "Replaces tools.", token: "tok-1" },
      });
      assert.deepEqual(surfaceCalls.apply, [{ profileName: "danger", mode: "default" }]);

      const second = yield* run("surface", (service) =>
        service.apply({ threadId, profileName: "danger", mode: "session", confirmation: "tok-1" }),
      );
      assert.equal(second.status, "applied");
      assert.deepEqual(surfaceCalls.apply.at(-1), {
        profileName: "danger",
        mode: "session",
        confirmation: "tok-1",
      });
    }),
  );

  it.effect("returns gentle-pi's typed failures unchanged", () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* run("surface", (service) =>
          service.apply({ threadId, profileName: "ghost", mode: "session" }),
        ),
        { status: "failed", error: "unknown_profile", message: "No such profile." },
      );
    }),
  );

  it.effect("reports a provider without the surface as unsupported for every operation", () =>
    Effect.gen(function* () {
      const unsupported = { status: "unavailable", reason: "unsupported_provider" } as const;
      assert.deepEqual(
        yield* run("no-surface", (service) => service.list({ threadId })),
        unsupported,
      );
      assert.deepEqual(
        yield* run("no-surface", (service) => service.get({ threadId })),
        unsupported,
      );
      assert.deepEqual(
        yield* run("no-surface", (service) =>
          service.apply({ threadId, profileName: "fast", mode: "session" }),
        ),
        unsupported,
      );
      assert.deepEqual(
        yield* run("no-surface", (service) => service.clear({ threadId })),
        unsupported,
      );
    }),
  );

  it.effect("reports a session that is not running without touching any surface", () =>
    Effect.gen(function* () {
      const notRunning = { status: "unavailable", reason: "session_not_running" } as const;
      surfaceCalls.apply.length = 0;
      for (const session of ["stopped", "none"] as const) {
        assert.deepEqual(yield* run(session, (service) => service.list({ threadId })), notRunning);
        assert.deepEqual(
          yield* run(session, (service) =>
            service.apply({ threadId, profileName: "fast", mode: "session" }),
          ),
          notRunning,
        );
        assert.deepEqual(yield* run(session, (service) => service.clear({ threadId })), notRunning);
      }
      assert.deepEqual(surfaceCalls.apply, []);
    }),
  );

  it.effect("fails with a typed request error when the thread cannot be read", () =>
    Effect.gen(function* () {
      const error = yield* GentleProfileService.GentleProfileService.pipe(
        Effect.flatMap((service) => service.list({ threadId })),
        Effect.provide(makeLayer({ session: "surface", known: false })),
        Effect.flip,
      );
      assert.instanceOf(error, GentleProfileRequestError);
      assert.equal(error.threadId, threadId);
    }),
  );
});
