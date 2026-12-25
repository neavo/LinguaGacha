import fs from "node:fs";
import path from "node:path";
import { AppPathService } from "../backend/app/app-path-service";

/** 给真实组合根提供测试自有的提示词和空技能目录。 */
export function prepare_agent_runtime(app_root: string): string {
  const builtin_root = path.join(app_root, "builtin");
  const paths = new AppPathService({ appRoot: app_root, builtinRoot: builtin_root });
  fs.mkdirSync(paths.get_builtin_path("providers"), { recursive: true });
  fs.copyFileSync(
    "builtin/providers/custom.json",
    paths.get_builtin_path("providers", "custom.json"),
  );
  fs.writeFileSync(path.join(app_root, "version.txt"), "1.2.3");
  fs.writeFileSync(
    paths.get_agent_system_prompt_path(),
    "Test system prompt.\n{{agent_personality}}\n\n{{agent_instruction}}",
  );
  fs.writeFileSync(path.join(builtin_root, "personality.md"), "Test personality.");
  fs.writeFileSync(path.join(builtin_root, "subagent.md"), "Test subagent prompt.");
  return builtin_root;
}
