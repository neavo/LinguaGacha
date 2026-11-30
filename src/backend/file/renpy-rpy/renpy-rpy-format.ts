import path from "node:path";
import { AppError } from "../../../shared/error";

import { decode_text_content } from "../../../shared/utils/text-tool";
import {
  group_items,
  split_text_lines_for_items,
  write_text_file,
} from "../shared/file-format-helpers";
import { type GeneratedFilePaths } from "../file-format-types";
import { type Item } from "../../../domain/item";
import { build_items_for_writeback, get_item_target_line } from "./compat";
import { RenpyExtractor } from "./extractor";
import { parse_document } from "./parser";
import { RenpyWriter } from "./writer";

/**
 * RenPy 翻译脚本格式门面，只编排 AST 管线和文件读写。
 */
export class RenpyRpyFormat {
  /**
   * 解码后按翻译块解析，抽取带原稿定位信息的条目。
   */
  public async read_from_stream(content: Uint8Array, file_path: string): Promise<Item[]> {
    const lines = split_text_lines_for_items(await decode_text_content(content));
    return new RenpyExtractor().extract(parse_document(lines), file_path);
  }

  /**
   * 写回时先将历史条目归一为当前 AST 条目，再交给槽位感知写回器。
   */
  public async write_to_path(
    items: Item[],
    paths: GeneratedFilePaths,
    asset_reader: (file_path: string) => Buffer | null | Promise<Buffer | null>,
  ): Promise<void> {
    for (const [file_path, group] of group_items(items, "RENPY_RPY")) {
      const original = await asset_reader(file_path);
      if (original === null) {
        throw new AppError("file.not_found", { public_details: { file: file_path } });
      }
      const lines = split_text_lines_for_items(await decode_text_content(original));
      const normalized_items = await build_items_for_writeback(file_path, lines, group);
      const prepared_items = normalized_items.sort(
        (left, right) => get_item_target_line(left) - get_item_target_line(right),
      );
      new RenpyWriter().apply_items_to_lines(lines, prepared_items);
      await write_text_file(path.join(paths.translated_path, file_path), lines.join("\n"));
    }
  }
}
