import { createHash } from "node:crypto";
import type { JsonRecord } from "../../domain/json";
import type { AgentSystemSkillDocument, AgentSystemSkillId } from "../../shared/agent-skills";
import { AppError } from "../../shared/error";
import type { AppPathService } from "../app/app-path-service";
import type { AppSettingService } from "../app/app-setting-service";
import type { GlobalOperationGate } from "../runtime-operation-gate";
import { load_agent_personality } from "./agent-system-prompt";

/** 映射应用级系统设定 ID 到 `userdata/config.json` 持久化字段。 */
const SYSTEM_SKILL_SETTING_KEYS = {
  personality: "agent_personality",
  instruction: "agent_instruction",
} as const satisfies Record<AgentSystemSkillId, string>;

/** 管理应用级角色与自定义指令覆盖值；正文按动态系统节管线注入主代理上下文。 */
export class AgentSystemSkillService {
  /** 复用默认资源路径、应用配置写入口和全局技能写互斥。 */
  public constructor(
    private readonly paths: Pick<AppPathService, "get_agent_system_prompt_path">,
    private readonly settings: Pick<
      AppSettingService,
      "read_setting" | "save_setting" | "publish_settings_changed"
    >,
    private readonly gate: Pick<GlobalOperationGate, "run_skill_write">,
  ) {}

  /** 返回有效正文，版本同时标识正文与是否存在用户覆盖。 */
  public read(id: AgentSystemSkillId): AgentSystemSkillDocument {
    const value = this.settings.read_setting()[SYSTEM_SKILL_SETTING_KEYS[id]];
    const override = typeof value === "string" ? value : null;
    const body = override ?? (id === "personality" ? load_agent_personality(this.paths) : ""); // 自定义指令无内置模板，未覆盖时默认为空。
    return {
      body,
      revision: createHash("sha256")
        .update(JSON.stringify([override, body]))
        .digest("hex"),
    };
  }

  /** UI 保存与重置共用版本检查和运行互斥；null 清除覆盖，空字符串保留用户选择。 */
  public save(id: AgentSystemSkillId, request: JsonRecord): Promise<AgentSystemSkillDocument> {
    return this.gate.run_skill_write(() => {
      if (
        (request.body !== null && typeof request.body !== "string") ||
        typeof request.revision !== "string"
      )
        throw new AppError("request.validation_failed");
      if (this.read(id).revision !== request.revision) throw new AppError("data.revision_conflict");
      const key = SYSTEM_SKILL_SETTING_KEYS[id];
      this.settings.save_setting({
        ...this.settings.read_setting(),
        [key]: request.body,
      });
      this.settings.publish_settings_changed([key]);
      return this.read(id);
    });
  }

  /** 主代理受控写入：与 UI 写互斥，不要求 Agent 空闲；值未变时跳过写盘与广播。 */
  public write_from_agent(id: AgentSystemSkillId, body: string | null): Promise<void> {
    return this.gate.run_skill_write(
      () => {
        // `instruction` 无内置模板，空白与 `null` 统一存为 `null`；`personality` 保留 `""` 以区分显式清空与恢复默认。
        const next = id === "instruction" && (body === null || body.trim() === "") ? null : body;
        const key = SYSTEM_SKILL_SETTING_KEYS[id];
        const current = this.settings.read_setting();
        const previous = typeof current[key] === "string" ? current[key] : null;
        if (previous === next) return;
        this.settings.save_setting({ ...current, [key]: next });
        this.settings.publish_settings_changed([key]);
      },
      { allowWhileAgentRunning: true },
    );
  }
}
