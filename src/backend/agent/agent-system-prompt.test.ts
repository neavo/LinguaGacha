import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { NativeFs } from "../../native/native-fs";
import { AppPathService } from "../app/app-path-service";
import {
  insert_agent_personality,
  load_agent_subagent_prompt,
  load_agent_system_prompt,
} from "./agent-system-prompt";

function create_paths(app_root: string): AppPathService {
  return new AppPathService({
    appRoot: app_root,
    builtinRoot: path.join(app_root, "builtin"),
    env: {},
    platform: "win32",
  });
}

describe("Agent system prompt 加载与人格插入", () => {
  it("读取并裁剪内置正文，人格原位插入且不转义替换语法字符", () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-agent-prompt-"));
    const paths = create_paths(root.path);
    const file = paths.get_agent_system_prompt_path();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "\n  Before\n{{agent_personality}}\nAfter  \n", "utf8");

    const template = load_agent_system_prompt(paths, new NativeFs());
    expect(template).toBe("Before\n{{agent_personality}}\nAfter");
    expect(insert_agent_personality(template, "Role $& $$ {{agent_personality}}")).toBe(
      "Before\nRole $& $$ {{agent_personality}}\nAfter",
    );
    expect(insert_agent_personality(template, "")).toBe("Before\n\nAfter");
    const subagent_file = path.join(path.dirname(file), "subagent.md");
    fs.writeFileSync(subagent_file, "\n  Subagent rules  \n", "utf8");
    expect(load_agent_subagent_prompt(paths, new NativeFs())).toBe("Subagent rules");
  });

  it("资源缺失保留原始异常，空白或占位符数量非法均拒绝启动", () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-agent-prompt-"));
    const paths = create_paths(root.path);
    expect(() => load_agent_system_prompt(paths, new NativeFs())).toThrow(
      expect.objectContaining({ code: "file.io_failed", cause: expect.any(Error) }),
    );
    const file = paths.get_agent_system_prompt_path();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const bad of [
      " \r\n\t",
      "Before\nAfter",
      "{{agent_personality}}\n{{agent_personality}}",
    ]) {
      fs.writeFileSync(file, bad, "utf8");
      expect(() => load_agent_system_prompt(paths, new NativeFs())).toThrow(
        expect.objectContaining({ code: "file.invalid_structure" }),
      );
    }
    const subagent_file = path.join(path.dirname(file), "subagent.md");
    expect(() => load_agent_subagent_prompt(paths, new NativeFs())).toThrow(
      expect.objectContaining({ code: "file.io_failed", cause: expect.any(Error) }),
    );
    fs.writeFileSync(subagent_file, " \r\n\t", "utf8");
    expect(() => load_agent_subagent_prompt(paths, new NativeFs())).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );
  });
});
