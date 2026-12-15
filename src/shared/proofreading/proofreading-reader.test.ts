import { describe, expect, it } from "vitest";

import {
  createProofreadingReader,
  evaluateProofreadingSlice,
  type ProofreadingListViewQuery,
  type ProofreadingSyncInput,
} from "./proofreading-reader";
import type { QualitySnapshot } from "../quality/quality-rule-state";
import type { ItemNameField } from "../../domain/item";
import { PROOFREADING_WARNING_CODES, type ProofreadingFilterOptions } from "./proofreading-types";

type Reader = ReturnType<typeof createProofreadingReader>;

function create_quality(overrides: Partial<QualitySnapshot> = {}): QualitySnapshot {
  return {
    glossary: {
      enabled: true,
      mode: "custom",
      revision: 1,
      entries: [{ entry_id: "hp", src: "HP", dst: "生命值" }],
    },
    pre_replacement: { enabled: false, mode: "custom", revision: 0, entries: [] },
    post_replacement: { enabled: false, mode: "custom", revision: 0, entries: [] },
    text_preserve: { enabled: false, mode: "off", revision: 0, entries: [] },
    ...overrides,
  };
}

function item(
  item_id: number,
  overrides: {
    src?: string;
    dst?: string;
    status?: string;
    file_path?: string;
    internal_file_path?: string | null;
    row_number?: number;
    name_src?: ItemNameField;
    name_dst?: ItemNameField;
  } = {},
) {
  return {
    item_id,
    file_path: overrides.file_path ?? "script.txt",
    internal_file_path: overrides.internal_file_path ?? null,
    row_number: overrides.row_number ?? item_id,
    src: overrides.src ?? `原文 ${item_id}`,
    dst: overrides.dst ?? "",
    name_src: overrides.name_src ?? null,
    name_dst: overrides.name_dst ?? null,
    status: overrides.status ?? "NONE",
    file_type: "TXT",
  };
}

function sync(
  reader: Reader,
  upsertItems: ProofreadingSyncInput["upsertItems"],
  options: {
    projectId?: string;
    itemsRev?: number;
    quality?: QualitySnapshot;
    total_item_count?: number;
  } = {},
) {
  const input: ProofreadingSyncInput = {
    projectId: options.projectId ?? "sample.lg",
    revisions: { files: 1, items: options.itemsRev ?? 1, quality: 1, proofreading: 0 },
    total_item_count: options.total_item_count ?? upsertItems.length,
    quality: options.quality ?? create_quality(),
    processingConfig: { source_language: "JA", target_language: "ZH" },
    upsertItems,
  };
  reader.sync_evaluated_full({ ...input, ...evaluateProofreadingSlice(input) });
  return reader.sync_files(
    [...new Set(upsertItems.map((entry) => entry.file_path))].map((file_path) => ({
      file_path,
      file_type: "TXT",
    })),
    input.revisions.files,
  );
}

function list_query(
  filters: ProofreadingFilterOptions,
  overrides: Partial<ProofreadingListViewQuery> = {},
): ProofreadingListViewQuery {
  return {
    filters,
    keyword: "",
    scope: "all",
    is_regex: false,
    sort_state: null,
    ...(overrides.window_anchor ? {} : { window_start: 0 }),
    window_count: 10,
    ...overrides,
  };
}

describe("proofreading-reader", () => {
  it("警告计数按成功条目去重，增量修正同步更新视图并沿用译前替换且隔离缓存引用", () => {
    const reader = createProofreadingReader();
    expect(reader.read_warning_count()).toBe(0);
    const quality = create_quality({
      pre_replacement: {
        enabled: true,
        mode: "custom",
        revision: 1,
        entries: [{ entry_id: "ra", src: "<A>", dst: "<X>", regex: false, case_sensitive: true }],
      },
      text_preserve: {
        enabled: true,
        mode: "custom",
        revision: 1,
        entries: [{ entry_id: "tag", src: "<[^>]+>" }],
      },
    });
    const state = sync(
      reader,
      [
        item(1, {
          src: "HP「原文」<A>",
          dst: "かな「译文<X>",
          name_src: "Alice",
          name_dst: "かな",
          status: "PROCESSED",
        }),
        item(2, { src: "HP", dst: "かな", status: "NONE" }),
      ],
      { quality },
    );
    expect(reader.read_warning_count()).toBe(3); // GLOSSARY + FOREIGN_CHAR_RESIDUE + PUNCTUATION_MISMATCH，NONE 不计入

    const panel = reader.build_filter_panel({ filters: state.defaultFilters });
    expect(panel.outcome_count_by_code.PUNCTUATION_MISMATCH).toBe(1);
    const view = reader.read_list_view(
      list_query({ ...state.defaultFilters, outcomes: ["FOREIGN_CHAR_RESIDUE"] }),
    );
    expect(view.window_rows.map((r) => r.row_id)).toEqual(["1"]);

    // 篡改返回的证据数组不得污染 reader 内部缓存。
    const cached = reader.read_items_by_row_ids({ row_ids: ["1"] })[0]!;
    cached.warnings.find((w) => w.code === "FOREIGN_CHAR_RESIDUE")!.fragments[0] = "dirty";
    expect(
      reader
        .read_items_by_row_ids({ row_ids: ["1"] })[0]
        ?.warnings.filter((w) => w.code === "FOREIGN_CHAR_RESIDUE"),
    ).toEqual([
      { code: "FOREIGN_CHAR_RESIDUE", target_field: "dst", fragments: ["かな"] },
      { code: "FOREIGN_CHAR_RESIDUE", target_field: "name_dst", fragments: ["かな"] },
    ]);

    reader.apply_item_delta({
      projectId: "sample.lg",
      revisions: { files: 1, items: 2, quality: 1, proofreading: 0 },
      upsertItems: [
        item(1, {
          src: "HP「原文」<A>",
          dst: "生命值“译文”<X>",
          name_src: "Alice",
          name_dst: "艾丽丝",
          status: "PROCESSED",
        }),
      ],
    });
    expect(reader.read_warning_count()).toBe(0);
    expect(
      reader.read_list_window({ view_id: view.view_id, start: 0, count: 1 }).rows[0],
    ).toMatchObject({ name_dst: "艾丽丝", warnings: [] });
    expect(
      reader.read_list_view(
        list_query({ ...state.defaultFilters, outcomes: ["PUNCTUATION_MISMATCH"] }),
      ).row_count,
    ).toBe(0);
  });

  it("默认筛选排除 EXCLUDED，增量内容更新保留排序快照，全量同步与文件迁移使旧视图失效", () => {
    const reader = createProofreadingReader();
    const initial_items = [
      item(3, { file_path: "b.txt", row_number: 1, dst: "M" }),
      item(2, { file_path: "a.txt", row_number: 1, dst: "Z" }),
      item(10, { file_path: "a.txt", row_number: 1, dst: "Y", status: "PROCESSED" }),
      item(4, { file_path: "a.txt", row_number: 2, status: "EXCLUDED" }),
    ];
    const initial = sync(reader, initial_items);
    const default_view = reader.read_list_view(list_query(initial.defaultFilters));
    expect(default_view.window_rows.map((r) => r.row_id)).toEqual(["3", "2", "10"]);

    const sorted_view = reader.read_list_view(
      list_query(initial.defaultFilters, {
        sort_state: { column_id: "dst", direction: "ascending" },
      }),
    );
    expect(sorted_view.window_rows.map((r) => r.row_id)).toEqual(["3", "10", "2"]);

    // 增量修改 dst 后视图内容刷新，但旧排序快照位置不变。
    reader.apply_item_delta({
      projectId: "sample.lg",
      revisions: { files: 1, items: 2, quality: 1, proofreading: 0 },
      upsertItems: [item(2, { file_path: "a.txt", row_number: 1, dst: "A", status: "PROCESSED" })],
    });
    const window = reader.read_list_window({ view_id: sorted_view.view_id, start: 0, count: 10 });
    expect(window.rows.map((r) => r.row_id)).toEqual(["3", "10", "2"]);
    expect(window.rows[2]).toMatchObject({ item_id: 2, dst: "A", status: "PROCESSED" });
    expect(reader.resolve_row_index({ view_id: sorted_view.view_id, row_id: "2" })).toBe(2);

    // 文件归属变化 + 全量同步后，旧视图失效且与全新实例结果一致。
    const moved = { ...initial_items[2]!, file_path: "c.txt", dst: "かな" };
    sync(reader, [initial_items[0]!, moved], { itemsRev: 3 });
    expect(reader.read_list_window({ view_id: sorted_view.view_id, start: 0, count: 10 })).toEqual({
      view_id: "",
      start: 0,
      row_count: 0,
      rows: [],
    });

    const fresh = createProofreadingReader();
    const full = sync(fresh, [initial_items[0]!, moved], { itemsRev: 3 });
    const updated = reader.sync_files([{ file_path: "b.txt" }, { file_path: "c.txt" }], 0);
    expect(updated.defaultFilters).toEqual(full.defaultFilters);
    expect(reader.read_list_view(list_query(updated.defaultFilters)).window_rows).toEqual(
      fresh.read_list_view(list_query(full.defaultFilters)).window_rows,
    );
    expect(reader.build_filter_panel({ filters: updated.defaultFilters })).toEqual(
      fresh.build_filter_panel({ filters: full.defaultFilters }),
    );
  });

  it("列表搜索覆盖正文与姓名且大小写不敏感，非法正则不裁剪，支持锚点窗口与术语计数", () => {
    const reader = createProofreadingReader();
    const state = sync(
      reader,
      [
        item(1, {
          src: "HP Magic",
          dst: "普通译文",
          name_src: "Alice",
          name_dst: "旧译名",
          status: "PROCESSED",
        }),
        item(2, { src: "菜单", dst: "译文 2", status: "PROCESSED" }),
        item(3, { src: "台词", dst: "译文 3", status: "PROCESSED" }),
      ],
      {
        quality: create_quality({
          glossary: {
            enabled: true,
            mode: "custom",
            revision: 1,
            entries: [
              { entry_id: "hp", src: "HP", dst: "生命值" },
              { entry_id: "alice", src: "Alice", dst: "艾丽丝" },
            ],
          },
        }),
      },
    );

    expect(
      reader
        .read_list_view(list_query(state.defaultFilters, { keyword: "magic", scope: "src" }))
        .window_rows.map((r) => r.row_id),
    ).toEqual(["1"]);
    expect(
      reader
        .read_list_view(list_query(state.defaultFilters, { keyword: "alice", scope: "src" }))
        .window_rows.map((r) => r.row_id),
    ).toEqual(["1"]);
    expect(
      reader
        .read_list_view(list_query(state.defaultFilters, { keyword: "旧译名", scope: "dst" }))
        .window_rows.map((r) => r.row_id),
    ).toEqual(["1"]);

    const invalid = reader.read_list_view(
      list_query(state.defaultFilters, { keyword: "(", is_regex: true }),
    );
    expect(invalid.invalid_regex_message).toContain("Invalid regular expression");
    expect(invalid.row_count).toBe(3);

    const anchored = reader.read_list_view(
      list_query(state.defaultFilters, {
        window_count: 2,
        window_anchor: { row_id: "3", offset: 1 },
      }),
    );
    expect(anchored.window_start).toBe(1);
    expect(anchored.window_rows.map((r) => r.row_id)).toEqual(["2", "3"]);

    expect(
      reader.build_filter_panel({ filters: state.defaultFilters }).glossary_term_entries,
    ).toEqual(
      expect.arrayContaining([
        { entry_id: "hp", src: "HP", dst: "生命值", count: 1 },
        { entry_id: "alice", src: "Alice", dst: "艾丽丝", count: 1 },
      ]),
    );
  });

  it("warning 分页支持组合筛选与元字符字面搜索，未同步返回空页且不干扰 GUI 视图", () => {
    expect(
      createProofreadingReader().read_warning_page({
        warning_types: [...PROOFREADING_WARNING_CODES],
        keywords: [],
        scope: "all",
        offset: 0,
        limit: 10,
      }),
    ).toEqual({ total_item_count: 0, items: [] });

    const reader = createProofreadingReader();
    const state = sync(reader, [
      item(1, {
        file_path: "b.txt",
        row_number: 2,
        src: "HP (测试)",
        dst: "カナ",
        name_src: "Magic",
        name_dst: "魔法",
        status: "PROCESSED",
      }),
      item(2, {
        file_path: "a.txt",
        row_number: 3,
        src: "HP",
        dst: "普通译文",
        name_src: "Magic",
        name_dst: "TargetName",
        status: "PROCESSED",
      }),
      item(3, {
        file_path: "a.txt",
        row_number: 1,
        src: "メニュー",
        dst: "菜单",
        status: "PROCESSED",
      }),
      item(4, { file_path: "a.txt", row_number: 4, src: "失败", dst: "", status: "NONE" }),
      item(5, { file_path: "a.txt", row_number: 2, src: "文本", dst: "カナ", status: "PROCESSED" }),
    ]);
    reader.sync_files([{ file_path: "a.txt" }, { file_path: "b.txt" }], 1);
    const gui_view = reader.read_list_view(list_query(state.defaultFilters));

    const first_page = reader.read_warning_page({
      warning_types: [...PROOFREADING_WARNING_CODES],
      keywords: [],
      scope: "all",
      offset: 0,
      limit: 2,
    });
    expect(first_page.total_item_count).toBe(3);
    expect(first_page.items.map((entry) => entry.item_id)).toEqual([5, 2]);
    expect(first_page.items[1]).toMatchObject({
      warnings: [
        { code: "FOREIGN_CHAR_RESIDUE", target_field: "name_dst", fragments: ["TargetName"] },
        { code: "GLOSSARY", target_field: "dst" },
      ],
    });

    expect(
      reader
        .read_warning_page({
          warning_types: ["GLOSSARY", "FOREIGN_CHAR_RESIDUE"],
          statuses: ["PROCESSED"],
          file_paths: ["b.txt"],
          keywords: ["("],
          scope: "src",
          offset: 0,
          limit: 10,
        })
        .items.map((entry) => entry.item_id),
    ).toEqual([1]);
    expect(
      reader
        .read_warning_page({
          warning_types: ["GLOSSARY"],
          keywords: ["targetname"],
          scope: "dst",
          offset: 0,
          limit: 10,
        })
        .items.map((entry) => entry.item_id),
    ).toEqual([2]);

    // GUI 视图不受 warning 分页影响。
    expect(
      reader.read_list_window({ view_id: gui_view.view_id, start: 0, count: 10 }).rows,
    ).toEqual(gui_view.window_rows);
    expect(reader.read_row_ids_range({ view_id: gui_view.view_id, start: 0, count: 10 })).toEqual(
      gui_view.window_rows.map((r) => r.row_id),
    );
    expect(reader.resolve_row_index({ view_id: gui_view.view_id, row_id: "5" })).toBe(1);
  });

  it("上下文跳过空行、止步于同内部文件边界、支持双向游标分页并计入 EXCLUDED", () => {
    const reader = createProofreadingReader();
    const state = sync(reader, [
      item(1, { file_path: "other.epub", internal_file_path: "a" }),
      item(2, { internal_file_path: "a", status: "EXCLUDED" }),
      item(3, { internal_file_path: "a", src: "  " }),
      item(4, { internal_file_path: "a" }),
      item(5, { internal_file_path: "a" }),
      item(6, { internal_file_path: "a", src: "\t　" }),
      item(7, { internal_file_path: "a" }),
      item(8, { internal_file_path: "a" }),
      item(9, { internal_file_path: "b" }),
    ]);
    const view = reader.read_list_view(
      list_query(state.defaultFilters, {
        sort_state: { column_id: "src", direction: "descending" },
      }),
    );
    const center = reader.read_context_page({ row_id: "5", limit: 1 });
    expect(center.rows.map((row) => row.row_id)).toEqual(["4", "5", "7"]);
    expect(center).toMatchObject({ has_before: true, has_after: true });

    // 向前只改变外层文件，向后只改变内部路径，分别验证两种边界。
    const before = reader.read_context_page({ row_id: "5", direction: "before", limit: 2 });
    expect(before.rows.map((row) => row.row_id)).toEqual(["2", "4"]);
    expect(before).toMatchObject({ has_before: false, has_after: true });
    const after = reader.read_context_page({ row_id: "7", direction: "after", limit: 1 });
    expect(after.rows.map((row) => row.row_id)).toEqual(["8"]);
    expect(after).toMatchObject({ has_before: true, has_after: false });
    expect(reader.read_context_page({ row_id: "missing" })).toEqual({
      rows: [],
      has_before: false,
      has_after: false,
    });
    expect(reader.read_list_window({ view_id: view.view_id, start: 0, count: 10 }).rows).toEqual(
      view.window_rows,
    );
  });

  it("内部文件筛选隔离容器同名路径，增删迁移撤销旧视图且与全量同步一致", () => {
    const reader = createProofreadingReader();
    const items = [
      item(3, { file_path: "a.epub", internal_file_path: "data/Map.json", row_number: 3 }),
      item(1, {
        file_path: "a.epub",
        internal_file_path: "data/Actors.json",
        src: "HP",
        dst: "HP",
        status: "PROCESSED",
      }),
      item(2, {
        file_path: "b.epub",
        internal_file_path: "data/Actors.json",
        src: "HP",
        dst: "HP",
        status: "PROCESSED",
      }),
      item(4, { file_path: "a.epub", row_number: 4 }),
    ];
    const initial = sync(reader, items, { projectId: "internal.lg" });
    expect(initial.defaultFilters.files).toEqual({ mode: "default" });
    expect(initial.files).toEqual([
      { file_path: "a.epub", internal_file_path: "data/Actors.json", count: 1 },
      { file_path: "a.epub", internal_file_path: "data/Map.json", count: 1 },
      { file_path: "a.epub", internal_file_path: null, count: 1 },
      { file_path: "b.epub", internal_file_path: "data/Actors.json", count: 1 },
    ]);

    const selected_filters = {
      ...initial.defaultFilters,
      files: { mode: "selected" as const, values: [initial.files[0]!] },
    };
    const view = reader.read_list_view(list_query(selected_filters));
    expect(view.window_rows.map((r) => r.row_id)).toEqual(["1"]);
    expect(reader.read_row_ids_range({ view_id: view.view_id, start: 0, count: 100 })).toEqual([
      "1",
    ]);
    expect(
      reader.build_filter_panel({ filters: selected_filters }).outcome_count_by_code.GLOSSARY,
    ).toBe(1);
    expect(
      reader
        .read_list_view(
          list_query({
            ...initial.defaultFilters,
            files: {
              mode: "selected",
              values: [{ file_path: "a.epub", internal_file_path: null }],
            },
          }),
        )
        .window_rows.map((r) => r.row_id),
    ).toEqual(["4"]);

    // 仅改正文保留当前视图；迁移内部文件后旧空视图也撤销并与全量同步一致。
    const active_view = reader.read_list_view(list_query(selected_filters));
    const text_changed = { ...items[1]!, dst: "新译文" };
    expect(
      reader.apply_item_delta({
        projectId: "internal.lg",
        revisions: { files: 1, items: 2, quality: 1, proofreading: 0 },
        upsertItems: [text_changed],
      }).files,
    ).toEqual(initial.files);
    expect(
      reader.read_list_window({ view_id: active_view.view_id, start: 0, count: 10 }).view_id,
    ).toBe(active_view.view_id);

    const future_query = list_query({
      ...initial.defaultFilters,
      files: {
        mode: "selected",
        values: [{ file_path: "a.epub", internal_file_path: "Text/03.xhtml" }],
      },
    });
    const empty_view = reader.read_list_view(future_query);
    expect(empty_view.row_count).toBe(0);

    const moved = { ...text_changed, internal_file_path: "Text/03.xhtml" };
    const updated = sync(reader, [moved], { projectId: "internal.lg", itemsRev: 3 });
    expect(
      reader.read_list_window({ view_id: empty_view.view_id, start: 0, count: 10 }).view_id,
    ).toBe("");
    expect(reader.read_list_view(future_query).window_rows.map((r) => r.row_id)).toEqual(["1"]);

    const fresh = createProofreadingReader();
    const full = sync(fresh, [moved], { projectId: "internal.lg", itemsRev: 3 });
    expect(updated.files).toEqual(full.files);
    expect(reader.read_list_view(list_query(updated.defaultFilters)).window_rows).toEqual(
      fresh.read_list_view(list_query(full.defaultFilters)).window_rows,
    );
  });
});
