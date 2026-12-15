import { describe, expect, it, vi } from "vitest";

import type { ProjectItemPublicRecord } from "../../domain/item";
import type { JsonRecord } from "../../domain/json";
import { DEFAULT_PROJECT_SETTINGS } from "../../domain/project-settings";
import { create_empty_project_prompts } from "../../domain/prompt";
import {
  createProofreadingReader,
  evaluateProofreadingSlice,
  type ProofreadingSyncInput,
} from "../../shared/proofreading/proofreading-reader";
import { PROOFREADING_WARNING_CODES } from "../../shared/proofreading/proofreading-types";
import { create_empty_quality_rule_block } from "../project/project-data-reader";
import type { ComputeWorkerClient } from "../worker/compute-worker-client";
import type { CacheReadPort } from "./cache-types";
import { ItemCache } from "./item-cache";
import { ProofreadingCache } from "./proofreading-cache";

const create_item = (
  overrides: Partial<ProjectItemPublicRecord> = {},
): ProjectItemPublicRecord => ({
  item_id: 1,
  src: "HP",
  dst: "HP",
  name_src: null,
  name_dst: null,
  extra_field: "",
  tag: "",
  row_number: 1,
  file_type: "TXT",
  file_path: "script.txt",
  status: "PROCESSED",
  ...overrides,
});

function create_port(
  options: {
    revisions?: Record<string, number>;
    items?: ProjectItemPublicRecord[];
    languages?: { source_language: "JA" | "EN"; target_language: "ZH" | "EN" };
  } = {},
): CacheReadPort {
  const revisions = options.revisions ?? { files: 1, items: 1, quality: 1, proofreading: 0 };
  const items = options.items ?? [create_item()];
  return {
    projectPath: "E:/Project/demo.lg",
    readSectionRevisions: () => revisions,
    items: {
      readItems: () => items,
      readItem: (id) => {
        const found = items.find((e) => e.item_id === id);
        return found ? { ...found } : null;
      },
    },
    files: {
      readFileEntries: () => [{ file_path: "script.txt", file_type: "TXT", sort_index: 0 }],
    },
    quality: {
      readBlock: () => ({
        ...create_empty_quality_rule_block(),
        glossary: {
          enabled: true,
          mode: "custom",
          revision: 1,
          entries: [{ entry_id: "hp", src: "HP", dst: "生命值", info: "", case_sensitive: false }],
        },
      }),
    },
    prompts: { readBlock: create_empty_project_prompts },
    settings: { readBlock: () => ({ ...DEFAULT_PROJECT_SETTINGS, ...options.languages }) },
  };
}

function create_worker(before_sync?: () => Promise<void>) {
  const sync_inputs: ProofreadingSyncInput[] = [];
  return {
    sync_inputs,
    run: vi.fn(async (task: { type: string; input: ProofreadingSyncInput }) => {
      await before_sync?.();
      sync_inputs.push(task.input);
      return evaluateProofreadingSlice(task.input);
    }),
    dispose: vi.fn(async () => undefined),
  } as unknown as ComputeWorkerClient & {
    sync_inputs: ProofreadingSyncInput[];
    run: ReturnType<typeof vi.fn>;
  };
}

const create_change = (
  overrides: Partial<Parameters<ProofreadingCache["applyChange"]>[0]> = {},
) => {
  const updatedSections = overrides.updatedSections ?? ["items"];
  return {
    updatedSections,
    sectionRevisions: { files: 1, items: 1, quality: 1, proofreading: 0 },
    ...(updatedSections.includes("items")
      ? { items: { mode: "delta" as const, records: [create_item()] } }
      : {}),
    ...overrides,
  };
};

describe("ProofreadingCache", () => {
  it("rawItem 克隆隔离嵌套字段、缺失报错、不触发评估且采集恢复后修订", () => {
    const extra_field = { nested: { values: [1, false, null, '{"nested":true}'] } };
    const item = create_item({ dst: "", name_src: "角色", extra_field });
    const expected = structuredClone(item);
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const item_cache = new ItemCache(() => {
      revisions.items = 9;
    });
    item_cache.replace([item]);
    const worker = create_worker();
    const cache = new ProofreadingCache({
      cache: { ...create_port({ revisions }), items: item_cache },
      workerClient: worker,
      reader: createProofreadingReader(),
    });

    const result = cache.rawItem(1);
    expect(result).toEqual({
      projectPath: "E:/Project/demo.lg",
      sectionRevisions: { ...revisions, items: 9 },
      data: expected,
    });
    (result.data.extra_field as typeof extra_field).nested.values.push("mutated");
    expect(cache.rawItem(1).data).toEqual(expected);
    expect(() => cache.rawItem(2)).toThrow(
      expect.objectContaining({
        diagnostic_context: { reason: "proofreading_item_not_found", item_id: 2 },
      }),
    );
    expect(worker.run).not.toHaveBeenCalled();
  });

  it("同身份仅评估一次并复用本地查询，多格式列表与详情共用内部路径", async () => {
    const worker = create_worker();
    const port = create_port();
    const read_items = vi.spyOn(port.items, "readItems");
    const cache = new ProofreadingCache({
      cache: port,
      workerClient: worker,
      reader: createProofreadingReader(),
    });

    const sync = await cache.sync();
    const view = await cache.list({
      filters: sync.data.defaultFilters,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: null,
    });
    await cache.rowIndex({ view_id: view.data.view_id, row_id: "1" });
    await cache.window({ view_id: view.data.view_id, start: 0, count: 10 });
    expect((await cache.context({ row_id: "1" })).data.rows).toMatchObject([{ row_id: "1" }]);
    expect(
      (
        await cache.warnings({
          warning_types: [...PROOFREADING_WARNING_CODES],
          keywords: [],
          scope: "all",
          offset: 0,
          limit: 20,
        })
      ).data,
    ).toMatchObject({ total_item_count: 1 });
    expect((await cache.warningCount()).data).toBeGreaterThan(0);
    expect(worker.run).toHaveBeenCalledTimes(1);
    expect(read_items).toHaveBeenCalledTimes(1);

    const format_cases: Array<[ProjectItemPublicRecord["file_type"], JsonRecord, string]> = [
      [
        "RPGMAKER_MV_MZ",
        {
          rpgmaker_mv_mz: {
            internal_file_path: "data/Actors.json",
            usage: "text",
            location: { kind: "field", path: [1, "name"] },
          },
        },
        "data/Actors.json",
      ],
      [
        "WOLFRPG",
        {
          wolfrpg: {
            internal_file_path: "Data/MapData/Map001.mps",
            usage: "text",
            location: { kind: "map_command", event: 0, page: 0, command: 0, code: 101, string: 0 },
          },
        },
        "Data/MapData/Map001.mps",
      ],
      [
        "RPGMAKER_RGSS",
        {
          rpgmaker_rgss: {
            internal_file_path: "Data/Actors.rvdata2",
            usage: "text",
            location: { kind: "field", path: [1, { field: "@name" }] },
          },
        },
        "Data/Actors.rvdata2",
      ],
      ["EPUB", { epub: { doc_path: "OEBPS/Text/ch01.xhtml" } }, "OEBPS/Text/ch01.xhtml"],
      [
        "GODOT",
        {
          godot: {
            internal_file_path: "main.gdc",
            usage: "text",
            location: { kind: "gdsc", token: 0 },
          },
        },
        "main.gdc",
      ],
    ];
    for (const [file_type, extra_field, internal_file_path] of format_cases) {
      const p = create_port({
        items: [
          create_item({ file_path: "game.pkg", file_type, src: "A", dst: "甲", extra_field }),
        ],
      });
      p.files.readFileEntries = () => [{ file_path: "game.pkg", file_type, sort_index: 0 }];
      const c = new ProofreadingCache({
        cache: p,
        workerClient: create_worker(),
        reader: createProofreadingReader(),
      });
      const rows = await c.itemsByRowIds({ row_ids: ["1"] });
      const s = await c.sync();
      const v = await c.list({
        filters: s.data.defaultFilters,
        keyword: "",
        scope: "all",
        is_regex: false,
        sort_state: null,
      });
      expect(s.data.files).toEqual([{ file_path: "game.pkg", internal_file_path, count: 1 }]);
      expect(v.data.window_rows[0]).toMatchObject({ internal_file_path });
      expect(rows.data[0]).toMatchObject({ item_id: 1, internal_file_path });
    }
  });

  it("增量更新保留旧视图排序与告警刷新；files 复用评估，project 与 quality 变化重新评估", async () => {
    const worker = create_worker();
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0, project: 1 };
    const languages: { source_language: "JA"; target_language: "ZH" | "EN" } = {
      source_language: "JA",
      target_language: "ZH",
    };
    const items = [
      create_item({ item_id: 1, row_number: 1, src: "HP", dst: "HP" }),
      create_item({ item_id: 2, row_number: 2, src: "B", dst: "Z", status: "NONE" }),
    ];
    const cache = new ProofreadingCache({
      cache: create_port({ revisions, items, languages }),
      workerClient: worker,
      reader: createProofreadingReader(),
    });

    const sync = await cache.sync();
    const view = await cache.list({
      filters: sync.data.defaultFilters,
      keyword: "",
      scope: "all",
      is_regex: false,
      sort_state: { column_id: "dst", direction: "ascending" },
      window_start: 0,
      window_count: 10,
    });
    revisions.items = 2;
    items[0] = { ...items[0]!, dst: "生命值" };
    items[1] = { ...items[1]!, dst: "A", status: "PROCESSED" };
    cache.applyChange(
      create_change({ items: { mode: "delta", records: items }, sectionRevisions: revisions }),
    );
    const old_window = await cache.window({ view_id: view.data.view_id, start: 0, count: 10 });
    expect(old_window.data.rows.map((r) => r.row_id)).toEqual(["1", "2"]);
    expect(old_window.data.rows[1]).toMatchObject({ item_id: 2, dst: "A", status: "PROCESSED" });
    expect(
      (
        await cache.warnings({
          warning_types: [...PROOFREADING_WARNING_CODES],
          keywords: [],
          scope: "all",
          offset: 0,
          limit: 20,
        })
      ).data.total_item_count,
    ).toBe(0);

    revisions.files = 2;
    await cache.sync();
    expect(worker.run).toHaveBeenCalledTimes(1);
    languages.target_language = "EN";
    revisions.project = 2;
    cache.applyChange(create_change({ updatedSections: ["project"], sectionRevisions: revisions }));
    await cache.sync();
    revisions.quality = 2;
    cache.applyChange(create_change({ updatedSections: ["quality"], sectionRevisions: revisions }));
    await cache.sync();
    expect(worker.run).toHaveBeenCalledTimes(3);
    expect(worker.sync_inputs[1]?.processingConfig.target_language).toBe("EN");
  });

  it("并发同步合并在途增量与文件顺序、绑定快照修订号，clear 后丢弃迟到结果", async () => {
    const gate = Promise.withResolvers<void>();
    const revisions = { files: 1, items: 1, quality: 1, proofreading: 0 };
    const items = [
      create_item({ item_id: 1, file_path: "a.txt" }),
      create_item({ item_id: 2, file_path: "b.txt" }),
    ];
    const port = create_port({ revisions, items });
    const worker = create_worker(() => gate.promise);
    const service = new ProofreadingCache({
      cache: port,
      workerClient: worker,
      reader: createProofreadingReader(),
    });

    const first = service.sync();
    for (const dst of ["中间译文", "生命值"]) {
      items[0] = create_item({ file_path: "a.txt", dst });
      revisions.items++;
      service.applyChange(
        create_change({
          items: { mode: "delta", records: [items[0]] },
          sectionRevisions: revisions,
        }),
      );
    }
    const second = service.sync();
    revisions.files++;
    port.files.readFileEntries = () => [
      { file_path: "b.txt", file_type: "TXT", sort_index: 0 },
      { file_path: "a.txt", file_type: "TXT", sort_index: 1 },
    ];
    service.applyChange(create_change({ updatedSections: ["files"], sectionRevisions: revisions }));
    gate.resolve();

    const [res, concurrent] = await Promise.all([first, second]);
    expect(concurrent).toEqual(res);
    expect(res.data.files.map((f) => f.file_path)).toEqual(["b.txt", "a.txt"]);
    const { data: rows } = await service.itemsByRowIds({ row_ids: ["1", "2"] });
    expect(rows[0]).toMatchObject({ dst: "生命值" });
    expect(rows[0]?.warnings.map((w) => w.code)).not.toContain("GLOSSARY");
    expect(rows[1]?.warnings.map((w) => w.code)).toContain("GLOSSARY");
    expect(worker.run).toHaveBeenCalledTimes(1);

    const hot = service.sync();
    revisions.files++;
    service.applyChange(create_change({ updatedSections: ["files"], sectionRevisions: revisions }));
    expect((await hot).data.revisions.files).toBe(2);
    expect((await service.sync()).data.revisions.files).toBe(3);

    const clear_gate = Promise.withResolvers<void>();
    const cleared_reader = createProofreadingReader();
    const cleared = new ProofreadingCache({
      cache: create_port(),
      workerClient: create_worker(() => clear_gate.promise),
      reader: cleared_reader,
    });
    const rejected = expect(cleared.sync()).rejects.toThrow();
    cleared.clear();
    clear_gate.resolve();
    await rejected;
    expect(cleared_reader.read_items_by_row_ids({ row_ids: ["1"] })).toEqual([]);
  });
});
