import fs from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentApprovalMode } from "../../../domain/setting";
import { agent_tool_call } from "../../../test/agent-tool-fixture";
import {
  create_fixture,
  run_ws,
  read_json,
  item_fp,
  write_rows,
} from "../../../test/agent-workspace-service-fixture";
import { project_knowledge_fingerprint } from "../../project/project-knowledge";
import { AGENT_WORKSPACE_PATHS, AGENT_WORKSPACE_CHANGES } from "../workspace/paths";
import { create_agent_workspace_apply_tool } from "./workspace-apply";

it("知识投影与指纹漂移，纯知识免审批、混合提交先审批再写入", async () => {
  const f = await create_fixture();
  let mode: AgentApprovalMode = "auto";
  const approve = vi.fn(async () => {
    expect(f.write_store).not.toHaveBeenCalled();
  });
  const tool = create_agent_workspace_apply_tool({
    workspace: f.service,
    approval: { read_mode: () => mode, wait_for_decision: approve },
  });
  const apply = async () => (await tool.execute({}, ...agent_tool_call("apply"))).details;
  const read_text = () =>
    fs.readFileSync(path.join(f.workspace_root, AGENT_WORKSPACE_PATHS.knowledge), "utf8");
  f.knowledge.stored = "old";
  await run_ws(f);
  expect(
    read_json(path.join(f.workspace_root, AGENT_WORKSPACE_PATHS.projectMeta))["knowledge"],
  ).toEqual({
    fp: project_knowledge_fingerprint("old"),
  });
  expect(read_text()).toBe("old");

  f.knowledge.stored = "new";
  f.revisions.knowledge = 2;
  write_rows(f.workspace_root, AGENT_WORKSPACE_CHANGES.knowledge.updates.path, [
    { text: "stale", fp: project_knowledge_fingerprint("old") },
  ]);
  expect(await apply()).toMatchObject({
    status: "rejected",
    rejected: [{ scope: "knowledge", reason: "fp_mismatch" }],
    cleared: true,
  });
  const read_items = vi.spyOn(f.cache.items, "readItems");
  await run_ws(f);
  expect(read_text()).toBe("new");
  expect(read_items).not.toHaveBeenCalled();

  write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.knowledge.updates.path, [
    { text: "dec", fp: project_knowledge_fingerprint("new") },
  ]);
  write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
    { item_id: 1, fp: item_fp(f.active_path(), 1), dst: f.items[0]!.dst },
  ]);
  mode = "manual";
  expect(await apply()).toMatchObject({
    status: "applied",
    applied: { knowledge: { updated: 1 } },
    cleared: true,
  });
  expect(approve).not.toHaveBeenCalled();

  f.write_store.mockClear();
  f.knowledge.stored = "dec";
  f.revisions.knowledge = 3;
  await run_ws(f);
  write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.knowledge.updates.path, [
    { text: "mix", fp: project_knowledge_fingerprint("dec") },
  ]);
  write_rows(f.active_path(), AGENT_WORKSPACE_CHANGES.items.updates.path, [
    { item_id: 1, fp: item_fp(f.active_path(), 1), dst: "译文" },
  ]);
  expect(await apply()).toMatchObject({
    status: "applied",
    applied: { knowledge: { updated: 1 }, items: { updated: 1 } },
  });
  expect(approve).toHaveBeenCalledExactlyOnceWith(
    "apply",
    expect.objectContaining({ knowledge: 1, items: 1 }),
    undefined,
  );
});
