import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { NativeFs } from "../../native/native-fs";
import { AppPathService } from "../app/app-path-service";
import {
  load_agent_personality,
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

describe("Agent system prompt 加载", () => {
  it("读取并修剪主系统提示词、默认角色设定与子代理提示词", () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-agent-prompt-"));
    const paths = create_paths(root.path);
    const file = paths.get_agent_system_prompt_path();
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, "\n  System rules  \n", "utf8");
    fs.writeFileSync(path.join(dir, "personality.md"), "\n  Default role  \n", "utf8");
    fs.writeFileSync(path.join(dir, "subagent.md"), "\n  Subagent rules  \n", "utf8");

    const native_fs = new NativeFs();
    expect(load_agent_system_prompt(paths, native_fs)).toBe("System rules");
    expect(load_agent_personality(paths, native_fs)).toBe("Default role");
    expect(load_agent_subagent_prompt(paths, native_fs)).toBe("Subagent rules");
  });

  it("资源缺失保留原始异常，空白内容拒绝启动", () => {
    using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "linguagacha-agent-prompt-"));
    const paths = create_paths(root.path);
    const native_fs = new NativeFs();
    expect(() => load_agent_system_prompt(paths, native_fs)).toThrow(
      expect.objectContaining({ code: "file.io_failed", cause: expect.any(Error) }),
    );
    const file = paths.get_agent_system_prompt_path();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, " \r\n\t", "utf8");
    expect(() => load_agent_system_prompt(paths, native_fs)).toThrow(
      expect.objectContaining({ code: "file.invalid_structure" }),
    );
  });
});
