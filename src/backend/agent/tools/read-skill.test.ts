import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { create_agent_skill_display_descriptions } from "../../../shared/agent";
import { agent_tool_call } from "../../../test/agent-tool-fixture";
import type { AgentSkillDefinition } from "../agent-skills";
import { create_agent_read_skill_tool } from "./read-skill";

function write_file(file_path: string, content: string): void {
  fs.mkdirSync(path.dirname(file_path), { recursive: true });
  fs.writeFileSync(file_path, content, "utf8");
}

function write_skill(root: string, name: string, body: string): string {
  const file_path = path.join(root, name, "SKILL.md");
  write_file(file_path, `---\nname: ${name}\ndescription: ${name} 描述\n---\n\n${body}`);
  return file_path;
}

function create_fixture(source: "user" | "builtin", name: string, body: string) {
  const disposable = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-skill-read-"));
  const user_root = path.join(disposable.path, "user");
  const builtin_root = path.join(disposable.path, "builtin");
  fs.mkdirSync(user_root, { recursive: true });
  fs.mkdirSync(builtin_root, { recursive: true });
  const skill_path = write_skill(source === "user" ? user_root : builtin_root, name, body);
  const catalog: { skills: readonly AgentSkillDefinition[] } = {
    skills: [
      {
        name,
        source,
        description: `${name} 描述`,
        filePath: skill_path.replaceAll("\\", "/"),
        visible: true,
        displayDescriptions: create_agent_skill_display_descriptions(`${name} 描述`),
        disableModelInvocation: false,
      },
    ],
  };
  return {
    [Symbol.dispose]: () => disposable[Symbol.dispose](),
    user_root,
    builtin_root,
    tool: create_agent_read_skill_tool(() => catalog.skills),
    catalog,
  };
}

describe("Agent 技能读取工具", () => {
  it("读取默认正文、相对文件与磁盘更新，目录替换后切换技能并区分来源与缺失状态", async () => {
    using f = create_fixture("builtin", "shared", "内置正文");
    write_file(path.join(f.builtin_root, "shared", "references", "guide.md"), "参考正文");
    write_skill(f.user_root, "shared", "未选中用户正文");
    expect(f.tool.executionMode).toBe("parallel");

    const main_result = await f.tool.execute({ name: "shared" }, ...agent_tool_call("r"));
    expect(main_result.details).toEqual({
      name: "shared",
      path: "SKILL.md",
      source: "builtin",
      content: expect.stringContaining("内置正文"),
    });
    await expect(
      f.tool.execute({ name: "shared", path: "references/guide.md" }, ...agent_tool_call("r")),
    ).resolves.toMatchObject({
      details: {
        name: "shared",
        path: "references/guide.md",
        source: "builtin",
        content: "参考正文",
      },
    });

    write_skill(f.builtin_root, "shared", "磁盘更新正文");
    await expect(
      f.tool.execute({ name: "shared" }, ...agent_tool_call("r")),
    ).resolves.toMatchObject({
      details: { content: expect.stringContaining("磁盘更新正文") },
    });
    fs.unlinkSync(path.join(f.builtin_root, "shared", "SKILL.md"));
    await expect(f.tool.execute({ name: "shared" }, ...agent_tool_call("r"))).rejects.toMatchObject(
      {
        details: { code: "skill.resource_not_found" },
      },
    );

    // 集合替换后按新集合查找，旧名称报不可用。
    const filePath = write_skill(f.user_root, "new-skill", "用户新正文");
    f.catalog.skills = [{ ...f.catalog.skills[0]!, name: "new-skill", source: "user", filePath }];
    await expect(
      f.tool.execute({ name: "new-skill" }, ...agent_tool_call("r")),
    ).resolves.toMatchObject({
      details: { source: "user", content: expect.stringContaining("用户新正文") },
    });
    await expect(f.tool.execute({ name: "shared" }, ...agent_tool_call("r"))).rejects.toMatchObject(
      {
        details: { code: "skill.unavailable" },
      },
    );
  });

  it("拒绝非法路径并区分技能不可用与包内资源缺失", async () => {
    using f = create_fixture("user", "shared", "正文");
    for (const bad of [
      ".",
      "../secret.md",
      "nested/../../secret.md",
      "nested\\secret.md",
      "C:/secret.md",
      "nested/C:secret.md",
      "/secret.md",
    ]) {
      await expect(
        f.tool.execute({ name: "shared", path: bad }, ...agent_tool_call("r")),
      ).rejects.toMatchObject({ details: { code: "skill.resource_path_invalid", path: bad } });
    }
    await expect(
      f.tool.execute({ name: "unknown" }, ...agent_tool_call("r")),
    ).rejects.toMatchObject({
      details: { code: "skill.unavailable", name: "unknown", path: "SKILL.md" },
    });
    await expect(
      f.tool.execute({ name: "shared", path: "missing.md" }, ...agent_tool_call("r")),
    ).rejects.toMatchObject({
      details: { code: "skill.resource_not_found", name: "shared", path: "missing.md" },
    });
  });
});
