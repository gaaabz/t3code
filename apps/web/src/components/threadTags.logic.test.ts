import { describe, expect, it } from "vite-plus/test";

import { collectThreadTags, parseThreadTag, threadTagChips } from "./threadTags.logic";

describe("threadTagChips", () => {
  it("shows no chips without tags", () => {
    expect(threadTagChips(undefined)).toBeNull();
    expect(threadTagChips([])).toBeNull();
  });

  it("shows up to two chips and counts the rest", () => {
    expect(threadTagChips(["a", "b"])).toEqual({ visible: ["a", "b"], overflow: 0, all: "a\nb" });
    expect(threadTagChips(["a", "b", "c", "d"])).toEqual({
      visible: ["a", "b"],
      overflow: 2,
      all: "a\nb\nc\nd",
    });
  });
});

describe("collectThreadTags", () => {
  it("lists each tag in use once, sorted, for one environment", () => {
    const threads = [
      { environmentId: "env-a", tags: ["bloqueado", "urgente"] },
      { environmentId: "env-a", tags: ["bloqueado"] },
      { environmentId: "env-a" },
      { environmentId: "env-b", tags: ["otro"] },
    ];
    expect(collectThreadTags(threads, "env-a")).toEqual(["bloqueado", "urgente"]);
  });
});

describe("parseThreadTag", () => {
  it("trims and accepts a valid tag", () => {
    expect(parseThreadTag("  bloqueado ")).toBe("bloqueado");
  });

  it("rejects empty, multi-line and over-long input", () => {
    expect(parseThreadTag("   ")).toBeNull();
    expect(parseThreadTag("a\nb")).toBeNull();
    expect(parseThreadTag("x".repeat(65))).toBeNull();
    expect(parseThreadTag("x".repeat(64))).toBe("x".repeat(64));
  });
});
