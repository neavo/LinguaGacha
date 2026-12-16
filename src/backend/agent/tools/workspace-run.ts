import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import { NPM_DESCRIPTION } from "../npm/description";
import { format_project_typescript_api } from "../project/api-description";
import { agent_tool_result, define_agent_tool } from "../tool-definition";
import { UV_DESCRIPTION } from "../uv/description";
import { AGENT_WORKSPACE_PATHS } from "../workspace/paths";
import { format_agent_workspace_typescript_api } from "../workspace/runtime/api-description";
import {
  AGENT_WORKSPACE_RUN_ROOT,
  AGENT_WORKSPACE_RUNTIME_POLICY,
  AGENT_WORKSPACE_WORK_ROOT,
} from "../workspace/runtime/policy";
import type { AgentWorkspacePort } from "../workspace/service";
import { summarize_images } from "./emit-image";

const {
  defaultTimeoutSeconds,
  minTimeoutSeconds,
  maxTimeoutSeconds,
  inlineStdoutBytes,
  inlineStderrBytes,
} = AGENT_WORKSPACE_RUNTIME_POLICY;

const STDOUT_KIB = inlineStdoutBytes / 1024; // 内联 stdout 预览配额（KiB）
const STDERR_KIB = inlineStderrBytes / 1024; // 内联 stderr 预览配额（KiB）

/** 执行程序并刷新技能事实，随后投影模型可见的执行记录与图片。 */
export function create_agent_workspace_run_tool(options: {
  run: (
    request: Readonly<{ script: string; timeoutMs: number; callId: string }>, // `callId` 关联界面上的工具条目
    signal: AbortSignal,
  ) => ReturnType<AgentWorkspacePort["run"]>;
  refresh_skills: () => Promise<unknown>;
}): ToolRegistration {
  return define_agent_tool({
    name: "workspace_run",
    description: [
      "在当前工程的工作区运行 JavaScript ESM 脚本，用于读取工程数据、处理文件或准备变更清单。执行前宿主自动按分区刷新过期的工程快照。",
      "",
      "### 执行环境与目录边界",
      "",
      "- **进程模型**：同工程串行、不同工程并发；每次调用启动独立 Node 进程并以当前系统账户运行，`cwd` 固定为工作区根目录，跨调用通过文件交接数据。",
      "- **模块导入**：工作区自建模块使用 `#work/<相对路径>`（基准为 `work/`）；当前生效技能脚本使用 `@lg-skill/<技能名>/<相对路径>`。",
      "- **子进程与 worker**：可自行派生，主脚本退出时由宿主回收整棵进程树；后代进程为标准 Node 环境，无宿主通道，不接入 `ws`、`@lg/*`、`@lg-skill/*` 与共享依赖解析。",
      "",
      "|目录 / 路径|权限|生命周期与说明|",
      "|---|---|---|",
      `| \`${AGENT_WORKSPACE_WORK_ROOT}/\` |读写|当前工程工作材料，重开保留，重置对话或工作区回收时清理（脚本与日志存于 \`${AGENT_WORKSPACE_RUN_ROOT}/\`）|`,
      "|`changes/`|读写|待提交的工程变更清单，由 `workspace_apply` 消费|",
      "|`ws.userSkillDirectory`|读写|应用级共享用户技能根目录，跨工程持久保留|",
      "|`uploads/`|只读|当前对话上传的用户文件，重开保留，重置对话或工作区回收时清理|",
      "|`sources/<file_path>` 与快照数据集|只读|宿主维护的工程原稿与快照，执行前自动增量同步|",
      "",
      "### 工作区数据",
      "",
      "- **工程原稿（`sources/<file_path>`）**：游戏、EPUB、通用包、媒体包与图片包在同名位置展开为目录并保留原始字节，其余为原文件。部分引擎原稿旁会附带含 `.reference` 标记的只读参考视图（原稿自带同名文件时以原稿优先，冲突记入异常记录）。",
      `- **原稿异常（\`${AGENT_WORKSPACE_PATHS.sourceIssues}\`）**：每行一条 JSONL（\`{ asset_path, member_path?, stage: "read" | "archive" | "write" | "reference", message }\`），空文件表示无异常；结论依赖原稿完整时先核对。`,
      "- **数据集与变更清单**：记录结构与提交规则见系统提示 `<workspace_contract>`，读写接口见下方全局 `ws`。",
      "",
      "### 内置 SDK（`@lg/*`）与第三方包",
      "",
      "应用随附的 `@lg/*` 无需安装；第三方包从共享 npm 工程加载（缺失时先经 `@lg/npm` 安装，再在下一次调用中导入）：",
      "",
      "|模块|用途|",
      "|---|---|",
      "|`@lg/uv`|随附 uv，管理共享 Python 工程与运行 Python 程序|",
      "|`@lg/npm`|随附 npm，管理共享 npm 工程与调用包 CLI|",
      "|`@lg/project`|来源识别、条目邻近语境、原生产物暂存生成与交付目录计算|",
      "|`@lg/utils/downloader`|`download({ target_path, urls, sha256?, on_progress? })` 镜像测速、断点续传与摘要校验下载|",
      "|`@lg/utils/literal-matcher`|`compileLiteralPatterns` / `normalizeLiteralText` 多字面量批量匹配|",
      "|`@lg/search`|联网网页搜索（可用性与接口声明见系统提示 `# 网页搜索`）|",
      "|`@lg/pdf`|`printPdf(html)` 将静态 HTML 打印为 PDF 字节|",
      "|`@lg/media`|`.media` 数据包校验与结构工具（`describe_package()` 按需查看包结构）|",
      "|`@lg/image`|`.image` 数据包校验、格式工具与宿主绘字|",
      "|`@lg/generic`|`.generic` 数据包安全解包、封装与通用记录校验（`describe_package()` 按需查看包结构）|",
      "",
      UV_DESCRIPTION,
      "",
      NPM_DESCRIPTION,
      "",
      "### `@lg/project` 接口",
      "",
      `- \`generateFiles(options?)\`：先提交必要译文，再生成暂存产物至 \`${AGENT_WORKSPACE_WORK_ROOT}/\`，返回路径均为本机绝对路径。`,
      "- `getOutputPaths(directory?)`：计算交付目录；传入 `directory` 时须为本机绝对路径（相对路径报错）。`manual: true` 时仍返回默认建议路径，须先向用户确认再写入。",
      "",
      "```ts",
      format_project_typescript_api(),
      "```",
      "",
      "### 输出与回执",
      "",
      "- 耗时处理应定期打印含已完成数与总数的进度，界面会实时展示给用户。",
      `- 完整 \`stdout\` / \`stderr\` 均落盘至日志文件（回执自动折叠 \`\\r\` 进度刷新）；未超限（\`stdout\` ≤ ${STDOUT_KIB} KiB、\`stderr\` ≤ ${STDERR_KIB} KiB）直接返回完整文本或解析后的 JSON，超限时返回 \`truncated: true\` 与头尾预览（各半配额），按 \`path\` 读取完整日志。`,
      "",
      "|返回字段|说明|",
      "|---|---|",
      "|`scriptPath`|本次脚本的工作区相对路径|",
      "|`stdout`、`stderr`|`{ path, bytes, content, truncated? }`|",
      "|`images`|仅调用 `ws.emitImage` 时出现，包含各图路径、MIME 与实际输出尺寸|",
      "",
      "### 失败、超时与恢复",
      "",
      "- **脚本非零退出或超时**：返回工具错误（`isError: true`），含 `code`、`action`、`message`（超时时含无输出秒数）、`scriptPath`、`exitCode`、`signal`、`stdout`、`stderr` 与已输出的 `images`。",
      "- **宿主准备失败**：返回工具错误（`isError: true`），含 `code`、`action`、`phase`（文件 IO 错误附 `system_code`、`operation` 及工作区内相对 `path`）。",
      "- **中断续跑**：失败、停止或超时后已完成的文件写入会保留，续跑前先核对并复用完整结果。",
      "- **超时排查**：长时间无输出时先排查是否在等待 `npm`/`uv`/`models`/`gpu` 租约，否则多为死循环或未关闭句柄/worker；持续有输出时优先优化算法或分批续跑，确有必要再调大 `timeout_seconds`。",
      "",
      "### 全局 `ws` 接口",
      "",
      "```ts",
      format_agent_workspace_typescript_api(),
      "```",
    ].join("\n"),
    executionMode: "sequential",
    parameters: Type.Object(
      {
        script: Type.String({
          minLength: 1,
          description: "要执行的完整 JavaScript ESM 源码，可使用顶层 `await`，全局 `ws` 无需导入",
        }),
        timeout_seconds: Type.Optional(
          Type.Integer({
            minimum: minTimeoutSeconds,
            maximum: maxTimeoutSeconds,
            description: `执行时限秒数，省略时为 ${defaultTimeoutSeconds}，先使用默认值，超时时按「失败、超时与恢复」调整`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, api, context) => {
      const signal = context.abortSignal;
      // SDK 未提供 signal 时仍传入永不取消的标准信号，服务端口无需处理双态。
      const effective_signal = signal ?? new AbortController().signal;
      effective_signal.throwIfAborted();
      const outcome = await options
        .run(
          {
            script: params.script,
            timeoutMs: (params.timeout_seconds ?? defaultTimeoutSeconds) * 1000,
            callId: api.callId,
          },
          effective_signal,
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      // 失败脚本也可能已写入技能。刷新失败时保留执行主因及完整原因链。
      try {
        await options.refresh_skills();
      } catch (error) {
        if (outcome.ok) throw new Error("Agent skill refresh failed.", { cause: error });
        throw new AggregateError(
          [outcome.error, error],
          "Workspace execution and skill refresh failed.",
          { cause: outcome.error },
        );
      }
      if (!outcome.ok) throw outcome.error;
      const { execution, images } = outcome.value;
      const result = agent_tool_result({
        ...execution,
        ...(images.length === 0
          ? {}
          : {
              images: summarize_images(images),
            }),
      });
      return {
        ...result,
        output: [
          ...result.output,
          ...images.map(({ image }) => ({
            type: "image" as const,
            mimeType: image.mimeType,
            data: image.data,
          })),
        ],
      };
    },
  });
}
