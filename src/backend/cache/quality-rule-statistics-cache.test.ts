import { describe, expect, it, vi } from "vitest";

import type { ProjectItemPublicRecord } from "../../domain/item";
import { create_empty_quality_rule_block } from "../project/project-data-reader";
import { QualityRuleStatisticsCache } from "./quality-rule-statistics-cache";

type CacheOptions = ConstructorParameters<typeof QualityRuleStatisticsCache>[0];

function create_port(): CacheOptions["cache"] {
  const item: ProjectItemPublicRecord = {
    item_id: 1,
    src: "HP",
    dst: "生命值",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: 0,
    file_type: "TXT",
    file_path: "script.txt",
    status: "PROCESSED",
  };
  return {
    projectPath: "E:/Project/demo.lg",
    readSectionRevisions: vi.fn(() => ({ items: 1, quality: 1 })),
    items: { readItems: vi.fn(() => [{ ...item }]), readItem: () => null },
    quality: {
      readBlock: vi.fn(() => ({
        ...create_empty_quality_rule_block(),
        glossary: {
          enabled: true,
          mode: "off" as const,
          revision: 1,
          entries: [{ entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: false }],
        },
        post_replacement: {
          enabled: true,
          mode: "off" as const,
          revision: 1,
          entries: [
            {
              entry_id: "hp-post",
              src: "生命值",
              dst: "体力",
              regex: false,
              case_sensitive: false,
            },
          ],
        },
      })),
    },
  };
}

function create_worker() {
  return {
    run: vi.fn(async (task: Parameters<CacheOptions["workerClient"]["run"]>[0]) => {
      if (task.type !== "quality_rule_statistics") throw new Error("unexpected task");
      return {
        entry_ids: task.input.entry_ids,
        hits_by_entry_id: Object.fromEntries(task.input.entry_ids.map((id) => [id, 1])),
        examples_by_entry_id: Object.fromEntries(task.input.entry_ids.map((id) => [id, ["ex"]])),
        ...(task.input.include_subset_parents ? { subset_parents_by_entry_id: {} } : {}),
      };
    }),
  };
}

describe("QualityRuleStatisticsCache", () => {
  it("并发和重复读取命中缓存且不重读依赖，worker 失败后允许重试", async () => {
    const port = create_port();
    const worker = create_worker();
    const cache = new QualityRuleStatisticsCache({ cache: port, workerClient: worker });

    worker.run.mockRejectedValueOnce(new Error("worker failed"));
    await expect(cache.read("glossary")).rejects.toThrow("worker failed");

    await Promise.all([cache.read("glossary"), cache.read("glossary")]);
    expect(worker.run).toHaveBeenCalledTimes(2);
    expect(worker.run.mock.calls[1]?.[0]).toMatchObject({
      type: "quality_rule_statistics",
      input: { include_subset_parents: true },
    });

    vi.mocked(port.quality.readBlock).mockClear();
    vi.mocked(port.items.readItems).mockClear();
    await cache.read("glossary");
    expect(worker.run).toHaveBeenCalledTimes(2);
    expect(port.quality.readBlock).not.toHaveBeenCalled();
    expect(port.items.readItems).not.toHaveBeenCalled();
  });

  it("按变更范围精确失效统计并决定是否复用规则父项", async () => {
    const worker = create_worker();
    const cache = new QualityRuleStatisticsCache({ cache: create_port(), workerClient: worker });
    await cache.read("glossary");
    await cache.read("post_replacement");

    // none 不失效
    cache.applyChange({ updatedSections: ["items"], qualityStatisticsScope: "none" });
    await cache.read("glossary");
    expect(worker.run).toHaveBeenCalledTimes(2);

    // post_replacement 仅失效译后替换，复用父项
    cache.applyChange({ updatedSections: ["items"], qualityStatisticsScope: "post_replacement" });
    await cache.read("glossary");
    await cache.read("post_replacement");
    expect(worker.run).toHaveBeenCalledTimes(3);
    expect(worker.run.mock.calls[2]?.[0]).toMatchObject({
      input: { include_subset_parents: false },
    });

    // items 全量失效仍复用父项；quality 变更同时失效父项
    cache.applyChange({ updatedSections: ["items"], qualityStatisticsScope: "all" });
    await cache.read("glossary");
    expect(worker.run.mock.calls[3]?.[0]).toMatchObject({
      input: { include_subset_parents: false },
    });

    cache.applyChange({ updatedSections: ["quality"], qualityStatisticsScope: "post_replacement" });
    await cache.read("glossary");
    expect(worker.run.mock.calls[4]?.[0]).toMatchObject({
      input: { include_subset_parents: true },
    });
  });
});
