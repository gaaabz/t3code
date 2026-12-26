import { CommandId, type ProviderSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GentleProfileBinding } from "@t3tools/contracts/gentleProfile";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderSession,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";

export class GentleProfileBindingSync extends Context.Service<
  GentleProfileBindingSync,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/gentleProfile/GentleProfileBindingSync") {}

const LIVE_SESSION_STATUSES: ReadonlySet<OrchestrationV2ProviderSession["status"]> = new Set([
  "starting",
  "ready",
  "running",
  "waiting",
]);

interface Watch {
  readonly changes: Fiber.Fiber<void>;
  readonly surface: ProviderAdapter.ProviderAdapterGentleProfile;
  read: boolean;
}

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const random = yield* SecureRandom.SecureRandom;

  const watches = new Map<ProviderSessionId, Watch | null>();

  const bind = Effect.fn("GentleProfileBindingSync.bind")(function* (
    threadId: ThreadId,
    binding: GentleProfileBinding,
  ) {
    const uuid = yield* random.uuidV4();
    yield* orchestrator
      .dispatch({
        type: "thread.gentle-profile-binding.set",
        commandId: CommandId.make(`server:gentle-profile-binding:${threadId}:${uuid}`),
        threadId,
        binding,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("recording the gentle profile binding failed", { threadId, cause }),
        ),
      );
  });

  const readBinding = Effect.fn("GentleProfileBindingSync.readBinding")(function* (
    threadId: ThreadId,
    surface: ProviderAdapter.ProviderAdapterGentleProfile,
  ) {
    const result = yield* surface.getBinding;
    if (result.status === "ok") yield* bind(threadId, result.binding);
  });

  const stopWatching = Effect.fn("GentleProfileBindingSync.stopWatching")(function* (
    providerSessionId: ProviderSessionId,
  ) {
    const watch = watches.get(providerSessionId);
    watches.delete(providerSessionId);
    if (watch) yield* Fiber.interrupt(watch.changes);
  });

  const handle: GentleProfileBindingSync["Service"]["handle"] = Effect.fn(
    "GentleProfileBindingSync.handle",
  )(function* (event) {
    if (event.type !== "provider-session.attached" && event.type !== "provider-session.updated") {
      return;
    }
    const session = event.payload;
    if (!LIVE_SESSION_STATUSES.has(session.status)) {
      yield* stopWatching(session.id);
      return;
    }
    const scope = yield* Effect.scope;
    let watch = watches.get(session.id);
    if (watch === undefined) {
      const runtime = Option.getOrUndefined(
        yield* providerSessions.get(session.id).pipe(Effect.catchCause(() => Effect.succeedNone)),
      );
      if (runtime === undefined) return;
      const surface = runtime.gentleProfile;
      if (surface === undefined) {
        watches.set(session.id, null);
        return;
      }
      const changes = yield* Stream.runForEach(surface.changes, (change) =>
        bind(change.threadId, change.binding),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("gentle profile change stream failed", {
            providerSessionId: session.id,
            cause,
          }),
        ),
        Effect.forkIn(scope),
      );
      watch = { changes, surface, read: false };
      watches.set(session.id, watch);
    }
    if (watch === null || watch.read || session.status !== "ready") return;
    watch.read = true;
    yield* readBinding(event.threadId, watch.surface).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("reading the gentle profile binding failed", {
          threadId: event.threadId,
          cause,
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  const start: GentleProfileBindingSync["Service"]["start"] = Effect.fn(
    "GentleProfileBindingSync.start",
  )(function* () {
    yield* forkParked(
      Stream.runForEach(threadManagement.streamDomainEvents, (event) =>
        handle(event).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("handling a provider session for gentle profiles failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("gentle profile session event stream failed", { cause }),
        ),
      ),
    );
  });

  return GentleProfileBindingSync.of({ start, handle });
});

export const layer = Layer.effect(GentleProfileBindingSync, make);
