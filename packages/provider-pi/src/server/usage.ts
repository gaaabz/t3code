import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { PiSettings } from "../settings.ts";
import { PI_ARGUMENTS_WITH_VALUES, resolvePiLaunchArgs } from "./mcpInjection.ts";

/** pi-ai's scripted provider for tests and demos: its usage is made up and never billed. */
export const PI_FAUX_PROVIDER = "faux";

const PiScanState = Schema.Struct({ sessionId: Schema.mutableKey(Schema.String) });
const Usage = Schema.Struct({
  input: Schema.optional(Schema.Unknown),
  output: Schema.optional(Schema.Unknown),
  cacheRead: Schema.optional(Schema.Unknown),
  cacheWrite: Schema.optional(Schema.Unknown),
  cacheWrite1h: Schema.optional(Schema.Unknown),
  reasoning: Schema.optional(Schema.Unknown),
  cost: Schema.optional(Schema.Struct({ total: Schema.Unknown })),
});
const Identity = { id: Schema.NonEmptyString, timestamp: Schema.String };
const Model = { provider: Schema.NonEmptyString, model: Schema.NonEmptyString };
const Entry = Schema.Union([
  Schema.Struct({ type: Schema.Literal("session"), id: Schema.NonEmptyString }),
  Schema.Struct({
    ...Identity,
    type: Schema.Literal("message"),
    message: Schema.Union([
      Schema.Struct({
        ...Model,
        role: Schema.Literal("assistant"),
        responseModel: Schema.optional(Schema.NonEmptyString),
        usage: Usage,
      }),
      Schema.Struct({ role: Schema.Literal("toolResult"), usage: Usage }),
    ]),
  }),
  Schema.Struct({ ...Identity, ...Model, type: Schema.Literal("usage"), usage: Usage }),
  Schema.Struct({
    ...Identity,
    type: Schema.Literals(["compaction", "branch_summary"]),
    usage: Usage,
  }),
]);
const decodeEntry = Schema.decodeUnknownOption(Entry);

function parseRecord(parsed: unknown, state: typeof PiScanState.Type): readonly UsageRecord[] {
  const decoded = decodeEntry(parsed);
  if (Option.isNone(decoded)) return [];
  const entry = decoded.value;
  if (entry.type === "session") {
    state.sessionId = entry.id;
    return [];
  }
  const timestampMs = parseTimestampMs(entry.timestamp);
  if (timestampMs === null) return [];
  const source = entry.type === "message" ? entry.message : entry;
  // Only entries Pi attributes are skipped. Tool results and summaries name no model, and the last
  // one in the transcript is no proof: a resume on another model writes no model change.
  if ("provider" in source && source.provider === PI_FAUX_PROVIDER) return [];
  const usage = source.usage;
  // Auxiliary tool/summary records lack model attribution; match Pi's breakdown.
  const rateModel =
    "model" in source
      ? "responseModel" in source
        ? (source.responseModel ?? source.model)
        : source.model
      : undefined;
  const model = "provider" in source ? `${source.provider}/${rateModel}` : "Tools/summaries";
  const outputTokens = tokenCount(usage.output);
  const totals = {
    // Pi's input/cache counters are already disjoint.
    uncachedInputTokens: tokenCount(usage.input),
    cachedInputTokens: tokenCount(usage.cacheRead),
    cacheCreationTokens: tokenCount(usage.cacheWrite),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(usage.reasoning)),
  };
  const cacheCreation1hTokens = Math.min(
    totals.cacheCreationTokens,
    tokenCount(usage.cacheWrite1h),
  );
  const cost = usage.cost?.total;
  // Omitted Pi rates default to zero; use shared estimates without positive transcript cost.
  const reportedCostUsd =
    typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null;
  if (totalTokens(totals) === 0 && reportedCostUsd === null) return [];
  return [
    {
      provider: "pi",
      timestampMs,
      model,
      ...(rateModel === undefined ? {} : { rateModel }),
      sessionId: state.sessionId,
      totals,
      ...(cacheCreation1hTokens > 0 ? { cacheCreation1hTokens } : {}),
      reportedCostUsd,
      speed: "standard",
      // Forks preserve IDs/timestamps; short random IDs need timestamp/model to avoid cross-session collisions.
      dedupeKey: JSON.stringify(["pi", entry.id, entry.timestamp, model]),
    },
  ];
}

export const piUsageFormat: TranscriptUsageFormat<typeof PiScanState.Type> = {
  selectFields: {
    type: true,
    id: true,
    timestamp: true,
    provider: true,
    model: true,
    usage: true,
    message: { role: true, provider: true, model: true, responseModel: true, usage: true },
  },
  usageMarkers: ['"usage"', '"session"'],
  parseLine: (line, state) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    return parseRecord(parsed, state);
  },
  parseProjected: parseRecord,
  state: { initial: () => ({ sessionId: "" }), schema: PiScanState },
};

export type PiUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const piUsageReader: ProviderUsageReader<PiSettings, PiUsageReaderEnv> = {
  kind: "transcripts",
  provider: "pi",
  format: piUsageFormat,
  // Pi model IDs are `<provider>/<rate model>`.
  rateModel: (model) => model.slice(model.indexOf("/") + 1),
  directories: Effect.fn("piUsageReader.directories")(function* ({ config, environment }) {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const launchHome = piHome(environment, home, platform);
    const sessionDirArg = config === undefined ? undefined : piLaunchSessionDir(config.launchArgs);
    const launchDir =
      sessionDirArg === undefined ? undefined : expandHomePath(sessionDirArg, launchHome);
    // --session-dir moves only T3-launched sessions; terminal sessions stay in Pi's own directory.
    return [
      ...(launchDir !== undefined && path.isAbsolute(launchDir)
        ? [{ dir: path.resolve(launchDir) }]
        : []),
      { dir: yield* resolvePiSessionsDir(environment, launchHome) },
    ];
  }),
};

export function piLaunchSessionDir(launchArgs: string): string | undefined {
  const resolved = resolvePiLaunchArgs(launchArgs);
  if (!resolved.ok) return undefined;
  let sessionDir: string | undefined;
  for (let index = 0; index < resolved.args.length; index += 1) {
    const arg = resolved.args[index];
    if (arg === undefined || !PI_ARGUMENTS_WITH_VALUES.has(arg)) continue;
    index += 1;
    if (arg === "--session-dir") sessionDir = resolved.args[index] || undefined;
  }
  return sessionDir;
}

/** The home Pi resolves `~` against: the instance's HOME (USERPROFILE on Windows), else the host's. */
export function piHome(
  environment: NodeJS.ProcessEnv,
  hostHome: string,
  platform: NodeJS.Platform,
): string {
  return (platform === "win32" ? environment.USERPROFILE : environment.HOME) || hostHome;
}

const decodePiSessionDirSetting = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ sessionDir: Schema.optional(Schema.String) })),
);

/** Where Pi stores session JSONL files for a provider environment, matching Pi's own lookup. */
export const resolvePiSessionsDir = Effect.fn("resolvePiSessionsDir")(function* (
  environment: NodeJS.ProcessEnv,
  home: string,
) {
  const path = yield* Path.Path;
  const sessionDir = environment.PI_CODING_AGENT_SESSION_DIR;
  if (sessionDir) return path.resolve(expandHomePath(sessionDir, home));
  const agentDirEnv = environment.PI_CODING_AGENT_DIR;
  const agentDir = path.resolve(
    agentDirEnv ? expandHomePath(agentDirEnv, home) : path.join(home, ".pi", "agent"),
  );
  const settings = yield* (yield* FileSystem.FileSystem)
    .readFileString(path.join(agentDir, "settings.json"))
    .pipe(Effect.orElseSucceed(() => ""));
  const configured = Option.getOrUndefined(decodePiSessionDirSetting(settings))?.sessionDir;
  // A relative global sessionDir follows each launch's cwd, so only an absolute one names one folder.
  const settingsDir = configured ? expandHomePath(configured, home) : undefined;
  if (settingsDir !== undefined && path.isAbsolute(settingsDir)) return path.resolve(settingsDir);
  return path.join(agentDir, "sessions");
});

const GentleRateLimitWindow = Schema.Struct({
  label: Schema.String,
  usedPercent: Schema.Finite,
  windowSeconds: Schema.Finite,
  resetAt: Schema.NullOr(Schema.Finite),
});
const GentleRateLimit = Schema.Struct({
  name: Schema.String,
  windows: Schema.Array(Schema.Unknown),
});
const GentleRateLimitSnapshot = Schema.Struct({
  provider: Schema.NonEmptyString,
  status: Schema.Literals(["ok", "stale"]),
  fetchedAt: Schema.Finite,
  limits: Schema.Array(Schema.Unknown),
});
const GentleRateLimitEvent = Schema.Struct({ snapshots: Schema.Array(Schema.Unknown) });
const decodeGentleRateLimitEvent = Schema.decodeUnknownOption(GentleRateLimitEvent);
const decodeGentleSnapshot = Schema.decodeUnknownOption(GentleRateLimitSnapshot);
const decodeGentleLimit = Schema.decodeUnknownOption(GentleRateLimit);
const decodeGentleWindow = Schema.decodeUnknownOption(GentleRateLimitWindow);

const DAY_SECONDS = 24 * 60 * 60;

function gentleWindowKind(windowSeconds: number): ServerProviderUsageWindow["kind"] {
  if (windowSeconds <= 0) return "other";
  if (windowSeconds <= DAY_SECONDS) return "session";
  if (windowSeconds <= 8 * DAY_SECONDS) return "weekly";
  if (windowSeconds <= 40 * DAY_SECONDS) return "monthly";
  return "other";
}

const isoFromMs = (ms: number) =>
  Option.map(DateTime.make(ms), (value) => DateTime.formatIso(value));

export function gentleRateLimitReport(data: unknown): ProviderUsageLimitsReport | undefined {
  const event = decodeGentleRateLimitEvent(data);
  if (Option.isNone(event)) return undefined;
  const windows = new Map<string, ServerProviderUsageWindow>();
  let checkedAtMs: number | undefined;
  for (const rawSnapshot of event.value.snapshots) {
    const snapshot = decodeGentleSnapshot(rawSnapshot);
    if (Option.isNone(snapshot)) continue;
    const { provider, fetchedAt } = snapshot.value;
    for (const rawLimit of snapshot.value.limits) {
      const limit = decodeGentleLimit(rawLimit);
      if (Option.isNone(limit)) continue;
      for (const rawWindow of limit.value.windows) {
        const window = decodeGentleWindow(rawWindow);
        if (Option.isNone(window)) continue;
        const { label, usedPercent, windowSeconds, resetAt } = window.value;
        const parts = [limit.value.name, label].filter((part) => part.trim().length > 0);
        if (parts.length === 0) continue;
        const resetsAt = resetAt === null ? Option.none<string>() : isoFromMs(resetAt);
        const id = [provider, ...parts].join(":");
        windows.set(id, {
          id,
          kind: gentleWindowKind(windowSeconds),
          label: [provider, ...parts].join(" "),
          providerIds: [provider],
          usedPercent: clampPercent(usedPercent),
          ...(Option.isSome(resetsAt) ? { resetsAt: resetsAt.value } : {}),
          ...(windowSeconds > 0 ? { windowDurationMins: Math.round(windowSeconds / 60) } : {}),
        });
        checkedAtMs = Math.max(checkedAtMs ?? fetchedAt, fetchedAt);
      }
    }
  }
  if (windows.size === 0 || checkedAtMs === undefined) return undefined;
  const checkedAt = isoFromMs(checkedAtMs);
  return Option.isNone(checkedAt)
    ? undefined
    : { checkedAt: checkedAt.value, windows: [...windows.values()] };
}
