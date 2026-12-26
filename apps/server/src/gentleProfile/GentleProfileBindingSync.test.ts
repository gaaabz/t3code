import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GentleProfileBinding } from "@t3tools/contracts/gentleProfile";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GentleProfileBindingSync from "./GentleProfileBindingSync.ts";

const threadId = ThreadId.make("thread-sync");
const sessionId = ProviderSessionId.make("session-sync");

const sessionEvent = (
  status: "starting" | "ready" | "running" | "stopped",
  type: "provider-session.attached" | "provider-session.updated" = "provider-session.updated",
) =>
  ({
    type,
    threadId,
    payload: { id: sessionId, status },
  }) as unknown as OrchestrationV2DomainEvent;

const bound = { state: "bound", profileName: "fast" } as const satisfies GentleProfileBinding;

function setup(options: { readonly surface: boolean }) {
  return Effect.gen(function* () {
    const dispatched = yield* Queue.unbounded<unknown>();
    const changes = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterGentleProfileChange>();
    const reads = yield* Queue.unbounded<void>();
    const changesEnded = yield* Deferred.make<void>();
    const surface: ProviderAdapter.ProviderAdapterGentleProfile = {
      apply: () => Effect.die("sync never applies a profile"),
      clear: Effect.die("sync never clears a profile"),
      listProfiles: Effect.die("sync never lists profiles"),
      getBinding: Queue.offer(reads, undefined).pipe(
        Effect.as({ status: "ok", binding: bound } as const),
      ),
      changes: Stream.fromQueue(changes).pipe(
        Stream.ensuring(Deferred.succeed(changesEnded, undefined)),
      ),
    };
    const runtime = (
      options.surface ? { gentleProfile: surface } : {}
    ) as ProviderAdapter.ProviderAdapterSessionRuntime;
    const layer = GentleProfileBindingSync.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(Orchestrator.OrchestratorV2)({
            dispatch: (command) => Queue.offer(dispatched, command).pipe(Effect.as({} as never)),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            get: () => Effect.succeedSome(runtime),
          }),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(1)),
          ),
        ),
      ),
    );
    const sync = yield* GentleProfileBindingSync.GentleProfileBindingSync.pipe(
      Effect.provide(layer),
    );
    return { sync, dispatched, changes, reads, changesEnded };
  });
}

describe("GentleProfileBindingSync", () => {
  it.effect("records the binding gentle-pi reports once a session is ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sync, dispatched } = yield* setup({ surface: true });
        yield* sync.handle(sessionEvent("ready", "provider-session.attached"));
        const command = yield* Queue.take(dispatched);
        assert.deepInclude(command as object, {
          type: "thread.gentle-profile-binding.set",
          threadId,
          binding: bound,
        });
      }),
    ),
  );

  it.effect("does not read the binding while the session is still starting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sync, changes, reads, dispatched } = yield* setup({ surface: true });
        yield* sync.handle(sessionEvent("starting", "provider-session.attached"));
        assert.equal(yield* Queue.size(reads), 0);
        const change = { threadId, binding: { state: "unbound", profileName: null } } as const;
        yield* Queue.offer(changes, change);
        const command = yield* Queue.take(dispatched);
        assert.deepInclude(command as object, { binding: change.binding });
        assert.equal(yield* Queue.size(reads), 0);
      }),
    ),
  );

  it.effect("projects a change event into the thread it names", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sync, changes, dispatched, reads } = yield* setup({ surface: true });
        yield* sync.handle(sessionEvent("ready"));
        yield* Queue.take(reads);
        yield* Queue.take(dispatched);
        const other = ThreadId.make("thread-other");
        yield* Queue.offer(changes, {
          threadId: other,
          binding: { state: "bound", profileName: "deep" },
          applied: { profileName: "deep", mode: "session" },
        });
        const command = yield* Queue.take(dispatched);
        assert.deepInclude(command as object, {
          type: "thread.gentle-profile-binding.set",
          threadId: other,
          binding: { state: "bound", profileName: "deep" },
        });
      }),
    ),
  );

  it.effect("ignores sessions whose provider has no profile surface", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sync, dispatched } = yield* setup({ surface: false });
        yield* sync.handle(sessionEvent("ready", "provider-session.attached"));
        yield* sync.handle(sessionEvent("ready"));
        assert.equal(yield* Queue.size(dispatched), 0);
      }),
    ),
  );

  it.effect("stops following a session once it stops", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sync, changesEnded, reads } = yield* setup({ surface: true });
        yield* sync.handle(sessionEvent("ready"));
        yield* Queue.take(reads);
        yield* sync.handle(sessionEvent("stopped"));
        yield* Deferred.await(changesEnded);
      }),
    ),
  );
});
