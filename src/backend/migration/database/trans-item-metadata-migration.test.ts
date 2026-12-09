import { describe, expect, it } from "vitest";

import {
  normalize_trans_item_metadata,
  TransItemMetadataAssetIndex,
} from "./trans-item-metadata-migration";

function create_index(
  refs: Array<{
    asset_path: string;
    file_key: string;
    row_index: number;
    global_row: number;
    src: string;
  }>,
) {
  const map = new Map<string, Array<{ file_key: string; row_index: number; src: string }>>();
  for (const ref of refs) {
    const bucket = map.get(ref.asset_path) ?? [];
    bucket[ref.global_row] = { file_key: ref.file_key, row_index: ref.row_index, src: ref.src };
    map.set(ref.asset_path, bucket);
  }
  return new TransItemMetadataAssetIndex(map);
}

describe("normalize_trans_item_metadata", () => {
  it("迁入确定定位与 TRANS aqua 强制过滤、保留合法事实、无法匹配时不猜测且不影响非 TRANS", () => {
    const idx = create_index([
      {
        asset_path: "demo.trans",
        file_key: "script.json",
        row_index: 8,
        global_row: 3,
        src: "强制翻译行",
      },
      {
        asset_path: "demo.trans",
        file_key: "script.json",
        row_index: 0,
        global_row: 0,
        src: "原始文本",
      },
    ]);

    const aqua = {
      src: "强制翻译行",
      file_type: "TRANS",
      file_path: "demo.trans",
      tag: "script.json",
      row: 3,
      extra_field: { tag: ["aqua"] },
    };
    expect(normalize_trans_item_metadata(aqua, "TRANS", idx)).toBe(true);
    expect(aqua).toMatchObject({
      extra_field: { tag: ["aqua"], trans_ref: { file_key: "script.json", row_index: 8 } },
      skip_internal_filter: true,
    });

    const existing = {
      src: "文本",
      file_type: "TRANS",
      extra_field: { trans_ref: { file_key: "c.json", row_index: 1 } },
      skip_internal_filter: false,
    };
    expect(normalize_trans_item_metadata(existing, "TRANS", idx)).toBe(false);
    expect(existing).toEqual({
      src: "文本",
      file_type: "TRANS",
      extra_field: { trans_ref: { file_key: "c.json", row_index: 1 } },
      skip_internal_filter: false,
    });

    const mismatch = {
      src: "已变",
      file_type: "TRANS",
      file_path: "demo.trans",
      tag: "script.json",
      row: 0,
      extra_field: { tag: [] },
      skip_internal_filter: "yes",
    };
    expect(normalize_trans_item_metadata(mismatch, "TRANS", idx)).toBe(true);
    expect(mismatch).toEqual({
      src: "已变",
      file_type: "TRANS",
      file_path: "demo.trans",
      tag: "script.json",
      row: 0,
      extra_field: { tag: [] },
    });

    const non_trans = { file_type: "TXT", extra_field: { tag: ["aqua"] } };
    expect(normalize_trans_item_metadata(non_trans, "TXT")).toBe(false);
    expect(non_trans).toEqual({ file_type: "TXT", extra_field: { tag: ["aqua"] } });
  });
});
