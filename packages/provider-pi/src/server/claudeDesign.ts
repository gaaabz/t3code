import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export type ClaudeDesignLogin =
  | { readonly status: "missing" }
  | { readonly status: "expired" }
  | { readonly status: "ready"; readonly accessToken: string };

export const CLAUDE_DESIGN_EXPIRED_NOTICE =
  "Claude Design token expired. Run /design-login in Claude Code to reconnect Claude Design in Pi.";

const Credentials = Schema.Struct({
  designOauth: Schema.optional(
    Schema.Struct({
      accessToken: Schema.optional(Schema.String),
      expiresAt: Schema.optional(Schema.Number),
    }),
  ),
});

const decodeCredentials = Schema.decodeUnknownEffect(Schema.fromJsonString(Credentials));

export const readClaudeDesignLogin = Effect.fn("readClaudeDesignLogin")(function* (
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ClaudeDesignLogin, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const inherited = environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
  const configDir =
    inherited.length > 0
      ? path.resolve(inherited)
      : path.resolve(path.join(yield* HostProcess.HomeDirectory, ".claude"));
  const designOauth = yield* fileSystem
    .readFileString(path.join(configDir, ".credentials.json"))
    .pipe(
      Effect.flatMap(decodeCredentials),
      Effect.map((credentials) => credentials.designOauth),
      Effect.orElseSucceed(() => undefined),
    );
  const accessToken = designOauth?.accessToken?.trim();
  if (accessToken === undefined || accessToken.length === 0) {
    return { status: "missing" };
  }
  const expiresAt = designOauth?.expiresAt;
  if (expiresAt !== undefined && expiresAt <= DateTime.toEpochMillis(yield* DateTime.now)) {
    return { status: "expired" };
  }
  return { status: "ready", accessToken };
});
