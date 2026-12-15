import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { NativeFs } from "../../../native/native-fs";
import { AGENT_DOCUMENT_MAX_BYTES, type AgentWorkspaceLinkResult } from "../../../shared/agent";
import {
  is_agent_file_url,
  resolve_agent_text_format,
  type AgentFile,
} from "../../../shared/agent-workspace-file";
import * as AppErrors from "../../../shared/error";
import { resolve_workspace_image_mime } from "../../../shared/image-formats";
import { decode_text_content } from "../../../shared/utils/text-tool";
import { AGENT_WORKSPACE_PATHS } from "./paths";
import type { AgentUploadStore } from "./uploads";

const AGENT_IMAGE_MAX_BYTES = 16 * 1024 * 1024;

type WorkspaceLinkScope = "work" | "sources" | "snapshot" | "uploads";

type WorkspacePath = Readonly<{
  path: string;
  href: string; // 规范文件身份，由解析入口统一计算。
  kind: "file" | "directory";
  scope: WorkspaceLinkScope | "external"; // 内部按访问入口匹配清理生命周期，目录链接目标可在外部。
}>;

/** 比较绝对路径的目录边界，包含根目录本身。 */
export function is_inside_path(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** 工作区聊天链接的解析、预览、打开与安全保存门面，与脚本执行/提交解耦。 */
export class AgentWorkspaceFileAccess {
  private readonly link_versions: Record<WorkspaceLinkScope, number> = {
    work: 0,
    sources: 0,
    snapshot: 0,
    uploads: 0,
  };

  /** 文件操作与脚本共用会话目录和互斥入口。 */
  public constructor(
    private readonly options: {
      get_root_path: () => string;
      get_uploads: () => AgentUploadStore;
      is_busy: () => boolean;
      exclusive: <T>(action: () => Promise<T>) => Promise<T>;
      nativeFs: NativeFs;
      openDirectory: (target: string) => Promise<void>;
      pickSavePath: (defaultName: string) => Promise<string | null>;
    },
  ) {}

  /** 推进指定作用域版本，使等待确认中的旧保存操作失效。 */
  public invalidate_scope(scope: WorkspaceLinkScope): void {
    this.link_versions[scope] += 1;
  }

  /** 会话开始失效时立即隔离全部待决保存，不等待旧模型和脚本停止。 */
  public invalidate_all(): void {
    this.link_versions.uploads += 1;
    this.link_versions.work += 1;
    this.link_versions.sources += 1;
    this.link_versions.snapshot += 1;
  }

  /** 文件入口共用规范路径、上传名称和预览能力。 */
  public describe_file(href: unknown): AgentFile {
    const { mime: _mime, ...file } = this.describe_target(this.resolve_path(href));
    return file;
  }

  /** 目录打开，外部文件打开所在目录，内部文件保存确认时的内容。 */
  public async activate_path(href: unknown): Promise<AgentWorkspaceLinkResult> {
    const target = this.resolve_path(href);
    const native_fs = this.options.nativeFs;
    try {
      if (target.kind === "directory" || target.scope === "external") {
        await this.options.openDirectory(
          target.kind === "directory" ? target.path : path.dirname(target.path),
        );
        return { status: "opened" };
      }
      const scope = target.scope;
      const version = this.link_versions[scope]; // 等待保存对话框期间，来源仍可能失效。
      const destination = await this.options.pickSavePath(this.describe_target(target).name);
      if (destination === null) return { status: "cancelled" };
      return await this.options.exclusive(async () => {
        if (version !== this.link_versions[scope]) {
          throw new AppErrors.AppError("file.not_found");
        }
        if (this.resolve_path(href).kind !== "file") {
          throw new AppErrors.AppError("file.not_found");
        }
        if (!path.isAbsolute(destination)) {
          throw new AppErrors.AppError("request.validation_failed");
        }
        const root = native_fs.real_path(this.options.get_root_path());
        const parent = native_fs.real_path(path.dirname(destination));
        // 目录联接与已存在的符号链接同样不得把保存写回 Agent 工作资产。
        if (
          is_inside_path(root, parent) ||
          (native_fs.exists(destination) && is_inside_path(root, native_fs.real_path(destination)))
        ) {
          throw new AppErrors.AppError("request.validation_failed");
        }
        // 同步复制和替换在当前 worker 回合内完成，清理与脚本无法插入其中。
        native_fs.copy_file_atomic(target.path, destination);
        return { status: "saved" };
      });
    } catch (cause) {
      if (AppErrors.is_app_error(cause)) throw cause;
      throw new AppErrors.AppError("file.io_failed", { cause });
    }
  }

  /** 文档只解码一次捕获的字节，跨会话交付由 AgentService 复核。 */
  public async read_document(href: unknown): Promise<{ path: string; content: string }> {
    if (typeof href !== "string" || resolve_agent_text_format(href) === null) {
      throw new AppErrors.AppError("file.invalid_structure");
    }
    const target = this.resolve_path(href);
    const bytes = this.read_preview_file(target, AGENT_DOCUMENT_MAX_BYTES);
    return { path: target.href, content: await decode_text_content(bytes) };
  }

  /** 允许的图片类型统一映射为响应 MIME，字节仍经有界读取。 */
  public async read_document_image(href: unknown): Promise<{ bytes: Uint8Array; mime: string }> {
    const target = this.resolve_path(href);
    const { mime } = this.describe_target(target);
    if (!mime) throw new AppErrors.AppError("file.invalid_structure");
    return { bytes: this.read_preview_file(target, AGENT_IMAGE_MAX_BYTES), mime };
  }

  /** 已解析目标复用上传记录与 MIME 规则，菜单、读取和保存采用同一文件身份。 */
  private describe_target(target: WorkspacePath): AgentFile & { mime: string | null } {
    const upload =
      target.scope === "uploads"
        ? this.options.get_uploads().find_by_path(decodeURIComponent(target.href))
        : undefined;
    const filename = path.basename(target.path);
    const mime = upload?.imageMimeType ?? resolve_workspace_image_mime(filename);
    return {
      path: target.href,
      name: upload?.name ?? filename,
      kind: target.kind,
      mime,
      preview:
        target.kind === "directory"
          ? null
          : mime
            ? "image"
            : resolve_agent_text_format(target.href),
    };
  }

  /** 可变工作区目录受脚本互斥保护，外部文件与不可变上传文件只做有界读取，异步解码不占写锁。 */
  private read_preview_file(target: WorkspacePath, max_bytes: number): Uint8Array {
    if (target.scope !== "external" && target.scope !== "uploads" && this.options.is_busy())
      throw new AppErrors.AppError("runtime.busy");
    if (target.kind !== "file") throw new AppErrors.AppError("file.invalid_structure");
    try {
      const bytes = this.options.nativeFs.read_prefix(target.path, max_bytes + 1);
      if (bytes.length > max_bytes) throw new AppErrors.AppError("file.preview_too_large");
      return bytes;
    } catch (cause) {
      if (AppErrors.is_app_error(cause)) throw cause;
      throw new AppErrors.AppError("file.io_failed", { cause });
    }
  }

  /** 以入口路径判断归属，跟随目录链接读取目标类型。 */
  private resolve_path(href: unknown): WorkspacePath {
    if (typeof href !== "string") {
      throw new AppErrors.AppError("request.validation_failed");
    }
    const root_path = this.options.get_root_path();
    let file_path: string;
    try {
      if (is_agent_file_url(href)) {
        file_path = fileURLToPath(href);
        if (file_path.includes("\0")) throw new AppErrors.AppError("request.validation_failed");
      } else {
        // 链接片段不参与文件定位。百分号只解码一次，外部访问必须显式使用 `file:` URL。
        const relative_path = decodeURIComponent(href.split(/[?#]/u, 1)[0]!);
        if (
          relative_path === "" ||
          /[\\:]/u.test(relative_path) ||
          relative_path.includes("\0") ||
          path.posix.isAbsolute(relative_path) ||
          relative_path.split("/").includes("..")
        ) {
          throw new AppErrors.AppError("request.validation_failed");
        }
        file_path = path.resolve(root_path, relative_path);
      }
    } catch (cause) {
      if (AppErrors.is_app_error(cause)) throw cause;
      throw new AppErrors.AppError("request.validation_failed", { cause });
    }
    try {
      const inside = is_inside_path(root_path, file_path);
      const inside_path = path.relative(root_path, file_path);
      const stat = this.options.nativeFs.stat(file_path);
      if (!stat.isFile() && !stat.isDirectory()) {
        throw new AppErrors.AppError("file.invalid_structure");
      }
      const scope = inside_path.split(path.sep)[0];
      return {
        path: file_path,
        href: inside
          ? inside_path.split(path.sep).map(encodeURIComponent).join("/") || "."
          : pathToFileURL(file_path).href,
        kind: stat.isDirectory() ? "directory" : "file",
        scope: !inside
          ? "external"
          : scope === "work" || scope === "sources" || scope === "uploads"
            ? scope
            : inside_path === AGENT_WORKSPACE_PATHS.sourceIssues
              ? "sources"
              : "snapshot",
      };
    } catch (cause) {
      if (AppErrors.is_app_error(cause)) throw cause;
      const missing =
        cause instanceof Error &&
        "code" in cause &&
        (cause.code === "ENOENT" || cause.code === "ENOTDIR");
      throw new AppErrors.AppError(missing ? "file.not_found" : "file.io_failed", { cause });
    }
  }
}
