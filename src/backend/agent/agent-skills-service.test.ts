import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { default_native_fs } from "../../native/native-fs";
import { agent_tool_call } from "../../test/agent-tool-fixture";
import { AppPathService } from "../app/app-path-service";
import { AppSettingService } from "../app/app-setting-service";
import { GlobalOperationGate, ProjectOperationGate } from "../runtime-operation-gate";
import { AgentSkillsService } from "./agent-skills-service";
import { create_agent_read_skill_tool } from "./tools/read-skill";

function fixture() {
  const root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skills-mgmt-"));
  const paths = new AppPathService({
    appRoot: root.path,
    builtinRoot: path.join(root.path, "builtin"),
    env: {},
    platform: "win32",
  });
  fs.mkdirSync(path.dirname(paths.get_config_path()), { recursive: true });
  const publish = vi.fn();
  const settings = new AppSettingService(paths, "ZH", { publish });
  const global_gate = new GlobalOperationGate(undefined, () => !gate.get_snapshot().agent);
  const gate = new ProjectOperationGate((owner) => global_gate.check_project(owner));
  const service = new AgentSkillsService(paths, settings, { warning: vi.fn() }, global_gate);
  return {
    [Symbol.dispose]: () => root[Symbol.dispose](),
    paths,
    gate,
    settings,
    service,
    publish,
    write(
      source: "builtin" | "user",
      folder: string,
      name: string,
      ui?: { visible?: boolean; userManageable?: boolean },
    ) {
      const dir = path.join(
        source === "builtin"
          ? paths.get_agent_builtin_skill_dir()
          : paths.get_agent_user_skill_dir(),
        folder,
      );
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} desc\n---\nBody`,
      );
      if (ui) fs.writeFileSync(path.join(dir, "ui.json"), JSON.stringify(ui));
    },
  };
}

describe("技能管理", () => {
  it("目录回退名称贯通读取、保存、改名与持久化偏好，拒绝并发旧版/重名冲突并在配置失败时回滚", async () => {
    using f = fixture();
    f.write("user", "中文 Skill", "placeholder");
    const target = path.join(f.paths.get_agent_user_skill_dir(), "中文 Skill", "SKILL.md");
    const original = "---\ndescription: |\n  多行   描述\nextra: keep\n---\nBody";
    fs.writeFileSync(target, original);
    expect((await f.service.snapshot()).skills[0]?.name).toBe("中文 Skill");

    const tool = create_agent_read_skill_tool(() => f.service.get_current());
    const args = validateToolArguments(tool, {
      type: "toolCall",
      id: "r",
      name: "read_skill",
      arguments: { name: "中文 Skill" },
    });
    expect(await tool.execute(args, ...agent_tool_call("r"))).toMatchObject({
      details: { content: original },
    });

    const file = await f.service.read_file({
      source: "user",
      name: "中文 Skill",
      path: "SKILL.md",
    });
    const saved = await f.service.save_file({
      ...file.skill,
      path: file.path,
      revision: file.revision,
      document: { ...file.document!, body: "changed" },
    });
    expect(saved.text).toBe(original.replace(/Body$/, "changed"));
    await f.service.reorder({ names: ["中文 Skill"] });
    await f.service.set_enabled({ ...saved.skill, enabled: false });
    const renamed = await f.service.save_file({
      ...saved.skill,
      path: saved.path,
      revision: saved.revision,
      document: { ...saved.document!, name: " Upper_case   技能 " },
    });
    expect(renamed.skill.name).toBe("Upper_case 技能");
    expect(
      new AppSettingService(f.paths, "ZH", { publish: vi.fn() }).read_setting().agent_skills,
    ).toMatchObject({
      disabled: { user: ["Upper_case 技能"] },
      user_order: ["Upper_case 技能"],
    });

    f.write("user", "target", "different");
    fs.writeFileSync(
      path.join(f.paths.get_agent_user_skill_dir(), "中文 Skill", "note.md"),
      "init",
    );
    const note = await f.service.read_file({ ...renamed.skill, path: "note.md" });
    const settled = await Promise.allSettled(
      ["first", "second"].map((text) =>
        f.service.save_file({ ...renamed.skill, path: note.path, revision: note.revision, text }),
      ),
    );
    expect(settled[0]).toMatchObject({ status: "fulfilled" });
    expect(settled[1]).toMatchObject({
      status: "rejected",
      reason: { code: "data.revision_conflict" },
    });

    const latest = await f.service.read_file({ ...renamed.skill, path: "SKILL.md" });
    await expect(
      f.service.save_file({
        ...latest.skill,
        path: latest.path,
        revision: latest.revision,
        document: { ...latest.document!, name: "different" },
      }),
    ).rejects.toMatchObject({ code: "file.already_exists" });

    vi.spyOn(f.settings, "save_setting").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(
      f.service.save_file({
        ...latest.skill,
        path: latest.path,
        revision: latest.revision,
        document: { ...latest.document!, name: "rollback" },
      }),
    ).rejects.toMatchObject({ code: "file.io_failed" });
    expect((await f.service.read_file({ ...renamed.skill, path: "SKILL.md" })).text).toBe(
      latest.text,
    );
  });

  it("异步删除持有运行互斥、恢复同名内置并保留其它设置，删除失败按部分/完整删除正确刷新", async () => {
    using f = fixture();
    f.write("builtin", "builtin-folder", "sample");
    f.write("user", "user-folder", "sample");
    f.write("user", "other-folder", "other");
    await f.service.reorder({ names: ["sample", "other"] });
    await f.service.set_enabled({ source: "user", name: "sample", enabled: false });

    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const orig_rm = default_native_fs.remove_async.bind(default_native_fs);
    using _rm = vi
      .spyOn(default_native_fs, "remove_async")
      .mockImplementationOnce(async (...args) => {
        entered.resolve();
        await held.promise;
        await orig_rm(...args);
      });
    const deleting = f.service.delete({ source: "user", name: "sample" });
    await entered.promise;
    expect(() => f.gate.begin_runtime("agent")).toThrow(
      expect.objectContaining({ code: "runtime.busy" }),
    );
    f.settings.save_setting({ ...f.settings.read_setting(), request_timeout: 42 });
    held.resolve();
    await deleting;
    expect(f.settings.read_setting()).toMatchObject({
      request_timeout: 42,
      agent_skills: { disabled: { builtin: [], user: [] }, user_order: ["other"] },
    });
    expect(f.service.get_current().find((s) => s.name === "sample")?.filePath).toContain(
      "builtin-folder",
    );
    await expect(f.service.delete({ source: "builtin", name: "sample" })).rejects.toMatchObject({
      code: "request.validation_failed",
    });

    // 删除失败（未删 / 部分删主文件 / 偏好写失败）各自正确刷新。
    vi.spyOn(default_native_fs, "remove_async").mockRejectedValueOnce(new Error("Locked"));
    await expect(f.service.delete({ source: "user", name: "other" })).rejects.toMatchObject({
      code: "file.io_failed",
    });
    expect(f.service.get_current().map((s) => s.name)).toContain("other");

    vi.spyOn(default_native_fs, "remove_async").mockImplementationOnce(async (root) => {
      fs.unlinkSync(path.join(root, "SKILL.md"));
      throw Object.assign(new Error("blocked"), { code: "EPERM" });
    });
    await expect(f.service.delete({ source: "user", name: "other" })).rejects.toMatchObject({
      code: "file.io_failed",
    });
    expect(f.service.get_current().map((s) => s.name)).not.toContain("other");

    f.write("user", "third", "third");
    await f.service.refresh();
    vi.spyOn(f.settings, "save_setting").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(f.service.delete({ source: "user", name: "third" })).rejects.toMatchObject({
      code: "file.io_failed",
    });
    expect(f.service.get_current().map((s) => s.name)).not.toContain("third");
  });

  it("运行期拒绝修改且读取可用、内置只读，目录链接作用于真实存储", async () => {
    using f = fixture();
    f.write("builtin", "built", "built");
    f.write("user", "sample", "sample");
    const entry = f.paths.get_agent_user_skill_dir();
    const storage = path.join(f.paths.get_app_root(), "skill-storage");
    fs.renameSync(entry, storage);
    fs.symlinkSync(storage, entry, "junction");

    const skill = { source: "user", name: "sample" };
    const built = { source: "builtin", name: "built" };
    const file = await f.service.read_file({ ...skill, path: "SKILL.md" });
    const built_file = await f.service.read_file({ ...built, path: "SKILL.md" });
    await expect(
      f.service.save_file({
        ...built,
        path: built_file.path,
        revision: built_file.revision,
        document: { ...built_file.document!, body: "x" },
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    await expect(
      f.service.change_file({ ...built, operation: "create_file", path: "n.md" }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });

    const lease = f.gate.begin_runtime("agent");
    for (const cmd of [
      () => f.service.set_enabled({ ...skill, enabled: false }),
      () => f.service.reorder({ names: ["sample"] }),
      () => f.service.delete(skill),
      () =>
        f.service.save_file({
          ...skill,
          path: file.path,
          revision: file.revision,
          document: { ...file.document!, body: "c" },
        }),
      () => f.service.change_file({ ...skill, operation: "create_file", path: "n.md" }),
    ]) {
      await expect(cmd()).rejects.toMatchObject({ code: "runtime.busy" });
    }
    expect((await f.service.read_file({ ...skill, path: "SKILL.md" })).text).toBe(file.text);
    f.gate.finish_runtime(lease);

    await f.service.change_file({ ...skill, operation: "create_file", path: "note.md" });
    const note = await f.service.read_file({ ...skill, path: "note.md" });
    await f.service.save_file({
      ...skill,
      path: note.path,
      revision: note.revision,
      text: "Saved\n",
    });
    expect(fs.readFileSync(path.join(storage, "sample/note.md"), "utf8")).toBe("Saved\n");
    expect(fs.lstatSync(entry).isSymbolicLink()).toBe(true);
  });

  it("来源开关与回退、隐藏技能与不可管理内置包隔离、非法重排与保存失败回滚", async () => {
    using f = fixture();
    f.write("builtin", "shared", "shared");
    f.write("user", "shared", "shared");
    f.write("user", "alpha", "alpha");
    f.write("user", "hidden-user", "hidden-user", { visible: false });
    const guide = "runtime-guide";
    f.write("builtin", guide, guide, { visible: false, userManageable: false });
    f.settings.save_setting({
      ...f.settings.read_setting(),
      agent_skills: { disabled: { builtin: [guide], user: [] }, user_order: [] },
    });

    await f.service.snapshot();
    const user_path = path
      .join(f.paths.get_agent_user_skill_dir(), "shared", "SKILL.md")
      .replaceAll("\\", "/");
    const builtin_path = path
      .join(f.paths.get_agent_builtin_skill_dir(), "shared", "SKILL.md")
      .replaceAll("\\", "/");
    expect(f.service.get_current().find((s) => s.name === "shared")?.filePath).toBe(user_path);
    await f.service.set_enabled({ source: "user", name: "shared", enabled: false });
    expect(f.service.get_current().find((s) => s.name === "shared")?.filePath).toBe(builtin_path);
    await f.service.set_enabled({ source: "user", name: "shared", enabled: true });

    await f.service.reorder({ names: ["hidden-user", "alpha", "shared"] });
    expect((await f.service.read_reference_skills()).map((s) => s.name)).toEqual([
      "alpha",
      "shared",
    ]);
    await expect(f.service.reorder({ names: ["alpha", "alpha"] })).rejects.toMatchObject({
      code: "request.validation_failed",
    });

    // 不可管理内置包忽略停用偏好且不可管理，但运行时工具仍可读。
    await expect(f.service.tree({ source: "builtin", name: guide })).rejects.toMatchObject({
      code: "file.not_found",
    });
    await expect(
      f.service.set_enabled({ source: "builtin", name: guide, enabled: false }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });
    const tool = create_agent_read_skill_tool(() => f.service.get_current());
    const base_url = pathToFileURL(
      path.join(f.paths.get_agent_builtin_skill_dir(), guide) + path.sep,
    ).href;
    await expect(tool.execute({ name: guide }, ...agent_tool_call("r"))).resolves.toMatchObject({
      details: { name: guide, base_url },
    });

    f.publish.mockClear();
    vi.spyOn(f.settings, "save_setting").mockImplementationOnce(() => {
      throw new Error("write fail");
    });
    await expect(
      f.service.set_enabled({ source: "user", name: "alpha", enabled: false }),
    ).rejects.toMatchObject({ code: "file.io_failed" });
    expect(f.publish).not.toHaveBeenCalled();
  });
});
