import type {
  WorkspaceGenerateFilesRequest,
  WorkspaceGetOutputPathsRequest,
} from "../../tools/generate-files";
import type {
  TranslationFileGenerationResult,
  TranslationOutputPaths,
} from "../../../../shared/translation-generation";
import type {
  WorkspaceRenderImageTextRequest,
  WorkspaceRenderImageTextResult,
} from "../../tools/render-image-text";
import type { ImageTextFontInfo } from "../../../../shared/image-text";
import type { SourceInspection } from "../../../../shared/project-file-changes";
import type { WorkspaceInspectSourcesRequest } from "../../tools/inspect-sources";
import type { Static } from "typebox";
import type { WorkspacePrintPDFRequest, WorkspacePrintPDFResult } from "../../tools/print-pdf";
import type { WORKSPACE_IMAGE_REQUEST_SCHEMA } from "../../tools/emit-image";
import type { WORKSPACE_DOING_REQUEST_SCHEMA } from "../../tools/doing";
import type {
  WORKSPACE_READ_SYSTEM_SKILL_REQUEST_SCHEMA,
  WORKSPACE_WRITE_SYSTEM_SKILL_REQUEST_SCHEMA,
} from "../../tools/system-skills";
import type { UvConfiguration } from "../../uv/types";
import type { WorkspaceSearchRequest, SearchResponse } from "../../search/schema";
import type { AppErrorCode, AppErrorPublicDetails } from "../../../../shared/error";

export type PublicWorkspaceResource = "gpu" | "models";
export type WorkspaceResource = "npm" | "uv" | PublicWorkspaceResource;

export type WorkspaceOperations = {
  acquire_resource: {
    request: { kind: "acquire_resource"; resource: WorkspaceResource };
    response: number;
  };
  release_resource: {
    request: { kind: "release_resource"; lease: number };
    response: null;
  };
  search: { request: WorkspaceSearchRequest; response: SearchResponse };
  emit_image: { request: Static<typeof WORKSPACE_IMAGE_REQUEST_SCHEMA>; response: null };
  doing: { request: Static<typeof WORKSPACE_DOING_REQUEST_SCHEMA>; response: null };
  read_system_skill: {
    request: Static<typeof WORKSPACE_READ_SYSTEM_SKILL_REQUEST_SCHEMA>;
    response: string;
  };
  write_system_skill: {
    request: Static<typeof WORKSPACE_WRITE_SYSTEM_SKILL_REQUEST_SCHEMA>;
    response: null;
  };
  print_pdf: { request: WorkspacePrintPDFRequest; response: WorkspacePrintPDFResult };
  inspect_sources: { request: WorkspaceInspectSourcesRequest; response: SourceInspection[] };
  render_image_text: {
    request: WorkspaceRenderImageTextRequest;
    response: WorkspaceRenderImageTextResult;
  };
  list_image_text_fonts: {
    request: { kind: "list_image_text_fonts" };
    response: ImageTextFontInfo[];
  }; // 枚举绘字宿主所在机器的已安装字体族列表。
  generate_files: {
    request: WorkspaceGenerateFilesRequest;
    response: TranslationFileGenerationResult;
  };
  get_output_paths: {
    request: WorkspaceGetOutputPathsRequest;
    response: TranslationOutputPaths;
  };
};
export type WorkspaceOperation = keyof WorkspaceOperations;
export type WorkspaceRequest<K extends WorkspaceOperation = WorkspaceOperation> =
  WorkspaceOperations[K]["request"];
export type WorkspaceResponse<K extends WorkspaceOperation = WorkspaceOperation> =
  WorkspaceOperations[K]["response"];
export type WorkspaceResponseFor<R extends WorkspaceRequest> =
  WorkspaceOperations[R["kind"]]["response"];
export type WorkspaceError = {
  code: AppErrorCode;
  message: string;
  public_details?: AppErrorPublicDetails;
};

/** 父子进程通过 IPC 交换 JSON 请求与状态。文本走标准流，图片内容由父进程固定。 */
export type AgentWorkspaceRuntimeParentMessage =
  | {
      type: "start";
      userSkillDirectory: string; // 应用级用户技能目录，直接写入并跨会话保留
      fontsDirectory: string; // 应用随附字体目录，只读
      nodeRoot: string; // 跨版本保留的用户 npm 工程
      agentRuntimeDirectory: string; // 当前应用规范化的 Agent 运行目录
      agentNpmCliDirectory: string; // 随包 npm 实现
      moduleRoots: readonly string[]; // 带尾斜线的原目录 file: URL，含逻辑入口与真实位置
      skillDirectories: Readonly<Record<string, string>>; // 当前生效技能名到包根目录绝对路径的映射
      uv: UvConfiguration;
      modelsDirectory: string;
      workDirectory?: string; // 仅子代理传入专属目录的绝对路径，运行时据此收窄 `ws` 能力。
    }
  | {
      type: "response";
      id: number;
      result: { ok: true; value: WorkspaceResponse } | { ok: false; error: WorkspaceError };
    };
export type AgentWorkspaceRuntimeChildMessage =
  | { type: "request"; id: number; request: WorkspaceRequest }
  | { type: "cancel"; id: number };

/** runner 只给根进程设置的环境标记，bootstrap 据此区分根进程与脚本自行创建的后代。 */
export const AGENT_WORKSPACE_ENTRY_ENV = "LG_WORKSPACE_ENTRY";
