import { assert, describe, it } from "@effect/vitest";
import {
  OrchestrationV2UserInputQuestion,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderSessionId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CLAUDE_DESIGN_EXPIRED_NOTICE } from "./claudeDesign.ts";
import {
  type FakePi,
  PI_INSTANCE_ID,
  makeFakePi,
  makeFakePiAdapter,
  type FakePiOptions,
} from "./fakePi.testkit.ts";
import { PI_T3_RELOAD_COMMAND, T3_CLAUDE_DESIGN_TOKEN_ENV } from "./mcpExtensionSource.ts";
import type { PiRpcRecord } from "./rpc.ts";

const layerTest = AdapterHarness.testLayer();
const decodeUserInputQuestions = Schema.decodeUnknownSync(
  Schema.Array(OrchestrationV2UserInputQuestion),
);

const THREAD_ID = ThreadId.make("thread-pi-test");
const SESSION_ID = ProviderSessionId.make("provider-session-pi-test");
const BASE_POLICY = { runtimeMode: "full-access", interactionMode: "default", cwd: null } as const;
const MISSING_CLAUDE_HOME_ENVIRONMENT = { CLAUDE_CONFIG_DIR: "/fixture/no-claude-config" };
const CLAUDE_DESIGN_NOW_MS = 1_800_000_000_000;
const PI_PROCESS_ENDED_REASON = "Pi process ended before the subagent finished";
const PI_JOB_PROCESS_ENDED_REASON = "Pi process ended before the job finished";
const GENTLE_DESKTOP_SCHEMA = "gentle-shell.desktop-rpc/v1";

const AGENT_SENDER = { createdBy: "agent", creationSource: "mcp" } as const;
const SCHEDULED_SENDER = { scheduledTaskId: "scheduled-task:pi" as never };
const PEER_SENDER = { senderThreadId: ThreadId.make("thread-pi-peer") };
const SERVER_SENDER = { creationSource: "server" } as const;
const MOBILE_SENDER = { creationSource: "mobile" } as const;
const GENTLE_LIST_PROFILES_TEXT = `/gentle:desktop ${JSON.stringify({
  schema: GENTLE_DESKTOP_SCHEMA,
  requestId: "agent-2",
  method: "get_config",
  params: { store: "profiles" },
})}`;
const GENTLE_APPLY_PROFILE_TEXT = `/gentle:desktop ${JSON.stringify({
  schema: GENTLE_DESKTOP_SCHEMA,
  requestId: "agent-1",
  method: "apply_profile",
  params: { profile: "fast", mode: "default" },
})}`;

type GentleTestEvent = ProviderAdapter.ProviderAdapterEvent;

const piTest = <A, E>(
  name: string,
  body: Effect.Effect<A, E, AdapterHarness.TestServices | Scope.Scope>,
) => it.effect(name, () => body.pipe(Effect.scoped, Effect.provide(layerTest)));

const piEach = <T, A, E>(
  cases: ReadonlyArray<T>,
  name: string,
  body: (row: T) => Effect.Effect<A, E, AdapterHarness.TestServices | Scope.Scope>,
) => it.effect.each(cases)(name, (row) => body(row).pipe(Effect.scoped, Effect.provide(layerTest)));

const sel = (model: string): ModelSelection => ({ instanceId: PI_INSTANCE_ID, model });

interface OpenOptions {
  readonly fake?: FakePi;
  readonly fakeOptions?: FakePiOptions;
  readonly environment?: NodeJS.ProcessEnv;
  readonly onUsageLimits?: (report: ProviderUsageLimitsReport) => Effect.Effect<void>;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

const makeTaker = (harness: AdapterHarness.AdapterHarness) => {
  let cursor = 0;
  return Effect.fn("GentlePiTest.takeEvent")(function* (
    predicate: (event: GentleTestEvent) => boolean,
  ) {
    while (true) {
      const events = harness.events();
      while (cursor < events.length) {
        const event = events[cursor++]!;
        if (predicate(event)) return event;
      }
      yield* harness.awaitMatchingEvent((event) => harness.events().indexOf(event) >= cursor);
    }
  });
};

const openSession = Effect.fn("GentlePiTest.openSession")(function* (options: OpenOptions = {}) {
  const fake = options.fake ?? (yield* makeFakePi(options.fakeOptions));
  const adapter = yield* makeFakePiAdapter(fake, {
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.onUsageLimits === undefined ? {} : { onUsageLimits: options.onUsageLimits }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: THREAD_ID,
    providerSessionId: SESSION_ID,
    modelSelection: sel("default"),
    runtimePolicy: BASE_POLICY,
    backgroundCompaction: Effect.succeed(false),
  });
  return { fake, harness, runtime: harness.session, takeEvent: makeTaker(harness) };
});

const openPi = Effect.fn("GentlePiTest.open")(function* (options: OpenOptions = {}) {
  const opened = yield* openSession(options);
  const thread = yield* opened.harness.ensureThread();
  return { ...opened, thread, providerThread: thread.currentProviderThread() };
});

const beginTurn = Effect.fn("GentlePiTest.beginTurn")(function* (
  thread: AdapterHarness.ThreadHandle,
  fake: FakePi,
  text = "Hello pi",
  options?: AdapterHarness.StartTurnOptions,
) {
  const turn = yield* thread.startTurn(text, options);
  yield* fake.takeRequest("prompt");
  yield* fake.emit({ type: "agent_start" });
  return turn;
});

const emitMarker = (fake: FakePi, name = "marker") =>
  fake.emit({
    type: "tool_execution_end",
    toolCallId: name,
    toolName: name,
    result: { content: [{ type: "text", text: "after" }] },
  });

const isMarker = (event: GentleTestEvent, name = "marker") =>
  event.type === "turn_item.updated" &&
  event.turnItem.type === "dynamic_tool" &&
  event.turnItem.toolName === name;

const emitWidget = (
  fake: FakePi,
  widgetKey: string,
  widgetLines: ReadonlyArray<string>,
  id = "w",
) => fake.emit({ type: "extension_ui_request", id, method: "setWidget", widgetKey, widgetLines });

const emitGentleAgentsWidget = (fake: FakePi, tasks: ReadonlyArray<unknown>) =>
  emitWidget(
    fake,
    "gentle-agents",
    [JSON.stringify({ schema: "gentle-agents.activity/v1", summary: "tasks", tasks })],
    "gentle-widget",
  );

const emitCustomMessage = Effect.fn("GentlePiTest.emitCustomMessage")(function* (
  fake: FakePi,
  message: PiRpcRecord,
) {
  yield* fake.emit({ type: "message_start", message });
  yield* fake.emit({ type: "message_end", message });
});

const startGentleBackgroundTask = Effect.fn("GentlePiTest.startBackgroundTask")(function* (
  thread: AdapterHarness.ThreadHandle,
  fake: FakePi,
  taskId = "task-9",
) {
  yield* beginTurn(thread, fake);
  yield* fake.emit({
    type: "tool_execution_end",
    toolCallId: `call_${taskId}`,
    toolName: "subagent_run",
    isError: false,
    result: {
      content: [{ type: "text", text: `Started scout in the background as task ${taskId}.` }],
      details: {
        gentleAgents: {
          taskId,
          agent: "scout",
          label: null,
          status: "running",
          mode: "background",
          lastStep: "reading the adapter",
          model: "anthropic/claude-haiku-5-5",
        },
      },
    },
  });
});

const gentleResultMessage = (status: string, taskId = "task-9") => ({
  role: "custom",
  customType: "gentle-agents.result",
  content: `scout ${status}`,
  display: true,
  details: {
    gentleAgents: {
      taskId,
      agent: "scout",
      label: null,
      status,
      mode: "background",
      lastStep: "wrote the report",
      model: "anthropic/claude-haiku-5-5",
    },
  },
});

const gentleJobDetails = (
  jobId: string,
  status: string,
  exitCode: number | null = null,
  event?: string,
) => ({
  gentleJobs: {
    jobId,
    kind: "command",
    label: "build",
    status,
    exitCode,
    outputPath: "job.log",
    ...(event === undefined ? {} : { event }),
  },
});

const gentleJobNotice = (
  jobId: string,
  status: string,
  exitCode: number | null,
  event?: string,
) => ({
  role: "custom",
  customType: "gentle-jobs.notice",
  content: `Background job "build" ended with ${String(exitCode)}.\nLast output:\nboom`,
  display: true,
  details: gentleJobDetails(jobId, status, exitCode, event),
});

const startGentleJob = Effect.fn("GentlePiTest.startJob")(function* (
  thread: AdapterHarness.ThreadHandle,
  fake: FakePi,
  jobId = "job-1",
) {
  yield* beginTurn(thread, fake);
  yield* fake.emit({
    type: "tool_execution_start",
    toolCallId: `call_${jobId}`,
    toolName: "bash_background",
    args: { command: "pnpm build", label: "build" },
  });
  yield* fake.emit({
    type: "tool_execution_end",
    toolCallId: `call_${jobId}`,
    toolName: "bash_background",
    isError: false,
    result: {
      content: [{ type: "text", text: `Started background job ${jobId}.` }],
      details: gentleJobDetails(jobId, "running"),
    },
  });
});

type GentleDesktopReply =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly code: string }
  | "silent";

const openGentleProfile = Effect.fn("GentlePiTest.openProfile")(function* (
  reply: (method: string, params: Record<string, unknown>) => GentleDesktopReply,
  commands: ReadonlyArray<string> = ["gentle:desktop"],
) {
  let target: FakePi | undefined;
  const widget = (frame: Record<string, unknown>) =>
    emitWidget(
      target!,
      "gentle-desktop-rpc",
      [JSON.stringify({ schema: GENTLE_DESKTOP_SCHEMA, ...frame })],
      `widget:${JSON.stringify(frame).length}`,
    );
  const fake = yield* makeFakePi({
    override: (request, response) =>
      Effect.gen(function* () {
        const message = request["type"] === "prompt" ? String(request["message"]) : "";
        if (!message.startsWith("/gentle:desktop ")) return response;
        const rpc = JSON.parse(message.slice("/gentle:desktop ".length)) as {
          requestId: string;
          method: string;
          params: Record<string, unknown>;
        };
        const answer = reply(rpc.method, rpc.params);
        if (answer === "silent") return response;
        yield* widget(
          answer.ok
            ? { kind: "response", requestId: rpc.requestId, ok: true, data: answer.data }
            : {
                kind: "response",
                requestId: rpc.requestId,
                ok: false,
                error: { code: answer.code, message: `gentle-pi said ${answer.code}` },
              },
        );
        return response;
      }),
  });
  target = fake;
  fake.setExtensionCommands(commands);
  const opened = yield* openPi({ fake });
  const changes = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterGentleProfileChange>();
  yield* opened.runtime.gentleProfile!.changes.pipe(
    Stream.runForEach((change) => Queue.offer(changes, change)),
    Effect.forkScoped,
  );
  const gentleRequests = () =>
    fake
      .allRequests()
      .filter(
        (request) =>
          request["type"] === "prompt" && String(request["message"]).startsWith("/gentle:desktop "),
      )
      .map((request) => {
        const rpc = JSON.parse(String(request["message"]).slice("/gentle:desktop ".length)) as {
          method: string;
          params: Record<string, unknown>;
        };
        return { method: rpc.method, params: rpc.params };
      });
  return {
    ...opened,
    widget,
    changes,
    gentleRequests,
    gentleProfile: opened.runtime.gentleProfile!,
  };
});

const openGentleUsage = Effect.fn("GentlePiTest.openUsage")(function* () {
  const reports = yield* Queue.unbounded<ProviderUsageLimitsReport>();
  const opened = yield* openPi({
    onUsageLimits: (report) => Queue.offer(reports, report).pipe(Effect.asVoid),
  });
  const frame = (payload: Record<string, unknown>) =>
    emitWidget(
      opened.fake,
      "gentle-desktop-rpc",
      [JSON.stringify({ schema: GENTLE_DESKTOP_SCHEMA, ...payload })],
      `usage:${JSON.stringify(payload).length}`,
    );
  return { reports, frame };
});

describe("PiAdapter gentle-pi", () => {
  piTest(
    "keeps the gentle-pi host values defined by the provider instance",
    Effect.gen(function* () {
      const { fake } = yield* openSession({
        environment: {
          ...MISSING_CLAUDE_HOME_ENVIRONMENT,
          GENTLE_SHELL_INTERACTIVE_HOST: "0",
          GENTLE_DESIGN_OPEN_BROWSER: "1",
        },
      });
      const spawn = fake.lastSpawn();
      assert.equal(spawn.env.GENTLE_SHELL_INTERACTIVE_HOST, "0");
      assert.equal(spawn.env.GENTLE_DESIGN_OPEN_BROWSER, "1");
    }),
  );

  piEach(
    [
      { source: "inherited", instance: [], expected: undefined },
      {
        source: "set on the instance",
        instance: [{ name: "PI_PROGRAM_STATUS_APP", value: "gentle-shell", sensitive: false }],
        expected: "gentle-shell",
      },
    ],
    "passes a desktop status app that is $source as $expected",
    ({ instance, expected }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi();
        const adapter = yield* makeFakePiAdapter(fake, {
          environment: {
            ...MISSING_CLAUDE_HOME_ENVIRONMENT,
            PI_PROGRAM_STATUS_APP: "gentle-shell",
          },
          instanceEnvironment: instance,
          continuationRequests: { offer: () => Effect.void },
        });
        yield* AdapterHarness.open(adapter, {
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: sel("default"),
          runtimePolicy: BASE_POLICY,
        });
        assert.equal(fake.lastSpawn().env.PI_PROGRAM_STATUS_APP, expected);
      }),
  );

  piEach(
    [
      { origin: "an agent", sender: AGENT_SENDER, text: "/gentle:mode default super-yolo" },
      { origin: "a scheduled task", sender: SCHEDULED_SENDER, text: "/gentle:yolo enable" },
      { origin: "another thread", sender: PEER_SENDER, text: "/gentle:desktop" },
      { origin: "an agent", sender: AGENT_SENDER, text: "  \n/GENTLE:Mode default yolo" },
      { origin: "an agent", sender: AGENT_SENDER, text: "\t/Gentle:YOLO" },
      { origin: "an agent", sender: AGENT_SENDER, text: "/gentle:DESKTOP\n{}" },
      { origin: "an agent", sender: AGENT_SENDER, text: "/gentle:rdd" },
      { origin: "a scheduled task", sender: SCHEDULED_SENDER, text: "/gentle:review-mode disable" },
      { origin: "another thread", sender: PEER_SENDER, text: "/Gentle:Review-Mode enable" },
      {
        origin: "an agent",
        sender: AGENT_SENDER,
        text: "/gentle:dev-binary C:\\tmp\\gentle-ai.exe",
      },
      { origin: "a scheduled task", sender: SCHEDULED_SENDER, text: "/gentle:dev-binary off" },
      { origin: "another thread", sender: PEER_SENDER, text: "/Gentle:Dev-Binary off" },
      { origin: "an agent", sender: AGENT_SENDER, text: "/gentle:telemetry disable" },
      {
        origin: "a scheduled task",
        sender: SCHEDULED_SENDER,
        text: "/gentle:install-review --force",
      },
      { origin: "another thread", sender: PEER_SENDER, text: "/gentle:profiles publish x" },
      {
        origin: "an agent",
        sender: AGENT_SENDER,
        text: "\r\n  /GENTLE:background-subagents off",
      },
      {
        origin: "an agent",
        sender: AGENT_SENDER,
        text: "/gentle:review-session-permission revoke",
      },
      { origin: "an agent", sender: AGENT_SENDER, text: "/gentle:mode default" },
      { origin: "the server", sender: SERVER_SENDER, text: "/gentle:mode default\nsuper-yolo" },
      { origin: "the server", sender: SERVER_SENDER, text: "  /GENTLE:Mode default\nyolo" },
      { origin: "an agent", sender: AGENT_SENDER, text: GENTLE_APPLY_PROFILE_TEXT },
      { origin: "a scheduled task", sender: SCHEDULED_SENDER, text: GENTLE_APPLY_PROFILE_TEXT },
      { origin: "another thread", sender: PEER_SENDER, text: GENTLE_APPLY_PROFILE_TEXT },
      { origin: "the server", sender: SERVER_SENDER, text: GENTLE_APPLY_PROFILE_TEXT },
      { origin: "an agent", sender: AGENT_SENDER, text: GENTLE_LIST_PROFILES_TEXT },
      { origin: "a scheduled task", sender: SCHEDULED_SENDER, text: GENTLE_LIST_PROFILES_TEXT },
    ],
    "refuses $text sent by $origin",
    ({ sender, text }) =>
      Effect.gen(function* () {
        const { fake, thread } = yield* openPi();
        const error = yield* thread.startTurn(text, sender).pipe(Effect.flip);
        assert.equal(error._tag, "ProviderAdapterTurnStartError");
        assert.include(String(error.cause), "can only be sent by a person");
        assert.isEmpty(fake.requestsOf("prompt"));
      }),
  );

  piEach(
    [
      { origin: "a person", sender: {}, text: "/gentle:mode default yolo" },
      { origin: "a person", sender: {}, text: "/gentle:rdd" },
      { origin: "a person", sender: {}, text: "/gentle:review-mode disable" },
      { origin: "a person", sender: {}, text: "/gentle:dev-binary off" },
      { origin: "a person", sender: {}, text: "/gentle:telemetry disable" },
      { origin: "a person", sender: {}, text: "/gentle:profiles publish x" },
      { origin: "a person", sender: {}, text: "/gentle:mode default" },
      { origin: "a mobile person", sender: MOBILE_SENDER, text: "/gentle:mode default" },
      { origin: "the server", sender: SERVER_SENDER, text: "Which mode?\n/gentle:mode default" },
      { origin: "an agent", sender: AGENT_SENDER, text: "/compact-notes" },
      { origin: "another thread", sender: PEER_SENDER, text: "Hello pi" },
      { origin: "a scheduled task", sender: SCHEDULED_SENDER, text: "Explain /gentle:mode" },
    ],
    "forwards $text sent by $origin",
    ({ sender, text }) =>
      Effect.gen(function* () {
        const { fake, thread } = yield* openPi();
        yield* thread.startTurn(text, sender);
        const prompt = yield* fake.takeRequest("prompt");
        assert.equal(prompt["message"], text);
      }),
  );

  piTest(
    "refuses a permission command an agent steers into a running turn",
    Effect.gen(function* () {
      const { fake, runtime, thread, providerThread, takeEvent } = yield* openPi();
      fake.deferNextLifecycle("prompt");
      const turn = yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const running = yield* takeEvent((event) => event.type === "provider_turn.updated");
      if (running.type !== "provider_turn.updated") return assert.fail("Expected a running turn");
      const error = yield* runtime
        .steerTurn({
          threadId: THREAD_ID,
          runId: turn.runId,
          providerThread,
          providerTurnId: running.providerTurn.id,
          message: {
            messageId: "message:gated-steer" as never,
            text: "/gentle:yolo enable",
            attachments: [],
            ...AGENT_SENDER,
          },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterSteerRunError");
      assert.include(String(error.cause), "can only be sent by a person");
      assert.lengthOf(fake.requestsOf("prompt"), 1);
    }),
  );

  piEach(
    [
      { case: "runs the T3 extension's reload command", commands: [PI_T3_RELOAD_COMMAND] },
      { case: "refuses without the T3 extension command", commands: [] },
    ] as const,
    "reloadSession $case",
    ({ commands }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi();
        fake.setExtensionCommands(commands);
        const { runtime, providerThread } = yield* openPi({ fake });
        const exit = yield* Effect.exit(runtime.reloadSession!({ providerThread }));
        const prompts = fake.requestsOf("prompt");
        if (commands.length === 0) {
          assert.isTrue(Exit.isFailure(exit));
          assert.deepEqual(prompts, []);
        } else {
          assert.isTrue(Exit.isSuccess(exit));
          assert.deepEqual(
            prompts.map((request) => request["message"]),
            [`/${PI_T3_RELOAD_COMMAND}`],
          );
        }
      }),
  );

  piTest(
    "applies a profile through gentle-pi and reports the binding it left",
    Effect.gen(function* () {
      const { fake, widget, changes, gentleRequests, gentleProfile } = yield* openGentleProfile(
        (method) =>
          method === "apply_profile"
            ? {
                ok: true,
                data: {
                  profile: "fast",
                  mode: "session",
                  status: "applied",
                  notes: [{ level: "info", text: "bound" }],
                },
              }
            : { ok: true, data: { kind: "explicit", profile: "fast", origin: "session" } },
      );
      const result = yield* gentleProfile.apply({ profileName: "fast", mode: "session" });
      assert.deepEqual(result, {
        status: "applied",
        profileName: "fast",
        mode: "session",
        notes: [{ level: "info", text: "bound" }],
      });
      assert.deepEqual(gentleRequests(), [
        { method: "apply_profile", params: { profile: "fast", mode: "session" } },
      ]);
      yield* widget({
        kind: "event",
        seq: 1,
        event: "profile_applied",
        data: { profile: "fast", mode: "session", source: "desktop" },
      });
      assert.deepEqual(yield* Queue.take(changes), {
        threadId: THREAD_ID,
        binding: { state: "bound", profileName: "fast" },
        applied: { profileName: "fast", mode: "session" },
      });
      assert.deepEqual(
        gentleRequests().map((request) => request.method),
        ["apply_profile", "get_profile_binding"],
      );
      assert.isUndefined(
        fake.allRequests().find((request) => request["streamingBehavior"] !== undefined),
      );
    }),
  );

  piTest(
    "reports gentle-pi rate limit windows as usage limits",
    Effect.gen(function* () {
      const { reports, frame } = yield* openGentleUsage();
      yield* frame({
        kind: "event",
        seq: 1,
        event: "rate_limit",
        data: {
          source: "response",
          snapshots: [
            {
              provider: "anthropic",
              status: "ok",
              fetchedAt: Date.parse("2026-07-01T10:00:00.000Z"),
              plan: "Max",
              limits: [
                {
                  name: "Claude",
                  limitReached: false,
                  windows: [
                    {
                      label: "5h",
                      usedPercent: 42.5,
                      windowSeconds: 18_000,
                      resetAt: Date.parse("2026-07-01T15:00:00.000Z"),
                    },
                    { label: "7d", usedPercent: 180, windowSeconds: 604_800, resetAt: null },
                  ],
                },
              ],
            },
          ],
        },
      });
      const report = yield* Queue.take(reports);
      assert.equal(report.checkedAt, "2026-07-01T10:00:00.000Z");
      assert.deepEqual(
        report.windows.map((window) => ({
          kind: window.kind,
          usedPercent: window.usedPercent,
          resetsAt: window.resetsAt,
          windowDurationMins: window.windowDurationMins,
          providerIds: window.providerIds,
        })),
        [
          {
            kind: "session",
            usedPercent: 42.5,
            resetsAt: "2026-07-01T15:00:00.000Z",
            windowDurationMins: 300,
            providerIds: ["anthropic"],
          },
          {
            kind: "weekly",
            usedPercent: 100,
            resetsAt: undefined,
            windowDurationMins: 10_080,
            providerIds: ["anthropic"],
          },
        ],
      );
      assert.equal(new Set(report.windows.map((window) => window.id)).size, 2);
    }),
  );

  piTest(
    "ignores gentle-pi rate limit frames that do not decode",
    Effect.gen(function* () {
      const { reports, frame } = yield* openGentleUsage();
      yield* frame({ kind: "event", seq: 1, event: "rate_limit", data: { snapshots: "nope" } });
      yield* frame({
        kind: "event",
        seq: 2,
        event: "rate_limit",
        data: {
          snapshots: [
            { provider: "codex", status: "pending" },
            {
              provider: "codex",
              status: "ok",
              limits: [{ name: "x", windows: [{ label: "5h", usedPercent: "high" }] }],
            },
          ],
        },
      });
      yield* frame({
        kind: "event",
        seq: 3,
        event: "rate_limit",
        data: {
          snapshots: [
            {
              provider: "nan",
              status: "ok",
              fetchedAt: Date.parse("2026-07-01T10:00:00.000Z"),
              limits: [
                {
                  name: "m",
                  limitReached: false,
                  windows: [{ label: "5h", usedPercent: 10, windowSeconds: 18_000, resetAt: null }],
                },
              ],
            },
          ],
        },
      });
      const report = yield* Queue.take(reports);
      assert.deepEqual(
        report.windows.map((window) => window.providerIds),
        [["nan"]],
      );
    }),
  );

  piTest(
    "relays a confirmation gentle-pi requests and sends the token back unchanged",
    Effect.gen(function* () {
      const { gentleRequests, gentleProfile } = yield* openGentleProfile((method, params) =>
        method === "apply_profile" && params["confirmation"] === undefined
          ? {
              ok: true,
              data: {
                profile: "fast",
                mode: "default",
                status: "confirmation_required",
                confirmation: { title: "Make default?", message: "Routes change", token: "tok-1" },
              },
            }
          : {
              ok: true,
              data: { profile: "fast", mode: "default", status: "applied", notes: [] },
            },
      );
      const first = yield* gentleProfile.apply({ profileName: "fast", mode: "default" });
      assert.deepEqual(first, {
        status: "confirmation_required",
        profileName: "fast",
        mode: "default",
        confirmation: { title: "Make default?", message: "Routes change", token: "tok-1" },
      });
      assert.lengthOf(gentleRequests(), 1);
      const second = yield* gentleProfile.apply({
        profileName: "fast",
        mode: "default",
        confirmation: "tok-1",
      });
      assert.equal(second.status, "applied");
      assert.deepEqual(gentleRequests()[1]?.params, {
        profile: "fast",
        mode: "default",
        confirmation: "tok-1",
      });
    }),
  );

  piEach(
    ["unknown_profile", "profile_apply_busy", "profiles_unavailable", "invalid_request"] as const,
    "surfaces %s from gentle-pi as a typed result",
    (code) =>
      Effect.gen(function* () {
        const { gentleProfile } = yield* openGentleProfile(() => ({ ok: false, code }));
        const expected = {
          status: "failed",
          error: code,
          message: `gentle-pi said ${code}`,
        } as const;
        assert.deepEqual(
          yield* gentleProfile.apply({ profileName: "nope", mode: "session" }),
          expected,
        );
        assert.deepEqual(yield* gentleProfile.clear, expected);
        assert.deepEqual(yield* gentleProfile.getBinding, expected);
        assert.deepEqual(yield* gentleProfile.listProfiles, expected);
      }),
  );

  piTest(
    "lists the saved profiles and the active one through gentle-pi",
    Effect.gen(function* () {
      const { gentleRequests, gentleProfile } = yield* openGentleProfile(() => ({
        ok: true,
        data: {
          store: "profiles",
          status: "ok",
          value: { active: "fast", profiles: { fast: {}, deep: {} } },
        },
      }));
      assert.deepEqual(yield* gentleProfile.listProfiles, {
        status: "ok",
        profiles: [{ name: "fast" }, { name: "deep" }],
        activeProfileName: "fast",
      });
      assert.deepEqual(gentleRequests(), [{ method: "get_config", params: { store: "profiles" } }]);
    }),
  );

  piTest(
    "reads and clears the session binding through gentle-pi",
    Effect.gen(function* () {
      const { gentleRequests, gentleProfile } = yield* openGentleProfile((method) =>
        method === "get_profile_binding"
          ? { ok: true, data: { kind: "live", profile: null, origin: null } }
          : {
              ok: true,
              data: {
                status: "cleared",
                changed: true,
                binding: { kind: "live", profile: "current", origin: "global" },
              },
            },
      );
      assert.deepEqual(yield* gentleProfile.getBinding, {
        status: "ok",
        binding: { state: "unbound", profileName: null },
      });
      assert.deepEqual(yield* gentleProfile.clear, {
        status: "cleared",
        binding: { state: "bound", profileName: "current" },
      });
      assert.deepEqual(
        gentleRequests().map((request) => [request.method, request.params]),
        [
          ["get_profile_binding", {}],
          ["clear_profile_binding", {}],
        ],
      );
    }),
  );

  piTest(
    "forwards a binding gentle-pi reports on its own",
    Effect.gen(function* () {
      const { widget, changes } = yield* openGentleProfile(() => "silent");
      yield* widget({
        kind: "event",
        seq: 1,
        event: "profile_binding_changed",
        data: { kind: "explicit", profile: "fast", origin: "session", source: "external" },
      });
      assert.deepEqual(yield* Queue.take(changes), {
        threadId: THREAD_ID,
        binding: { state: "bound", profileName: "fast" },
      });
    }),
  );

  piTest(
    "reports profiles_unavailable without sending a prompt when gentle-pi is not loaded",
    Effect.gen(function* () {
      const { fake, gentleProfile } = yield* openGentleProfile(() => "silent", []);
      const result = yield* gentleProfile.apply({ profileName: "fast", mode: "session" });
      assert.equal(result.status === "failed" && result.error, "profiles_unavailable");
      assert.deepEqual(fake.requestsOf("prompt"), []);
    }),
  );

  piTest(
    "reports profiles_unavailable when gentle-pi never answers",
    Effect.gen(function* () {
      const { fake, gentleProfile } = yield* openGentleProfile(() => "silent");
      fake.deferNextLifecycle("prompt");
      const pending = yield* Effect.forkChild(gentleProfile.getBinding);
      yield* fake.takeRequest("prompt");
      yield* TestClock.adjust(Duration.seconds(60));
      const result = yield* Fiber.join(pending);
      assert.equal(result.status === "failed" && result.error, "profiles_unavailable");
    }),
  );

  piTest(
    "creates a child thread for each official subagent result",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* fake.emit({
        type: "tool_execution_update",
        toolCallId: "call_sub",
        toolName: "subagent",
        partialResult: {
          content: [{ type: "text", text: "(running...)" }],
          details: {
            mode: "single",
            results: [
              {
                agent: "scout",
                task: "map the repo",
                exitCode: 0,
                stderr: "",
                sessionFile: "/ignored/custom-extension-session.jsonl",
                messages: [
                  { role: "assistant", content: [{ type: "text", text: "scanning files" }] },
                ],
              },
            ],
          },
        },
      });
      const created = yield* takeEvent((event) => event.type === "app_thread.created");
      assert.isTrue(
        created.type === "app_thread.created" &&
          created.appThread.title === "scout" &&
          created.appThread.lineage.parentThreadId === THREAD_ID &&
          created.appThread.lineage.relationshipToParent === "subagent" &&
          created.appThread.creationSource === "provider" &&
          created.createOnly === true,
      );
      const childThreadId = created.type === "app_thread.created" ? created.appThread.id : null;
      const running = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      assert.isTrue(
        running.type === "subagent.updated" &&
          running.subagent.title === "scout" &&
          running.subagent.prompt === "map the repo" &&
          running.subagent.progress === "scanning files" &&
          running.subagent.childThreadId === childThreadId,
      );

      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_sub",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "done" }],
          details: {
            mode: "single",
            results: [
              {
                agent: "scout",
                task: "map the repo",
                exitCode: 0,
                stopReason: "stop",
                stderr: "",
                messages: [
                  { role: "assistant", content: [{ type: "text", text: "repo has one file" }] },
                ],
              },
            ],
          },
        },
      });
      const doneCard = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isTrue(
        doneCard.type === "subagent.updated" &&
          doneCard.subagent.result === "repo has one file" &&
          doneCard.subagent.childThreadId === childThreadId,
      );
      const subagentItem = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "subagent" &&
          event.turnItem.status === "completed",
      );
      assert.isTrue(
        subagentItem.type === "turn_item.updated" &&
          subagentItem.turnItem.type === "subagent" &&
          subagentItem.turnItem.childThreadId === childThreadId,
      );
    }),
  );

  piTest(
    "reuses one child thread for repeated updates of the same subagent",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      const result = (finished: boolean) => ({
        content: [{ type: "text", text: "scout" }],
        details: {
          mode: "single",
          results: [
            {
              agent: "scout",
              task: "map the repo",
              exitCode: 0,
              ...(finished ? { stopReason: "stop", finished: true } : {}),
              messages: [{ role: "assistant", content: [{ type: "text", text: "notes" }] }],
            },
          ],
        },
      });
      yield* fake.emit({
        type: "tool_execution_update",
        toolCallId: "call_sub",
        toolName: "subagent",
        partialResult: result(false),
      });
      yield* fake.emit({
        type: "tool_execution_update",
        toolCallId: "call_sub",
        toolName: "subagent",
        partialResult: result(false),
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_sub",
        toolName: "subagent",
        isError: false,
        result: result(true),
      });
      yield* emitMarker(fake);
      const createdIds: Array<string> = [];
      const linkedIds: Array<string | null> = [];
      while (true) {
        const event = yield* takeEvent(
          (event) =>
            event.type === "app_thread.created" ||
            event.type === "subagent.updated" ||
            isMarker(event),
        );
        if (event.type === "turn_item.updated") break;
        if (event.type === "app_thread.created") createdIds.push(event.appThread.id);
        if (event.type === "subagent.updated") linkedIds.push(event.subagent.childThreadId);
      }
      assert.lengthOf(createdIds, 1);
      assert.isAbove(linkedIds.length, 1);
      assert.deepEqual([...new Set(linkedIds)], createdIds);
    }),
  );

  piTest(
    "shows a gentle-agents subagent_run task as a provider-native subagent",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_run",
        toolName: "subagent_run",
        args: { task: "audit the auth flow", agent: "judgment-day" },
      });
      const beforeResult: Array<string> = [];
      while (true) {
        const event = yield* takeEvent(
          (event) =>
            event.type === "subagent.updated" ||
            event.type === "background_work.updated" ||
            isMarker(event, "subagent_run"),
        );
        if (event.type === "turn_item.updated") break;
        beforeResult.push(event.type);
      }
      assert.deepEqual(beforeResult, []);
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_run",
        toolName: "subagent_run",
        isError: false,
        result: {
          content: [{ type: "text", text: "auth flow is fine" }],
          details: {
            gentleAgents: {
              taskId: "task-1",
              agent: "judgment-day",
              label: "Auth audit",
              status: "completed",
              mode: "task",
              lastStep: "wrote the report",
              model: "anthropic/claude-haiku-5-5",
            },
          },
        },
      });
      const created = yield* takeEvent((event) => event.type === "app_thread.created");
      assert.isTrue(
        created.type === "app_thread.created" &&
          created.appThread.title === "Auth audit" &&
          created.appThread.lineage.relationshipToParent === "subagent",
      );
      const done = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isTrue(
        done.type === "subagent.updated" &&
          done.subagent.title === "Auth audit" &&
          done.subagent.prompt === "audit the auth flow" &&
          done.subagent.model === "anthropic/claude-haiku-5-5" &&
          done.subagent.result === "auth flow is fine" &&
          created.type === "app_thread.created" &&
          done.subagent.childThreadId === created.appThread.id,
      );
    }),
  );

  piTest(
    "shows foreground subagent_run tasks while they run, each replacing its call",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      const callItems = new Map<string, string>();
      for (const name of ["auth", "billing"]) {
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: `call_${name}`,
          toolName: "subagent_run",
          args: { task: `audit ${name} ${"x".repeat(300)}`, agent: "scout", label: name },
        });
        const call = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool",
        );
        if (call.type === "turn_item.updated") callItems.set(name, call.turnItem.id);
      }
      yield* emitWidget(
        fake,
        "gentle-agents",
        [
          JSON.stringify({
            schema: "gentle-agents.activity/v1",
            tasks: ["billing", "unrelated", "auth"].map((name) => ({
              summary: {
                id: `task-${name}`,
                agent: "scout",
                prompt: `${`audit ${name} ${"x".repeat(300)}`.slice(0, 199)}…`,
                status: "running",
                lastStep: "reading",
              },
              thread: { version: 1, dropped: 0, items: [] },
            })),
          }),
        ],
        "gentle-widget",
      );
      const childThreadIds = new Map<string, string | null>();
      for (const name of ["billing", "auth"]) {
        const row = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "subagent",
        );
        assert.isTrue(row.type === "turn_item.updated" && row.turnItem.type === "subagent");
        if (row.type !== "turn_item.updated" || row.turnItem.type !== "subagent") return;
        assert.equal(row.turnItem.title, name);
        assert.equal(row.turnItem.status, "running");
        assert.equal(row.turnItem.id, callItems.get(name));
        childThreadIds.set(name, row.turnItem.childThreadId);
      }
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_auth",
        toolName: "subagent_run",
        isError: false,
        result: {
          content: [{ type: "text", text: "auth is fine" }],
          details: {
            gentleAgents: {
              taskId: "task-auth",
              agent: "scout",
              status: "completed",
              mode: "task",
              model: "anthropic/claude-haiku-5-5",
            },
          },
        },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_billing",
        toolName: "subagent_run",
        isError: true,
        result: { content: [{ type: "text", text: "launch broke" }] },
      });
      for (const [name, status, result] of [
        ["auth", "completed", "auth is fine"],
        ["billing", "failed", "launch broke"],
      ] as const) {
        const row = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            (event.turnItem.type === "subagent" || event.turnItem.type === "dynamic_tool"),
        );
        assert.isTrue(row.type === "turn_item.updated" && row.turnItem.type === "subagent");
        if (row.type !== "turn_item.updated" || row.turnItem.type !== "subagent") return;
        assert.equal(row.turnItem.id, callItems.get(name));
        assert.equal(row.turnItem.status, status);
        assert.equal(row.turnItem.result, result);
        assert.equal(row.turnItem.childThreadId, childThreadIds.get(name));
      }
    }),
  );

  piTest(
    "tracks a background gentle-agents task through its widget",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* startGentleBackgroundTask(thread, fake);
      const created = yield* takeEvent((event) => event.type === "app_thread.created");
      const childThreadId = created.type === "app_thread.created" ? created.appThread.id : null;
      const running = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      assert.isTrue(
        running.type === "subagent.updated" &&
          running.subagent.title === "scout" &&
          running.subagent.progress === "reading the adapter" &&
          running.subagent.result === null &&
          running.subagent.childThreadId === childThreadId,
      );
      assert.isTrue(
        running.type === "subagent.updated" &&
          running.subagent.nativeTaskRef?.strength === "strong",
      );
      const runningId = running.type === "subagent.updated" ? running.subagent.id : null;
      const task = (status: string, lastStep: string) => ({
        summary: {
          id: "task-9",
          agent: "scout",
          label: "",
          prompt: "audit the auth flow",
          status,
          createdAt: 1_000,
          startedAt: 2_000,
          endedAt: status === "running" ? null : 3_000,
          lastStep,
          lastActivityAt: 3_000,
          turns: 2,
          toolCalls: 4,
          error: null,
        },
        thread: { version: 1, dropped: 0, items: [] },
      });
      yield* emitGentleAgentsWidget(fake, [task("running", "reading the adapter")]);
      const held = yield* takeEvent((event) => event.type === "background_work.updated");
      assert.isTrue(held.type === "background_work.updated" && held.pending === true);
      yield* emitGentleAgentsWidget(fake, []);
      yield* emitMarker(fake);
      const dropped: Array<string> = [];
      while (true) {
        const event = yield* takeEvent(
          (event) =>
            event.type === "subagent.updated" ||
            event.type === "background_work.updated" ||
            isMarker(event),
        );
        if (event.type === "turn_item.updated") break;
        dropped.push(
          event.type === "background_work.updated" ? `pending:${event.pending}` : event.type,
        );
      }
      assert.deepEqual(dropped, ["pending:false"]);
      yield* emitGentleAgentsWidget(fake, [task("completed", "wrote the report")]);
      const done = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isTrue(
        done.type === "subagent.updated" &&
          done.subagent.result === null &&
          done.subagent.progress === undefined &&
          done.subagent.childThreadId === childThreadId,
      );
      assert.equal(done.type === "subagent.updated" ? done.subagent.id : null, runningId);
    }),
  );

  piTest(
    "settles a background gentle-agents task from its result message",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* startGentleBackgroundTask(thread, fake);
      const running = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      const runningId = running.type === "subagent.updated" ? running.subagent.id : null;
      const runningChildId =
        running.type === "subagent.updated" ? running.subagent.childThreadId : null;
      assert.isNotNull(runningChildId);
      yield* emitCustomMessage(fake, {
        role: "custom",
        customType: "gentle-agents.result",
        content: "scout finished: the auth flow is fine",
        display: true,
        details: {
          gentleAgents: {
            taskId: "task-9",
            agent: "scout",
            label: null,
            status: "completed",
            mode: "background",
            lastStep: "wrote the report",
            model: "anthropic/claude-haiku-5-5",
          },
        },
      });
      yield* emitMarker(fake);
      const completedIds: Array<string | null> = [];
      const completedChildIds: Array<string | null> = [];
      const createdAfter: Array<string> = [];
      const conversation: Array<string> = [];
      while (true) {
        const event = yield* takeEvent(
          (event) =>
            event.type === "app_thread.created" ||
            event.type === "subagent.updated" ||
            (event.type === "turn_item.updated" &&
              (event.turnItem.type === "user_message" ||
                event.turnItem.type === "assistant_message" ||
                isMarker(event))),
        );
        if (event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool") break;
        if (event.type === "turn_item.updated") conversation.push(event.turnItem.type);
        if (event.type === "subagent.updated" && event.subagent.status === "completed") {
          assert.isTrue(event.subagent.result === "scout finished: the auth flow is fine");
          completedIds.push(event.subagent.id);
          completedChildIds.push(event.subagent.childThreadId);
        }
        if (event.type === "app_thread.created") createdAfter.push(event.appThread.id);
      }
      assert.deepEqual(completedIds, [runningId]);
      assert.deepEqual(completedChildIds, [runningChildId]);
      assert.deepEqual(createdAfter, []);
      assert.deepEqual(conversation, []);
    }),
  );

  piTest(
    "keeps a background gentle-agents task as pending work until it settles",
    Effect.gen(function* () {
      const { fake, runtime, thread, providerThread, takeEvent } = yield* openPi();
      const otherThread = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      const pending = (target: OrchestrationV2ProviderThread) =>
        runtime.hasPendingBackgroundWorkForThread!(target, { includeSubagents: true });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(yield* pending(providerThread));
      yield* startGentleBackgroundTask(thread, fake);
      yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* pending(providerThread));
      assert.isFalse(yield* pending(otherThread));
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      yield* emitCustomMessage(fake, gentleResultMessage("completed"));
      yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.isFalse(yield* pending(providerThread));
    }),
  );

  piEach(
    ["failed", "timed_out", "cancelled"] as const,
    "stops counting a gentle-agents task that ends %s",
    (status) =>
      Effect.gen(function* () {
        const { fake, runtime, thread, takeEvent } = yield* openPi();
        yield* startGentleBackgroundTask(thread, fake);
        yield* takeEvent(
          (event) => event.type === "subagent.updated" && event.subagent.status === "running",
        );
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        yield* emitCustomMessage(fake, gentleResultMessage(status));
        yield* takeEvent(
          (event) => event.type === "subagent.updated" && event.subagent.status !== "running",
        );
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }),
  );

  piTest(
    "stops counting a gentle-agents task that a widget snapshot no longer lists",
    Effect.gen(function* () {
      const { fake, runtime, thread, takeEvent } = yield* openPi();
      yield* startGentleBackgroundTask(thread, fake);
      yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* emitGentleAgentsWidget(fake, []);
      yield* emitMarker(fake);
      yield* takeEvent((event) => isMarker(event));
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  piEach(
    ["unexpected exit", "stop"] as const,
    "fails an in-flight gentle-agents task when Pi ends by %s",
    (ending) =>
      Effect.gen(function* () {
        const { fake, runtime, thread, providerThread, takeEvent } = yield* openPi();
        yield* startGentleBackgroundTask(thread, fake);
        const running = yield* takeEvent(
          (event) => event.type === "subagent.updated" && event.subagent.status === "running",
        );
        yield* emitGentleAgentsWidget(fake, [
          {
            summary: { id: "task-9", agent: "scout", status: "running", lastStep: "reading" },
            thread: { version: 1, dropped: 0, items: [] },
          },
        ]);
        const held = yield* takeEvent((event) => event.type === "background_work.updated");
        assert.isTrue(held.type === "background_work.updated" && held.pending);
        if (held.type !== "background_work.updated") return;
        if (ending === "stop") {
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: held.providerTurnId,
            requestRuntimeRestart: true,
          });
        } else {
          yield* fake.emit({ type: "agent_settled" });
          yield* takeEvent((event) => event.type === "turn.terminal");
          yield* fake.closeStdout;
        }
        const failed = yield* takeEvent(
          (event) => event.type === "subagent.updated" && event.subagent.status === "failed",
        );
        assert.isTrue(
          failed.type === "subagent.updated" &&
            running.type === "subagent.updated" &&
            failed.subagent.id === running.subagent.id &&
            failed.subagent.childThreadId === running.subagent.childThreadId &&
            failed.subagent.result === PI_PROCESS_ENDED_REASON &&
            failed.subagent.completedAt !== null,
        );
        const item = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "failed",
        );
        assert.isTrue(
          item.type === "turn_item.updated" &&
            item.turnItem.type === "subagent" &&
            item.turnItem.result === PI_PROCESS_ENDED_REASON,
        );
        const released = yield* takeEvent((event) => event.type === "background_work.updated");
        assert.isTrue(released.type === "background_work.updated" && !released.pending);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }),
  );

  piTest(
    "shows a background job as a running command that holds the session",
    Effect.gen(function* () {
      const { fake, runtime, thread, providerThread, takeEvent } = yield* openPi();
      const otherThread = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      yield* startGentleJob(thread, fake);
      const item = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "running" &&
          event.turnItem.nativeItemRef?.nativeId === "call_job-1" &&
          event.turnItem.completedAt === null,
      );
      assert.isTrue(
        item.type === "turn_item.updated" &&
          item.turnItem.type === "command_execution" &&
          item.turnItem.input === "pnpm build",
      );
      const held = yield* takeEvent((event) => event.type === "background_work.updated");
      assert.isTrue(held.type === "background_work.updated" && held.pending);
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(otherThread));
    }),
  );

  piEach(
    [
      { status: "exited", exitCode: 0, outcome: "completed" },
      { status: "exited", exitCode: 2, outcome: "failed" },
      { status: "failed", exitCode: null, outcome: "failed" },
    ] as const,
    "ends a background job reported as $status by its notice",
    (ending) =>
      Effect.gen(function* () {
        const { fake, runtime, thread, takeEvent } = yield* openPi();
        yield* startGentleJob(thread, fake);
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");
        yield* emitCustomMessage(fake, gentleJobNotice("job-1", ending.status, ending.exitCode));
        const ended = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === ending.outcome,
        );
        assert.isTrue(
          ended.type === "turn_item.updated" &&
            ended.turnItem.type === "command_execution" &&
            ended.turnItem.completedAt !== null &&
            (ended.turnItem.exitCode ?? null) === ending.exitCode &&
            (ended.turnItem.output ?? "").includes("boom"),
        );
        const released = yield* takeEvent((event) => event.type === "background_work.updated");
        assert.isTrue(released.type === "background_work.updated" && !released.pending);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }),
  );

  piTest(
    "keeps a job running while a monitor only reports events",
    Effect.gen(function* () {
      const { fake, runtime, thread, takeEvent } = yield* openPi();
      yield* startGentleJob(thread, fake);
      yield* emitCustomMessage(fake, gentleJobNotice("job-1", "running", null, "events"));
      yield* emitMarker(fake);
      yield* takeEvent((event) => isMarker(event));
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  piTest(
    "ends a background job as cancelled when job_stop reports it stopped",
    Effect.gen(function* () {
      const { fake, runtime, thread, takeEvent } = yield* openPi();
      yield* startGentleJob(thread, fake);
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_stop",
        toolName: "job_stop",
        isError: false,
        result: {
          content: [{ type: "text", text: 'Stopped "build".' }],
          details: gentleJobDetails("job-1", "stopped"),
        },
      });
      const ended = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.status === "cancelled",
      );
      assert.isTrue(ended.type === "turn_item.updated" && ended.turnItem.completedAt !== null);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  piEach(
    [
      { listing: "No background jobs in this session.", outcome: "failed" },
      { listing: "job-2 · running · other · 3s · other.log", outcome: "failed" },
      { listing: "job-1 · exited 0 · build · 3s · job.log", outcome: "completed" },
      { listing: "job-1 · exited 1 · build · 3s · job.log", outcome: "failed" },
      { listing: "job-1 · stopped · build · 3s · job.log", outcome: "cancelled" },
    ] as const,
    "settles a background job from a job_list result: $listing",
    (listed) =>
      Effect.gen(function* () {
        const { fake, runtime, thread, takeEvent } = yield* openPi();
        yield* startGentleJob(thread, fake);
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "call_list",
          toolName: "job_list",
          isError: false,
          result: {
            content: [{ type: "text", text: listed.listing }],
            details: { gentleJobs: { count: 1 } },
          },
        });
        yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === listed.outcome,
        );
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }),
  );

  piTest(
    "keeps a job running when job_list still lists it running",
    Effect.gen(function* () {
      const { fake, runtime, thread, takeEvent } = yield* openPi();
      yield* startGentleJob(thread, fake);
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_list",
        toolName: "job_list",
        isError: false,
        result: {
          content: [{ type: "text", text: "job-1 · running · build · 3s · job.log" }],
          details: { gentleJobs: { count: 1 } },
        },
      });
      yield* takeEvent((event) => isMarker(event, "job_list"));
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  piTest(
    "keeps a running job held when a gentle-agents widget snapshot lists no tasks",
    Effect.gen(function* () {
      const { fake, runtime, thread, takeEvent } = yield* openPi();
      yield* startGentleJob(thread, fake);
      yield* emitGentleAgentsWidget(fake, []);
      yield* emitMarker(fake);
      yield* takeEvent((event) => isMarker(event));
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  piEach(
    ["unexpected exit", "stop"] as const,
    "fails a running background job when Pi ends by %s",
    (ending) =>
      Effect.gen(function* () {
        const { fake, runtime, thread, providerThread, takeEvent } = yield* openPi();
        yield* startGentleJob(thread, fake);
        const held = yield* takeEvent((event) => event.type === "background_work.updated");
        if (held.type !== "background_work.updated") return;
        if (ending === "stop") {
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: held.providerTurnId,
            requestRuntimeRestart: true,
          });
        } else {
          yield* fake.emit({ type: "agent_settled" });
          yield* takeEvent((event) => event.type === "turn.terminal");
          yield* fake.closeStdout;
        }
        const failed = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "command_execution" &&
            event.turnItem.status === "failed",
        );
        assert.isTrue(
          failed.type === "turn_item.updated" &&
            failed.turnItem.type === "command_execution" &&
            failed.turnItem.output === PI_JOB_PROCESS_ENDED_REASON &&
            failed.turnItem.completedAt !== null,
        );
        const released = yield* takeEvent((event) => event.type === "background_work.updated");
        assert.isTrue(released.type === "background_work.updated" && !released.pending);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      }),
  );

  piTest(
    "still shows a tool that is not a background job as a plain dynamic tool",
    Effect.gen(function* () {
      const { fake, runtime, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_other",
        toolName: "other_tool",
        isError: false,
        result: { content: [{ type: "text", text: "done" }] },
      });
      const item = yield* takeEvent((event) => isMarker(event, "other_tool"));
      assert.isTrue(item.type === "turn_item.updated" && item.turnItem.status === "completed");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  piTest(
    "stops a gentle-agents task through gentle-pi and ends its row as cancelled",
    Effect.gen(function* () {
      const opened = yield* openGentleProfile((method) =>
        method === "cancel_subagent"
          ? { ok: true, data: { agent: { id: "task-9", status: "cancelled" } } }
          : { ok: false, code: "unsupported_method" },
      );
      const { fake, runtime, thread, providerThread, takeEvent } = opened;
      yield* startGentleBackgroundTask(thread, fake);
      yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      const outcome = yield* runtime.stopSubagent!({
        providerThread,
        nativeTaskId: "call_task-9:subagent:task-9",
      });
      assert.deepEqual(opened.gentleRequests(), [
        { method: "cancel_subagent", params: { id: "task-9" } },
      ]);
      assert.isTrue(outcome !== undefined && outcome.status === "cancelled");
      const row = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "cancelled",
      );
      assert.isTrue(row.type === "subagent.updated" && row.subagent.completedAt !== null);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  piTest(
    "leaves a gentle-agents task running when gentle-pi refuses to cancel it",
    Effect.gen(function* () {
      const opened = yield* openGentleProfile(() => ({ ok: false, code: "not_found" }));
      const { fake, runtime, thread, providerThread, takeEvent } = opened;
      yield* startGentleBackgroundTask(thread, fake);
      yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      const error = yield* runtime.stopSubagent!({
        providerThread,
        nativeTaskId: "call_task-9:subagent:task-9",
      }).pipe(Effect.flip);
      assert.match(error.message, /not_found|gentle-pi said/);
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      const unknown = yield* runtime.stopSubagent!({
        providerThread,
        nativeTaskId: "call_other:subagent:0",
      }).pipe(Effect.flip);
      assert.match(unknown.message, /gentle-pi/);
      assert.lengthOf(opened.gentleRequests(), 1);
    }),
  );

  piTest(
    "projects a gentle-agents task's widget conversation into its child thread",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_bg",
        toolName: "subagent_run",
        args: { task: "audit the auth flow", agent: "scout" },
      });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_bg",
        toolName: "subagent_run",
        isError: false,
        result: {
          content: [{ type: "text", text: "Started scout in the background as task task-9." }],
          details: {
            gentleAgents: {
              taskId: "task-9",
              agent: "scout",
              label: null,
              status: "running",
              mode: "background",
              lastStep: "reading the adapter",
              model: "anthropic/claude-haiku-5-5",
            },
          },
        },
      });
      const created = yield* takeEvent((event) => event.type === "app_thread.created");
      const childThreadId = created.type === "app_thread.created" ? created.appThread.id : null;
      const prompt = yield* takeEvent(
        (event) => event.type === "message.updated" && event.message.threadId === childThreadId,
      );
      assert.isTrue(
        prompt.type === "message.updated" &&
          prompt.message.role === "user" &&
          prompt.message.text === "audit the auth flow" &&
          prompt.message.senderThreadId === THREAD_ID,
      );
      yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "user_message" &&
          event.turnItem.threadId === childThreadId,
      );
      const widget = (items: unknown) =>
        emitGentleAgentsWidget(fake, [
          {
            summary: {
              id: "task-9",
              agent: "scout",
              label: "",
              prompt: "audit the auth flow",
              status: "running",
              lastStep: "reading the adapter",
              error: null,
            },
            thread: { version: 1, dropped: 0, items },
          },
        ]);
      const projected = Effect.fn("GentlePiTest.projected")(function* (items: unknown) {
        yield* widget(items);
        yield* emitMarker(fake);
        const seen: Array<{
          readonly id: string;
          readonly type: string;
          readonly text: string;
          readonly status: string;
        }> = [];
        const messages: Array<string> = [];
        while (true) {
          const event = yield* takeEvent(
            (event) =>
              (event.type === "message.updated" && event.message.threadId === childThreadId) ||
              (event.type === "turn_item.updated" &&
                (event.turnItem.threadId === childThreadId || isMarker(event))),
          );
          if (event.type === "message.updated") messages.push(event.message.text);
          if (event.type !== "turn_item.updated") continue;
          if (event.turnItem.threadId !== childThreadId) break;
          const item = event.turnItem;
          seen.push({
            id: item.id,
            type: item.type,
            status: item.status,
            text:
              item.type === "dynamic_tool"
                ? `${item.toolName}:${JSON.stringify(item.input)}:${String(item.output ?? "")}`
                : item.type === "system_notice"
                  ? item.message
                  : item.type === "assistant_message" || item.type === "reasoning"
                    ? item.text
                    : "",
          });
        }
        return { seen, messages };
      });
      const items = [
        { kind: "text", text: "scanning auth" },
        { kind: "thinking", text: "check tokens" },
        {
          kind: "tool",
          name: "read",
          args: '{"path":"auth.ts"}',
          running: true,
          isError: false,
          output: "",
        },
        { kind: "note", text: "waiting for input" },
      ];
      const first = yield* projected(items);
      assert.deepEqual(
        first.seen.map(({ type, status, text }) => ({ type, status, text })),
        [
          { type: "assistant_message", status: "completed", text: "scanning auth" },
          { type: "reasoning", status: "completed", text: "check tokens" },
          { type: "dynamic_tool", status: "running", text: 'read:{"path":"auth.ts"}:' },
          { type: "system_notice", status: "completed", text: "waiting for input" },
        ],
      );
      assert.deepEqual(first.messages, ["scanning auth"]);

      const repeated = yield* projected(items);
      assert.deepEqual(repeated, { seen: [], messages: [] });

      const advanced = yield* projected([
        { kind: "text", text: "scanning auth, done" },
        items[1],
        {
          kind: "tool",
          name: "read",
          args: '{"path":"auth.ts"}',
          running: false,
          isError: true,
          output: "ENOENT",
        },
        items[3],
      ]);
      assert.deepEqual(
        advanced.seen.map(({ id, type, status, text }) => ({ id, type, status, text })),
        [
          {
            id: first.seen[0]!.id,
            type: "assistant_message",
            status: "completed",
            text: "scanning auth, done",
          },
          {
            id: first.seen[2]!.id,
            type: "dynamic_tool",
            status: "failed",
            text: 'read:{"path":"auth.ts"}:ENOENT',
          },
        ],
      );
      assert.deepEqual(advanced.messages, ["scanning auth, done"]);
    }),
  );

  piTest(
    "keeps the parent turn healthy when a task widget carries unusable thread items",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_bg",
        toolName: "subagent_run",
        isError: false,
        result: {
          content: [{ type: "text", text: "Started scout in the background as task task-9." }],
          details: {
            gentleAgents: {
              taskId: "task-9",
              agent: "scout",
              status: "running",
              mode: "background",
              lastStep: "reading",
            },
          },
        },
      });
      const created = yield* takeEvent((event) => event.type === "app_thread.created");
      const childThreadId = created.type === "app_thread.created" ? created.appThread.id : null;
      for (const unusable of [
        "not a thread",
        { items: "not a list" },
        {
          items: [
            null,
            7,
            "x",
            { kind: "unknown" },
            { kind: "text" },
            { kind: "tool" },
            { kind: "text", text: "still works" },
          ],
        },
      ]) {
        yield* emitGentleAgentsWidget(fake, [
          { summary: { id: "task-9", agent: "scout", status: "running" }, thread: unusable },
        ]);
      }
      yield* emitMarker(fake);
      const projectedItems: Array<string> = [];
      while (true) {
        const event = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            (event.turnItem.threadId === childThreadId || isMarker(event)),
        );
        if (event.type !== "turn_item.updated") continue;
        if (event.turnItem.threadId !== childThreadId) break;
        projectedItems.push(event.turnItem.type);
      }
      assert.deepEqual(projectedItems, ["assistant_message"]);
    }),
  );

  piTest(
    "reports that a Pi workflow continues after its coordinator fails",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* emitWidget(fake, "subagent-async", [
        `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({
          kind: "pi-subagents.async-status-snapshot",
          version: 1,
          runs: [
            {
              id: "wf-1",
              kind: "workflow",
              state: "running",
              children: [{ id: "alpha", kind: "step", agent: "scout", state: "running" }],
            },
          ],
        })}`,
      ]);
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_wf",
        toolName: "subagent",
        isError: false,
        result: {
          content: [{ type: "text", text: "Async workflow started: wf-1" }],
          details: { mode: "workflow", runId: "wf-1", asyncId: "wf-1", results: [] },
        },
      });
      const running = yield* takeEvent((event) => event.type === "subagent.updated");
      assert.isTrue(
        running.type === "subagent.updated" &&
          running.subagent.status === "running" &&
          running.subagent.nativeTaskRef?.strength === "weak",
      );
      yield* fake.emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "Rate limited" },
      });
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      assert.isTrue(
        terminal.type === "turn.terminal" &&
          terminal.status === "failed" &&
          terminal.childTurnsContinue === true,
      );
    }),
  );

  const emitTaskTool = Effect.fn("GentlePiTest.emitTaskTool")(function* (
    fake: FakePi,
    toolName: string,
    args: Record<string, unknown>,
    result: Record<string, unknown>,
  ) {
    yield* fake.emit({
      type: "tool_execution_start",
      toolCallId: `call_${toolName}`,
      toolName,
      args,
    });
    yield* fake.emit({
      type: "tool_execution_end",
      toolCallId: `call_${toolName}`,
      toolName,
      isError: false,
      result,
    });
  });

  const taskToolDetails = (taskId: string, status: string) => ({
    gentleAgents: {
      taskId,
      agent: "scout",
      label: null,
      status,
      mode: "background",
      lastStep: "wrote the report",
      model: "anthropic/claude-haiku-5-5",
    },
  });

  piTest(
    "ends a tracked gentle-agents row when subagent_cancel confirms the cancel",
    Effect.gen(function* () {
      const { fake, runtime, thread, takeEvent } = yield* openPi();
      yield* startGentleBackgroundTask(thread, fake);
      yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      yield* emitTaskTool(
        fake,
        "subagent_cancel",
        { task_id: "task-9" },
        { content: [{ type: "text", text: "Cancelled task task-9." }] },
      );
      const tool = yield* takeEvent((event) => isMarker(event, "subagent_cancel"));
      assert.isTrue(tool.type === "turn_item.updated" && tool.turnItem.title === "Cancel subagent");
      const cancelled = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "cancelled",
      );
      assert.isTrue(cancelled.type === "subagent.updated");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  piTest(
    "fills a tracked gentle-agents row from the subagent_result report",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* startGentleBackgroundTask(thread, fake);
      yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "running",
      );
      yield* emitTaskTool(
        fake,
        "subagent_result",
        { task_id: "task-9" },
        {
          content: [{ type: "text", text: "the final report" }],
          details: taskToolDetails("task-9", "completed"),
        },
      );
      const done = yield* takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isTrue(
        done.type === "subagent.updated" && done.subagent.result === "the final report",
      );
    }),
  );

  piTest(
    "never creates a subagent row from the status of an unknown task",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* emitTaskTool(
        fake,
        "subagent_status",
        { task_id: "task-77" },
        {
          content: [{ type: "text", text: "task-77 · scout · running" }],
          details: taskToolDetails("task-77", "running"),
        },
      );
      const seen: Array<string> = [];
      while (true) {
        const event = yield* takeEvent(
          (event) =>
            event.type === "subagent.updated" ||
            event.type === "app_thread.created" ||
            isMarker(event, "subagent_status"),
        );
        if (event.type === "turn_item.updated") {
          assert.equal(event.turnItem.title, "Subagent status");
          break;
        }
        seen.push(event.type);
      }
      assert.deepEqual(seen, []);
    }),
  );

  piTest(
    "gives gentle-pi review tools a readable title and leaves other tools alone",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* emitTaskTool(
        fake,
        "gentle_review_capture",
        {},
        { content: [{ type: "text", text: "ok" }] },
      );
      const review = yield* takeEvent((event) => isMarker(event, "gentle_review_capture"));
      assert.isTrue(
        review.type === "turn_item.updated" && review.turnItem.title === "Review: capture",
      );
      yield* emitTaskTool(fake, "other_tool", {}, { content: [{ type: "text", text: "ok" }] });
      const other = yield* takeEvent((event) => isMarker(event, "other_tool"));
      assert.isTrue(other.type === "turn_item.updated" && other.turnItem.title === "other_tool");
    }),
  );

  piTest(
    "shows a web search tool as a web_search item with its sources",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* emitTaskTool(
        fake,
        "web_search",
        { queries: ["effect schema"] },
        {
          content: [{ type: "text", text: "found it" }],
          structuredContent: {
            queries: [
              {
                query: "effect schema",
                results: [{ title: "Effect", url: "https://effect.website", snippet: "Docs" }],
              },
            ],
          },
        },
      );
      const item = yield* takeEvent(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "web_search" &&
          event.turnItem.status === "completed",
      );
      assert.isTrue(
        item.type === "turn_item.updated" &&
          item.turnItem.type === "web_search" &&
          item.turnItem.status === "completed" &&
          item.turnItem.patterns?.[0] === "effect schema" &&
          item.turnItem.results?.[0]?.url === "https://effect.website",
      );
    }),
  );

  piTest(
    "shows any tool whose result carries a patch as a file change with its diff",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      const patch = "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n";
      yield* emitTaskTool(
        fake,
        "apply_patch",
        { path: "a.ts" },
        { content: [{ type: "text", text: "patched" }], details: { patch } },
      );
      const item = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "file_change",
      );
      assert.isTrue(
        item.type === "turn_item.updated" &&
          item.turnItem.type === "file_change" &&
          item.turnItem.fileName === "a.ts" &&
          item.turnItem.diffStr === patch,
      );
    }),
  );

  piTest(
    "classifies a rate limit model error as a usage limit with its reset time",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: '429 {"type":"rate_limit_error"} Please retry after 90 seconds.',
        },
      });
      yield* fake.emit({ type: "agent_settled" });
      const failure = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
      );
      assert.isTrue(
        failure.type === "turn_item.updated" &&
          failure.turnItem.type === "error" &&
          failure.turnItem.failure.class === "usage_limit" &&
          failure.turnItem.failure.resetAt !== undefined,
      );
    }),
  );

  piTest(
    "shows a displayed gentle-pi custom message once and hides a hidden one",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const hidden = {
        role: "custom",
        customType: "gentle-agents.wake",
        content: "wake up",
        display: false,
        timestamp: 1,
      };
      const shown = {
        role: "custom",
        customType: "gentle-agents.job-notice",
        content: "Job job-1 exited with code 0",
        display: true,
        timestamp: 2,
      };
      for (const message of [hidden, shown]) yield* emitCustomMessage(fake, message);
      yield* fake.emit({
        type: "extension_ui_request",
        method: "notify",
        message: "Ordering barrier",
      });
      const messages: string[] = [];
      yield* takeEvent((event) => {
        if (event.type === "turn_item.updated" && event.turnItem.type === "system_notice") {
          messages.push(event.turnItem.message);
        }
        return messages.includes("Ordering barrier");
      });
      assert.deepEqual(messages, ["Job job-1 exited with code 0", "Ordering barrier"]);
    }),
  );

  piTest(
    "surfaces a notify that arrives with no active turn as an extension status",
    Effect.gen(function* () {
      const { fake, harness, runtime, takeEvent } = yield* openSession();
      yield* fake.emit({
        type: "extension_ui_request",
        method: "notify",
        message: "Background job finished",
      });
      yield* takeEvent((event) => event.type === "provider_session.updated");
      assert.deepInclude(runtime.providerSession, {
        extensionStatuses: [{ key: "notify", text: "Background job finished" }],
      });
      const thread = yield* harness.ensureThread();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      assert.deepEqual(runtime.providerSession.extensionStatuses ?? [], []);
    }),
  );

  piTest(
    "surfaces a string widget as an extension status and removes it when cleared",
    Effect.gen(function* () {
      const { fake, runtime, takeEvent } = yield* openSession();
      yield* emitWidget(fake, "gentle:yolo", ["YOLO mode is on"], "yolo-on");
      yield* takeEvent((event) => event.type === "provider_session.updated");
      assert.deepInclude(runtime.providerSession, {
        extensionStatuses: [{ key: "widget:gentle:yolo", text: "YOLO mode is on" }],
      });
      yield* emitWidget(fake, "gentle:yolo", [], "yolo-off");
      yield* takeEvent((event) => event.type === "provider_session.updated");
      assert.deepInclude(runtime.providerSession, { extensionStatuses: [] });
    }),
  );

  const askGentleDialog = Effect.fn("GentlePiTest.askDialog")(function* (
    toolName: "ask_user_question" | "ask_user_choice",
    args: unknown,
    select: { readonly title: string; readonly options: ReadonlyArray<string> },
    earlierArgs?: unknown,
  ) {
    const { fake, runtime, thread, takeEvent } = yield* openPi();
    yield* thread.startTurn("Hello pi");
    yield* fake.takeRequest("prompt");
    if (earlierArgs !== undefined) {
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call-earlier",
        toolName,
        args: earlierArgs,
      });
    }
    yield* fake.emit({ type: "tool_execution_start", toolCallId: "ask-call", toolName, args });
    yield* fake.emit({ type: "extension_ui_request", id: "ui-ask", method: "select", ...select });
    const event = yield* takeEvent(
      (event) => event.type === "turn_item.updated" && event.turnItem.type === "user_input_request",
    );
    if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request") {
      return assert.fail("expected a user input request");
    }
    const { requestId } = event.turnItem;
    const question = decodeUserInputQuestions(event.turnItem.questions)[0]!;
    const answer = Effect.fn("GentlePiTest.answer")(function* (value: string) {
      yield* runtime.respondToRuntimeRequest({ requestId, answers: { [question.id]: value } });
      return (yield* fake.takeRequest("extension_ui_response"))["value"];
    });
    const followUp = Effect.fn("GentlePiTest.followUp")(function* (title: string) {
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-custom",
        method: "input",
        title,
        placeholder: "Type your answer",
      });
      return (yield* fake.takeRequest("extension_ui_response"))["value"];
    });
    return { question, answer, followUp };
  });

  const gentleQuestionArgs = (multiSelect: boolean) => ({
    questions: [
      {
        header: "Storage",
        question: "Which database?",
        multiSelect,
        options: [
          { label: "Postgres", description: "Server database" },
          { label: "SQLite", description: "Single file" },
        ],
      },
    ],
  });
  const gentleQuestionDialog = {
    title: "Storage: Which database?",
    options: ["Postgres", "SQLite", "Type something."],
  };
  const gentleChoiceArgs = (allowCustomResponse: boolean) => ({
    question: "Deploy now?",
    allowCustomResponse,
    options: [
      { label: "Yes", description: "Ship it", value: "deploy-yes" },
      { label: "No", description: "Hold the release", value: "deploy-no" },
    ],
  });

  const shownQuestion = (question: OrchestrationV2UserInputQuestion) => ({
    header: question.header,
    question: question.question,
    options: question.options.map(({ label, description }) => ({ label, description })),
  });

  piTest(
    "rebuilds a gentle-pi ask_user_question select from its arguments",
    Effect.gen(function* () {
      const { question, answer } = yield* askGentleDialog(
        "ask_user_question",
        gentleQuestionArgs(false),
        gentleQuestionDialog,
      );
      assert.deepEqual(shownQuestion(question), {
        header: "Storage",
        question: "Which database?",
        options: [
          { label: "Postgres", description: "Server database" },
          { label: "SQLite", description: "Single file" },
        ],
      });
      assert.equal(yield* answer(question.options[1]!.value!), "SQLite");
    }),
  );

  piTest(
    "answers gentle-pi ask_user_question custom text through its follow-up input",
    Effect.gen(function* () {
      const { answer, followUp } = yield* askGentleDialog(
        "ask_user_question",
        gentleQuestionArgs(false),
        gentleQuestionDialog,
      );
      assert.equal(yield* answer("DuckDB"), "Type something.");
      assert.equal(yield* followUp("Storage: Which database?"), "DuckDB");
    }),
  );

  piTest(
    "rebuilds a gentle-pi multi-select round with its toggle state",
    Effect.gen(function* () {
      const { question, answer } = yield* askGentleDialog(
        "ask_user_question",
        gentleQuestionArgs(true),
        {
          title: "Storage: Which database?",
          options: ["[x] Postgres", "[ ] SQLite", "Done", "Type something."],
        },
      );
      assert.deepEqual(shownQuestion(question), {
        header: "Storage",
        question: "Which database?",
        options: [
          { label: "[x] Postgres", description: "Server database" },
          { label: "[ ] SQLite", description: "Single file" },
          { label: "Done", description: "Done" },
        ],
      });
      assert.equal(yield* answer(question.options[2]!.value!), "Done");
    }),
  );

  piTest(
    "answers gentle-pi ask_user_choice free text through its follow-up input",
    Effect.gen(function* () {
      const { question, answer, followUp } = yield* askGentleDialog(
        "ask_user_choice",
        gentleChoiceArgs(true),
        { title: "Deploy now?", options: ["Yes", "No", "Type your answer"] },
      );
      assert.deepEqual(shownQuestion(question), {
        header: "Question",
        question: "Deploy now?",
        options: [
          { label: "Yes", description: "Ship it" },
          { label: "No", description: "Hold the release" },
        ],
      });
      assert.notStrictEqual(question.allowCustomAnswer, false);
      assert.equal(yield* answer("After the freeze"), "Type your answer");
      assert.equal(yield* followUp("Deploy now?"), "After the freeze");
    }),
  );

  piTest(
    "closes custom answers for a gentle-pi ask_user_choice that disallows them",
    Effect.gen(function* () {
      const { question, answer } = yield* askGentleDialog(
        "ask_user_choice",
        gentleChoiceArgs(false),
        { title: "Deploy now?", options: ["Yes", "No"] },
      );
      assert.equal(question.allowCustomAnswer, false);
      assert.deepEqual(
        question.options.map(({ description }) => description),
        ["Ship it", "Hold the release"],
      );
      assert.equal(yield* answer(question.options[0]!.value!), "Yes");
    }),
  );

  piTest(
    "describes a repeated gentle-pi question from its latest tool call",
    Effect.gen(function* () {
      const args = gentleChoiceArgs(false);
      const { question } = yield* askGentleDialog(
        "ask_user_choice",
        args,
        { title: "Deploy now?", options: ["Yes", "No"] },
        { ...args, options: args.options.map((option) => ({ ...option, description: "Stale" })) },
      );
      assert.deepEqual(
        question.options.map(({ description }) => description),
        ["Ship it", "Hold the release"],
      );
    }),
  );

  piTest(
    "cancels a gentle-pi question answered with blank free text",
    Effect.gen(function* () {
      const { answer } = yield* askGentleDialog(
        "ask_user_question",
        gentleQuestionArgs(false),
        gentleQuestionDialog,
      );
      assert.isUndefined(yield* answer("   "));
    }),
  );

  piTest(
    "keeps gentle-pi todo step ids unique when a task has no id",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "todo-call",
        toolName: "todo",
        result: {
          details: {
            gentleTodo: {
              tasks: [
                { id: 2, title: "Numbered", status: "done" },
                { title: "Unnumbered", status: "pending" },
              ],
            },
          },
        },
        isError: false,
      });
      const event = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "todo_list",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "todo_list") {
        return assert.fail("expected a todo list");
      }
      assert.equal(new Set(event.turnItem.steps.map(({ id }) => id)).size, 2);
    }),
  );

  piTest(
    "shows a gentle-pi todo result as a todo list",
    Effect.gen(function* () {
      const { fake, thread, takeEvent } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "todo-call",
        toolName: "todo",
        result: {
          content: [{ type: "text", text: "updated" }],
          details: {
            gentleTodo: {
              tasks: [
                { id: 1, title: "Map the adapter", status: "done" },
                { id: 2, title: "Write tests", status: "in_progress" },
                { id: 3, title: "Wait for review", status: "blocked", note: "reviewer" },
                { id: 4, title: "Rewrite contracts", status: "dropped" },
              ],
              nextId: 5,
              updatedTurn: 1,
            },
          },
        },
        isError: false,
      });
      const event = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "todo_list",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "todo_list") {
        return assert.fail("expected a todo list");
      }
      assert.deepEqual(
        event.turnItem.steps.map(({ text, status }) => [text, status]),
        [
          ["Map the adapter", "completed"],
          ["Write tests", "running"],
          ["Wait for review", "pending"],
        ],
      );
    }),
  );

  describe("Claude Design login", () => {
    const openWithClaudeLogin = Effect.fn("GentlePiTest.openWithClaudeLogin")(function* (
      credentials: unknown,
    ) {
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-claude-" });
      if (credentials !== undefined) {
        yield* fileSystem.writeFileString(
          `${configDir}/.credentials.json`,
          JSON.stringify(credentials),
        );
      }
      yield* TestClock.setTime(CLAUDE_DESIGN_NOW_MS);
      const opened = yield* openSession({
        environment: {
          CLAUDE_CONFIG_DIR: configDir,
          [T3_CLAUDE_DESIGN_TOKEN_ENV]: "inherited-secret",
        },
      });
      const thread = yield* opened.harness.ensureThread();
      return { ...opened, thread };
    });

    const expectBarrierNotice = Effect.fn("GentlePiTest.expectBarrierNotice")(function* (
      fake: FakePi,
      takeEvent: ReturnType<typeof makeTaker>,
    ) {
      yield* fake.emit({
        type: "extension_ui_request",
        method: "notify",
        message: "Ordering barrier",
      });
      const notice = yield* takeEvent(
        (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
      );
      assert.isTrue(
        notice.type === "turn_item.updated" &&
          notice.turnItem.type === "system_notice" &&
          notice.turnItem.message === "Ordering barrier",
      );
    });

    piTest(
      "hands a valid token to Pi through its environment and stays quiet",
      Effect.gen(function* () {
        const { fake, thread, takeEvent } = yield* openWithClaudeLogin({
          designOauth: { accessToken: "design-secret", expiresAt: CLAUDE_DESIGN_NOW_MS + 1 },
        });
        const spawn = fake.lastSpawn();
        assert.equal(spawn.env[T3_CLAUDE_DESIGN_TOKEN_ENV], "design-secret");
        assert.notInclude(JSON.stringify(spawn.args), "design-secret");
        yield* thread.startTurn("Hello pi");
        yield* fake.takeRequest("prompt");
        yield* expectBarrierNotice(fake, takeEvent);
      }),
    );

    piEach(
      [
        { name: "no credentials file", credentials: undefined },
        { name: "credentials without a design login", credentials: { claudeAiOauth: {} } },
      ],
      "starts Pi without the token or a notice for $name",
      ({ credentials }) =>
        Effect.gen(function* () {
          const { fake, thread, takeEvent } = yield* openWithClaudeLogin(credentials);
          assert.isUndefined(fake.lastSpawn().env[T3_CLAUDE_DESIGN_TOKEN_ENV]);
          yield* thread.startTurn("Hello pi");
          yield* fake.takeRequest("prompt");
          yield* expectBarrierNotice(fake, takeEvent);
        }),
    );

    piTest(
      "starts Pi without the token and tells the user once when it has expired",
      Effect.gen(function* () {
        const { fake, thread, takeEvent } = yield* openWithClaudeLogin({
          designOauth: { accessToken: "design-secret", expiresAt: CLAUDE_DESIGN_NOW_MS },
        });
        assert.isUndefined(fake.lastSpawn().env[T3_CLAUDE_DESIGN_TOKEN_ENV]);
        yield* thread.startTurn("Hello pi");
        yield* fake.takeRequest("prompt");
        const notice = yield* takeEvent(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "system_notice",
        );
        assert.isTrue(
          notice.type === "turn_item.updated" &&
            notice.turnItem.type === "system_notice" &&
            notice.turnItem.message === CLAUDE_DESIGN_EXPIRED_NOTICE &&
            notice.turnItem.level === "warning",
        );
        yield* fake.emit({ type: "agent_settled" });
        yield* takeEvent((event) => event.type === "turn.terminal");

        yield* thread.startTurn("Second turn");
        yield* fake.takeRequest("prompt");
        yield* expectBarrierNotice(fake, takeEvent);
      }),
    );
  });
});
