import type { api_upload } from "@frontend/app/desktop/desktop-api";
import { read_file_path } from "@frontend/app/desktop/source-paths";
import type { AgentFileAttachment, AgentMessageInput } from "@shared/agent";
import { format_agent_reference } from "@shared/agent-reference";

/** 输入草稿的不可变快照。`pending_uploads > 0` 时发送入口保持等待。 */
export type AgentDraft = Readonly<{ text: string; pending_uploads: number }>;
type InsertReference = (marker: string) => boolean; // 返回 false 表示编辑器未挂载或只读，需回退到文末追加

/** 托管当前草稿正文、在途图片上传与本机命名锚点；上传跨路由存活，编辑器只在挂载时提供光标位置。 */
export class AgentInputDraft {
  private value: AgentDraft; // 供 useSyncExternalStore 读取的当前不可变快照
  private readonly listeners = new Set<() => void>();
  private readonly uploads = new Set<AbortController>(); // 在途上传取消句柄，大小即待完成数
  private readonly source_paths = new Map<string, string>(); // 上传相对路径 -> 本机原路径，供未命名工程转正命名
  private readonly upload: typeof api_upload;
  private tail = Promise.resolve(); // 串联同一草稿的上传任务，保证按选择顺序写入正文
  private insert_reference: InsertReference | null = null; // 当前挂载编辑器提供的光标插入入口

  /** 绑定工程作用域的上传入口和初始正文。 */
  constructor(upload: typeof api_upload, initial: AgentMessageInput = { text: "" }) {
    this.upload = upload;
    this.value = { text: initial.text, pending_uploads: 0 };
  }

  /** 读取当前草稿快照。 */
  public readonly read = (): AgentDraft => this.value;

  /** 判断草稿是否既无有效正文也无在途上传。 */
  public is_empty(): boolean {
    return this.value.text.trim() === "" && this.uploads.size === 0;
  }

  /** 订阅草稿快照变化，返回取消订阅回调。 */
  public readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** 覆盖当前正文并在内容变化时通知订阅者。 */
  public write(text: string): void {
    if (text !== this.value.text) this.publish(text);
  }

  /** 注册当前活跃编辑器的光标插入回调，卸载时自动解绑。 */
  public bind_reference_insertion(insert: InsertReference): () => void {
    this.insert_reference = insert;
    return () => {
      if (this.insert_reference === insert) this.insert_reference = null;
    };
  }

  /** 按序串行上传图片并将生成的引用写入光标处，编辑器未挂载时追加到文末。 */
  public async upload_images(
    files: readonly File[],
    on_error: (error: unknown) => void,
  ): Promise<void> {
    if (files.length === 0) return;
    for (const file of files) {
      const controller = new AbortController();
      this.uploads.add(controller);
      this.tail = this.tail.then(async () => {
        if (controller.signal.aborted) return;
        try {
          const record = await this.upload<AgentFileAttachment>(
            "/api/agent/uploads?name=" + encodeURIComponent(file.name),
            file,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          const source_path = read_file_path(file);
          if (source_path !== null) this.source_paths.set(record.path, source_path);
          // 后端按文件头魔数识别图片类型，非图片自动回退为普通上传引用。
          const marker = format_agent_reference({
            kind: record.imageMimeType === null ? "upload" : "image",
            path: record.path,
          });
          if (!this.insert_reference?.(marker)) {
            const before = this.value.text;
            this.write(before + (before === "" || /\s$/u.test(before) ? "" : " ") + marker);
          }
        } catch (error) {
          if (!controller.signal.aborted) on_error(error);
        } finally {
          if (this.uploads.delete(controller)) this.publish(this.value.text);
        }
      });
    }
    this.publish(this.value.text);
    await this.tail;
  }

  /** 取消所有在途上传并刷新等待计数，保留当前正文。 */
  public cancel_uploads(): void {
    if (this.uploads.size === 0) return;
    this.abort_uploads();
    this.publish(this.value.text);
  }

  /** 清空正文、上传任务与本机来源登记。 */
  public clear(): void {
    this.abort_uploads();
    this.source_paths.clear();
    this.publish("");
  }

  /** 转正交接保留本机命名锚点，供正文中的上传路径查询。 */
  public copy_to(target: AgentInputDraft): void {
    target.source_paths.clear();
    for (const [path, source] of this.source_paths) target.source_paths.set(path, source);
    target.write(this.value.text);
  }

  /** 按工作区上传相对路径查询记录的本机原路径。 */
  public read_source_path(upload_path: string): string | null {
    return this.source_paths.get(upload_path) ?? null;
  }

  /** 中止全部在途请求并重置串行队列尾节点。 */
  private abort_uploads(): void {
    for (const controller of this.uploads) controller.abort();
    this.uploads.clear();
    this.tail = Promise.resolve();
  }

  /** 生成新快照并广播给全部订阅者。 */
  private publish(text: string): void {
    this.value = { text, pending_uploads: this.uploads.size };
    for (const listener of this.listeners) listener();
  }
}
