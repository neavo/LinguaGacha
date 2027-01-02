import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ConversationId, ToolRegistration } from "@earendil-works/pi-durable";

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

/** 注册 `workspace_run` 工具：执行工作区脚本、按需刷新技能并投影执行记录与图片。 */
export function create_agent_workspace_run_tool(
  options: {
    run: (
      request: Readonly<{
        script: string;
        timeoutMs: number;
        callId: string;
        conversationId: ConversationId;
      }>, // `callId` 与 `conversationId` 关联界面工具条目与子代理目录
      signal: AbortSignal,
    ) => ReturnType<AgentWorkspacePort["run"]>;
  } & (
    | { restricted: true; refresh_context?: never }
    | { restricted?: false; refresh_context: (succeeded: boolean) => Promise<readonly string[]> }
  ),
): ToolRegistration {
  const restricted = options.restricted === true;
  // 按运行模式构造目录权限表：受限子代理仅可写专属目录，并只读主代理指定的 `work/` 文件。
  const directory_rows = restricted
    ? [
        "|`ws.workDirectory`|读写|当前子代理专属目录（脚本与日志在其下 `runs/`），所有产出写于此|",
        `|\`${AGENT_WORKSPACE_WORK_ROOT}/\` 指定文件、\`uploads/\`|只读|主代理指定的输入文件、当前对话上传文件（禁写专属目录外的 \`${AGENT_WORKSPACE_WORK_ROOT}/\`）|`,
        "|`sources/<file_path>`、快照数据集、`ws.userSkillDirectory`|只读|脚本启动时的工程原稿与数据、共享用户技能根目录|",
      ]
    : [
        `|\`${AGENT_WORKSPACE_WORK_ROOT}/\`|读写|当前对话工作材料（脚本与日志在 \`${AGENT_WORKSPACE_RUN_ROOT}/\`；重开保留，重置或回收后失效）|`,
        "|`changes/`|读写|待 `workspace_apply` 消费的工程变更清单|",
        "|`ws.userSkillDirectory`|读写|跨工程持久保留的共享用户技能根目录|",
        "|`uploads/`、`sources/<file_path>`、快照数据集|只读|当前对话上传文件、脚本启动时的工程原稿与数据|",
      ];
  return define_agent_tool({
    name: "workspace_run",
    description: [
      restricted
        ? "在当前工程工作区运行 JavaScript ESM 脚本，读取工程数据并在专属目录内产出结果。"
        : "在当前工程工作区运行 JavaScript ESM 脚本，读取工程数据、处理文件或准备变更清单。",
      "",
      "### 执行环境与目录边界",
      "",
      "- 每次调用以当前系统账户在独立 Node 进程中执行，`cwd` 为工作区根目录，跨调用通过文件交接数据。",
      "- 从 `work/` 导入自建模块用 `#work/<相对路径>`，导入技能脚本用 `@lg-skill/<技能名>/<相对路径>`。",
      "- 子进程和 worker 随主脚本退出，不能使用 `ws`、`@lg/*`、`@lg-skill/*` 或共享依赖解析。",
      "",
      "|目录 / 路径|权限|说明|",
      "|---|---|---|",
      ...directory_rows,
      "",
      "### 工作区数据",
      "",
      "- **工程原稿（`sources/<file_path>`）**：游戏、EPUB 及 `.generic`/`.media`/`.image` 包在同名位置展开为目录并保留原字节，其余为原文件；部分引擎附带 `.reference` 只读视图（同名冲突以原稿优先并记入异常）。",
      `- **原稿异常（\`${AGENT_WORKSPACE_PATHS.sourceIssues}\`）**：JSONL（\`{ asset_path, member_path?, stage: "read" | "archive" | "write" | "reference", message }\`），空文件表示无异常；结论依赖原稿完整时先核对。`,
      `- **数据集${restricted ? "" : "与变更清单"}**：结构${restricted ? "" : "与提交规则"}见 \`<workspace_contract>\`，接口见下方 \`ws\`。`,
      "",
      "### 内置 SDK（`@lg/*`）与第三方包",
      "",
      "内置模块可直接导入，第三方包从共享 npm 工程加载。",
      "",
      "|模块|用途|",
      "|---|---|",
      "|`@lg/uv`|随附 uv，管理共享 Python 工程与运行 Python 程序|",
      "|`@lg/npm`|随附 npm，管理共享 npm 工程与调用包 CLI|",
      restricted
        ? "|`@lg/project`|来源识别、条目结构概览、条目邻近语境与交付目录计算|"
        : "|`@lg/project`|来源识别、条目结构概览、条目邻近语境、原生产物暂存生成与交付目录计算|",
      "|`@lg/utils/downloader`|`download({ target_path, urls, sha256?, on_progress? })` 镜像测速、断点续传与摘要校验下载|",
      "|`@lg/utils/fs`|`rename(source, destination, options?)` / `remove(target, options?)` 异步重命名与删除，支持 Windows 占用重试和长路径。发布新产物时给 `rename` 传 `{ overwrite: false }` 防止脚本间同名覆盖|",
      "|`@lg/utils/literal-matcher`|`compileLiteralPatterns` / `normalizeLiteralText` 多字面量批量匹配|",
      "|`@lg/utils/json`|`JsonTool`（`parseStrict` / `stringifyStrict` / `repairParse`）JSON 解析、序列化与容错修复|",
      "|`@lg/search`|联网网页搜索（声明见 `# 网页搜索`）|",
      "|`@lg/pdf`|`printPdf(html)` 将静态 HTML 打印为 PDF 字节|",
      "|`@lg/media`|`.media` 包校验与结构工具（`describe_package()` 查看包结构）|",
      "|`@lg/image`|`.image` 包校验、格式工具与宿主绘字|",
      "|`@lg/generic`|`.generic` 包安全解包、封装与记录校验（`describe_package()` 查看包结构）|",
      "",
      UV_DESCRIPTION,
      "",
      NPM_DESCRIPTION,
      "",
      "### `@lg/project` 接口",
      "",
      "```ts",
      format_project_typescript_api({ restricted }),
      "```",
      "",
      "### 输出、失败与恢复",
      "",
      `- 耗时处理应定期打印进度；\`stdout\` 超 ${STDOUT_KIB} KiB 或 \`stderr\` 超 ${STDERR_KIB} KiB 时标记 \`truncated: true\` 并只返回头尾预览，完整输出或 \`\\r\` 进度按 \`path\` 读取日志。`,
      "- **成功返回**：`{ scriptPath, stdout, stderr, images? }`，流为 `{ path, bytes, content, truncated? }`；`images` 仅调用 `ws.emitImage` 时返回路径、MIME 与输出尺寸。",
      "- **失败返回**：非零退出、超时或宿主准备失败返回工具错误，并保留已产生的流与 `images`；已完成的文件写入均保留，续跑前先核对复用。",
      "- 超时排查：长时间无输出先查是否在等 `npm`/`uv`/`models`/`gpu` 租约，否则多为死循环或未关句柄/worker；持续有输出优先优化算法或分批续跑，确有必要再调大 `timeout_seconds`。",
      "",
      "### 全局 `ws` 接口",
      "",
      "```ts",
      format_agent_workspace_typescript_api({ restricted }),
      "```",
    ].join("\n"),
    executionMode: "sequential",
    parameters: Type.Object(
      {
        script: Type.String({
          minLength: 1,
          description: "完整 JavaScript ESM 源码（支持顶层 `await`，全局 `ws` 免导入）",
        }),
        timeout_seconds: Type.Optional(
          Type.Integer({
            minimum: minTimeoutSeconds,
            maximum: maxTimeoutSeconds,
            description: `执行时限秒数，默认 ${defaultTimeoutSeconds}，超时按「输出、失败与恢复」排查后调整`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params, api, context) => {
      // SDK 未提供 signal 时回落永不取消信号，服务端口无需处理双态。
      const effective_signal = context.abortSignal ?? new AbortController().signal;
      effective_signal.throwIfAborted();
      const outcome = await options
        .run(
          {
            script: params.script,
            timeoutMs: (params.timeout_seconds ?? defaultTimeoutSeconds) * 1000,
            callId: api.callId,
            conversationId: api.conversationId,
          },
          effective_signal,
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      // 主会话脚本失败也可能已写入技能或系统设定；子代理受限模式不允许改技能与设定，跳过刷新。
      let tails: readonly string[] = [];
      if (options.refresh_context !== undefined) {
        try {
          tails = await options.refresh_context(outcome.ok);
        } catch (error) {
          if (outcome.ok) throw new Error("Agent context refresh failed.", { cause: error });
          throw new AggregateError(
            [outcome.error, error],
            "Workspace execution and context refresh failed.",
            { cause: outcome.error },
          );
        }
      }
      if (!outcome.ok) throw outcome.error;
      const { execution, images } = outcome.value;
      // 动态系统节尾块只追加到模型正文，保留首段 JSON 与工具卡片的结构化执行结果。
      const result = agent_tool_result(
        images.length ? { ...execution, images: summarize_images(images) } : execution,
      );
      const output: (TextContent | ImageContent)[] = [...result.output];
      for (const [index, { path, image }] of images.entries()) {
        // 多图按脚本输出顺序逐张标明路径，避免模型把相邻页面的说明配错。
        if (images.length > 1) {
          output.push({ type: "text", text: `[Image ${index + 1}/${images.length}: ${path}]` });
        }
        output.push({ type: "image", mimeType: image.mimeType, data: image.data });
      }
      for (const text of tails) output.push({ type: "text", text });
      return { ...result, output };
    },
  });
}
