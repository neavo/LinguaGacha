import { describe, expect, it } from "vitest";
import type { ProjectItemPublicRecord } from "../../domain/item";
import { compute_project_prefilter_items, type ProjectWriteState } from "./project-write-state";

/** 构造完整公开条目，覆盖参数只表达当前场景需要的事实。 */
function item(
  item_id: number,
  overrides: Partial<ProjectItemPublicRecord> = {},
): ProjectItemPublicRecord {
  return {
    item_id,
    src: "",
    dst: "",
    name_src: null,
    name_dst: null,
    extra_field: "",
    tag: "",
    row_number: item_id - 1,
    file_type: "TXT",
    file_path: "script.txt",
    status: "NONE",
    ...overrides,
  };
}

function state(items: ProjectItemPublicRecord[]): ProjectWriteState {
  return {
    files: { "script.txt": { file_path: "script.txt", file_type: "TXT", sort_index: 0 } },
    items: Object.fromEntries(items.map((row) => [String(row.item_id), row])),
  };
}

describe("compute_project_prefilter_items", () => {
  it("按正文、姓名、源语言与既有状态计算预过滤，保留格式跳过与同文独立性", () => {
    const result = compute_project_prefilter_items({
      state: state([
        item(1, { src: "「…………」", name_src: "眼鏡の美少女" }),
        item(2, { src: "", name_src: "俊輔" }),
        item(3, { src: "EV12", name_src: "EV12" }),
        item(4, { src: "……", name_src: "Alice" }),
        item(5, { src: "……", name_src: "image.png" }),
        item(6, { src: "   " }),
        item(7, { src: "hello" }),
        item(8, { src: "こんにちは", name_src: "Alice" }),
        item(9, { src: "こんにちは" }),
        item(10, { src: "", dst: "保留", status: "PROCESSED" }),
        item(11, {
          src: "こんにちは",
          file_type: "WOLFRPG",
          status: "RULE_SKIPPED",
          name_src: "姓名",
        }),
      ]),
      source_language: "JA",
      mtool_optimizer_enable: false,
    });

    expect(Object.values(result).map((row) => row.status)).toEqual([
      "NONE",
      "NONE",
      "LANGUAGE_SKIPPED",
      "LANGUAGE_SKIPPED",
      "RULE_SKIPPED",
      "RULE_SKIPPED",
      "LANGUAGE_SKIPPED",
      "NONE",
      "NONE",
      "PROCESSED",
      "RULE_SKIPPED",
    ]);
    expect(result["10"]?.dst).toBe("保留");
  });

  it("复写状态不污染上游条目，且不深拷贝格式私有数据", () => {
    let private_reads = 0;
    const extra_field = {
      get nested() {
        private_reads += 1;
        return ["格式数据"];
      },
    };
    const original = item(1, { src: "hello", extra_field });
    const result = compute_project_prefilter_items({
      state: state([original]),
      source_language: "JA",
      mtool_optimizer_enable: false,
    });
    expect(private_reads).toBe(0);
    expect(result["1"]!.extra_field).toBe(extra_field);
    result["1"]!.status = "PROCESSED";
    expect(original.status).toBe("NONE");
  });
});
