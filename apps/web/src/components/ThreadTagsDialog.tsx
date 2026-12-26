import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { TagIcon } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";

import { useQuietThreadShells, useThreadShell } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { collectThreadTags, parseThreadTag } from "./threadTags.logic";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";

const useRequest = create<{ threadRef: ScopedThreadRef | null }>(() => ({ threadRef: null }));

export function openThreadTagsDialog(threadRef: ScopedThreadRef) {
  useRequest.setState({ threadRef });
}

function close() {
  useRequest.setState({ threadRef: null });
}

export function ThreadTagsDialogHost() {
  const threadRef = useRequest((s) => s.threadRef);
  return threadRef ? <ThreadTagsDialog threadRef={threadRef} /> : null;
}

function ThreadTagsDialog({ threadRef }: { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const thread = useThreadShell(threadRef);
  const shells = useQuietThreadShells();
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, { reportFailure: false });
  const [draft, setDraft] = useState("");
  const current = thread?.tags ?? [];
  const known = new Set([...collectThreadTags(shells, threadRef.environmentId), ...current]);
  const options = [...known].toSorted((a, b) => a.localeCompare(b));
  const parsed = parseThreadTag(draft);

  const apply = async (tag: string, tagged: boolean) => {
    const result = await setTag({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, tag, tagged },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Failed to update tags`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          gt`Check the connection and try again.`,
      });
    }
  };

  const submit = () => {
    if (parsed === null) return;
    setDraft("");
    if (!current.includes(parsed)) void apply(parsed, true);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <TagIcon className="size-4" />
              <T>Tags</T>
            </span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Input
              aria-label={gt`Add tag`}
              autoFocus
              placeholder={gt`Add tag`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button type="submit" disabled={parsed === null}>
              <T>Add</T>
            </Button>
          </form>
          {options.length > 0 ? (
            <div className="mt-3 flex flex-col">
              {options.map((tag) => (
                <label
                  key={tag}
                  className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-sm hover:bg-accent"
                >
                  <Checkbox
                    checked={current.includes(tag)}
                    onCheckedChange={(checked) => void apply(tag, checked === true)}
                  />
                  <span className="truncate">{tag}</span>
                </label>
              ))}
            </div>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            <T>Done</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
