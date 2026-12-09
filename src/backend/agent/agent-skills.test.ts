import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { default_native_fs } from "../../native/native-fs";
import { create_agent_skill_display_descriptions } from "../../shared/agent";
import { AppPathService } from "../app/app-path-service";
import { format_agent_skills_for_system_prompt, load_agent_skills } from "./agent-skills";

function create_paths(app_root: string): AppPathService {
  return new AppPathService({
    appRoot: app_root,
    builtinRoot: path.join(app_root, "builtin"),
    env: {},
    platform: "win32",
  });
}

function write_skill(file_path: string, content: string): void {
  fs.mkdirSync(path.dirname(file_path), { recursive: true });
  fs.writeFileSync(file_path, content, "utf8");
}

describe("Agent skill 加载与投影", () => {
  it("系统清单投影全部自动能力并转义 XML，不受 UI 可见性影响", () => {
    const prompt = format_agent_skills_for_system_prompt([
      { name: "visible", description: "使用 <能力> & 规则", disableModelInvocation: false },
      { name: "manual", description: "仅手动调用", disableModelInvocation: true },
      { name: "knowledge", description: "UI 隐藏知识", disableModelInvocation: false },
    ]);
    expect(prompt).toContain("<name>visible</name>");
    expect(prompt).toContain("<name>knowledge</name>");
    expect(prompt).toContain("使用 &lt;能力&gt; &amp; 规则");
    expect(prompt).not.toContain("<location>");
    expect(prompt).not.toContain("manual");
  });

  it("递归发现并去重，跳过隐藏目录，忽略 .gitignore，目录链接限授权根内且防循环", () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-discovery-"));
    const paths = create_paths(temp.path);
    const root = paths.get_agent_user_skill_dir();
    const write = (folder: string, name: string) =>
      write_skill(
        path.join(root, folder, "SKILL.md"),
        `---\nname: ${name}\ndescription: valid\n---\n`,
      );
    write("a-folder", "same");
    write("b-folder", "same");
    write("a-folder/references/nested", "nested");
    write("ignored", "ignored");
    write(".hidden", "hidden");
    write("node_modules/pkg", "dependency");
    write_skill(path.join(root, ".gitignore"), "ignored/\n");
    write_skill(path.join(root, "loose.md"), "---\nname: [broken\n---\n");
    write_skill(
      path.join(temp.path, "outside", "SKILL.md"),
      "---\nname: outside\ndescription: v\n---\n",
    );
    fs.symlinkSync(path.join(root, "a-folder"), path.join(root, "alias"), "junction");
    fs.symlinkSync(root, path.join(root, "a-folder", "loop"), "junction");
    fs.symlinkSync(path.join(temp.path, "outside"), path.join(root, "external"), "junction");

    const warning = vi.fn();
    expect(load_agent_skills(paths, { warning }).map((s) => s.name)).toEqual([
      "dependency",
      "ignored",
      "nested",
      "same",
    ]);
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        source: "agent",
        context: {
          name: "same",
          selected: path.join(root, "a-folder", "SKILL.md"),
          path: path.join(root, "b-folder", "SKILL.md"),
        },
      }),
    );
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        context: { path: path.join(root, "external"), phase: "discovery" },
      }),
    );
  });

  it("显式名称决定身份、用户覆盖内置、忽略旧目录残留，visible=false 保留完整技能", () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-override-"));
    const paths = create_paths(temp.path);
    const builtin = paths.get_agent_builtin_skill_dir();
    const user = paths.get_agent_user_skill_dir();
    write_skill(
      path.join(temp.path, "resource/agent/skill/legacy/SKILL.md"),
      "---\nname: legacy\ndescription: 旧\n---\n",
    );
    write_skill(
      path.join(builtin, "shared/SKILL.md"),
      "---\nname: shared\ndescription: 内置\n---\n",
    );
    write_skill(path.join(builtin, "shared/ui.json"), '{"order":100}');
    write_skill(path.join(user, "shared/SKILL.md"), "---\nname: shared\ndescription: 用户\n---\n");
    write_skill(
      path.join(user, "shared/ui.json"),
      '{"order":200,"displayDescriptions":{"en-US":"User"}}',
    );
    write_skill(
      path.join(builtin, "hidden/SKILL.md"),
      "---\nname: hidden\ndescription: 内部\n---\n",
    );
    write_skill(path.join(builtin, "hidden/ui.json"), '{"visible":false}');
    write_skill(
      path.join(user, "folder-name/SKILL.md"),
      "---\nname: other-name\ndescription: 独立\ndisable-model-invocation: true\n---\n",
    );

    const warning = vi.fn();
    const skills = load_agent_skills(paths, { warning });
    expect(warning).not.toHaveBeenCalled();
    expect(skills).toMatchObject([
      {
        name: "hidden",
        visible: false,
        displayDescriptions: create_agent_skill_display_descriptions("内部"),
      },
      { name: "other-name", disableModelInvocation: true },
      {
        name: "shared",
        description: "用户",
        order: 200,
        filePath: path.join(user, "shared", "SKILL.md").replaceAll("\\", "/"),
        displayDescriptions: expect.objectContaining({ "en-US": "User" }),
      },
    ]);
  });

  it("读取、元数据、YAML 损坏与非法 ui.json 分别记录诊断并保留其它有效技能", () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-diag-"));
    const paths = create_paths(temp.path);
    const root = paths.get_agent_user_skill_dir();
    write_skill(path.join(root, "bad/SKILL.md"), "---\nname: Invalid\ndescription: ''\n---\n");
    write_skill(path.join(root, "broken/SKILL.md"), "---\nname: a\nextra: [broken\n---\n");
    write_skill(path.join(root, "missing/SKILL.md"), "---\ndescription: valid\n---\n");
    for (const name of ["good", "unreadable", "unscannable"]) {
      write_skill(
        path.join(root, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: valid\n---\n`,
      );
    }
    const warning = vi.fn();
    const read_error = new Error("read denied");
    const skills = load_agent_skills(paths, { warning }, undefined, {
      real_path: default_native_fs.real_path.bind(default_native_fs),
      stat: default_native_fs.stat.bind(default_native_fs),
      read_dirents(dir) {
        if (dir.endsWith("unscannable")) throw new Error("scan denied");
        return default_native_fs.read_dirents(dir);
      },
      read_text_file(file) {
        if (file.includes("unreadable")) throw read_error;
        if (file === path.join(root, "good", "ui.json")) throw new Error("display read denied");
        return default_native_fs.read_text_file(file);
      },
    });
    expect(skills.map((s) => s.name)).toEqual(["good", "missing"]);
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        error: expect.objectContaining({ code: "file.invalid_structure" }),
      }),
    );
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error: read_error }),
    );

    // 各类非法 ui.json 均整份回退并记录诊断。
    for (const ui of [
      "{",
      '{"displayDescriptions":{"xx-XX":"Unknown"}}',
      '{"visible":"false"}',
      '{"order":-1}',
      '{"order":1.5}',
      '{"enabled":true}',
    ]) {
      using ui_temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-ui-"));
      const ui_paths = create_paths(ui_temp.path);
      const dir = path.join(ui_paths.get_agent_builtin_skill_dir(), "invalid-ui");
      write_skill(path.join(dir, "SKILL.md"), "---\nname: invalid-ui\ndescription: 默认\n---\n");
      write_skill(path.join(dir, "ui.json"), ui);
      const ui_warn = vi.fn();
      const loaded = load_agent_skills(ui_paths, { warning: ui_warn });
      expect(loaded[0]).toMatchObject({
        visible: true,
        displayDescriptions: create_agent_skill_display_descriptions("默认"),
      });
      expect(ui_warn).toHaveBeenCalledOnce();
    }
  });
});
