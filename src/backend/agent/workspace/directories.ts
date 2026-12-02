import path from "node:path";
import { random_id } from "../../../shared/utils/identifier";
import { AppError } from "../../../shared/error";
import type { NativeFs } from "../../../native/native-fs";

export const AGENT_WORKSPACE_LIMIT = 16;
const PROJECT_PATH_MARKER = ".project-path";
const PERSISTENT_WORKSPACE_DIRS = ["work", "uploads"] as const;
// 回收覆盖历史 Base64url、Base62 与新生成的 Base36 目录，独立于身份读取约束。
const CHAT_DIRECTORY_PATTERN = /^[A-Za-z0-9_-]{8}$/u;

/** 只管理 workspace 的直接会话子目录，目录链接的目标不参与递归清理。 */
export class AgentWorkspaceDirectories {
  /** 目录操作复用原生 IO，维护失败进入调用方诊断。 */
  constructor(
    private readonly root: string,
    private readonly fs: NativeFs,
    private readonly report: (error: unknown) => void,
  ) {}

  /** 持久身份原样定位直接子目录，路径约束集中在文件系统入口。 */
  public path(id: string): string {
    // 分隔符和盘符会改变路径归属，末尾点或空格会被 Windows 归一化。
    if (id === "" || /[\\/\0:]/u.test(id) || /[. ]$/u.test(id))
      throw new AppError("request.validation_failed");
    return path.join(this.root, id);
  }

  /** 原子占用随机目录，撞名时生成新的身份。 */
  public async create(): Promise<string> {
    await this.fs.make_dir_async(this.root);
    for (;;) {
      const id = random_id();
      try {
        await this.fs.make_dir_exclusive(this.path(id));
        return id;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
    }
  }

  /** 工程副本先获得新的材料目录，登记由工程事务提交。 */
  public async claim(id: string, projectPath: string, inUse: boolean): Promise<string> {
    const source = this.path(id);
    const marker = path.join(source, PROJECT_PATH_MARKER);
    const owner = this.read_owner(marker);
    // 打开的工程仍持有会话目录，即使它的工程文件已移走。
    const can_reuse =
      !inUse &&
      (owner === undefined ||
        this.fs.to_identity_path(owner) === this.fs.to_identity_path(projectPath) ||
        !this.fs.exists(owner));
    if (can_reuse) {
      if (owner !== projectPath) await this.fs.write_file(marker, projectPath);
      return id;
    }
    const copy = await this.create();
    const destination = this.path(copy);
    try {
      for (const name of PERSISTENT_WORKSPACE_DIRS) {
        const directory = path.join(source, name);
        if (this.fs.exists(directory) && this.fs.lstat(directory).isDirectory())
          await this.fs.copy_dir_async(directory, path.join(destination, name));
      }
      await this.fs.write_file(path.join(destination, PROJECT_PATH_MARKER), projectPath);
      return copy;
    } catch (error) {
      await this.remove(copy);
      throw error;
    }
  }

  /** 记录最近使用时间，供数量清理排序。 */
  public async touch(id: string): Promise<void> {
    try {
      await this.fs.touch_directory(this.path(id));
    } catch (error) {
      this.report(error);
    }
  }

  /** 删除指定会话材料，失败保留到后续清理重试。 */
  public async remove(id: string): Promise<void> {
    try {
      await this.fs.remove_async(this.path(id), { recursive: true, force: true });
    } catch (error) {
      this.report(error);
    }
  }

  /** 新建或正在转正的工作区可以暂时没有认领标记。 */
  private read_owner(marker: string): string | undefined {
    return this.fs.exists(marker) ? this.fs.read_text_file(marker) : undefined;
  }

  /** 转正前解除临时认领，移动成功但重开中断时，附件仍能由原会话认领。 */
  public release(id: string): void {
    this.fs.unlink(path.join(this.path(id), PROJECT_PATH_MARKER), { force: true });
  }

  /** 只枚举历史会话命名范围内的实体目录，目录联接不参与回收。 */
  private list_chat_directories(): string[] {
    if (!this.fs.exists(this.root)) return [];
    return this.fs
      .read_dirents(this.root)
      .filter((entry) => entry.isDirectory() && CHAT_DIRECTORY_PATTERN.test(entry.name))
      .map((entry) => entry.name);
  }

  /** GUI 启动时按工程归属回收，单个认领标记损坏时继续扫描。 */
  public async remove_temporary(tempDir: string): Promise<void> {
    try {
      const ids = this.list_chat_directories();
      if (ids.length === 0) return;
      // temp 与 workspace 同属 userdata。即使 temp 已删除，仍能经其父目录还原认领时的真实路径。
      const realTemp = path.join(this.fs.real_path(path.dirname(tempDir)), path.basename(tempDir));
      const prefixes = [tempDir, realTemp].map((root) => this.fs.to_identity_path(root) + path.sep);
      for (const id of ids) {
        try {
          const owner = this.read_owner(path.join(this.path(id), PROJECT_PATH_MARKER));
          if (owner === undefined || !path.isAbsolute(owner)) continue;
          const identity = this.fs.to_identity_path(owner);
          if (prefixes.some((prefix) => identity.startsWith(prefix))) await this.remove(id);
        } catch (error) {
          this.report(error);
        }
      }
    } catch (error) {
      this.report(error);
    }
  }

  /** 保留所有打开工程的对话目录。回收按其余目录的最后使用时间排序。 */
  public async prune(protectedIds: ReadonlySet<string>): Promise<void> {
    try {
      const candidates = this.list_chat_directories()
        .filter((id) => !protectedIds.has(id))
        .flatMap((id) => {
          try {
            return [{ id, modified: this.fs.stat(this.path(id)).mtimeMs }];
          } catch (error) {
            // 另一工程可能刚刚释放了这个目录。
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
            throw error;
          }
        })
        .sort((left, right) => right.modified - left.modified || left.id.localeCompare(right.id));
      for (const entry of candidates.slice(Math.max(0, AGENT_WORKSPACE_LIMIT - protectedIds.size)))
        await this.remove(entry.id);
    } catch (error) {
      this.report(error);
    }
  }
}
