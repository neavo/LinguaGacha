import path from "node:path";
import type { TSchema } from "typebox";
import {
  AGENT_WORKSPACE_FILE_SCHEMAS,
  AGENT_WORKSPACE_ITEM_UPDATE_SCHEMA,
  AGENT_WORKSPACE_KNOWLEDGE_UPDATE_SCHEMA,
  AGENT_WORKSPACE_PROMPT_UPDATE_SCHEMA,
  AGENT_WORKSPACE_QUALITY_RULES_UPDATE_SCHEMA,
  AGENT_WORKSPACE_QUALITY_SCHEMAS,
} from "./schema";
import type { AgentWorkspaceRejectedChange } from "../../project/agent-workspace-write";
import { QUALITY_RULE_KINDS, type QualityRuleKind } from "../../../domain/quality";
import type { ProjectDataSection } from "../../../shared/project-event";
import { PROJECT_KNOWLEDGE_DOCUMENT } from "../../../shared/project-knowledge";

/** 工作区快照与模型契约共同使用的固定路径。 */
export const AGENT_WORKSPACE_PATHS = Object.freeze({
  knowledge: PROJECT_KNOWLEDGE_DOCUMENT,
  projectMeta: "project_meta.json",
  items: "items/entries.jsonl",
  warnings: "items/warnings.jsonl",
  prompts: "prompts.json",
  sourceIssues: "source_issues.jsonl", // 宿主维护的当前原稿准备问题，与 sources 同寿命。
} as const);

/** 四类质量规则直接按领域 kind 落盘。 */
export const AGENT_WORKSPACE_QUALITY_ENTRY_PATHS = Object.freeze(
  Object.fromEntries(QUALITY_RULE_KINDS.map((kind) => [kind, `${kind}/entries.jsonl`])) as Record<
    QualityRuleKind,
    string
  >,
);

// 声明顺序同时决定模型提示中的类型、注释和 `ws.contract` 的入口顺序。
const OPERATIONS = {
  creates: "create",
  updates: "update",
  deletes: "delete",
  replaces: "replace",
} as const;
type Scope = AgentWorkspaceRejectedChange["scope"];
export type ChangeFile<S extends TSchema> = {
  path: string;
  schema: S;
  scope: Scope;
  op: AgentWorkspaceRejectedChange["op"];
  kind?: QualityRuleKind;
};

/** 从操作名同时生成脚本路径和拒绝定位，解析器、模型契约和目录清理共用这一份定义。 */
function change_files<T extends Record<string, TSchema>>(
  scope: Scope,
  schemas: T,
  kind?: QualityRuleKind,
) {
  return Object.fromEntries(
    Object.entries(OPERATIONS)
      .filter(([key]) => Object.hasOwn(schemas, key))
      .map(([key, op]) => [
        key,
        {
          path: `changes/${kind ?? scope}/${key}.jsonl`,
          schema: schemas[key],
          scope,
          op,
          ...(kind && { kind }),
        },
      ]),
  ) as { [K in keyof T]: ChangeFile<T[K]> };
}

/** 每种质量规则的条目快照只读，其余操作各自对应一份清单。 */
function quality_files(kind: QualityRuleKind) {
  const { entries: _entries, ...schemas } = AGENT_WORKSPACE_QUALITY_SCHEMAS[kind];
  return change_files("quality", schemas, kind);
}

export const AGENT_WORKSPACE_CHANGES = {
  knowledge: change_files("knowledge", { updates: AGENT_WORKSPACE_KNOWLEDGE_UPDATE_SCHEMA }),
  files: change_files("files", AGENT_WORKSPACE_FILE_SCHEMAS),
  items: change_files("items", { updates: AGENT_WORKSPACE_ITEM_UPDATE_SCHEMA }),
  prompts: change_files("prompts", { updates: AGENT_WORKSPACE_PROMPT_UPDATE_SCHEMA }),
  quality_rules: change_files("quality_rules", {
    updates: AGENT_WORKSPACE_QUALITY_RULES_UPDATE_SCHEMA,
  }),
  ...(Object.fromEntries(QUALITY_RULE_KINDS.map((kind) => [kind, quality_files(kind)])) as Record<
    QualityRuleKind,
    ReturnType<typeof quality_files>
  >),
};

/** 将工作区变更域映射到真实工程修订分区；`quality_rules` 跨越质量与提示词两类开关。 */
export function agent_workspace_scope_sections(scope: Scope): readonly ProjectDataSection[] {
  return scope === "quality_rules" ? ["quality", "prompts"] : [scope];
}

/** 同一目录内的操作共享修订，质量规则按种类分目录但共用质量分区。 */
export const AGENT_WORKSPACE_CHANGE_DIRECTORIES = Object.values(AGENT_WORKSPACE_CHANGES).map(
  ({ updates }) => ({
    sections: agent_workspace_scope_sections(updates.scope),
    relative: path.posix.dirname(updates.path),
  }),
);

/** 完整清空快照时删除的顶层路径，保留独立生命周期的 sources、work 与 uploads。 */
export const AGENT_WORKSPACE_SNAPSHOT_TARGETS = Object.freeze([
  AGENT_WORKSPACE_PATHS.knowledge,
  AGENT_WORKSPACE_PATHS.projectMeta,
  "items",
  AGENT_WORKSPACE_PATHS.prompts,
  ...QUALITY_RULE_KINDS,
  "changes",
] as const);

/** 条目写入还会推进校对修订，校对本身没有变更清单。 */
export const AGENT_WORKSPACE_APPLY_REVISION_SECTIONS = [
  ...new Set(AGENT_WORKSPACE_CHANGE_DIRECTORIES.flatMap(({ sections }) => sections)),
  "proofreading",
] as const;
