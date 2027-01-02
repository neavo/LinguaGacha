import { describe_emit_image } from "../../tools/emit-image";
import { describe_doing } from "../../tools/doing";
import { describe_system_skills } from "../../tools/system-skills";
import { describe_workspace_contract } from "../contract";

/**
 * 使用 TypeScript 声明紧凑描述参数、联合类型与返回结构，减少模型能力说明的 token 开销。
 * 工作区脚本执行 JavaScript；声明用于能力说明，实际数据校验由运行时 Schema 负责。
 */
export function format_agent_workspace_typescript_api(options?: { restricted?: boolean }): string {
  const restricted = options?.restricted === true;
  const contract = describe_workspace_contract();
  const members: string[] = [
    contract.member,
    "/** 读取工程数据集：`project_meta` 与 `prompts` 返回对象，其余返回记录数组。 */\nreadDataset(name: string): Promise<unknown>;",
    "/** 按 LF 流式逐行读取 JSONL 数据集（如 `items`、`warnings`）。 */\niterDataset(name: string): AsyncIterable<unknown>;",
    ...(restricted
      ? ["/** 当前子代理专属可写目录（绝对路径）。 */\nworkDirectory: string;"]
      : [
          "/** 将变更记录按 JSONL 写入 `ws.contract.changes[scope][operation].path`（默认覆写，`{ append: true }` 追加，自动建父目录），返回条数。 */\nwriteChanges(scope: string, operation: string, records: Iterable<unknown>, options?: { append?: boolean }): Promise<number>;",
        ]),
    "/** 返回当前生效技能包根目录（省略 `subpath`）或包内资源的绝对路径。 */\nskillPath(name: string, subpath?: string): string;",
    `/** 应用共享用户技能根目录（绝对路径，${restricted ? "只读" : "读写"}）。 */\nuserSkillDirectory: string;`,
    "/** 应用随附字体目录（绝对路径，只读）。 */\nfontsDirectory: string;",
    "/** 跨工程共享持久模型目录（绝对路径，读写）。 */\nmodelsDirectory: string;",
    '/** 独占跨工程共享资源（不可重入）；原生资源关闭后调用并等待返回的归还函数。 */\nacquireResource(resource: "gpu" | "models"): Promise<() => Promise<void>>;',
    describe_emit_image(),
    ...(restricted ? [] : [describe_doing(), describe_system_skills()]),
  ];
  return [
    contract.types,
    "",
    "declare const ws: Readonly<{",
    ...members.map((member) =>
      member
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    ),
    "}>;",
  ].join("\n");
}
