import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { GentleProfileBinding } from "@t3tools/contracts/gentleProfile";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");

const state = vi.hoisted(() => ({
  binding: null as GentleProfileBinding | null | undefined,
  driver: "pi",
  capable: true,
  permission: null as unknown as Atom.Writable<boolean>,
  list: vi.fn(),
  get: vi.fn(),
  apply: vi.fn(),
  clear: vi.fn(),
}));

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          runtime: null,
          modelSelection: { instanceId: "pi-work" },
          source: { gentleProfileBinding: state.binding },
        }) as never,
  useServerConfigs: (() =>
    new Map([
      [
        EnvironmentId.make("environment"),
        { environment: { capabilities: { gentleProfiles: state.capable } } },
      ],
    ])) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: (() =>
    new Map([
      [
        EnvironmentId.make("environment"),
        [{ instanceId: "pi-work", driver: ProviderDriverKind.make(state.driver) }],
      ],
    ])) as never,
}));
vi.mock(import("~/state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadEnvironment: {
      ...actual.threadEnvironment,
      gentleProfileList: { ...actual.threadEnvironment.gentleProfileList, run: state.list },
      gentleProfileGet: { ...actual.threadEnvironment.gentleProfileGet, run: state.get },
      gentleProfileApply: {
        ...actual.threadEnvironment.gentleProfileApply,
        run: state.apply,
        permissionAtom: () => state.permission,
      },
      gentleProfileClear: {
        ...actual.threadEnvironment.gentleProfileClear,
        run: state.clear,
        permissionAtom: () => state.permission,
      },
    },
  };
});

import { render } from "../../../test/render";
import { ThreadDetailsGentleProfile } from "./ThreadDetailsGentleProfile";

const profiles = {
  status: "ok",
  profiles: [{ name: "dev" }, { name: "safe" }],
  activeProfileName: null,
} as const;

function setup(input: { binding?: GentleProfileBinding | null | undefined; driver?: string } = {}) {
  state.binding = input.binding;
  state.driver = input.driver ?? "pi";
  state.capable = true;
  state.permission = Atom.make(true);
  state.list.mockReset().mockImplementation(() => Effect.succeed(profiles));
  state.get.mockReset().mockImplementation(() =>
    Effect.succeed({
      status: "ok",
      binding: { state: "bound", profileName: "safe" },
    }),
  );
  state.apply
    .mockReset()
    .mockImplementation(
      (_registry: unknown, target: { input: { profileName: string; mode: string } }) =>
        Effect.succeed({
          status: "applied",
          profileName: target.input.profileName,
          mode: target.input.mode,
          notes: [],
        }),
    );
  state.clear
    .mockReset()
    .mockImplementation(() =>
      Effect.succeed({ status: "cleared", binding: { state: "unbound", profileName: null } }),
    );
}

const panel = <ThreadDetailsGentleProfile environmentId={environmentId} threadId={threadId} />;
const trigger = () => page.getByRole("button", { name: /^Switch to profile:/ });
const current = () => page.getByRole("group", { name: /^Current profile:/ });
const applyToSession = () => page.getByRole("button", { name: "Apply to this session" });
const setAsDefault = () => page.getByRole("button", { name: "Set as default" });
const pick = async (name: string) => {
  await trigger().click();
  await page.getByRole("menuitemradio", { name }).click();
};

it.each([
  { binding: { state: "bound", profileName: "dev" } as const, label: /dev/ },
  { binding: { state: "unbound", profileName: null } as const, label: /No profile/ },
  { binding: { state: "unavailable", profileName: null } as const, label: /Unavailable/ },
  { binding: undefined, label: /Unavailable/ },
])("shows $binding as the thread's profile", async ({ binding, label }) => {
  setup({ binding });
  await using _screen = await render(panel);
  await expect.element(page.getByRole("heading", { name: "Gentle profile" })).toBeVisible();
  await expect.element(current()).toHaveAccessibleName(label);
});

it.each([{ driver: "codex" }, { driver: "pi", capable: false }])(
  "offers no profile control for %o",
  async ({ driver, capable }) => {
    setup({ driver });
    state.capable = capable ?? true;
    await using screen = await render(panel);
    expect(screen.container.textContent).toBe("");
  },
);

it("applies the picked profile to this session only when that button is clicked", async () => {
  setup({ binding: { state: "bound", profileName: "dev" } });
  await using _screen = await render(panel);

  await pick("safe");
  await expect.element(trigger()).toHaveAccessibleName(/safe/);
  await expect.element(current()).toHaveAccessibleName(/dev/);
  expect(state.apply).not.toHaveBeenCalled();

  await applyToSession().click();
  await expect.element(current()).toHaveAccessibleName(/safe/);
  expect(state.apply).toHaveBeenCalledOnce();
  expect(state.apply.mock.calls[0]![1].input).toEqual({
    threadId,
    profileName: "safe",
    mode: "session",
  });

  await trigger().click();
  await expect.element(page.getByRole("menuitemradio", { name: "dev" })).toBeVisible();
  expect(state.list).toHaveBeenCalledTimes(2);
});

it("applies the picked profile as the default for new sessions", async () => {
  setup({ binding: { state: "unbound", profileName: null } });
  await using screen = await render(panel);

  await expect.element(applyToSession()).toBeDisabled();
  await expect.element(setAsDefault()).toBeDisabled();
  await pick("dev");
  await setAsDefault().click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Applied dev as the default for new sessions.");
  expect(state.apply.mock.calls[0]![1].input).toEqual({
    threadId,
    profileName: "dev",
    mode: "default",
  });
});

it("relays a confirmation as received and applies it only after a click", async () => {
  setup({ binding: { state: "unbound", profileName: null } });
  state.apply.mockImplementationOnce(() =>
    Effect.succeed({
      status: "confirmation_required",
      profileName: "dev",
      mode: "session",
      confirmation: {
        title: "Switch to dev?",
        message: "This resets  the\nagent context.",
        token: "tok-1",
      },
    }),
  );
  await using screen = await render(panel);

  await pick("dev");
  await applyToSession().click();
  await expect.element(screen.getByText("Switch to dev?")).toBeVisible();
  await expect.element(screen.getByText("This resets the agent context.")).toBeVisible();
  expect(state.apply).toHaveBeenCalledOnce();

  await screen.getByRole("button", { name: "Confirm" }).click();
  expect(state.apply).toHaveBeenCalledTimes(2);
  expect(state.apply.mock.calls[1]![1].input).toEqual({
    threadId,
    profileName: "dev",
    mode: "session",
    confirmation: "tok-1",
  });
});

it("drops a confirmation without applying when it is declined", async () => {
  setup({ binding: { state: "unbound", profileName: null } });
  state.apply.mockImplementationOnce(() =>
    Effect.succeed({
      status: "confirmation_required",
      profileName: "dev",
      mode: "session",
      confirmation: { title: "Switch to dev?", message: "Sure?", token: "tok-1" },
    }),
  );
  await using screen = await render(panel);

  await pick("dev");
  await applyToSession().click();
  await screen.getByRole("button", { name: "Cancel" }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(state.apply).toHaveBeenCalledOnce();
});

it("clears the binding", async () => {
  setup({ binding: { state: "bound", profileName: "dev" } });
  await using _screen = await render(panel);

  await trigger().click();
  await page.getByRole("menuitem", { name: "Clear profile" }).click();
  await expect.element(current()).toHaveAccessibleName(/No profile/);
  expect(state.clear.mock.calls[0]![1].input).toEqual({ threadId });
});

it.each([
  {
    failure: { status: "failed", error: "unknown_profile", message: "gone" },
    feedback: /no longer exists/,
    action: "Refresh profiles",
  },
  {
    failure: { status: "failed", error: "profile_apply_busy", message: "busy" },
    feedback: /another profile change/,
    action: "Try again",
  },
  {
    failure: { status: "failed", error: "profiles_unavailable", message: "no store" },
    feedback: /aren.t available in this Pi session/,
    action: null,
  },
  {
    failure: { status: "failed", error: "invalid_request", message: "bad mode" },
    feedback: /rejected this request/,
    action: null,
  },
  {
    failure: { status: "unavailable", reason: "session_not_running" },
    feedback: /Pi session isn.t running\. Send a message/,
    action: null,
  },
  {
    failure: { status: "unavailable", reason: "unsupported_provider" },
    feedback: /provider doesn.t support Gentle profiles/,
    action: null,
  },
])("explains $failure and keeps the selector usable", async ({ failure, feedback, action }) => {
  setup({ binding: { state: "bound", profileName: "dev" } });
  state.apply.mockImplementationOnce(() => Effect.succeed(failure));
  await using screen = await render(panel);

  await pick("safe");
  await applyToSession().click();
  await expect.element(screen.getByText(feedback)).toBeVisible();
  await expect.element(current()).toHaveAccessibleName(/dev/);
  await expect.element(trigger()).toBeEnabled();

  if (action === "Refresh profiles") {
    await screen.getByRole("button", { name: action }).click();
    await expect.element(page.getByRole("menuitemradio", { name: "safe" })).toBeVisible();
    expect(state.list).toHaveBeenCalledTimes(2);
  } else if (action === "Try again") {
    await screen.getByRole("button", { name: action }).click();
    await expect.element(current()).toHaveAccessibleName(/safe/);
    expect(state.apply).toHaveBeenCalledTimes(2);
    expect(state.apply.mock.calls[1]![1].input).toEqual(state.apply.mock.calls[0]![1].input);
  }
});

it("explains why the list could not load and lets the selector open again", async () => {
  setup({ binding: { state: "unbound", profileName: null } });
  state.list.mockImplementationOnce(() =>
    Effect.succeed({ status: "unavailable", reason: "session_not_running" }),
  );
  await using screen = await render(panel);

  await trigger().click();
  await expect.element(screen.getByText(/Pi session isn.t running/)).toBeVisible();
  await trigger().click();
  await expect.element(page.getByRole("menuitemradio", { name: "dev" })).toBeVisible();
});

it("disables the selector and says why when the scope cannot operate threads", async () => {
  setup({ binding: { state: "bound", profileName: "dev" } });
  state.permission = Atom.make(false);
  await using screen = await render(panel);

  await expect.element(trigger()).toBeDisabled();
  await expect.element(applyToSession()).toBeDisabled();
  await expect.element(setAsDefault()).toBeDisabled();
  await expect.element(current()).toHaveAccessibleName(/dev/);
  await expect.element(screen.getByText(/permission to operate threads/)).toBeVisible();
  expect(state.list).not.toHaveBeenCalled();
});

it("disables the selector while a request is in flight", async () => {
  setup({ binding: { state: "unbound", profileName: null } });
  const gate = Promise.withResolvers<void>();
  state.apply.mockImplementationOnce(() =>
    Effect.promise(() => gate.promise).pipe(
      Effect.as({ status: "applied", profileName: "dev", mode: "session", notes: [] }),
    ),
  );
  await using screen = await render(panel);

  await pick("dev");
  await applyToSession().click();
  await expect.element(trigger()).toBeDisabled();
  await expect.element(setAsDefault()).toBeDisabled();
  await expect.element(screen.getByText("Applying profile…")).toBeVisible();
  gate.resolve();
  await expect.element(trigger()).toBeEnabled();
});
