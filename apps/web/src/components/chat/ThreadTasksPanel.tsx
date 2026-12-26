import type { OrchestrationV2PlanStep } from "@t3tools/contracts/orchestrationV2";
import { CircleCheckIcon, CircleDotIcon, CircleIcon } from "lucide-react";
import { msg, useGT, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

const STEP_ICON = {
  pending: CircleIcon,
  running: CircleDotIcon,
  completed: CircleCheckIcon,
} as const;

const STEP_STATUS_LABEL = {
  pending: msg({ context: "task step that has not started" })`Pending`,
  running: msg("In progress"),
  completed: msg("Done"),
} satisfies Record<
  OrchestrationV2PlanStep["status"],
  Parameters<ReturnType<typeof useMessages>>[0]
>;

/** The thread's ODD feature tasks, or else the agent's latest todo list. */
export function ThreadTasksPanel({
  steps,
  source,
}: {
  steps: ReadonlyArray<OrchestrationV2PlanStep>;
  source: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const done = steps.filter((step) => step.status === "completed").length;
  return (
    <ThreadDetailsSection
      headingId="thread-details-tasks-heading"
      title={gt`Tasks`}
      actions={
        <span className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
          {source ? <span className="truncate">{source}</span> : null}
          <span className="tabular-nums">
            {done}/{steps.length}
          </span>
        </span>
      }
    >
      <ul className="m-0 max-h-64 list-none overflow-y-auto p-0">
        {steps.map((step) => {
          const Icon = STEP_ICON[step.status];
          return (
            <li key={step.id} className="flex min-w-0 items-start gap-2.5 px-2.5 py-1">
              <Icon
                role="img"
                aria-label={m(STEP_STATUS_LABEL[step.status])}
                className={cn(
                  "mt-px size-3.5 shrink-0",
                  step.status === "completed"
                    ? "text-success"
                    : step.status === "running"
                      ? "text-info"
                      : "text-muted-foreground",
                )}
              />
              <span
                className={cn(
                  "min-w-0 flex-1 text-xs leading-4 break-words",
                  step.status === "completed"
                    ? "text-muted-foreground line-through"
                    : step.status === "running"
                      ? "font-medium text-foreground"
                      : "text-foreground/80",
                )}
              >
                {step.text}
              </span>
            </li>
          );
        })}
      </ul>
    </ThreadDetailsSection>
  );
}
