import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { create_agent_skill_display_descriptions } from "../../shared/agent";
import { AppPathService } from "../app/app-path-service";
import { default_native_fs } from "../../native/native-fs";
import { format_agent_skills_for_system_prompt, load_agent_skills } from "./agent-skills";

describe("Agent skill 模型投影", () => {
  const skills = [
    {
      name: "visible",
      description: "使用 <能力> & 规则",

      disableModelInvocation: false,
    },
    {
      name: "manual",
      description: "仅手动调用",

      disableModelInvocation: true,
    },
    {
      name: "knowledge",
      description: "UI 隐藏的模型知识",

      disableModelInvocation: false,
      visible: false,
    },
  ];

  it("系统清单投影全部自动能力且不受 UI 可见性影响", () => {
    const prompt = format_agent_skills_for_system_prompt(skills);

    expect(prompt).toContain("<name>visible</name>");
    expect(prompt).toContain("<name>knowledge</name>");
    expect(prompt).toContain("使用 &lt;能力&gt; &amp; 规则");
    expect(prompt).not.toContain("<location>");
    expect(prompt).not.toContain("manual");
  });

  it("按本地化覆盖层、en-US 覆盖层、非默认 UI 描述与根描述优先级投影目录", () => {
    const catalog = [
      {
        name: "full",
        description: "根中文 <描述>",
        disableModelInvocation: false,
        localizedDescriptions: {
          "zh-CN": "覆盖中文",
          "en-US": "Overlay <English>",
          "ja-JP": "オーバーレイ日本語",
        },
        displayDescriptions: {
          "zh-CN": "UI 中文",
          "en-US": "UI English",
          "ja-JP": "UI 日本語",
          "ko-KR": "UI 한국어",
        },
      },
      {
        name: "ui-only",
        description: "仅根目录描述",
        disableModelInvocation: false,
        displayDescriptions: {
          "zh-CN": "仅根目录描述",
          "en-US": "UI English Fallback",
          "ja-JP": "UI 日本語",
          "ko-KR": "仅根目录描述",
        },
      },
      {
        name: "root-only",
        description: "纯根描述",
        disableModelInvocation: false,
      },
    ];

    expect(format_agent_skills_for_system_prompt(catalog)).toContain(
      "<description>覆盖中文</description>",
    );
    expect(format_agent_skills_for_system_prompt(catalog, "zh-CN")).toContain(
      "<description>仅根目录描述</description>",
    );
    expect(format_agent_skills_for_system_prompt(catalog, "zh-CN")).not.toContain("UI 中文");

    const ja_prompt = format_agent_skills_for_system_prompt(catalog, "ja-JP");
    expect(ja_prompt).toContain("<description>オーバーレイ日本語</description>");
    expect(ja_prompt).toContain("<description>UI 日本語</description>");
    expect(ja_prompt).toContain("<description>纯根描述</description>");

    const ko_prompt = format_agent_skills_for_system_prompt(catalog, "ko-KR");
    expect(ko_prompt).toContain("<description>Overlay &lt;English&gt;</description>");
    expect(ko_prompt).not.toContain("UI 한국어");
    expect(ko_prompt).toContain("<description>UI English Fallback</description>");
  });
});

describe("Agent skill 加载", () => {
  it("递归发现主文件并稳定去重，隐藏目录跳过，忽略文件不影响发现", () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-discovery-"));
    const paths = create_paths(temp.path);
    const root = paths.get_agent_user_skill_dir();
    /** 在指定层级创建独立命名的测试包。 */
    const write = (folder: string, name: string) =>
      write_skill(
        path.join(root, folder, "SKILL.md"),
        `---\nname: ${name}\ndescription: valid\n---\n`,
      );
    write("a-folder", "same");
    write("b-folder", "same");
    write("a-folder/references/nested", "nested");
    write("group/common", "another");
    write("other/common", "third");
    write("ignored", "ignored");
    write("group/excluded", "excluded");
    write(".hidden", "hidden");
    write("node_modules/pkg", "dependency");
    write_skill(path.join(root, ".gitignore"), "ignored/\n");
    write_skill(path.join(root, "group", ".ignore"), "excluded/\n");
    write_skill(path.join(root, "loose.md"), "---\nname: [broken\n---\n");
    write_skill(path.join(root, "ordinary", "notes.md"), "This is not a skill.");
    write_skill(path.join(root, "ordinary", "script.js"), "console.log(1);");
    const warning = vi.fn();
    const result = load_agent_skills(paths, { warning });
    expect(result.map((skill) => skill.name)).toEqual([
      "another",
      "dependency",
      "excluded",
      "ignored",
      "nested",
      "same",
      "third",
    ]);
    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      source: "agent",
      error: expect.any(String),
      context: {
        name: "same",
        selected: path.join(root, "a-folder", "SKILL.md"),
        path: path.join(root, "b-folder", "SKILL.md"),
      },
    });
  });

  it("已发现技能的读取和元数据失败统一记录异常，保留其它技能", () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-diagnostics-"));
    const paths = create_paths(temp.path);
    const root = paths.get_agent_user_skill_dir();
    write_skill(
      path.join(root, "bad", "SKILL.md"),
      "---\nname: Invalid_Name\ndescription: ''\n---\n",
    );
    write_skill(path.join(root, "missing", "SKILL.md"), "---\ndescription: valid\n---\n");
    for (const name of ["good", "unreadable", "unscannable"])
      write_skill(
        path.join(root, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: valid\n---\n`,
      );
    const warning = vi.fn();
    const read_error = new Error("read denied");
    const skills = load_agent_skills(paths, { warning }, undefined, {
      real_path: default_native_fs.real_path.bind(default_native_fs),
      stat: default_native_fs.stat.bind(default_native_fs),
      /** 单个分支不可遍历时，其它分支仍可发现。 */
      read_dirents(directory) {
        if (directory.endsWith("unscannable")) throw new Error("scan denied");
        return default_native_fs.read_dirents(directory);
      },
      /** 分别模拟主文件和可选显示配置的读取失败。 */
      read_text_file(file) {
        if (file.includes("unreadable")) throw read_error;
        if (file === path.join(root, "good", "ui.json")) throw new Error("display read denied");
        return default_native_fs.read_text_file(file);
      },
    });
    expect(skills.map((skill) => skill.name)).toEqual(["good", "missing"]);
    expect(warning).toHaveBeenCalledWith(expect.any(String), {
      source: "agent",
      error: expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: { field: "description" },
      }),
      context: { path: path.join(root, "bad", "SKILL.md"), phase: "metadata" },
    });
    expect(warning).toHaveBeenCalledWith(expect.any(String), {
      source: "agent",
      error: read_error,
      context: { path: path.join(root, "unreadable", "SKILL.md"), phase: "metadata" },
    });
    for (const [file, message] of [
      ["unscannable", "scan denied"],
      ["good/ui.json", "display read denied"],
    ] as const) {
      expect(warning).toHaveBeenCalledWith(expect.any(String), {
        source: "agent",
        error: expect.objectContaining({ message }),
        context: {
          path: path.join(root, file),
          ...(file === "unscannable" ? { phase: "discovery" } : {}),
        },
      });
    }
  });
  it("目录链接只发现授权根内目标一次，循环和外部目标不扩大访问", () => {
    using temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-links-"));
    const paths = create_paths(temp.path);
    const root = paths.get_agent_user_skill_dir();
    write_skill(
      path.join(root, "target", "SKILL.md"),
      "---\nname: linked\ndescription: valid\n---\nbody",
    );
    write_skill(
      path.join(temp.path, "outside", "SKILL.md"),
      "---\nname: outside\ndescription: valid\n---\nbody",
    );
    fs.symlinkSync(path.join(root, "target"), path.join(root, "alias"), "junction");
    fs.symlinkSync(root, path.join(root, "target", "loop"), "junction");
    fs.symlinkSync(path.join(temp.path, "outside"), path.join(root, "external"), "junction");
    const warning = vi.fn();
    expect(load_agent_skills(paths, { warning }).map((skill) => skill.name)).toEqual(["linked"]);
    expect(warning).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        context: { path: path.join(root, "external"), phase: "discovery" },
      }),
    );
  });

  it("只扫描用户与当前内置根，不加载安装目录残留的旧版 skill", () => {
    using temp_root = fs.mkdtempDisposableSync(
      path.join(os.tmpdir(), "linguagacha-agent-skills-legacy-resource-"),
    );
    const paths = create_paths(temp_root.path);
    write_skill(
      path.join(temp_root.path, "resource", "agent", "skill", "legacy", "SKILL.md"),
      "---\nname: legacy\ndescription: 旧版能力\n---\n\n旧版正文。",
    );
    write_skill(
      path.join(paths.get_agent_builtin_skill_dir(), "current", "SKILL.md"),
      "---\nname: current\ndescription: 当前能力\n---\n\n当前正文。",
    );

    const skills = load_agent_skills(paths, { warning: vi.fn() });

    expect(skills.map((skill) => skill.name)).toEqual(["current"]);
  });

  it("显式名称决定身份，损坏主文件只记录警告", () => {
    using temp_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-agent-skills-"));
    const app_root = temp_root.path;
    const paths = create_paths(app_root);
    write_skill(
      path.join(paths.get_agent_builtin_skill_dir(), "valid", "SKILL.md"),
      "---\nname: valid\ndescription: 合法能力\n---\n\n执行合法任务。",
    );
    write_skill(
      path.join(paths.get_agent_user_skill_dir(), "broken", "SKILL.md"),
      "---\nname: valid\ndescription: valid\nextra: \n  - [broken\n---\n坏内容",
    );
    write_skill(
      path.join(paths.get_agent_user_skill_dir(), "folder-name", "SKILL.md"),
      "---\nname: other-name\ndescription: 独立名称\n---\n\n应正常加载。",
    );
    write_skill(
      path.join(paths.get_agent_user_skill_dir(), "manual", "SKILL.md"),
      "---\nname: manual\ndescription: 手动能力\ndisable-model-invocation: true\n---\n\n执行手动任务。",
    );
    const warning = vi.fn();
    const log_manager = { warning };

    expect(load_agent_skills(paths, log_manager)).toEqual([
      {
        name: "valid",
        description: "合法能力",
        visible: true,
        displayDescriptions: create_agent_skill_display_descriptions("合法能力"),

        filePath: expect.stringMatching(/\/valid\/SKILL\.md$/u),
        disableModelInvocation: false,
      },
      {
        name: "manual",
        description: "手动能力",
        visible: true,
        displayDescriptions: create_agent_skill_display_descriptions("手动能力"),

        filePath: expect.stringMatching(/\/manual\/SKILL\.md$/u),
        disableModelInvocation: true,
      },
      expect.objectContaining({
        name: "other-name",
        filePath: expect.stringMatching(/folder-name\/SKILL\.md$/),
      }),
    ]);
    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
      source: "agent",
      error: expect.objectContaining({
        code: "file.invalid_structure",
        cause: expect.objectContaining({ name: "YAMLParseError" }),
      }),
      context: {
        path: path.join(paths.get_agent_user_skill_dir(), "broken", "SKILL.md"),
        phase: "metadata",
      },
    });
  });

  it("用户有效同名技能覆盖内置技能且不产生诊断", () => {
    using temp_root = fs.mkdtempDisposableSync(
      path.join(os.tmpdir(), "linguagacha-agent-skills-override-"),
    );
    const app_root = temp_root.path;
    const paths = create_paths(app_root);
    const builtin_dir = path.join(paths.get_agent_builtin_skill_dir(), "shared");
    const user_dir = path.join(paths.get_agent_user_skill_dir(), "shared");
    write_skill(
      path.join(builtin_dir, "SKILL.md"),
      "---\nname: shared\ndescription: 内置能力\n---\n\n内置正文。",
    );
    write_skill(
      path.join(builtin_dir, "ui.json"),
      '{"order":100,"displayDescriptions":{"en-US":"Built-in skill"}}',
    );
    write_skill(
      path.join(user_dir, "SKILL.md"),
      "---\nname: shared\ndescription: 用户能力\n---\n\n用户正文。",
    );
    write_skill(
      path.join(user_dir, "ui.json"),
      '{"order":200,"displayDescriptions":{"en-US":"User skill","ja-JP":"ユーザー機能","ko-KR":"사용자 기능"}}',
    );
    const warning = vi.fn();

    expect(load_agent_skills(paths, { warning })).toEqual([
      expect.objectContaining({
        name: "shared",
        description: "用户能力",
        order: 200,
        filePath: path.join(user_dir, "SKILL.md").replaceAll("\\", "/"),
        displayDescriptions: expect.objectContaining({ "en-US": "User skill" }),
      }),
    ]);
    expect(warning).not.toHaveBeenCalled();
  });

  it.each([
    ["坏 JSON", "{"],
    ["非法语言", '{"displayDescriptions":{"xx-XX":"Unknown"}}'],
    ["非法可见性", '{"visible":"false"}'],
    ["非法顺序类型", '{"order":"100"}'],
    ["负数顺序", '{"order":-1}'],
    ["小数顺序", '{"order":1.5}'],
    ["未知字段", '{"enabled":true}'],
  ])("%s 的 ui.json 整份回退并记录诊断", (_case_name, ui) => {
    using temp_root = fs.mkdtempDisposableSync(
      path.join(os.tmpdir(), "linguagacha-agent-skills-ui-"),
    );
    const app_root = temp_root.path;
    const paths = create_paths(app_root);
    const skill_dir = path.join(paths.get_agent_builtin_skill_dir(), "invalid-ui");
    write_skill(
      path.join(skill_dir, "SKILL.md"),
      "---\nname: invalid-ui\ndescription: 默认描述\n---\n\n执行任务。",
    );
    write_skill(path.join(skill_dir, "ui.json"), ui);
    const warning = vi.fn();

    const skills = load_agent_skills(paths, { warning });

    expect(skills[0]).toMatchObject({
      visible: true,
      displayDescriptions: create_agent_skill_display_descriptions("默认描述"),
    });
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        source: "agent",
        error: ui === "{" ? expect.any(SyntaxError) : expect.any(String),
        context: { path: expect.stringMatching(/ui\.json$/u) },
      }),
    );
  });

  it("仅含 visible=false 的 ui.json 隐藏用户能力但保留完整 skill", () => {
    using temp_root = fs.mkdtempDisposableSync(
      path.join(os.tmpdir(), "linguagacha-agent-skills-hidden-"),
    );
    const paths = create_paths(temp_root.path);
    const skill_dir = path.join(paths.get_agent_builtin_skill_dir(), "hidden");
    write_skill(
      path.join(skill_dir, "SKILL.md"),
      "---\nname: hidden\ndescription: 内部能力\n---\n\n执行内部任务。",
    );
    write_skill(path.join(skill_dir, "ui.json"), '{"visible":false}');
    const warning = vi.fn();

    const skills = load_agent_skills(paths, { warning });

    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      name: "hidden",
      description: "内部能力",

      visible: false,
      displayDescriptions: create_agent_skill_display_descriptions("内部能力"),
    });
    expect(warning).not.toHaveBeenCalled();
  });

  it("忽略包内 locales 子目录的重复发现并解析 localizedDescriptions，同时保留顶层 locales 与 references 发现", () => {
    using temp_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-locales-"));
    const paths = create_paths(temp_root.path);
    const user_root = paths.get_agent_user_skill_dir();
    const skill_dir = path.join(user_root, "sample");
    write_skill(
      path.join(skill_dir, "SKILL.md"),
      "---\nname: sample\ndescription: 根描述\n---\n\n根正文",
    );
    write_skill(
      path.join(skill_dir, "ui.json"),
      '{"displayDescriptions":{"en-US":"UI English","de-DE":"UI Deutsch"}}',
    );
    write_skill(
      path.join(skill_dir, "locales", "en-US", "SKILL.md"),
      "---\nname: sample\ndescription: Overlay   English\n---\n\nEnglish body",
    );
    write_skill(
      path.join(skill_dir, "locales", "ja-JP", "SKILL.md"),
      "---\ndescription: 日本語オーバーレイ\n---\n\nJapanese body",
    );
    write_skill(
      path.join(skill_dir, "references", "nested", "SKILL.md"),
      "---\nname: nested-ref\ndescription: 嵌套技能\n---\n\nNested body",
    );
    write_skill(
      path.join(user_root, "locales", "SKILL.md"),
      "---\nname: top-locales\ndescription: 顶层同名目录\n---\n\nTop locales body",
    );
    write_skill(
      path.join(user_root, "plain", "SKILL.md"),
      "---\nname: plain\ndescription: 无本地化目录\n---\n\nPlain body",
    );

    const warning = vi.fn();
    const skills = load_agent_skills(paths, { warning });

    expect(warning).not.toHaveBeenCalled();
    expect(skills.map((skill) => skill.name)).toEqual([
      "nested-ref",
      "plain",
      "sample",
      "top-locales",
    ]);
    const sample = skills.find((skill) => skill.name === "sample");
    expect(sample?.localizedDescriptions).toEqual({
      "en-US": "Overlay English",
      "ja-JP": "日本語オーバーレイ",
    });
    const plain = skills.find((skill) => skill.name === "plain");
    expect(plain).toBeDefined();
    expect("localizedDescriptions" in plain!).toBe(false);

    // 验证真实 load_skill_ui 填充缺省语言后，ko-KR 会跳过被根描述填充的值并回退到 localizedDescriptions["en-US"]。
    const ko_prompt = format_agent_skills_for_system_prompt(skills, "ko-KR");
    expect(ko_prompt).toContain("<description>Overlay English</description>");

    // 验证只有 ui.json（无 locales/）时，未被 ui.json 覆盖的 ko-KR 会回退到 ui.json 的 en-US。
    const { localizedDescriptions: _ignored, ...sample_without_locales } = sample!;
    expect(format_agent_skills_for_system_prompt([sample_without_locales], "ko-KR")).toContain(
      "<description>UI English</description>",
    );
    expect(format_agent_skills_for_system_prompt([sample_without_locales], "de-DE")).toContain(
      "<description>UI Deutsch</description>",
    );
  });

  it("损坏或不可读的本地化 SKILL.md 仅记录告警并跳过该语言，不影响根技能和其它语言", () => {
    using temp_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-locale-error-"));
    const paths = create_paths(temp_root.path);
    const skill_dir = path.join(paths.get_agent_user_skill_dir(), "sample");
    write_skill(
      path.join(skill_dir, "SKILL.md"),
      "---\nname: sample\ndescription: 根描述\n---\n\n根正文",
    );
    write_skill(
      path.join(skill_dir, "locales", "en-US", "SKILL.md"),
      "---\nname: sample\ndescription: Valid English\n---\n\nBody",
    );
    write_skill(
      path.join(skill_dir, "locales", "ja-JP", "SKILL.md"),
      "---\nname: sample\ndescription: ''\n---\n\nBad metadata",
    );
    const unreadable_overlay = path.join(skill_dir, "locales", "ko-KR", "SKILL.md");
    write_skill(unreadable_overlay, "---\nname: sample\ndescription: Unreadable\n---\n\nBody");

    const warning = vi.fn();
    const read_error = new Error("overlay read denied");
    const skills = load_agent_skills(paths, { warning }, undefined, {
      real_path: default_native_fs.real_path.bind(default_native_fs),
      stat: default_native_fs.stat.bind(default_native_fs),
      read_dirents: default_native_fs.read_dirents.bind(default_native_fs),
      read_text_file(file) {
        if (file === unreadable_overlay) throw read_error;
        return default_native_fs.read_text_file(file);
      },
    });

    expect(skills).toHaveLength(1);
    expect(skills[0]?.localizedDescriptions).toEqual({ "en-US": "Valid English" });
    expect(warning).toHaveBeenCalledWith(expect.any(String), {
      source: "agent",
      error: expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: { field: "description" },
      }),
      context: {
        path: path.join(skill_dir, "locales", "ja-JP", "SKILL.md"),
        phase: "metadata",
      },
    });
    expect(warning).toHaveBeenCalledWith(expect.any(String), {
      source: "agent",
      error: read_error,
      context: {
        path: unreadable_overlay,
        phase: "metadata",
      },
    });
  });

  it("忽略大小写排除技能内 Locales 目录，跳过越界链接或 name 不匹配的本地化覆盖层", () => {
    using temp_root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-skill-locale-guard-"));
    const paths = create_paths(temp_root.path);
    const user_root = paths.get_agent_user_skill_dir();
    const skill_dir = path.join(user_root, "sample");
    const outside_dir = path.join(temp_root.path, "outside");
    write_skill(
      path.join(skill_dir, "SKILL.md"),
      "---\nname: sample\ndescription: 根描述\n---\n\n根正文",
    );
    write_skill(
      path.join(skill_dir, "Locales", "de-DE", "SKILL.md"),
      "---\nname: sample\ndescription: Deutsch Overlay\n---\n\nBody",
    );
    write_skill(
      path.join(skill_dir, "Locales", "ja-JP", "SKILL.md"),
      "---\nname: other-skill\ndescription: Mismatched Name\n---\n\nBody",
    );
    write_skill(
      path.join(outside_dir, "SKILL.md"),
      "---\nname: sample\ndescription: Escaped Secret\n---\n\nSecret",
    );
    fs.symlinkSync(outside_dir, path.join(skill_dir, "Locales", "en-US"), "junction");

    const warning = vi.fn();
    const skills = load_agent_skills(paths, { warning });

    expect(skills).toHaveLength(1);
    expect(skills[0]?.localizedDescriptions).toEqual({ "de-DE": "Deutsch Overlay" });
    expect(warning).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        source: "agent",
        context: {
          path: path.join(skill_dir, "locales", "en-US", "SKILL.md"),
          phase: "metadata",
        },
      }),
    );
    expect(warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        source: "agent",
        context: {
          path: path.join(skill_dir, "locales", "ja-JP", "SKILL.md"),
          phase: "metadata",
          expectedName: "sample",
          actualName: "other-skill",
        },
      }),
    );
  });
});

/** 将用户和内置技能根隔离到测试目录，避免读取实际动态资源。 */
function create_paths(app_root: string): AppPathService {
  return new AppPathService({
    appRoot: app_root,
    builtinRoot: path.join(app_root, "builtin"),
    env: {},
    platform: "win32",
  });
}

/** 在临时目录写入技能或 UI 元数据，覆盖真实文件加载入口。 */
function write_skill(file_path: string, content: string): void {
  fs.mkdirSync(path.dirname(file_path), { recursive: true });
  fs.writeFileSync(file_path, content, "utf8");
}
