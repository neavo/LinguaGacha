import { describe_emit_image } from "../../tools/emit-image";
import { describe_doing } from "../../tools/doing";
import { describe_workspace_contract } from "../contract";

/**
 * 使用 TypeScript 声明紧凑描述参数、联合类型与返回结构，减少模型能力说明的 token 开销。
 * 工作区脚本执行 JavaScript；声明用于能力说明，实际数据校验由运行时 Schema 负责。
 */
export function format_agent_workspace_typescript_api(): string {
  const contract = describe_workspace_contract();
  return [
    contract.types,
    "",
    "declare const ws: Readonly<{",
    ...[
      contract.member,
      "/** 读取工程数据集（名称见 `<workspace_contract>` 的 `WorkspaceDatasetRecords`）：`project_meta` 与 `prompts` 返回 JSON 对象，其余返回 JSONL 记录数组。 */\nreadDataset(name: string): Promise<unknown>;",
      "/** 按 LF 流式逐行读取 JSONL 数据集（如 `items`、`warnings`），适合大工程扫描或配合 `matchLiterals` / `queryItemContexts` 使用。 */\niterDataset(name: string): AsyncIterable<unknown>;",
      "/** 将记录序列化为 JSONL 写入 `ws.contract.changes[scope][operation].path`（默认覆写，`append: true` 追加，结构见 `WorkspaceChangeRecords`），自动确保父目录存在，返回写入条数。 */\nwriteChanges(scope: string, operation: string, records: Iterable<unknown>, options?: { append?: boolean }): Promise<number>;",
      "/** 返回当前生效技能包根目录（省略 `subpath`）或包内资源的规范绝对路径，用于传给 Python/外部程序或定位已生效用户技能目录。 */\nskillPath(name: string, subpath?: string): string;",
      "/** 应用共用的用户技能根目录，使用绝对路径，可读写。 */\nuserSkillDirectory: string;",
      "/** 应用随附字体目录的绝对路径，只读。 */\nfontsDirectory: string;",
      "/** 多个工程共用的持久模型目录，使用绝对路径，可读写。 */\nmodelsDirectory: string;",
      '/** 申请跨工程共享资源的独占租约（同一资源不可重入，npm 与 uv 写入由各自 SDK 管理）。技能入口自行申请；自定义实现应在原生资源确认关闭后调用返回的归还函数，关闭失败时抛错交由宿主回收进程树。 */\nacquireResource(resource: "gpu" | "models"): Promise<() => Promise<void>>;',
      describe_emit_image(),
      describe_doing(),
    ].map((member) =>
      member
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    ),
    "}>;",
  ].join("\n");
}
