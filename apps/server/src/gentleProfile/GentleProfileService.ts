import {
  GentleProfileRequestError,
  type GentleProfileApplyThreadInput,
  type GentleProfileThreadApplyResult,
  type GentleProfileThreadBindingResult,
  type GentleProfileThreadClearResult,
  type GentleProfileThreadInput,
  type GentleProfileThreadListResult,
  type GentleProfileUnavailableReason,
} from "@t3tools/contracts/gentleProfile";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/** Apply and clear are human-initiated only: never expose them as MCP tools or from scheduled work. */
export class GentleProfileService extends Context.Service<
  GentleProfileService,
  {
    readonly list: (
      input: GentleProfileThreadInput,
    ) => Effect.Effect<GentleProfileThreadListResult, GentleProfileRequestError>;
    readonly get: (
      input: GentleProfileThreadInput,
    ) => Effect.Effect<GentleProfileThreadBindingResult, GentleProfileRequestError>;
    readonly apply: (
      input: GentleProfileApplyThreadInput,
    ) => Effect.Effect<GentleProfileThreadApplyResult, GentleProfileRequestError>;
    readonly clear: (
      input: GentleProfileThreadInput,
    ) => Effect.Effect<GentleProfileThreadClearResult, GentleProfileRequestError>;
  }
>()("t3/gentleProfile/GentleProfileService") {}

type Resolved =
  | { readonly surface: ProviderAdapter.ProviderAdapterGentleProfile }
  | { readonly unavailable: GentleProfileUnavailableReason };

const make = Effect.gen(function* () {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

  const requestFailure = (threadId: ThreadId) => (cause: unknown) =>
    new GentleProfileRequestError({ threadId, cause });

  const resolve = Effect.fn("GentleProfileService.resolve")(function* (threadId: ThreadId) {
    yield* Effect.annotateCurrentSpan({ threadId });
    const projection = yield* threadManagement
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(Effect.mapError(requestFailure(threadId)));
    const providerThread =
      projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      ) ?? projection.providerThreads.at(-1);
    const providerSessionId = providerThread?.providerSessionId ?? null;
    const runtime =
      providerSessionId === null
        ? undefined
        : Option.getOrUndefined(
            yield* providerSessions
              .get(providerSessionId)
              .pipe(Effect.mapError(requestFailure(threadId))),
          );
    if (runtime === undefined) return { unavailable: "session_not_running" } satisfies Resolved;
    if (runtime.gentleProfile === undefined) {
      return { unavailable: "unsupported_provider" } satisfies Resolved;
    }
    return { surface: runtime.gentleProfile } satisfies Resolved;
  });

  const unavailable = (reason: GentleProfileUnavailableReason) =>
    ({ status: "unavailable", reason }) as const;

  const list = Effect.fn("GentleProfileService.list")(function* (input: GentleProfileThreadInput) {
    const resolved: Resolved = yield* resolve(input.threadId);
    return "surface" in resolved
      ? yield* resolved.surface.listProfiles
      : unavailable(resolved.unavailable);
  });

  const get = Effect.fn("GentleProfileService.get")(function* (input: GentleProfileThreadInput) {
    const resolved: Resolved = yield* resolve(input.threadId);
    return "surface" in resolved
      ? yield* resolved.surface.getBinding
      : unavailable(resolved.unavailable);
  });

  const apply = Effect.fn("GentleProfileService.apply")(function* (
    input: GentleProfileApplyThreadInput,
  ) {
    const resolved: Resolved = yield* resolve(input.threadId);
    if (!("surface" in resolved)) return unavailable(resolved.unavailable);
    return yield* resolved.surface.apply({
      profileName: input.profileName,
      mode: input.mode,
      ...(input.confirmation === undefined ? {} : { confirmation: input.confirmation }),
    });
  });

  const clear = Effect.fn("GentleProfileService.clear")(function* (
    input: GentleProfileThreadInput,
  ) {
    const resolved: Resolved = yield* resolve(input.threadId);
    return "surface" in resolved
      ? yield* resolved.surface.clear
      : unavailable(resolved.unavailable);
  });

  return GentleProfileService.of({ list, get, apply, clear });
});

export const layer = Layer.effect(GentleProfileService, make);
