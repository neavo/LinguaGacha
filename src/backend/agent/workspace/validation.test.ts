import { Type } from "typebox";
import { expect, it } from "vitest";

import { describe_agent_workspace_schema_error } from "./validation";

it("按判别字段定位嵌套缺失字段并按 JSON Pointer 转义属性名", () => {
  const union = Type.Union([
    Type.Object({ kind: Type.Literal("first"), other: Type.String() }),
    Type.Object({
      kind: Type.Literal("second"),
      entries: Type.Array(Type.Object({ id: Type.String() })),
    }),
  ]);
  expect(
    describe_agent_workspace_schema_error(union, { kind: "second", entries: [{}] }),
  ).toMatchObject({ path: "/entries/0/id", message: expect.any(String) });
  expect(
    describe_agent_workspace_schema_error(Type.Object({ "a~/b": Type.String() }), {}).path,
  ).toBe("/a~0~1b");
});
