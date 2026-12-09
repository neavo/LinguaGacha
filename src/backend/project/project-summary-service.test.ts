import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { create_item } from "../../domain/item";
import type { ProjectDataSection } from "../../shared/project-event";
import { ProjectCache } from "../cache/project-cache";
import { ProjectDatabase, type ProjectDatabaseAccess } from "../database/database-operations";
import type { ComputeWorkerClient } from "../worker/compute-worker-client";
import { build_project_committed_change } from "./project-committed-change";
import { ProjectSummaryService } from "./project-summary-service";

it("摘要按 sort_order 排序、统计完成率并同步提交缓存（含空文件删除与修订）", async () => {
  using root = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "lg-summary-"));
  const project = path.join(root.path, "test.lg");
  const database = new ProjectDatabase("1.0.0");
  const cache = new ProjectCache({
    projectPath: project,
    database,
    logManager: null,
    workerClient: {} as ComputeWorkerClient,
  });
  try {
    await database.create_project(project, (writer) => {
      writer.add_asset(project, "empty.txt", Buffer.from(""), "TXT", 0);
      writer.add_asset(project, "b.txt", Buffer.from("B"), "TXT", 1);
      writer.add_asset(project, "a.txt", Buffer.from("A"), "TXT", 2);
      writer.set_items(project, [
        create_item({ id: 1, file_path: "b.txt", src: "甲", status: "NONE" }),
        create_item({ id: 2, file_path: "b.txt", src: "跳过", status: "EXCLUDED" }),
        create_item({ id: 3, file_path: "b.txt", src: "待翻", status: "NONE" }),
        create_item({ id: 4, file_path: "a.txt", src: "待翻", status: "NONE" }),
      ]);
    });
    await cache.refresh();
    const service = new ProjectSummaryService(project, cache);

    expect(service.read()).toMatchObject({
      projectPath: project,
      snapshot: {
        entries: [
          { file_path: "empty.txt", sort_index: 0, progress: { total_items: 0 } },
          { file_path: "b.txt", sort_index: 1, progress: { total_items: 3, skipped_count: 1 } },
          { file_path: "a.txt", sort_index: 2, progress: { total_items: 1, pending_count: 1 } },
        ],
      },
    });
    expect(service.read_translation_stats().stats).toEqual({
      total_items: 4,
      completed_count: 0,
      skipped_count: 1,
      pending_count: 3,
      completion_percent: 25,
    });

    const commit = async (
      sections: ProjectDataSection[],
      write: (writer: ProjectDatabaseAccess) => void,
    ) => {
      const change = await database.transaction(project, (writer) => {
        write(writer);
        return build_project_committed_change(
          writer,
          {
            projectPath: project,
            source: "test",
            updatedSections: sections,
            qualityStatisticsScope: "none",
            changedItemIds: [1],
          },
          writer.get_all_meta(project),
        );
      });
      await cache.applyCommittedChange(change);
    };

    await commit(["items"], (writer) => {
      writer.patch_item_translation_fields(project, [
        { item_id: 1, next: { dst: "译文", name_dst: null, status: "PROCESSED" } },
      ]);
      writer.set_meta(project, "project_runtime_revision.items", 2);
    });
    expect(service.read_translation_stats().stats).toEqual({
      total_items: 4,
      completed_count: 1,
      skipped_count: 1,
      pending_count: 2,
      completion_percent: 50,
    });
    expect(service.read().snapshot.entries[1]?.progress.completion_percent).toBe(67);

    await commit(["files"], (writer) => {
      writer.delete_asset(project, "empty.txt");
      writer.set_meta(project, "project_runtime_revision.files", 1);
    });
    expect(service.read()).toMatchObject({
      sectionRevisions: { files: 1, items: 2 },
      snapshot: {
        entries: [
          { file_path: "b.txt", progress: { completed_count: 1 } },
          { file_path: "a.txt", progress: { completed_count: 0 } },
        ],
      },
    });
  } finally {
    await database.close();
  }
});
