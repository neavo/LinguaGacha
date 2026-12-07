import { zh_cn_quality_rule_editor } from "../zh-CN/quality-rule-editor";
import type { LocaleMessageSchema } from "../../types";

export const vi_vn_quality_rule_editor = {
  confirm: {
    delete_selection: {
      description: "Xác nhận xóa {COUNT} bản ghi …?",
    },
    reset: {
      description: "Xác nhận đặt lại dữ liệu …?",
    },
  },
  feedback: {
    regex_invalid: "Biểu thức chính quy không hợp lệ",
    rule_required: "Hãy nhập quy tắc",
    source_required: "Cần có nguyên văn",
  },
  fields: {
    rule: "Quy tắc",
    source: "Nguyên văn",
    hit: "Số lần khớp",
  },
  filter: {
    clear: "Xóa",
    placeholder: "Tìm kiếm …",
    regex: "Regex",
    regex_tooltip_label: "Chế độ regex",
    scope: {
      all: "Tất cả",
      label: "Phạm vi",
      tooltip_label: "Phạm vi tìm kiếm",
    },
  },
  hit: {
    hit_count: "Số mục khớp: {COUNT}",
    relation_line: "{CHILD} -> {PARENT}",
    subset_relations: "Có quan hệ tập con:",
    query_source: "Tra nguyên văn",
    search_relation: "Tra quan hệ tập con",
  },
  rule: { case_sensitive: "Phân biệt hoa thường" },
} satisfies LocaleMessageSchema<typeof zh_cn_quality_rule_editor>;
