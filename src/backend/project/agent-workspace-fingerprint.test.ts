import { expect, it } from "vitest";
import { agent_workspace_fingerprint as fingerprint } from "./agent-workspace-fingerprint";

it("区分混合宽度的码元和相邻字段边界", () => {
  expect(fingerprint(["A\u4342"])).not.toBe(fingerprint(["\u4241C"]));
  expect(fingerprint(["a", "bc"])).not.toBe(fingerprint(["ab", "c"]));
});
