import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { NativeFs } from "../../native/native-fs";
import { create_agent_skill_display_descriptions } from "../../shared/agent";
import { AppPathService } from "../app/app-path-service";
import {
  format_agent_skills_for_system_prompt,
  type AgentSkillCache,
  scan_agent_skill_source,
  select_agent_skills,
} from "./agent-skills";

/** 将内置和用户技能目录都限定在用例的临时目录中。 */
function create_paths(app_root: string): AppPathService {
  return new AppPathService({
    appRoot: app_root,
    builtinRoot: path.join(app_root, "builtin"),
    env: {},
    platform: "win32",
  });
}

/** 按用例指定的目录结构写入技能正文或展示设置。 */
function write_skill(file_path: string, content: string): void {
  fs.mkdirSync(path.dirname(file_path), { recursive: true });
  fs.writeFileSync(file_path, content, "utf8");
}

describe("Agent skill 加载与投影", () => {
  it("技能重排不改变模型目录，目录只包含转义后的自动调用能力", () => {
    const skills = [
      { name: "visible", description: "使用 <能力> & 规则", disableModelInvocation: false },
      { name: "manual", description: "仅手动调用", disableModelInvocation: true },
      { name: "knowledge", description: "知识", disableModelInvocation: false },
    ];
    const prompt = format_agent_skills_for_system_prompt(skills);
    expect(format_agent_skills_for_system_prompt(skills.toReversed())).toBe(prompt);
    expect(prompt).toContain("<name>visible</name>");
    expect(prompt).toContain("<name>knowledge</name>");
    expect(prompt).toContain("使用 &lt;能力&gt; &amp; 规则");
    expect(prompt).not.toContain("<location>");
    expect(prompt).not.toContain("manual");
  });

  it("递归发现并去重，跳过隐藏目录，忽略 .gitignore，目录链接限授权根内且防循环", async () => {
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
    expect(
      (await scan_agent_skill_source("user", paths, { warning })).map((s) => s.name).sort(),
    ).toEqual(["dependency", "ignored", "nested", "same"]);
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

  it("显式名称决定身份、用户覆盖内置、忽略旧目录残留，visible=false 保留完整技能", async () => {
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
    const cache: AgentSkillCache = new Map();
    const native = new NativeFs();
    const scan = () => scan_agent_skill_source("user", paths, { warning }, cache, native);
    const skills = select_agent_skills(
      [...(await scan_agent_skill_source("builtin", paths, { warning })), ...(await scan())],
      { disabled: { builtin: [], user: [] }, user_order: [] },
    );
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
    const read = vi.spyOn(native, "read_text_file_async");
    await scan();
    expect(read).not.toHaveBeenCalled();
    fs.unlinkSync(path.join(user, "shared/ui.json"));
    expect((await scan()).find((pkg) => pkg.name === "shared")?.displayDescriptions).toEqual(
      create_agent_skill_display_descriptions("用户"),
    );
  });

  it("读取、元数据、YAML 损坏与非法 ui.json 分别记录诊断并保留其它有效技能", async () => {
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
    const native = new NativeFs();
    const list = native.read_dirents_async.bind(native);
    const read = native.read_text_file_async.bind(native);
    vi.spyOn(native, "read_dirents_async").mockImplementation(async (dir) => {
      if (dir.endsWith("unscannable")) throw new Error("scan denied");
      return list(dir);
    });
    vi.spyOn(native, "read_text_file_async").mockImplementation(async (file) => {
      if (file.includes("unreadable")) throw read_error;
      return read(file);
    });
    const skills = await scan_agent_skill_source("user", paths, { warning }, new Map(), native);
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

    // 损坏的 JSON、未知字段和非法显示配置均整份回退。

    for (const ui of ["{", '{"displayDescriptions":{"xx-XX":"Unknown"}}', '{"enabled":true}']) {
      using ui_temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-ui-"));
      const ui_paths = create_paths(ui_temp.path);
      const dir = path.join(ui_paths.get_agent_builtin_skill_dir(), "invalid-ui");
      write_skill(path.join(dir, "SKILL.md"), "---\nname: invalid-ui\ndescription: 默认\n---\n");
      write_skill(path.join(dir, "ui.json"), ui);
      const ui_warn = vi.fn();
      const loaded = await scan_agent_skill_source("builtin", ui_paths, { warning: ui_warn });
      expect(loaded[0]).toMatchObject({
        visible: true,
        displayDescriptions: create_agent_skill_display_descriptions("默认"),
      });
      expect(ui_warn).toHaveBeenCalledOnce();
    }
  });
});
