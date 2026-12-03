import { summarize_images } from "./emit-image";
import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";

import { define_agent_tool, agent_tool_result } from "../tool-definition";
import { AGENT_WORKSPACE_PATHS } from "../workspace/paths";
import {
  AGENT_WORKSPACE_RUN_ROOT,
  AGENT_WORKSPACE_RUNTIME_POLICY,
  AGENT_WORKSPACE_WORK_ROOT,
} from "../workspace/runtime/policy";
import { format_agent_workspace_typescript_api } from "../workspace/runtime/api-description";
import type { AgentWorkspacePort } from "../workspace/service";
import app_package from "../../../../package.json";
import { UV_DESCRIPTION } from "../uv/description";
import { NPM_DESCRIPTION } from "../npm/description";
import { SEARCH_DESCRIPTION } from "../search/description";
import { format_project_typescript_api } from "../project/api-description";

const { defaultTimeoutSeconds, minTimeoutSeconds, maxTimeoutSeconds } =
  AGENT_WORKSPACE_RUNTIME_POLICY;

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
      "在当前工程的工作区运行脚本，读取工程数据、处理文件或准备变更清单，执行前自动刷新过期的工程快照。",
      "",
      "### 工作方式",
      "",
      "- **并发边界**：同工程依次执行，不同工程并发执行，每次启动独立 Node 进程，跨调用通过文件交接数据。",
      `- **脚本与工作目录**：脚本和输出自动保存到 \`${AGENT_WORKSPACE_RUN_ROOT}/\`，脚本内的相对 \`import\` 从该目录解析；\`cwd\` 始终为工作区根目录。`,
      `- **目录生命周期**：\`${AGENT_WORKSPACE_WORK_ROOT}/\` 与 \`uploads/\` 仅属于当前工程，不跨工程共享，关闭重开工程后保留，重置对话或工作区回收时清理。`,
      "",
      "### 依赖",
      "",
      "- `@lg/*` 是随应用发布的 SDK，在本工具的脚本及其加载的模块中可用。它们不通过 npm 安装：",
      "  - `@lg/uv`：应用随附的 uv，管理共享 Python 工程与执行 Python 程序",
      "  - `@lg/npm`：应用随附的 npm，管理共享 npm 工程与调用包提供的命令行工具",
      "  - `@lg/search`：网页搜索，调用方式与响应契约见下文",
      "  - `@lg/pdf`：提供 `printPdf(html)` 将静态 HTML 打印为 PDF 字节，用法见 `pdf` 技能",
      "  - `@lg/media`：`.media` 数据包契约校验与结构说明，用法见 `media` 技能",
      "  - `@lg/image`：`.image` 数据包契约校验、格式工具与宿主绘字，用法见 `image` 技能",
      "  - `@lg/generic`：安全解包、封装数据包并校验通用记录，用法见 `generic-package` 技能",
      "  - `@lg/project`：识别来源、查询条目邻近语境、生成原生产物和通用写回输入，用法见下文及 `project-operation` 技能",
      "- 第三方包从共享 npm 工程加载，缺少的包先用 `@lg/npm` 安装，再在新的调用中导入",
      `- 共享工程初始提供 ${app_package.agentNodeSeedPackages.join("、")}`,
      "",
      UV_DESCRIPTION,
      "",
      NPM_DESCRIPTION,
      "",
      SEARCH_DESCRIPTION,
      "",
      "### 文件与进程",
      "",
      "- 脚本以当前系统账户运行，宿主不限制本机文件和进程访问",
      `- 工作材料写入 \`${AGENT_WORKSPACE_WORK_ROOT}/\`，变更清单写入 \`changes/\`，用户技能写入 \`ws.userSkillDirectory\`，其余工作区内容由宿主维护，只读`,
      "- 可以创建子进程和 worker，程序退出时结束仍在运行的子进程。它们是标准 Node 环境，没有宿主通道，也不经过上述依赖解析，`ws` 和 `@lg/*` 只在主脚本中使用",
      "",
      "### 输出",
      "",
      "- 耗时处理定期输出带已完成数与总数的进度，界面会实时显示给用户",
      `- \`stdout\` 和 \`stderr\` 各自保存为文件。每路不超过 ${AGENT_WORKSPACE_RUNTIME_POLICY.inlineOutputBytes / 1024} KiB 时直接返回完整内容，内容是文本或解析后的 JSON，超额时返回补读提示，按需读取文件`,
      "",
      "|返回字段|含义|",
      "|---|---|",
      "|`scriptPath`|本次脚本的工作区相对路径|",
      "|`exitCode`、`signal`|进程退出码与退出信号|",
      "|`stdout`、`stderr`|`{ path, bytes, content }`，超额时以 `message` 补读提示代替 `content`|",
      "|`images`|`emitImage` 输出的图片信息|",
      "",
      "### 失败与恢复",
      "",
      "- **环境异常**：环境准备失败时脚本不会运行，应用 SDK、npm 或启动资源缺失表示安装损坏；第三方包缺失或共享 npm 工程损坏时，用 `@lg/npm` 恢复。",
      "- **中断续跑**：失败、停止或超时后，已完成的文件写入仍会保留，继续前先核对受影响文件，复用完整部分并修复未完成或损坏的内容。",
      "- **超时排查**：不盲目调大时限重试，先按超时回执中的无输出秒数判断原因：",
      "  - **长时间无输出**：先排除正在排队等待共享 npm、uv、模型准备或 GPU 租约；否则多为卡死（如未清理的定时器、worker、连接或正则回溯），用小样本复现并修复脚本。",
      "  - **持续有输出**：按进度估算总耗时，优先改进算法或从已保存结果分批续跑；仅在无法缩短耗时时按估算调大时限。",
      "",
      "### 工作区数据",
      "",
      "- `sources/<file_path>`：工程原稿。游戏、EPUB、通用包等容器类资产在同名位置展开为目录，保留资产扩展名、包内路径和原始字节，其余为原始资产文件",
      "- 应用为原稿生成的还原脚本、JSON 投影和文件清单带 `.reference` 标记，只供阅读和定位。原件也可能带同名标记",
      `- \`${AGENT_WORKSPACE_PATHS.sourceIssues}\` 是 \`sources\` 的准备过程遇到的异常项目记录，文件为空表示没有异常，结论依赖原稿完整时先读取该文件`,
      "- `datasets` 都是工程快照，记录结构和变更入口见 system 的 `<workspace_contract>`；修改写入对应的 `changes` 后由 `workspace_apply` 提交",
      "",
      "### `@lg/project` 接口",
      "",
      "本模块提供来源识别、条目语境、原生产物生成和交付目录计算。完整导出与核对流程见 `project-operation` 及对应格式技能。",
      "",
      `- \`generateFiles(options?)\`：调用前先提交必要译文，可按格式技能传入导出选项（如 \`renpy\`）。产物写入 \`${AGENT_WORKSPACE_WORK_ROOT}/\` 下的暂存目录，返回路径均为本机绝对路径：`,
      "  - `output_path`：宿主已完成的可安装产物目录",
      "  - `bilingual_output_path`：仅工程含宿主原生双语格式（`TXT`、`EPUB`、字幕）时存在",
      "  - `excluded_files`：跳过的资产",
      "  - `renpy_tl_reports`：仅 Ren'Py 独立 `tl` 语言包导出时返回，记录各资产在工作区中的缺口清单路径",
      "  - `writeback`：仍需格式技能完成写回的通用写回输入",
      "- `getOutputPaths(directory?)`：按应用设置计算交付目录，传入绝对路径时改用该父目录；`manual` 为 `true` 表示需先向用户确认目录。返回路径已避开同名目录但不会预先创建，无实际双语产物时不要创建 `bilingual_path`。",
      "```ts",
      format_project_typescript_api(),
      "```",
      "",
      "### `ws` 接口",
      "",
      "以下 TypeScript 声明仅用于描述接口，脚本请使用 JavaScript 编写：",
      "",
      "```ts",
      format_agent_workspace_typescript_api(),
      "```",
      "",
      "通过 `ws.contract` 读取数据集：",
      "",
      "```js",
      'import { readFile } from "node:fs/promises";',
      "",
      "const path = ws.contract.datasets.project_meta.path;",
      'const meta = JSON.parse(await readFile(path, "utf8"));',
      "console.log(JSON.stringify(meta, null, 2));",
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
