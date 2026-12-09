import { expect, it } from "vitest";

import { QUALITY_RULE_KINDS } from "../../../domain/quality";
import { check_typescript } from "../../../test/typescript-fixture";
import { AGENT_WORKSPACE_CONTRACT, format_agent_workspace_contract_prompt } from "./contract";

it("system 契约覆盖全部路径且声明可编译，数据集与变更路径互斥并递归冻结", () => {
  const prompt = format_agent_workspace_contract_prompt();
  expect(prompt.match(/<workspace_contract>/gu)).toHaveLength(1);
  expect(prompt.match(/<\/workspace_contract>/gu)).toHaveLength(1);
  const { datasets, changes } = AGENT_WORKSPACE_CONTRACT;
  for (const name of Object.keys(datasets)) expect(prompt).toContain(`${name}: Dataset_${name};`);
  for (const [name, operations] of Object.entries(changes)) {
    if ((QUALITY_RULE_KINDS as readonly string[]).includes(name)) {
      expect(prompt).toContain(`${name}: QualityChanges<"${name}">;`);
    } else {
      for (const op of Object.keys(operations))
        expect(prompt).toContain(`${op}: Change_${name}_${op};`);
    }
  }
  expect(prompt).not.toContain("type Change_glossary_creates");
  check_typescript([prompt.match(/```ts\n([\s\S]*?)\n```/u)![1]!]);

  const dataset_paths = new Set(Object.values(datasets).map((d) => d.path));
  const change_paths = Object.values(changes).flatMap((ops) =>
    Object.values(ops).map((e) => e.path),
  );
  expect(change_paths.every((p) => p.startsWith("changes/") && !dataset_paths.has(p))).toBe(true);
  expect(
    [
      AGENT_WORKSPACE_CONTRACT,
      datasets,
      ...Object.values(datasets),
      changes,
      ...Object.values(changes),
      ...Object.values(changes).flatMap(Object.values),
    ].every(Object.isFrozen),
  ).toBe(true);
});
