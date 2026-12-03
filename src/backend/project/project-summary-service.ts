import type { ProjectFileRecord } from "./project-file-records";
import { build_project_translation_stats } from "../../shared/project-translation-stats";
import type { ProjectItemPublicRecord } from "../../domain/item";
import type {
  WorkbenchFileEntry,
  WorkbenchQueryResponse,
} from "../../shared/workbench/workbench-query";
import type { ProjectTranslationStatsResponse } from "../../shared/project-translation-stats";
import type { CacheReadPort } from "../cache/cache-types";

/**
 * 基于已提交的工程快照，生成工作台与跨页面的条目统计。
 */
export class ProjectSummaryService {
  // 工程列表和统计查询共用条目修订，重复打开列表无需重新复制、遍历所有条目。
  private translation_stats?: { revision: number; stats: ProjectTranslationStatsResponse["stats"] };

  /**
   * session_state 提供工程身份，cache 提供当前项目热读事实。
   */
  public constructor(
    private readonly project_path: string,
    private readonly cache: CacheReadPort,
  ) {}

  /**
   * 工作台快照承接文件列表，跨页面翻译统计由独立查询提供。
   */
  public read(): WorkbenchQueryResponse {
    const project_path = this.project_path;
    const items = this.cache.items.readItems();
    const cached_file_entries = this.cache.files.readFileEntries();
    return {
      projectPath: project_path,
      sectionRevisions: this.cache.readSectionRevisions(),
      snapshot: {
        entries: this.build_file_entries(items, cached_file_entries),
      },
    };
  }

  /** 工程身份随统计返回，供共享缓存隔离切换期间的响应。 */
  public read_translation_stats(): ProjectTranslationStatsResponse {
    const revision = this.cache.readSectionRevisions().items ?? 0;
    if (this.translation_stats?.revision !== revision) {
      this.translation_stats = {
        revision,
        stats: build_project_translation_stats(this.cache.items.readItems()),
      };
    }
    return { projectPath: this.project_path, stats: { ...this.translation_stats.stats } };
  }

  /**
   * 按文件路径聚合列表与进度，顺序由 FileCache 拥有。
   */
  private build_file_entries(
    items: ProjectItemPublicRecord[],
    cached_file_entries: ProjectFileRecord[],
  ): WorkbenchFileEntry[] {
    const entries_by_path = new Map<string, ProjectItemPublicRecord[]>();
    for (const item of items) {
      const file_path = item.file_path;
      if (file_path === "") {
        continue;
      }
      const bucket = entries_by_path.get(file_path);
      if (bucket) bucket.push(item);
      else entries_by_path.set(file_path, [item]);
    }
    return cached_file_entries.map(({ file_path, file_type, sort_index }) => ({
      file_path,
      file_type,
      sort_index,
      progress: build_project_translation_stats(entries_by_path.get(file_path) ?? []),
    }));
  }
}
