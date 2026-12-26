import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  GentleProfileApplyMode,
  GentleProfileBinding,
  GentleProfileErrorCode,
  GentleProfileNote,
  GentleProfileUnavailableReason,
} from "@t3tools/contracts/gentleProfile";
import { T, useGT, useMessages, Var } from "gt-react";
import { LayersIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { useEnvironmentProviders } from "../../state/environments";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

interface ApplyRequest {
  readonly profileName: string;
  readonly mode: GentleProfileApplyMode;
  readonly confirmation?: string;
}

type Feedback =
  | {
      readonly kind: "failed";
      readonly code: GentleProfileErrorCode;
      readonly detail: string;
      readonly retry: ApplyRequest | null;
    }
  | { readonly kind: "unavailable"; readonly reason: GentleProfileUnavailableReason }
  | { readonly kind: "transport"; readonly detail: string | null }
  | {
      readonly kind: "applied" | "not_applied";
      readonly profileName: string;
      readonly mode: GentleProfileApplyMode;
      readonly notes: ReadonlyArray<GentleProfileNote>;
    }
  | { readonly kind: "cleared" | "unchanged" | "not_cleared" }
  | {
      readonly kind: "confirmation";
      readonly request: ApplyRequest;
      readonly title: string;
      readonly message: string;
      readonly token: string;
    };

type ProfileList =
  | { readonly status: "idle" | "loading" }
  | { readonly status: "ok"; readonly names: ReadonlyArray<string> };

type FreshBinding = {
  readonly binding: GentleProfileBinding;
  readonly shellBinding: GentleProfileBinding | null | undefined;
};

function sameBinding(
  left: GentleProfileBinding | null | undefined,
  right: GentleProfileBinding | null | undefined,
) {
  return left?.state === right?.state && left?.profileName === right?.profileName;
}

export function ThreadDetailsGentleProfile(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const capable =
    useServerConfigs().get(props.environmentId)?.environment.capabilities.gentleProfiles === true;
  const shell = useQuietThreadShell(
    capable ? { environmentId: props.environmentId, threadId: props.threadId } : null,
  );
  const providers = useEnvironmentProviders().get(props.environmentId);
  const instanceId =
    shell === null ? null : (shell.runtime?.providerInstanceId ?? shell.modelSelection.instanceId);
  const isPi = providers?.find((provider) => provider.instanceId === instanceId)?.driver === "pi";
  if (shell === null || !isPi) return null;
  return (
    <GentleProfileSection
      environmentId={props.environmentId}
      threadId={props.threadId}
      shellBinding={shell.source.gentleProfileBinding}
    />
  );
}

function GentleProfileSection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly shellBinding: GentleProfileBinding | null | undefined;
}) {
  const { environmentId, threadId, shellBinding } = props;
  const gt = useGT();
  const m = useMessages();
  const listProfiles = useAtomCommand(threadEnvironment.gentleProfileList, {
    reportFailure: false,
  });
  const getBinding = useAtomCommand(threadEnvironment.gentleProfileGet, { reportFailure: false });
  const applyProfile = useAtomCommand(threadEnvironment.gentleProfileApply, {
    reportFailure: false,
  });
  const clearProfile = useAtomCommand(threadEnvironment.gentleProfileClear, {
    reportFailure: false,
  });
  const canApply = useAtomValue(threadEnvironment.gentleProfileApply.permissionAtom(environmentId));
  const canClear = useAtomValue(threadEnvironment.gentleProfileClear.permissionAtom(environmentId));
  const [target, setTarget] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [list, setList] = useState<ProfileList>({ status: "idle" });
  const [busy, setBusy] = useState<"apply" | "clear" | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [fresh, setFresh] = useState<FreshBinding | null>(null);

  const binding =
    fresh !== null && sameBinding(fresh.shellBinding, shellBinding) ? fresh.binding : shellBinding;
  const profileName = binding?.state === "bound" ? binding.profileName : null;
  const label = profileName ?? (binding?.state === "unbound" ? gt`No profile` : gt`Unavailable`);
  const selected = target ?? profileName;
  const selectedLabel = selected ?? gt`Select profile`;
  const mutating = busy !== null;

  const reportTransport = (error: unknown) =>
    setFeedback({ kind: "transport", detail: thrownErrorMessage(error, m) });

  const loadProfiles = async () => {
    setList({ status: "loading" });
    const result = await listProfiles({ environmentId, input: { threadId } });
    if (result._tag === "Failure") {
      setList({ status: "idle" });
      setMenuOpen(false);
      if (!isAtomCommandInterrupted(result)) reportTransport(squashAtomCommandFailure(result));
      return;
    }
    const value = result.value;
    if (value.status === "ok") {
      setList({ status: "ok", names: value.profiles.map((profile) => profile.name) });
      return;
    }
    setList({ status: "idle" });
    setMenuOpen(false);
    setFeedback(
      value.status === "failed"
        ? { kind: "failed", code: value.error, detail: value.message, retry: null }
        : { kind: "unavailable", reason: value.reason },
    );
  };

  const openSelector = () => {
    setFeedback(null);
    setMenuOpen(true);
    void loadProfiles();
  };

  const apply = async (request: ApplyRequest) => {
    if (mutating || !canApply) return;
    setBusy("apply");
    setFeedback(null);
    const result = await applyProfile({
      environmentId,
      input: {
        threadId,
        profileName: request.profileName,
        mode: request.mode,
        ...(request.confirmation === undefined ? {} : { confirmation: request.confirmation }),
      },
    });
    if (result._tag === "Failure") {
      setBusy(null);
      if (!isAtomCommandInterrupted(result)) reportTransport(squashAtomCommandFailure(result));
      return;
    }
    const value = result.value;
    if (value.status === "unavailable") {
      setFeedback({ kind: "unavailable", reason: value.reason });
    } else if (value.status === "failed") {
      setFeedback({ kind: "failed", code: value.error, detail: value.message, retry: request });
    } else if (value.status === "confirmation_required") {
      setFeedback({
        kind: "confirmation",
        request: { profileName: value.profileName, mode: value.mode },
        title: value.confirmation.title,
        message: value.confirmation.message,
        token: value.confirmation.token,
      });
    } else {
      setFeedback({
        kind: value.status,
        profileName: value.profileName,
        mode: value.mode,
        notes: value.notes,
      });
      const current = await getBinding({ environmentId, input: { threadId } });
      if (current._tag === "Success" && current.value.status === "ok") {
        setFresh({ binding: current.value.binding, shellBinding });
      }
    }
    setBusy(null);
  };

  const clear = async () => {
    if (mutating || !canClear) return;
    setBusy("clear");
    setFeedback(null);
    const result = await clearProfile({ environmentId, input: { threadId } });
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) reportTransport(squashAtomCommandFailure(result));
      return;
    }
    const value = result.value;
    if (value.status === "failed") {
      setFeedback({ kind: "failed", code: value.error, detail: value.message, retry: null });
    } else if (value.status === "unavailable") {
      setFeedback({ kind: "unavailable", reason: value.reason });
    } else {
      setFresh({ binding: value.binding, shellBinding });
      setTarget(null);
      setFeedback({ kind: value.status });
    }
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-gentle-profile-heading"
      title={gt`Gentle profile`}
      data-thread-gentle-profile
    >
      <div
        role="group"
        aria-label={gt`Current profile: ${{ profile: label }}`}
        className="flex items-center gap-2 px-2.5 pb-1.5"
      >
        <span className="shrink-0 text-2xs text-muted-foreground">
          <T>Current</T>
        </span>
        <LayersIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
        <span className={`min-w-0 truncate ${THREAD_DETAILS_PANEL_LABEL_CLASS}`}>{label}</span>
      </div>
      <p className="px-2.5 pb-0.5 text-2xs text-muted-foreground">
        <T>Switch to</T>
      </p>
      <Menu
        open={menuOpen}
        onOpenChange={(open) => {
          if (open) openSelector();
          else setMenuOpen(false);
        }}
      >
        <MenuTrigger
          disabled={mutating || !canApply}
          render={
            <ThreadDetailsControl
              part="select"
              size="sm"
              variant="ghost"
              aria-label={gt`Switch to profile: ${{ profile: selectedLabel }}`}
              aria-busy={mutating}
            />
          }
        >
          <LayersIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className={`min-w-0 truncate ${THREAD_DETAILS_PANEL_LABEL_CLASS}`}>
            {selectedLabel}
          </span>
        </MenuTrigger>
        <MenuPopup align="start" side="bottom">
          {list.status !== "ok" ? (
            <MenuItem disabled>
              <T>Loading profiles…</T>
            </MenuItem>
          ) : list.names.length === 0 ? (
            <MenuItem disabled>
              <T>No profiles found</T>
            </MenuItem>
          ) : (
            <MenuRadioGroup value={selected ?? ""}>
              {list.names.map((name) => (
                <MenuRadioItem
                  key={name}
                  value={name}
                  closeOnClick
                  onClick={() => {
                    setFeedback(null);
                    setTarget(name);
                  }}
                >
                  {name}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          )}
          <MenuSeparator />
          <MenuItem disabled={!canClear || profileName === null} onClick={() => void clear()}>
            <T>Clear profile</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
      <div className="flex flex-wrap gap-1.5 px-2.5 pt-2">
        <Button
          size="xs"
          variant="outline"
          disabled={mutating || !canApply || selected === null}
          onClick={() => {
            if (selected !== null) void apply({ profileName: selected, mode: "session" });
          }}
        >
          <T>Apply to this session</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={mutating || !canApply || selected === null}
          onClick={() => {
            if (selected !== null) void apply({ profileName: selected, mode: "default" });
          }}
        >
          <T>Set as default</T>
        </Button>
      </div>
      {!canApply ? (
        <p className="px-2.5 pt-1.5 text-2xs text-muted-foreground">
          <T>You don't have permission to operate threads in this environment.</T>
        </p>
      ) : null}
      {busy === "apply" ? (
        <p role="status" className="px-2.5 pt-1.5 text-2xs text-muted-foreground">
          <T>Applying profile…</T>
        </p>
      ) : busy === "clear" ? (
        <p role="status" className="px-2.5 pt-1.5 text-2xs text-muted-foreground">
          <T>Clearing profile…</T>
        </p>
      ) : null}
      {feedback === null ? null : (
        <div className="px-2.5 pt-2">
          <FeedbackAlert
            feedback={feedback}
            onRefresh={openSelector}
            onRetry={(request) => void apply(request)}
            onConfirm={() => {
              if (feedback.kind === "confirmation") {
                void apply({ ...feedback.request, confirmation: feedback.token });
              }
            }}
            onDismiss={() => setFeedback(null)}
          />
        </div>
      )}
    </ThreadDetailsSection>
  );
}

function FeedbackAlert(props: {
  readonly feedback: Feedback;
  readonly onRefresh: () => void;
  readonly onRetry: (request: ApplyRequest) => void;
  readonly onConfirm: () => void;
  readonly onDismiss: () => void;
}) {
  const { feedback } = props;
  if (feedback.kind === "confirmation") {
    return (
      <Alert size="compact" variant="warning">
        <AlertTitle>{feedback.title}</AlertTitle>
        <AlertDescription className="whitespace-pre-wrap">{feedback.message}</AlertDescription>
        <AlertAction>
          <div className="flex gap-1">
            <Button size="xs" variant="outline" onClick={props.onDismiss}>
              <T>Cancel</T>
            </Button>
            <Button size="xs" onClick={props.onConfirm}>
              <T>Confirm</T>
            </Button>
          </div>
        </AlertAction>
      </Alert>
    );
  }
  const view = feedbackView(feedback, props);
  return (
    <Alert size="compact" variant={view.variant}>
      <AlertDescription>{view.body}</AlertDescription>
      {view.action === null ? null : (
        <AlertAction>
          <Button size="xs" variant="outline" onClick={view.action.run}>
            {view.action.label}
          </Button>
        </AlertAction>
      )}
    </Alert>
  );
}

function feedbackView(
  feedback: Exclude<Feedback, { readonly kind: "confirmation" }>,
  handlers: { readonly onRefresh: () => void; readonly onRetry: (request: ApplyRequest) => void },
): {
  readonly variant: "error" | "warning" | "success" | "info";
  readonly body: ReactNode;
  readonly action: { readonly label: ReactNode; readonly run: () => void } | null;
} {
  switch (feedback.kind) {
    case "failed":
      return failedView(feedback, handlers);
    case "unavailable":
      return {
        variant: "warning",
        action: null,
        body:
          feedback.reason === "session_not_running" ? (
            <T>
              The Pi session isn't running. Send a message in this thread to start it, then try
              again.
            </T>
          ) : (
            <T>This thread's provider doesn't support Gentle profiles.</T>
          ),
      };
    case "transport":
      return {
        variant: "error",
        action: null,
        body: (
          <>
            <T>Couldn't reach the server. Try again.</T>
            {feedback.detail === null ? null : <p className="mt-1">{feedback.detail}</p>}
          </>
        ),
      };
    case "applied":
      return {
        variant: "success",
        action: null,
        body: (
          <>
            {feedback.mode === "default" ? (
              <T>
                Applied <Var>{feedback.profileName}</Var> as the default for new sessions.
              </T>
            ) : (
              <T>
                Applied <Var>{feedback.profileName}</Var> to this session.
              </T>
            )}
            <Notes notes={feedback.notes} />
          </>
        ),
      };
    case "not_applied":
      return {
        variant: "warning",
        action: null,
        body: (
          <>
            <T>
              <Var>{feedback.profileName}</Var> was not applied.
            </T>
            <Notes notes={feedback.notes} />
          </>
        ),
      };
    case "cleared":
      return { variant: "success", action: null, body: <T>Profile cleared.</T> };
    case "unchanged":
      return { variant: "info", action: null, body: <T>There was no profile to clear.</T> };
    case "not_cleared":
      return { variant: "warning", action: null, body: <T>The profile was not cleared.</T> };
  }
}

function failedView(
  feedback: Extract<Feedback, { readonly kind: "failed" }>,
  handlers: { readonly onRefresh: () => void; readonly onRetry: (request: ApplyRequest) => void },
) {
  const detail = feedback.detail === "" ? null : <p className="mt-1">{feedback.detail}</p>;
  switch (feedback.code) {
    case "unknown_profile":
      return {
        variant: "error" as const,
        body: <T>That profile no longer exists. Refresh the list to see what is available.</T>,
        action: { label: <T>Refresh profiles</T>, run: handlers.onRefresh },
      };
    case "profile_apply_busy": {
      const retry = feedback.retry;
      return {
        variant: "warning" as const,
        body: <T>Gentle is applying another profile change. Try again in a moment.</T>,
        action:
          retry === null ? null : { label: <T>Try again</T>, run: () => handlers.onRetry(retry) },
      };
    }
    case "profiles_unavailable":
      return {
        variant: "error" as const,
        action: null,
        body: (
          <>
            <T>
              Gentle profiles aren't available in this Pi session. Check that gentle-pi is installed
              and up to date, then try again.
            </T>
            {detail}
          </>
        ),
      };
    case "invalid_request":
      return {
        variant: "error" as const,
        action: null,
        body: (
          <>
            <T>Gentle rejected this request.</T>
            {detail}
          </>
        ),
      };
  }
}

function Notes(props: { readonly notes: ReadonlyArray<GentleProfileNote> }) {
  return props.notes.map((note) => (
    <p key={`${note.level}:${note.text}`} className="mt-1" data-level={note.level}>
      {note.text}
    </p>
  ));
}
