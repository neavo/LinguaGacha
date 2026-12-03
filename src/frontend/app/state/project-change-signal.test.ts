import { expect, it } from "vitest";
import { resolveProjectChangeSeqForSections } from "./project-change-signal";

it("按关注分区选择最新变化，忽略其他分区的后续操作", () => {
  const signal = {
    seq: 7,
    reason: "test",
    updated_sections: ["prompts" as const],
    results: [],
    sectionSeqs: { files: 3, items: 5, prompts: 7 },
  };
  expect(resolveProjectChangeSeqForSections(signal, ["files", "items"])).toBe(5);
  expect(resolveProjectChangeSeqForSections(signal, ["quality"])).toBe(0);
});
