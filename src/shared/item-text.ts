import { read_json_string } from "../domain/json";
import type { ItemNameField } from "../domain/item";

type ItemTextField = "src" | "name_src" | "dst" | "name_dst";

export type ItemTextPart = {
  field: ItemTextField; // 参与规则计算的原始字段
  text: string; // 规则匹配文本，调用方不得拼接跨字段文本
};

export type ItemTextGroup = ItemTextPart[];

/** 每个字段独立拆行，空行仍参与规则计算。 */
export function split_item_text_parts_by_line(parts: readonly ItemTextPart[]): ItemTextGroup {
  return parts.flatMap((part) =>
    part.text.split("\n").map((text) => ({ field: part.field, text })),
  );
}

type ItemTextRecord = {
  src?: unknown;
  dst?: unknown;
  name_src?: ItemNameField;
  name_dst?: ItemNameField;
};

/** 空姓名不参与规则匹配，非空姓名保留独立字段边界。 */
function read_name_text_parts(
  field: "name_src" | "name_dst",
  value: ItemNameField | undefined,
): ItemTextPart[] {
  return value ? [{ field, text: value }] : [];
}

// 原文正文与源姓名保持独立 part，规则不得跨字段拼接命中。
export function read_item_source_text_parts(item: ItemTextRecord): ItemTextGroup {
  return [
    {
      field: "src",
      text: read_json_string(item.src),
    },
    ...read_name_text_parts("name_src", item.name_src),
  ];
}

// 译文正文与译名保持独立 part，统计和校对共用同一拆分口径。
export function read_item_translation_text_parts(item: ItemTextRecord): ItemTextGroup {
  return [
    {
      field: "dst",
      text: read_json_string(item.dst),
    },
    ...read_name_text_parts("name_dst", item.name_dst),
  ];
}

// 任一译文字段非空即视为条目已有翻译。
export function has_item_translation_text(item: ItemTextRecord): boolean {
  return read_item_translation_text_parts(item).some((part) => part.text !== "");
}
