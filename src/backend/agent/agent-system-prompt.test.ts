import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { NativeFs } from "../../native/native-fs";
import { AppPathService } from "../app/app-path-service";
import {
  build_agent_system_prompt,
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

describe("Agent system prompt 加载与系统设定注入", () => {
  it("原位插入人格与非空自定义指令，保留字面占位符与美元符号，空指令整段省略", () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-agent-prompt-"));
    const paths = create_paths(root.path);
    const file = paths.get_agent_system_prompt_path();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      "\n  Before\n{{agent_personality}}\nAfter\n\n{{agent_instruction}}  \n",
      "utf8",
    );

    const template = load_agent_system_prompt(paths, new NativeFs());
    expect(template).toBe("Before\n{{agent_personality}}\nAfter\n\n{{agent_instruction}}");
    expect(build_agent_system_prompt(template, "Role $& $$ {{agent_instruction}}", " \n\t ")).toBe(
      "Before\nRole $& $$ {{agent_instruction}}\nAfter",
    );
    expect(build_agent_system_prompt(template, "", "  - 禁止自动创建 lg-* 技能 $& $$  ")).toBe(
      "Before\n\nAfter\n\n# 自定义指令\n\n- 禁止自动创建 lg-* 技能 $& $$",
    );
    const subagent_file = path.join(path.dirname(file), "subagent.md");
    fs.writeFileSync(subagent_file, "\n  Subagent rules  \n", "utf8");
    expect(load_agent_subagent_prompt(paths, new NativeFs())).toBe("Subagent rules");
  });

  it("资源缺失保留原始异常，空白或任一占位符数量非法均拒绝启动", () => {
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
      "{{agent_personality}}",
      "{{agent_instruction}}",
      "{{agent_personality}}\n{{agent_personality}}\n{{agent_instruction}}",
      "{{agent_personality}}\n{{agent_instruction}}\n{{agent_instruction}}",
    ]) {
      fs.writeFileSync(file, bad, "utf8");
      expect(() => load_agent_system_prompt(paths, new NativeFs())).toThrow(
        expect.objectContaining({ code: "file.invalid_structure" }),
      );
    }
  });
});
