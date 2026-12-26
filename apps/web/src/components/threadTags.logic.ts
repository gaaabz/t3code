import { ThreadTag } from "@t3tools/contracts/threadTags";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const MAX_VISIBLE_THREAD_TAG_CHIPS = 2;

export interface ThreadTagChips {
  readonly visible: ReadonlyArray<string>;
  readonly overflow: number;
  readonly all: string;
}

export function threadTagChips(tags: ReadonlyArray<string> | undefined): ThreadTagChips | null {
  if (tags === undefined || tags.length === 0) return null;
  return {
    visible: tags.slice(0, MAX_VISIBLE_THREAD_TAG_CHIPS),
    overflow: Math.max(0, tags.length - MAX_VISIBLE_THREAD_TAG_CHIPS),
    all: tags.join("\n"),
  };
}

export function collectThreadTags(
  threads: ReadonlyArray<{
    readonly environmentId: string;
    readonly tags?: ReadonlyArray<string> | undefined;
  }>,
  environmentId: string,
): ReadonlyArray<string> {
  const tags = new Set<string>();
  for (const thread of threads) {
    if (thread.environmentId !== environmentId) continue;
    for (const tag of thread.tags ?? []) tags.add(tag);
  }
  return [...tags].toSorted((a, b) => a.localeCompare(b));
}

const decodeThreadTag = Schema.decodeUnknownOption(ThreadTag);

export function parseThreadTag(input: string): string | null {
  return Option.getOrNull(decodeThreadTag(input));
}
