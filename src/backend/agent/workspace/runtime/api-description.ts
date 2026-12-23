import { describe_emit_image } from "../../tools/emit-image";
import { describe_doing } from "../../tools/doing";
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
    "/** 读取工程数据集：`project_meta` 与 `prompts` 返回 JSON 对象，其余返回 JSONL 记录数组。 */\nreadDataset(name: string): Promise<unknown>;",
    [
      "/**",
      " * 按 LF 流式逐行读取 JSONL 数据集（如 `items`、`warnings`）。",
      " * 适合大工程扫描，或配合 `@lg/project` 的 `queryItemContexts`、`@lg/utils/literal-matcher` 使用。",
      " */",
      "iterDataset(name: string): AsyncIterable<unknown>;",
    ].join("\n"),
    ...(restricted
      ? [
          "/** 当前子代理专属的可写工作目录（绝对路径）；全部自建脚本与产物一律写入此目录。 */\nworkDirectory: string;",
        ]
      : [
          [
            "/**",
            " * 将变更记录序列化为 JSONL 写入 `ws.contract.changes[scope][operation].path`，返回写入条数。",
            " * 默认覆写，传入 `{ append: true }` 追加；自动补建父目录。",
            " */",
            "writeChanges(scope: string, operation: string, records: Iterable<unknown>, options?: { append?: boolean }): Promise<number>;",
          ].join("\n"),
        ]),
    "/** 返回当前生效技能包根目录（省略 `subpath`）或包内资源的规范绝对路径，用于传给 Python / 外部程序或定位用户技能目录。 */\nskillPath(name: string, subpath?: string): string;",
    `/** 应用共用的用户技能根目录，绝对路径，${restricted ? "只读" : "可读写"}。 */\nuserSkillDirectory: string;`,
    "/** 应用随附字体目录，绝对路径，只读。 */\nfontsDirectory: string;",
    "/** 多个工程共用的持久模型目录，绝对路径，可读写。 */\nmodelsDirectory: string;",
    [
      "/**",
      " * 独占使用跨工程共享的资源，归还前不可再次申请同一资源。",
      " * 确认原生资源已关闭后，调用并等待返回的归还函数，关闭失败时直接抛错。",
      " */",
      'acquireResource(resource: "gpu" | "models"): Promise<() => Promise<void>>;',
    ].join("\n"),
    describe_emit_image(),
    ...(restricted ? [] : [describe_doing()]),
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
