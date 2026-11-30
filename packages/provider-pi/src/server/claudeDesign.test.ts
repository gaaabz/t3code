import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { readClaudeDesignLogin } from "./claudeDesign.ts";

const NOW_MS = 1_800_000_000_000;

const writeCredentials = Effect.fnUntraced(function* (directory: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  yield* fileSystem.writeFileString(path.join(directory, ".credentials.json"), contents);
});

const scratchDirectory = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-design-" });
});

it.layer(NodeServices.layer)("readClaudeDesignLogin", (it) => {
  it.effect.each([
    {
      name: "a design login that has not expired",
      contents: { designOauth: { accessToken: " design-token ", expiresAt: NOW_MS + 1 } },
      expected: { status: "ready", accessToken: "design-token" },
    },
    {
      name: "a design login without an expiry",
      contents: { designOauth: { accessToken: "design-token" } },
      expected: { status: "ready", accessToken: "design-token" },
    },
    {
      name: "a design login that expires right now",
      contents: { designOauth: { accessToken: "design-token", expiresAt: NOW_MS } },
      expected: { status: "expired" },
    },
    {
      name: "a design login that expired earlier",
      contents: { designOauth: { accessToken: "design-token", expiresAt: NOW_MS - 1 } },
      expected: { status: "expired" },
    },
    {
      name: "credentials from Claude sign-in only",
      contents: { claudeAiOauth: { accessToken: "chat-token", expiresAt: NOW_MS + 1 } },
      expected: { status: "missing" },
    },
    {
      name: "a design login without a token",
      contents: { designOauth: { accessToken: "  ", expiresAt: NOW_MS + 1 } },
      expected: { status: "missing" },
    },
  ] as const)("reports $name", ({ contents, expected }) =>
    Effect.gen(function* () {
      const configDir = yield* scratchDirectory();
      yield* writeCredentials(configDir, JSON.stringify(contents));
      yield* TestClock.setTime(NOW_MS);
      assert.deepEqual(yield* readClaudeDesignLogin({ CLAUDE_CONFIG_DIR: configDir }), expected);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "a missing credentials file", contents: undefined },
    { name: "an unreadable credentials file", contents: "{not json" },
    { name: "a mistyped design login", contents: '{"designOauth":{"accessToken":42}}' },
  ] as const)("reports missing for $name without failing", ({ contents }) =>
    Effect.gen(function* () {
      const configDir = yield* scratchDirectory();
      if (contents !== undefined) yield* writeCredentials(configDir, contents);
      assert.deepEqual(yield* readClaudeDesignLogin({ CLAUDE_CONFIG_DIR: configDir }), {
        status: "missing",
      });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reads ~/.claude when CLAUDE_CONFIG_DIR is unset and prefers the variable when set",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const home = yield* scratchDirectory();
        const override = yield* scratchDirectory();
        yield* writeCredentials(
          path.join(home, ".claude"),
          JSON.stringify({ designOauth: { accessToken: "home-token" } }),
        );
        const inHome = readClaudeDesignLogin({}).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        assert.deepEqual(yield* inHome, { status: "ready", accessToken: "home-token" });

        yield* writeCredentials(
          override,
          JSON.stringify({ designOauth: { accessToken: "override-token" } }),
        );
        assert.deepEqual(
          yield* readClaudeDesignLogin({ CLAUDE_CONFIG_DIR: ` ${override} ` }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
          ),
          { status: "ready", accessToken: "override-token" },
        );
      }).pipe(Effect.scoped),
  );
});
