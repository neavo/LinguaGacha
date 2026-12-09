import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { JsonRecord, JsonValue } from "../../domain/json";
import type { ProjectChangeEvent } from "../../shared/project-event";
import { ProjectDatabase } from "../database/database-operations";
import type { ProjectCommittedChange } from "../project/project-committed-change";
import { adapt_project_change } from "../project/project-write-event-adapter";
import { ProjectWriteStore } from "../project/project-write-store";
import { ProjectOperationGate } from "../runtime-operation-gate";
import { ProofreadingService } from "./proofreading-service";

let temp_dir = "";
const cleanup_databases: ProjectDatabase[] = [];

async function read_meta(
  database: ProjectDatabase,
  lg_path: string,
  key: string,
  fallback: JsonValue,
) {
  return ((await database.get_all_meta(lg_path)) as JsonRecord)[key] ?? fallback;
}

function create_item(overrides: JsonRecord = {}): JsonRecord {
  return {
    id: 1,
    file_path: "a.txt",
    row: 0,
    src: "原文",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    file_type: "TXT",
    status: "NONE",
    ...overrides,
  };
}

async function create_service(items: JsonRecord[] = [], task_busy = false) {
  const database = new ProjectDatabase("1.0.0");
  cleanup_databases.push(database);
  const lg_path = path.join(temp_dir, `proofreading-${cleanup_databases.length}.lg`);
  await database.create_project(lg_path);
  await database.transaction(lg_path, (w) => {
    w.add_asset(lg_path, "a.txt", Buffer.from("原文"), "TXT");
    if (items.length > 0) w.set_items(lg_path, items);
  });
  const publish = vi.fn((payload: ProjectCommittedChange): ProjectChangeEvent =>
    adapt_project_change(lg_path, payload)!,
  );
  const write_store = new ProjectWriteStore(database, vi.fn(), publish);
  const gate = new ProjectOperationGate();
  if (task_busy) gate.begin_runtime("batch_translation");
  return {
    database,
    service: new ProofreadingService(gate, lg_path, write_store),
    lg_path,
    publish,
  };
}

beforeEach(() => {
  temp_dir = fs.mkdtempSync(path.join(os.tmpdir(), "linguagacha-proofreading-service-"));
});

afterEach(async () => {
  while (cleanup_databases.length > 0) await cleanup_databases.pop()?.close();
  fs.rmSync(temp_dir, { recursive: true, force: true });
});

describe("ProofreadingService", () => {
  it("apply_item_changes 原子提交正文/姓名/状态变更，支持同值 no-op、显式状态覆盖与未知状态收敛", async () => {
    const { database, service, lg_path, publish } = await create_service([
      create_item({ id: 1, dst: "既有译文", status: "NONE" }),
      create_item({ id: 2, dst: "正文", name_src: "Alice", name_dst: "旧名", status: "NONE" }),
      create_item({ id: 3, src: "a", dst: "旧译文", status: "BROKEN_STATUS" }),
    ]);

    // 同值译文无变化不发事件
    await service.apply_item_changes({
      changes: [{ item_id: 1, dst: "既有译文" }],
      expected_section_revisions: { items: 0, proofreading: 0 },
    });
    expect(publish).not.toHaveBeenCalled();

    // 多行多字段原子提交：显式 status 覆盖自动状态、仅改 name_dst 自动完成、清空正文收敛旧状态
    const result = await service.apply_item_changes({
      changes: [
        { item_id: 1, dst: "新译文", status: "EXCLUDED" },
        { item_id: 2, name_dst: "新名" },
        { item_id: 3, dst: "" },
      ],
      expected_section_revisions: { items: 0, proofreading: 0 },
    });

    expect(result).toMatchObject({
      accepted: true,
      changes: [
        {
          source: "proofreading_apply_item_changes",
          sectionRevisions: { items: 1, proofreading: 1 },
          updatedSections: ["items", "proofreading"],
        },
      ],
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toMatchObject({
      items: { mode: "delta", records: [{ item_id: 1 }, { item_id: 2 }, { item_id: 3 }] },
    });
    expect(await database.get_all_items(lg_path)).toEqual([
      create_item({ id: 1, dst: "新译文", status: "EXCLUDED" }),
      create_item({ id: 2, dst: "正文", name_src: "Alice", name_dst: "新名", status: "PROCESSED" }),
      create_item({ id: 3, src: "a", dst: "", status: "PROCESSED" }),
    ]);

    // 仅改 status 同步条目状态
    await service.apply_item_changes({
      changes: [{ item_id: 1, status: "PROCESSED" }],
      expected_section_revisions: { items: 1, proofreading: 1 },
    });
    expect((await database.get_items_by_ids(lg_path, [1]))[0]).toMatchObject({
      dst: "新译文",
      status: "PROCESSED",
    });
  });

  it("超过存储分块大小（501 行）的状态批量仍在单事务内提交并发布一次事件", async () => {
    const count = 501;
    const { database, service, lg_path, publish } = await create_service(
      Array.from({ length: count }, (_, i) => create_item({ id: i + 1, src: `原文-${i + 1}` })),
    );

    const result = await service.apply_item_changes({
      changes: Array.from({ length: count }, (_, i) => ({ item_id: i + 1, status: "PROCESSED" })),
      expected_section_revisions: { items: 0, proofreading: 0 },
    });

    expect(result).toMatchObject({
      accepted: true,
      changes: [{ sectionRevisions: { items: 1, proofreading: 1 }, items: { mode: "delta" } }],
    });
    expect((result.changes[0]?.items as { changedIds?: number[] })?.changedIds).toHaveLength(count);
    expect(await database.get_items_by_ids(lg_path, [1, count])).toMatchObject([
      { id: 1, status: "PROCESSED" },
      { id: count, status: "PROCESSED" },
    ]);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("replace_all 支持正则与大小写不敏感匹配，处理正文与姓名且未命中保留状态", async () => {
    const { database, service, lg_path } = await create_service([
      create_item({ id: 1, dst: "Name: Alice", name_src: "Alice", name_dst: "Name: Alice" }),
      create_item({ id: 2, dst: "Magic magic", status: "PROCESSED" }),
      create_item({ id: 3, dst: "未命中", status: "NONE" }),
    ]);

    await service.replace_all({
      item_ids: [1],
      search_text: "Name: (.+)",
      replace_text: "$1",
      is_regex: true,
      expected_section_revisions: { items: 0, proofreading: 0 },
    });
    await service.replace_all({
      item_ids: [2, 3],
      search_text: "Magic",
      replace_text: "魔法",
      is_regex: false,
      expected_section_revisions: { items: 1, proofreading: 1 },
    });

    expect(await database.get_all_items(lg_path)).toEqual([
      create_item({
        id: 1,
        dst: "Alice",
        name_src: "Alice",
        name_dst: "Alice",
        status: "PROCESSED",
      }),
      create_item({ id: 2, dst: "魔法 魔法", status: "PROCESSED" }),
      create_item({ id: 3, dst: "未命中", status: "NONE" }),
    ]);
  });

  it("clear_translations 清空正文与姓名（含空串归一化 null）、按需重置状态，缺失 item 为 no-op", async () => {
    const { database, service, lg_path, publish } = await create_service([
      create_item({
        id: 1,
        dst: "旧译文",
        name_src: "Alice",
        name_dst: "旧译名",
        status: "PROCESSED",
      }),
      create_item({ id: 2, dst: "", name_dst: "", status: "NONE" }),
      create_item({ id: 3, status: "EXCLUDED" }),
    ]);

    // 必须显式声明 reset_status
    await expect(
      service.clear_translations({
        item_ids: [1],
        expected_section_revisions: { items: 0, proofreading: 0 },
      }),
    ).rejects.toMatchObject({ code: "request.validation_failed" });

    // 缺失 item 为 no-op
    expect(
      await service.clear_translations({
        item_ids: [404],
        reset_status: false,
        expected_section_revisions: { items: 0, proofreading: 0 },
      }),
    ).toEqual({ accepted: true, changes: [] });
    expect(publish).not.toHaveBeenCalled();

    // 不重置状态：保留原状态并将 name_dst 归一为 null
    await service.clear_translations({
      item_ids: [1, 2],
      reset_status: false,
      expected_section_revisions: { items: 0, proofreading: 0 },
    });
    expect(await database.get_items_by_ids(lg_path, [1, 2])).toEqual([
      create_item({ id: 1, dst: "", name_src: "Alice", name_dst: null, status: "PROCESSED" }),
      create_item({ id: 2, dst: "", name_dst: null, status: "NONE" }),
    ]);

    // 重置状态：恢复 NONE
    await service.clear_translations({
      item_ids: [1, 3],
      reset_status: true,
      expected_section_revisions: { items: 1, proofreading: 1 },
    });
    expect(await database.get_items_by_ids(lg_path, [1, 3])).toMatchObject([
      { id: 1, dst: "", name_dst: null, status: "NONE" },
      { id: 3, status: "NONE" },
    ]);
  });

  it("非法变更、菜单外状态与非法 expected_revision 整批拒绝且不发布事件", async () => {
    const { database, service, lg_path, publish } = await create_service([
      create_item({ id: 1, dst: "旧译文" }),
    ]);
    const rev = { items: 0, proofreading: 0 };
    const invalid_requests = [
      {
        changes: [
          { item_id: 1, dst: "A" },
          { item_id: 1, name_dst: "B" },
        ],
        expected_section_revisions: rev,
      },
      { changes: [{ item_id: 1, dst: null }], expected_section_revisions: rev },
      {
        changes: [{ item_id: Number.MAX_SAFE_INTEGER + 1, dst: "A" }],
        expected_section_revisions: rev,
      },
      { changes: [{ item_id: 1 }], expected_section_revisions: rev },
      { changes: [{ item_id: 1, dst: "A", legacy: true }], expected_section_revisions: rev },
      {
        changes: [
          { item_id: 1, dst: "A" },
          { item_id: 404, dst: "B" },
        ],
        expected_section_revisions: rev,
      },
      { changes: [{ item_id: 1, status: "RULE_SKIPPED" }], expected_section_revisions: rev },
      {
        changes: [{ item_id: 1, dst: "A" }],
        expected_section_revisions: { items: "bad", proofreading: 0 },
      },
    ];
    for (const req of invalid_requests) {
      await expect(service.apply_item_changes(req)).rejects.toMatchObject({
        code: "request.validation_failed",
      });
    }
    expect(await database.get_all_items(lg_path)).toEqual([create_item({ id: 1, dst: "旧译文" })]);
    expect(await read_meta(database, lg_path, "project_runtime_revision.items", 0)).toBe(0);
    expect(publish).not.toHaveBeenCalled();
  });

  it("任务忙碌、items 或 proofreading 修订冲突均拒绝写入，坏/负修订按 0 基线推进", async () => {
    const busy = await create_service([], true);
    for (const op of [
      () => busy.service.apply_item_changes({}),
      () => busy.service.replace_all({}),
      () => busy.service.clear_translations({}),
    ]) {
      await expect(op()).rejects.toMatchObject({ code: "runtime.busy" });
    }

    const { database, service, lg_path, publish } = await create_service([
      create_item({ dst: "旧" }),
    ]);
    await database.transaction(lg_path, (w) =>
      w.upsert_meta_entries(lg_path, {
        "project_runtime_revision.items": 2,
        "proofreading_revision.proofreading": 4,
      }),
    );
    await expect(
      service.replace_all({
        item_ids: [1],
        search_text: "旧",
        replace_text: "新",
        is_regex: false,
        expected_section_revisions: { items: 1, proofreading: 4 },
      }),
    ).rejects.toMatchObject({ code: "data.revision_conflict" });
    await expect(
      service.apply_item_changes({
        changes: [{ item_id: 1, dst: "新" }],
        expected_section_revisions: { items: 2, proofreading: 3 },
      }),
    ).rejects.toMatchObject({ code: "data.revision_conflict" });
    expect(publish).not.toHaveBeenCalled();

    // 坏值与负数 revision 按 0 基线处理
    await database.transaction(lg_path, (w) =>
      w.upsert_meta_entries(lg_path, {
        "project_runtime_revision.items": -3,
        "proofreading_revision.proofreading": "bad",
      }),
    );
    expect(
      await service.apply_item_changes({
        changes: [{ item_id: 1, dst: "新" }],
        expected_section_revisions: { items: 0, proofreading: 0 },
      }),
    ).toMatchObject({
      accepted: true,
      changes: [{ projectRevision: 1, sectionRevisions: { items: 1, proofreading: 1 } }],
    });
  });
});
