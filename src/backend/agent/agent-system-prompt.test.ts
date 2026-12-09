import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { NativeFs } from "../../native/native-fs";
import { AppPathService } from "../app/app-path-service";
import {
  insert_agent_personality,
  load_agent_personality,
  load_agent_system_prompt,
} from "./agent-system-prompt";

const cleanup_roots: string[] = []; // 每个用例独立建临时应用根，统一在 afterEach 回收

afterEach(() => {
  while (cleanup_roots.length > 0) {
    const root = cleanup_roots.pop();
    if (root !== undefined) fs.rmSync(root, { force: true, recursive: true });
  }
});

describe("Agent system prompt 加载与资源契约", () => {
  it("读取内置正文并裁剪首尾空白", () => {
    const paths = create_paths();
    write_system_prompt(paths, "\n  prompt-before\n{{agent_personality}}\nprompt-after  \n");

    expect(load_agent_system_prompt(paths, new NativeFs())).toBe(
      "prompt-before\n{{agent_personality}}\nprompt-after",
    );
  });

  it.each(["", "{{agent_personality}}\n{{agent_personality}}"])(
    "模板必须保留唯一的人格插入位置：%s",
    (slot) => {
      const paths = create_paths();
      write_system_prompt(paths, `Before\n${slot}\nAfter`);
      expect(() => load_agent_system_prompt(paths)).toThrow(
        expect.objectContaining({ code: "file.invalid_structure" }),
      );
    },
  );

  it("人格原位插入，空正文与替换语法字符按原文处理", () => {
    const template = "Before\n{{agent_personality}}\nAfter";
    expect(insert_agent_personality(template, "Role $& $$ {{agent_personality}}")).toBe(
      "Before\nRole $& $$ {{agent_personality}}\nAfter",
    );
    expect(insert_agent_personality(template, "")).toBe("Before\n\nAfter");
  });

  it("资源缺失时保留原始读取异常", () => {
    const paths = create_paths();
    let thrown: unknown;

    try {
      load_agent_system_prompt(paths, new NativeFs());
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: "file.io_failed" });
    expect((thrown as Error).cause).toBeInstanceOf(Error);
  });

  it("资源内容为空时拒绝启动", () => {
    const paths = create_paths();
    write_system_prompt(paths, " \r\n\t");

    expect(() => load_agent_system_prompt(paths, new NativeFs())).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );
  });

  it("system prompt 按目标语言、en-US 与根目录顺序回退，zh-CN 跳过 en-US", () => {
    const paths = create_paths();
    const base_dir = path.dirname(paths.get_agent_system_prompt_path());
    write_system_prompt(paths, "Root\n{{agent_personality}}\nEnd");
    write_file(
      path.join(base_dir, "locales", "en-US", "system.md"),
      "English\n{{agent_personality}}\nEnd",
    );
    write_file(
      path.join(base_dir, "locales", "ja-JP", "system.md"),
      "Japanese\n{{agent_personality}}\nEnd",
    );

    expect(load_agent_system_prompt(paths, new NativeFs(), "zh-CN")).toBe(
      "Root\n{{agent_personality}}\nEnd",
    );
    expect(load_agent_system_prompt(paths, new NativeFs(), "en-US")).toBe(
      "English\n{{agent_personality}}\nEnd",
    );
    expect(load_agent_system_prompt(paths, new NativeFs(), "ja-JP")).toBe(
      "Japanese\n{{agent_personality}}\nEnd",
    );
    expect(load_agent_system_prompt(paths, new NativeFs(), "ko-KR")).toBe(
      "English\n{{agent_personality}}\nEnd",
    );
  });

  it("personality 按目标语言、en-US 与根目录顺序回退", () => {
    const paths = create_paths();
    const base_dir = path.dirname(paths.get_agent_system_prompt_path());
    write_file(path.join(base_dir, "personality.md"), "Root role");
    write_file(path.join(base_dir, "locales", "en-US", "personality.md"), "English role");
    write_file(path.join(base_dir, "locales", "ja-JP", "personality.md"), "Japanese role");

    expect(load_agent_personality(paths, new NativeFs())).toBe("Root role");
    expect(load_agent_personality(paths, new NativeFs(), "zh-CN")).toBe("Root role");
    expect(load_agent_personality(paths, new NativeFs(), "en-US")).toBe("English role");
    expect(load_agent_personality(paths, new NativeFs(), "ja-JP")).toBe("Japanese role");
    expect(load_agent_personality(paths, new NativeFs(), "de-DE")).toBe("English role");
  });

  it("损坏或非缺失失败的本地化提示词不会静默回退到根目录", () => {
    const paths = create_paths();
    const base_dir = path.dirname(paths.get_agent_system_prompt_path());
    write_system_prompt(paths, "Root\n{{agent_personality}}\nEnd");
    write_file(path.join(base_dir, "personality.md"), "Root role");

    const en_system = path.join(base_dir, "locales", "en-US", "system.md");
    write_file(en_system, "   \n");
    expect(() => load_agent_system_prompt(paths, new NativeFs(), "ja-JP")).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );

    write_file(en_system, "Missing slot");
    expect(() => load_agent_system_prompt(paths, new NativeFs(), "en-US")).toThrow(
      expect.objectContaining({
        code: "file.invalid_structure",
        diagnostic_context: { reason: "invalid_agent_personality_slot" },
      }),
    );

    const en_personality = path.join(base_dir, "locales", "en-US", "personality.md");
    write_file(en_personality, " \t ");
    expect(() => load_agent_personality(paths, new NativeFs(), "ko-KR")).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );

    const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
    expect(() =>
      load_agent_personality(
        paths,
        {
          read_text_file(file_path) {
            if (file_path === en_personality) throw denied;
            return new NativeFs().read_text_file(file_path);
          },
        },
        "en-US",
      ),
    ).toThrow(expect.objectContaining({ code: "file.io_failed", cause: denied }));
  });
});

/** 使用真实 AppPathService 解析资源位置，不在测试里复制路径规则。 */
function create_paths(): AppPathService {
  const app_root = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-agent-prompt-"));
  cleanup_roots.push(app_root);
  return new AppPathService({
    appRoot: app_root,
    builtinRoot: path.join(app_root, "builtin"),
    env: {},
    platform: "win32",
  });
}

/** 只写当前用例的临时资源，避免读取或污染真实应用目录。 */
function write_system_prompt(paths: AppPathService, content: string): void {
  write_file(paths.get_agent_system_prompt_path(), content);
}

/** 在指定路径写入 UTF-8 文本夹具。 */
function write_file(file_path: string, content: string): void {
  fs.mkdirSync(path.dirname(file_path), { recursive: true });
  fs.writeFileSync(file_path, content, "utf-8");
}
