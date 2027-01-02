import { expect, it } from "vitest";
import { GlobalOperationGate, ProjectOperationGate } from "./runtime-operation-gate";

it("工程内 Agent、重置与批量翻译互斥，跨工程及全局模型测试可并发", async () => {
  const global_gate = new GlobalOperationGate(() => !first.busy);
  const first = new ProjectOperationGate((owner) => global_gate.check_project(owner));
  const second = new ProjectOperationGate();

  const agent = first.begin_runtime("agent");
  const test_lease = global_gate.begin_runtime("model_test");
  expect(global_gate.modelTest).toBe(true);
  expect(() => first.begin_runtime("agent")).toThrow(
    expect.objectContaining({ code: "runtime.busy" }),
  );
  const other = second.begin_runtime("agent");
  await expect(first.run_agent_project_write(() => "applied")).resolves.toBe("applied");

  const batch = first.begin_runtime("batch_translation");
  await expect(first.run_project_write(() => {})).rejects.toMatchObject({ code: "runtime.busy" });
  expect(() => first.begin_runtime("agent_reset")).toThrow(
    expect.objectContaining({ code: "runtime.busy" }),
  );
  first.finish_runtime(batch);
  first.finish_runtime(agent);
  global_gate.finish_runtime(test_lease);
  expect(first.get_snapshot().agent).toBe(false);
  expect(second.get_snapshot().agent).toBe(true);
  second.finish_runtime(other);

  const reset = first.begin_runtime("agent_reset");
  expect(() => first.begin_runtime("batch_translation")).toThrow(
    expect.objectContaining({ code: "runtime.busy" }),
  );
  await expect(first.run_project_write(() => {})).rejects.toMatchObject({ code: "runtime.busy" });
  first.finish_runtime(reset);
  await expect(first.run_project_write(() => "ok")).resolves.toBe("ok");
});

it("关闭取消在途工程写入并等其收尾，之后拒绝新写入", async () => {
  const gate = new ProjectOperationGate();
  const finished = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const write = gate.run_project_write(async (signal) => {
    signal.addEventListener("abort", () => cancelled.resolve());
    await finished.promise;
  });
  const closing = gate.stop_project_writes();
  await cancelled.promise;
  expect(gate.get_snapshot().projectWrite).toBe(true);
  finished.resolve();
  await Promise.all([write, closing]);
  expect(gate.busy).toBe(false);
  await expect(gate.run_project_write(() => {})).rejects.toMatchObject({
    code: "runtime.disposed",
  });
});

it("主代理受控系统设定写入不要求 Agent 空闲，但与 UI 技能写入互斥", async () => {
  const first = new ProjectOperationGate();
  const global_gate = new GlobalOperationGate(undefined, () => !first.get_snapshot().agent);
  const lease = first.begin_runtime("agent");

  await expect(global_gate.run_skill_write(() => "ui")).rejects.toMatchObject({
    code: "runtime.busy",
  });
  await expect(
    global_gate.run_skill_write(() => "agent", { allowWhileAgentRunning: true }),
  ).resolves.toBe("agent");

  const hold = Promise.withResolvers<void>();
  const active = global_gate.run_skill_write(() => hold.promise, { allowWhileAgentRunning: true });
  await expect(
    global_gate.run_skill_write(() => "nested", { allowWhileAgentRunning: true }),
  ).rejects.toMatchObject({
    code: "runtime.busy",
  });
  first.finish_runtime(lease);
  await expect(global_gate.run_skill_write(() => "ui")).rejects.toMatchObject({
    code: "runtime.busy",
  });
  hold.resolve();
  await active;
  await expect(global_gate.run_skill_write(() => "ui")).resolves.toBe("ui");
});
