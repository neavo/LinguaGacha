import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import { GlobalOperationGate, ProjectOperationGate } from "../runtime-operation-gate";
import { AgentSystemSkillService } from "./agent-system-skill-service";

/** 使用临时应用配置与自有默认正文，验证真实持久化边界。 */
function fixture() {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-system-skill-"));
  const paths = new AppPathService({
    appRoot: root.path,
    builtinRoot: path.join(root.path, "builtin"),
    env: {},
  });
  const default_path = path.join(
    path.dirname(paths.get_agent_system_prompt_path()),
    "personality.md",
  );
  fs.mkdirSync(path.dirname(default_path), { recursive: true });
  fs.writeFileSync(default_path, "Default role");
  const publish = vi.fn();
  const settings = new AppSettingService(paths, "ZH", { publish });
  const global_gate = new GlobalOperationGate(undefined, () => !gate.get_snapshot().agent);
  const gate = new ProjectOperationGate((owner) => global_gate.check_project(owner));
  const service = new AgentSystemSkillService(paths, settings, global_gate);
  return {
    [Symbol.dispose]: () => root[Symbol.dispose](),
    paths,
    settings,
    publish,
    gate,
    global_gate,
    service,
    default_path,
  };
}

describe("应用级系统设定配置", () => {
  it("角色设定与自定义指令各自独立持久化，默认值、空正文和重置语义清晰", async () => {
    using f = fixture();
    const initial = f.service.read("personality");
    expect(initial.body).toBe("Default role");
    expect(f.settings.read_setting().agent_personality).toBeNull();
    fs.writeFileSync(f.default_path, "Updated role");
    const updated = f.service.read("personality");
    expect(updated.body).toBe("Updated role");
    const saved = await f.service.save("personality", {
      revision: updated.revision,
      body: updated.body,
    });
    expect(new AppSettingService(f.paths).read_setting().agent_personality).toBe(updated.body);
    fs.writeFileSync(f.default_path, "Updated default role");
    expect(f.service.read("personality").body).toBe(updated.body);
    const empty = await f.service.save("personality", { revision: saved.revision, body: "" });
    expect(empty.body).toBe("");
    expect(new AppSettingService(f.paths).read_setting().agent_personality).toBe("");
    const reset = await f.service.save("personality", { revision: empty.revision, body: null });
    expect(reset.body).toBe("Updated default role");
    expect(new AppSettingService(f.paths).read_setting().agent_personality).toBeNull();

    const initial_instruction = f.service.read("instruction");
    expect(initial_instruction.body).toBe("");
    expect(f.settings.read_setting().agent_instruction).toBeNull();
    const saved_instruction = await f.service.save("instruction", {
      revision: initial_instruction.revision,
      body: "- 禁止自动创建 lg-* 技能",
    });
    expect(saved_instruction.body).toBe("- 禁止自动创建 lg-* 技能");
    expect(new AppSettingService(f.paths).read_setting().agent_instruction).toBe(
      "- 禁止自动创建 lg-* 技能",
    );
    expect(f.service.read("personality").body).toBe("Updated default role");
    const reset_instruction = await f.service.save("instruction", {
      revision: saved_instruction.revision,
      body: null,
    });
    expect(reset_instruction.body).toBe("");
    expect(new AppSettingService(f.paths).read_setting().agent_instruction).toBeNull();
  });

  it("运行期间拒绝写入，旧版本与无效载荷不能覆盖当前配置", async () => {
    using f = fixture();
    const initial = f.service.read("instruction");
    const lease = f.gate.begin_runtime("agent");
    await expect(
      f.service.save("instruction", { revision: initial.revision, body: "changed" }),
    ).rejects.toMatchObject({ code: "runtime.busy" });
    expect(f.service.read("instruction")).toEqual(initial);
    f.gate.finish_runtime(lease);
    await f.service.save("instruction", { revision: initial.revision, body: "saved" });
    await expect(
      f.service.save("instruction", { revision: initial.revision, body: "stale" }),
    ).rejects.toMatchObject({ code: "data.revision_conflict" });
    await expect(
      f.service.save("instruction", { revision: initial.revision, body: 1 }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    expect(f.service.read("instruction").body).toBe("saved");
  });

  it("主代理受控写入允许运行中执行，区分人设空串与重置，指令空白归一且未变短路", async () => {
    using f = fixture();
    const save_spy = vi.spyOn(f.settings, "save_setting");
    const lease = f.gate.begin_runtime("agent");

    // 初始均为 null，写入 null 短路不写盘不广播。
    await f.service.write_from_agent("personality", null);
    await f.service.write_from_agent("instruction", "  \n\t ");
    expect(save_spy).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();

    // 人设：覆盖 -> 显式清空 "" -> 重复 "" 短路 -> null 恢复默认。
    await f.service.write_from_agent("personality", "Tsundere");
    expect(f.service.read("personality").body).toBe("Tsundere");
    expect(f.publish).toHaveBeenLastCalledWith(
      "settings.changed",
      expect.objectContaining({ keys: ["agent_personality"] }),
    );
    await f.service.write_from_agent("personality", "");
    expect(f.service.read("personality").body).toBe("");
    expect(new AppSettingService(f.paths).read_setting().agent_personality).toBe("");
    save_spy.mockClear();
    f.publish.mockClear();
    await f.service.write_from_agent("personality", "");
    expect(save_spy).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
    await f.service.write_from_agent("personality", null);
    expect(f.service.read("personality").body).toBe("Default role");
    expect(new AppSettingService(f.paths).read_setting().agent_personality).toBeNull();

    // 指令：非空写入 -> 空白统一落为 null -> 再次 null 短路。
    await f.service.write_from_agent("instruction", "- 始终使用简体中文");
    expect(new AppSettingService(f.paths).read_setting().agent_instruction).toBe(
      "- 始终使用简体中文",
    );
    await f.service.write_from_agent("instruction", "   ");
    expect(new AppSettingService(f.paths).read_setting().agent_instruction).toBeNull();
    save_spy.mockClear();
    await f.service.write_from_agent("instruction", null);
    expect(save_spy).not.toHaveBeenCalled();
    f.gate.finish_runtime(lease);
  });
});
