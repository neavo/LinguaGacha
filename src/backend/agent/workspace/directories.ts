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
  private prune_work: Promise<void> | null = null; // 进程内串行执行后台回收，避免并发清理互相冲突。
  private prune_pending: ReadonlySet<string> | null = null; // 运行期间再次触发时合并为收尾后补扫一次。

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

  /** 排他创建会话目录，已有目录占用首选身份时换用随机身份。 */
  public async create(preferred_id?: string): Promise<string> {
    await this.fs.make_dir_async(this.root);
    let id = preferred_id ?? random_id();
    for (;;) {
      try {
        await this.fs.make_dir_exclusive(this.path(id));
        return id;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        id = random_id();
      }
    }
  }

  /** 工程副本先获得新的材料目录，登记由工程事务提交。 */
  public async claim(id: string, projectPath: string, inUse: boolean): Promise<string> {
    const source = this.path(id);
    const marker = path.join(source, PROJECT_PATH_MARKER);
    const owner = this.fs.exists(marker) ? this.fs.read_text_file(marker) : undefined;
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

  /** 只枚举历史会话命名范围内的实体目录，目录联接不参与回收。 */
  private list_chat_directories(): string[] {
    if (!this.fs.exists(this.root)) return [];
    return this.fs
      .read_dirents(this.root)
      .filter((entry) => entry.isDirectory() && CHAT_DIRECTORY_PATTERN.test(entry.name))
      .map((entry) => entry.name);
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

  /** 在后台串行回收超限工作区，避免大量历史文件删除阻塞发送或打开路径。 */
  public schedule_prune(protectedIds: ReadonlySet<string>): void {
    this.prune_pending = protectedIds;
    if (this.prune_work !== null) return;
    this.prune_work = (async () => {
      try {
        await Promise.resolve(); // 让出当前微任务，使调用方先返回并合并同轮重复触发
        while (this.prune_pending !== null) {
          const ids = this.prune_pending;
          this.prune_pending = null;
          await this.prune(ids);
        }
      } finally {
        this.prune_work = null;
      }
    })();
  }

  /** 等待已调度的后台回收收尾，供应用退出与测试清理边界使用。 */
  public async drain_prune(): Promise<void> {
    while (this.prune_work !== null) await this.prune_work;
  }
}
