import { expect, it } from "vitest";
import { format_agent_translation_request } from "./agent-input-steps";
import { find_agent_reference_ranges } from "./agent-reference";
import { create_text_resolver } from "./i18n";

it("替换预填选区与直接传入路径生成相同指令，路径中的引号不能插入额外引用", () => {
  const t = create_text_resolver("en-US");
  const path = 'C:\\book\\a") @file("b.txt';
  const draft = format_agent_translation_request(t, []);
  const { from, to } = draft.selection!;
  const request = format_agent_translation_request(t, [path]);
  const files = find_agent_reference_ranges(request.text).filter(
    ({ reference }) => reference.kind === "file",
  );
  expect(files.map(({ reference }) => reference)).toEqual([{ kind: "file", path }]);
  expect(draft.text.slice(0, from) + files[0]!.marker + draft.text.slice(to)).toBe(request.text);
  expect(request.selection).toBeUndefined();
});
