import type { ProjectFileRecord } from "./project-file-records";
import type { ProjectItemPublicRecord } from "../../domain/item";
import type { ProjectPrefilterSettings } from "../../domain/project-settings";

import { should_skip_by_language_prefilter } from "../../shared/prefilter/language-prefilter";
import { read_item_translation_candidates } from "../../shared/prefilter/item-prefilter";

export type ProjectWriteState = {
  files: Record<string, ProjectFileRecord>; // 按 `file_path` 索引的完整文件集合。
  items: Record<string, ProjectItemPublicRecord>; // 读取或解析边界已收窄的完整公开条目
};

type ProjectPrefilterInput = ProjectPrefilterSettings & {
  state: ProjectWriteState;
  source_language: string;
};

/** 在条目浅副本上预过滤，格式私有数据可共享，状态变化只属于本次计算。 */
export function compute_project_prefilter_items(
  input: ProjectPrefilterInput,
): Record<string, ProjectItemPublicRecord> {
  const items = Object.values(input.state.items).map((item) => ({ ...item }));

  const kvjson_items_by_path = new Map<string, ProjectItemPublicRecord[]>();

  for (const item of items) {
    const file_type = input.state.files[item.file_path]?.file_type;
    if (item.status === "LANGUAGE_SKIPPED") {
      item.status = "NONE";
    }
    // KVJSON 的 RULE_SKIPPED 可能来自可切换的 MTool 优化，需按通用规则和当前开关重算。
    if (item.status === "RULE_SKIPPED" && file_type === "KVJSON") {
      item.status = "NONE";
    }
    if (input.mtool_optimizer_enable && file_type === "KVJSON") {
      const current_group = kvjson_items_by_path.get(item.file_path);
      if (current_group === undefined) {
        kvjson_items_by_path.set(item.file_path, [item]);
      } else {
        current_group.push(item);
      }
    }
  }

  for (const item of items) {
    if (item.status !== "NONE") {
      continue;
    }
    const candidates = read_item_translation_candidates(item);
    if (candidates.length === 0) {
      item.status = "RULE_SKIPPED";
      continue;
    }
    if (
      candidates.every((part) =>
        should_skip_by_language_prefilter(part.text, input.source_language),
      )
    ) {
      item.status = "LANGUAGE_SKIPPED";
    }
  }

  if (input.mtool_optimizer_enable) {
    for (const file_items of kvjson_items_by_path.values()) {
      const target_clauses = new Set<string>();
      for (const item of file_items) {
        if (!item.src.includes("\n")) {
          continue;
        }
        for (const line of item.src.split(/\r\n|\r|\n/gu)) {
          const normalized_line = line.trim();
          if (normalized_line !== "") {
            target_clauses.add(normalized_line);
          }
        }
      }

      for (const item of file_items) {
        if (item.status !== "NONE" || !target_clauses.has(item.src)) {
          continue;
        }
        item.status = "RULE_SKIPPED";
      }
    }
  }

  return Object.fromEntries(items.map((item) => [item.item_id, item]));
}
