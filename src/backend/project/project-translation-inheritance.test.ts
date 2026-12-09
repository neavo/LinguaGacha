import { describe, expect, it } from "vitest";
import type { TranslationInheritanceMode } from "../../shared/translation-inheritance";
import {
  inherit_completed_translations,
  type TranslationInheritanceItem,
} from "./project-translation-inheritance";

function item(
  file_path: string,
  src: string,
  overrides: Partial<TranslationInheritanceItem> = {},
): TranslationInheritanceItem {
  return { file_path, src, name_src: null, dst: "", name_dst: null, status: "NONE", ...overrides };
}

function done(file_path: string, src: string, dst: string): TranslationInheritanceItem {
  return item(file_path, src, { dst, status: "PROCESSED" });
}

function inherit(
  old_items: TranslationInheritanceItem[],
  next_items: TranslationInheritanceItem[],
  mode: TranslationInheritanceMode = "fill",
): Array<[string, string]> {
  inherit_completed_translations(old_items, next_items, mode);
  return next_items.map((next) => [next.dst, next.status]);
}

describe("inherit_completed_translations", () => {
  it("上下文优先于票选多数并跨文件继承被过滤条目，包含空正文邻居与文件边界", () => {
    const old_items = [
      item("a.txt", "前"),
      done("a.txt", "EV1", "事件甲"),
      item("a.txt", "后"),
      done("b.txt", "EV1", "事件乙"),
      done("b.txt", "EV1", "事件乙"),
      item("c.txt", ""),
      done("c.txt", "甲", "A"),
      done("d.txt", "乙", "B"),
    ];
    const next_items = [
      item("new.txt", "前"),
      item("new.txt", "EV1", { status: "RULE_SKIPPED" }),
      item("new.txt", "后"),
      item("plain.txt", "前"),
      item("plain.txt", "EV1"),
      item("plain.txt", "后"),
      item("other.txt", "前"),
      item("other.txt", "EV1"),
      item("other.txt", "EV1", { status: "LANGUAGE_SKIPPED" }),
      item("other.txt", "尾"),
      item("x.txt", ""),
      item("x.txt", "甲", { status: "RULE_SKIPPED" }),
      item("y.txt", "甲", { status: "RULE_SKIPPED" }), // 空正文邻居与文件开头不同
      item("z.txt", "前"),
      item("z.txt", "乙", { status: "RULE_SKIPPED" }), // 不跨文件串联
      item("w.txt", "乙", { status: "RULE_SKIPPED" }), // 单条目文件
    ];
    expect(inherit_completed_translations(old_items, next_items, "fill").contested).toEqual([[7]]);
    expect(next_items.map((next) => [next.dst, next.status])).toEqual([
      ["", "NONE"],
      ["事件甲", "PROCESSED"],
      ["", "NONE"],
      ["", "NONE"],
      ["事件甲", "PROCESSED"],
      ["", "NONE"],
      ["", "NONE"],
      ["事件乙", "PROCESSED"],
      ["", "LANGUAGE_SKIPPED"],
      ["", "NONE"],
      ["", "NONE"],
      ["A", "PROCESSED"],
      ["", "RULE_SKIPPED"],
      ["", "NONE"],
      ["", "RULE_SKIPPED"],
      ["B", "PROCESSED"],
    ]);
  });

  it("票选按原文与姓名分组、同票取最早并标记争议，空正文可按姓名继承", () => {
    const old_items = [
      done("a.txt", "你好", "少数"),
      done("b.txt", "早安", "先出现"),
      done("a.txt", "你好", "多数"),
      done("a.txt", "你好", "多数"),
      done("a.txt", "早安", "后出现"),
      ...["甲名", "乙名", "乙名"].map((name_dst) =>
        item("a.txt", "你好", { dst: "同译", name_src: "太郎", name_dst, status: "PROCESSED" }),
      ),
      done("c.txt", "冲突", "甲"),
      done("d.txt", "冲突", "乙"),
      item("n.txt", "", { name_src: "俊輔", name_dst: "俊辅", status: "PROCESSED" }),
    ];
    const next_items = [
      item("x.txt", "早安"),
      item("x.txt", "你好"),
      item("x.txt", "你好", { name_src: "太郎" }),
      item("x.txt", "你好", { dst: "已有", status: "PROCESSED" }),
      item("y.txt", "冲突", { status: "RULE_SKIPPED" }), // 上下文冲突时不经票选继承过滤条目
      item("z.txt", "", { name_src: "俊輔", status: "RULE_SKIPPED" }),
    ];

    expect(inherit_completed_translations(old_items, next_items, "fill").contested).toEqual([
      [0],
      [1],
      [2],
    ]);
    expect(next_items.map((next) => [next.dst, next.name_dst, next.status])).toEqual([
      ["先出现", null, "PROCESSED"],
      ["多数", null, "PROCESSED"],
      ["同译", "乙名", "PROCESSED"],
      ["已有", null, "PROCESSED"],
      ["", null, "RULE_SKIPPED"],
      ["", "俊辅", "PROCESSED"],
    ]);
  });

  it("覆盖模式仅在上下文一致时替换已完成译文，排除条目在两种模式下均不变", () => {
    const old_items = [
      item("a.txt", "前"),
      done("a.txt", "甲", "新甲"),
      done("a.txt", "同", "同译"),
      done("b.txt", "乙", "新乙"),
    ];
    const make_next = (): TranslationInheritanceItem[] => [
      item("x.txt", "前"),
      done("x.txt", "甲", "旧甲"),
      done("x.txt", "同", "同译"),
      done("y.txt", "乙", "旧乙"),
      item("y.txt", "乙"),
      item("z.txt", "乙", { status: "EXCLUDED" }),
    ];

    const filled = make_next();
    expect(inherit_completed_translations(old_items, filled, "fill")).toEqual({
      filled: 1,
      replaced: 0,
      contested: [],
    });
    expect(filled.map((n) => [n.dst, n.status])).toEqual([
      ["", "NONE"],
      ["旧甲", "PROCESSED"],
      ["同译", "PROCESSED"],
      ["旧乙", "PROCESSED"],
      ["新乙", "PROCESSED"],
      ["", "EXCLUDED"],
    ]);

    const overwritten = make_next();
    expect(inherit_completed_translations(old_items, overwritten, "overwrite")).toEqual({
      filled: 1,
      replaced: 1,
      contested: [],
    });
    expect(overwritten.map((n) => [n.dst, n.status])).toEqual([
      ["", "NONE"],
      ["新甲", "PROCESSED"],
      ["同译", "PROCESSED"],
      ["旧乙", "PROCESSED"],
      ["新乙", "PROCESSED"],
      ["", "EXCLUDED"],
    ]);
    expect(
      inherit(
        [done("a.txt", "同", "甲"), done("b.txt", "同", "甲")],
        [item("x.txt", "同", { status: "RULE_SKIPPED" })],
      ),
    ).toEqual([["甲", "PROCESSED"]]);
  });
});
