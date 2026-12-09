import { describe, expect, it, vi } from "vitest";
import type { MutableJsonRecord } from "../../../domain/json";
import { TranslationPlanner } from "./translation-planner";

function planner(
  count_items: (items: readonly string[], signal: AbortSignal) => Promise<number[]> = async (
    items,
  ) => items.map(() => 1),
): TranslationPlanner {
  return new TranslationPlanner({ planningWorkerPool: { count_items } });
}

function item(overrides: Partial<MutableJsonRecord>): MutableJsonRecord {
  return { id: 1, src: "", file_path: "chapter.txt", status: "NONE", ...overrides };
}

describe("TranslationPlanner", () => {
  it("同文复用计数缓存、按短引用投影计数，源文变更后重算容量", async () => {
    const count_items = vi.fn(async (texts: readonly string[]) => texts.map(() => 1));
    const p = planner(count_items);
    const signal = new AbortController().signal;
    const dup = [
      item({ id: 1, src: "查看 data:image/png;base64,AAAA" }),
      item({ id: 2, src: "查看 data:image/png;base64,AAAA" }),
    ];
    const first = await p.build_translation_plan(
      dup,
      {},
      { threshold: { input_token_limit: 20 } },
      signal,
    );
    const second = await p.build_translation_plan(
      dup,
      {},
      { threshold: { input_token_limit: 20 } },
      signal,
    );
    expect(first[0]?.items.map((i) => i.id)).toEqual([1, 2]);
    expect(second[0]?.items.map((i) => i.id)).toEqual([1, 2]);
    expect(count_items).toHaveBeenCalledTimes(1);
    expect(count_items.mock.calls[0]?.[0]).toEqual(["查看 lg-uri/0"]);

    // 行数忽略空行，修改源文后切块重算
    const lines = [
      item({ id: 1, src: "第一行\n \n第二行" }),
      item({ id: 2, src: "三\n四\n五\n六\n七\n八" }),
    ];
    const model = { threshold: { input_token_limit: 16 } };
    expect(
      (await p.build_translation_plan(lines, {}, model, signal)).map((c) =>
        c.items.map((i) => i.id),
      ),
    ).toEqual([[1, 2]]);
    expect(
      (
        await p.build_translation_plan(
          [{ ...lines[0], src: "第一行\n第二行\n新增行" }, lines[1]!],
          {},
          model,
          signal,
        )
      ).map((c) => c.items.map((i) => i.id)),
    ).toEqual([[1], [2]]);
  });

  it("按容量与文件边界切块、input_token_limit=0 按单条切块，Sakura 省略前后文且按姓名分批", async () => {
    const signal = new AbortController().signal;
    const sakura_plan = await planner(async (texts) => texts.map(() => 9)).build_translation_plan(
      [
        item({ id: 1, src: "第一句。", file_path: "chapter.txt" }),
        item({ id: 2, src: "第二句。", file_path: "chapter.txt" }),
        item({ id: 3, src: "第三句。", file_path: "chapter.txt" }),
        item({ id: 4, src: "第四句。", file_path: "next.txt" }),
      ],
      { preceding_lines_threshold: 2, following_lines_threshold: 2 },
      { provider: "sakura", protocol: "openai-responses", threshold: { input_token_limit: 20 } },
      signal,
    );
    expect(sakura_plan.map((c) => c.items.map((i) => i.id))).toEqual([[1, 2], [3], [4]]);
    expect(sakura_plan.every((c) => c.precedings.length === 0 && c.followings.length === 0)).toBe(
      true,
    );

    const count_names = vi.fn(async (texts: readonly string[]) => texts.map(() => 12));
    const names = await planner(count_names).build_translation_plan(
      [item({ id: 1, src: "", name_src: "虎鉄" }), item({ id: 2, src: "", name_src: "美咲" })],
      {},
      { provider: "sakura", protocol: "openai-completions", threshold: { input_token_limit: 16 } },
      signal,
    );
    expect(names.map((c) => c.items.map((i) => i.id))).toEqual([[1], [2]]);
    expect(count_names.mock.calls[0]?.[0]).toEqual([
      expect.stringContaining("虎鉄"),
      expect.stringContaining("美咲"),
    ]);

    const single = await planner(async (texts) => texts.map(() => 2)).build_translation_plan(
      [1, 2, 3].map((id) => item({ id, src: `短句${id}` })),
      {},
      { threshold: { input_token_limit: 0 } },
      signal,
    );
    expect(single.map((c) => c.items.map((i) => i.id))).toEqual([[1], [2], [3]]);
  });

  it("不连续目标按真实首尾选取前后文，多行条目计为一条，阈值为 0 时清空前后文", async () => {
    const items = Array.from({ length: 9 }, (_, i) =>
      item({ id: i + 1, src: `${i + 1}。\n末行。` }),
    );
    const contexts = await planner(async (texts) => texts.map(() => 6)).build_translation_plan(
      items,
      { preceding_lines_threshold: 2, following_lines_threshold: 2 },
      { threshold: { input_token_limit: 16 } },
      new AbortController().signal,
      new Set([3, 5, 8]),
    );
    expect(
      contexts.map(({ items, precedings, followings }) => ({
        items: items.map((i) => i.id),
        precedings: precedings.map((i) => i.id),
        followings: followings.map((i) => i.id),
      })),
    ).toEqual([
      { items: [3, 5], precedings: [1, 2], followings: [6, 7] },
      { items: [8], precedings: [6, 7], followings: [9] },
    ]);

    const disabled = await planner().build_translation_plan(
      items,
      {},
      {},
      new AbortController().signal,
      new Set([3]),
    );
    expect(disabled[0]).toMatchObject({ precedings: [], followings: [] });
  });

  it.each(["precedings", "followings"] as const)(
    "%s 在空文本/异文件处截断，跨越同文件跳过状态",
    async (direction) => {
      const cases = [
        { barrier: { src: " " }, expected: [2] },
        { barrier: { file_path: "other.txt" }, expected: [2] },
        { barrier: { file_path: "other.txt", status: "EXCLUDED" }, expected: [2] },
        { barrier: { status: "EXCLUDED", src: "" }, expected: [2, 4] },
        { barrier: { status: "RULE_SKIPPED", src: "" }, expected: [2, 4] },
        { barrier: { status: "LANGUAGE_SKIPPED", src: "" }, expected: [2, 4] },
      ];
      for (const { barrier, expected } of cases) {
        const items = [
          item({ id: 1, src: "目标。" }),
          item({ id: 2, src: "近文。" }),
          item({ id: 3, src: "边界。", ...barrier }),
          item({ id: 4, src: "远文。" }),
        ];
        if (direction === "precedings") items.reverse();
        const contexts = await planner().build_translation_plan(
          items,
          { preceding_lines_threshold: 2, following_lines_threshold: 2 },
          {},
          new AbortController().signal,
          new Set([1]),
        );
        expect(contexts[0]?.[direction].map((i) => i.id)).toEqual(
          direction === "precedings" ? [...expected].reverse() : expected,
        );
      }
    },
  );

  it("长上下文扫描响应取消", async () => {
    const controller = new AbortController();
    const items = Array.from({ length: 3000 }, (_, i) =>
      item({ id: i + 1, src: "文。", status: i === 0 ? "NONE" : "PROCESSED" }),
    );
    const p = planner(async (texts) => {
      setImmediate(() => controller.abort(new Error("cancel context")));
      return texts.map(() => 1);
    });
    await expect(
      p.build_translation_plan(
        items,
        { preceding_lines_threshold: 9999, following_lines_threshold: 9999 },
        {},
        controller.signal,
        new Set([1]),
      ),
    ).rejects.toThrow("cancel context");
  });
});
