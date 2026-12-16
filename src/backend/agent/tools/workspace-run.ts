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

const STDOUT_KIB = inlineStdoutBytes / 1024;
const STDERR_KIB = inlineStderrBytes / 1024;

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
      "在当前工程的工作区运行 JavaScript ESM 脚本，读取工程数据、处理文件或准备变更清单；执行前宿主自动按分区刷新过期的工程快照。",
      "",
      "### 工作方式与文件边界",
      "",
      `- **执行环境**：同工程串行、不同工程并发，每次启动独立 Node 进程并以当前系统账户运行，跨调用通过文件交接数据。脚本与日志保存到 \`${AGENT_WORKSPACE_RUN_ROOT}/\`，\`cwd\` 始终为工作区根目录；导入工作区自建模块请使用 \`#work/<相对路径>\`（与 \`${AGENT_WORKSPACE_WORK_ROOT}/\` 基准一致），导入当前生效技能脚本请使用 \`@lg-skill/<技能名>/<相对路径>\`。`,
      `- **读写范围**：工作材料写入 \`${AGENT_WORKSPACE_WORK_ROOT}/\`，变更清单写入 \`changes/\`，用户技能写入 \`ws.userSkillDirectory\`，其余工作区内容由宿主维护、只读。\`${AGENT_WORKSPACE_WORK_ROOT}/\` 与 \`uploads/\` 仅属当前工程，重开保留，重置对话或工作区回收时清理。`,
      "- **子进程与 worker**：可自行派生并在主脚本退出时自动回收；后代为标准 Node 环境，无宿主通道，不接入 `@lg/*`、`@lg-skill/*` 与共享依赖解析（`ws` 和内置虚拟模块仅在主脚本中使用）。",
      "",
      "### 工作区数据",
      "",
      "- `sources/<file_path>`：工程原稿。游戏、EPUB、通用包、媒体包与图片包在同名位置展开为目录并保留原始字节，其余为原文件；带 `.reference` 标记的文件是宿主生成的只读参考视图（原件也可能带同名标记）。",
      `- \`${AGENT_WORKSPACE_PATHS.sourceIssues}\`：原稿准备异常记录，空文件表示无异常；结论依赖原稿完整时先核对。`,
      "- `datasets` 与 `changes`：数据集为只读工程快照，记录结构见 system 的 `<workspace_contract>`；优先使用 `ws.readDataset`、`ws.iterDataset` 与 `ws.writeChanges` 读写（`ws.contract` 同时保留原始路径供 Python 等外部程序使用），准备好变更清单后再经 `workspace_apply` 提交。",
      "",
      "### 内置 SDK（`@lg/*`）与第三方包",
      "",
      "应用随附的 `@lg/*` 无需安装，第三方包从共享 npm 工程加载（缺失时先用 `@lg/npm` 安装，再在下次调用导入）：",
      "",
      "|模块|用途|",
      "|---|---|",
      "|`@lg/uv`|随附 uv，管理共享 Python 工程与运行 Python 程序|",
      "|`@lg/npm`|随附 npm，管理共享 npm 工程与调用包 CLI|",
      "|`@lg/project`|来源识别、条目邻近语境、原生产物暂存生成与交付目录计算（详见下文及 `project-operation` 技能）|",
      "|`@lg/pdf`|`printPdf(html)` 将静态 HTML 打印为 PDF 字节（见 `pdf` 技能）|",
      "|`@lg/media`|`.media` 数据包校验与结构工具（见 `media` 技能）|",
      "|`@lg/image`|`.image` 数据包校验、格式工具与宿主绘字（见 `image` 技能）|",
      "|`@lg/generic`|安全解包、封装数据包与通用记录校验（见 `generic-package` 技能）|",
      "",
      UV_DESCRIPTION,
      "",
      NPM_DESCRIPTION,
      "",
      "### `@lg/project` 接口",
      "",
      `- \`generateFiles(options?)\`：先提交必要译文，产物写入 \`${AGENT_WORKSPACE_WORK_ROOT}/\` 暂存目录，返回路径均为本机绝对路径（含 \`output_path\`、原生双语 \`bilingual_output_path\`、\`excluded_files\`、Ren'Py \`renpy_tl_reports\` 与 \`writeback\`）。`,
      "- `getOutputPaths(directory?)`：计算交付目录（传入绝对路径则改用该父目录）；`manual: true` 时先向用户确认，无双语产物时不创建 `bilingual_path`。",
      "",
      "```ts",
      format_project_typescript_api(),
      "```",
      "",
      "### 输出与截断",
      "",
      "- 耗时处理定期打印带已完成数与总数的进度，界面会实时展示给用户。",
      `- \`stdout\` 与 \`stderr\` 完整原文均保存在日志文件中（回执会自动折叠 \`\\r\` 进度刷新）：`,
      `  - \`stdout\` ≤ ${STDOUT_KIB} KiB、\`stderr\` ≤ ${STDERR_KIB} KiB：直接返回完整文本或解析后的 JSON。`,
      `  - 超额时返回 \`truncated: true\` 及头尾预览（\`stdout\` 头 ${STDOUT_KIB / 2} KiB + 尾 ${STDOUT_KIB / 2} KiB，\`stderr\` 头 ${STDERR_KIB / 2} KiB + 尾 ${STDERR_KIB / 2} KiB），需查看中间内容时按 \`path\` 读取文件。`,
      "",
      "|返回字段|含义|",
      "|---|---|",
      "|`scriptPath`|本次脚本的工作区相对路径|",
      "|`exitCode`、`signal`|进程退出码与退出信号|",
      "|`stdout`、`stderr`|`{ path, bytes, content }`，超额时附带 `truncated: true` 与头尾折叠预览|",
      "|`images`|`emitImage` 输出的图片摘要|",
      "",
      "### 失败与恢复",
      "",
      "- **中断续跑**：失败、停止或超时后已完成的文件写入均会保留，继续前先核对并复用完整结果。",
      "- **超时排查**：先看超时回执中的无输出秒数——长时间无输出时先排查是否在等待 `npm`/`uv`/`models`/`gpu` 租约，否则多为死循环或未清理句柄/worker；持续有输出时优先优化算法或分批续跑，确有必要再调大 `timeout_seconds`。",
      "",
      "### `ws` 接口",
      "",
      "以下 TypeScript 声明仅描述接口，脚本请编写 JavaScript：",
      "",
      "```ts",
      format_agent_workspace_typescript_api(),
      "```",
      "",
      "读写数据集与变更清单示例：",
      "",
      "```js",
      'const meta = await ws.readDataset("project_meta");',
      'const items = await ws.readDataset("items");',
      'await ws.writeChanges("items", "updates", items.slice(0, 1).map(({ item_id, fp }) => ({ item_id, fp, dst: "译文" })));',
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
            description: `执行时限秒数，省略时为 ${defaultTimeoutSeconds}，先使用默认值，超时时按「失败与恢复」调整`,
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
