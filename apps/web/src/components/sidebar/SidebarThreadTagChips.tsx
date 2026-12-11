import { useGT } from "gt-react";

import type { ThreadTagChips } from "../threadTags.logic";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const THREAD_TAG_LINE_HEIGHT_PX = 20;

export function SidebarThreadTagChips(props: { chips: ThreadTagChips }) {
  const gt = useGT();
  const { chips } = props;
  return (
    <div className="mt-1 flex h-4 min-w-0 items-center gap-1 overflow-hidden">
      {chips.visible.map((tag) => (
        <Badge key={tag} variant="secondary" size="sm" className="min-w-0 max-w-[16ch]" title={tag}>
          <span className="truncate">{tag}</span>
        </Badge>
      ))}
      {chips.overflow > 0 ? (
        <SharedTooltipTrigger
          render={<Badge variant="secondary" size="sm" aria-label={gt`More tags`} />}
          label={<span className="whitespace-pre-line">{chips.all}</span>}
        >
          +{chips.overflow}
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}

export function SidebarThreadTagDot(props: { chips: ThreadTagChips }) {
  const gt = useGT();
  const tags = props.chips.all.replaceAll("\n", ", ");
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={gt`Tags: ${{ tags }}`}
          className="size-1.5 shrink-0 rounded-full bg-muted-foreground"
        />
      }
      label={<span className="whitespace-pre-line">{props.chips.all}</span>}
    />
  );
}
