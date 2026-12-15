import { describe, expect, it } from "vitest";
import type { MutableJsonRecord } from "../../../domain/json";
import { build_translation_plan } from "./translation-planner";

/** 默认使用同一文件的待翻条目，仅覆盖场景需要的字段。 */
function item(overrides: Partial<MutableJsonRecord>): MutableJsonRecord {
  return { id: 1, src: "", file_path: "chapter.txt", status: "NONE", ...overrides };
}

describe("build_translation_plan", () => {
  it("资源按短引用计容，空行不占行数，增加有效行后拆块", async () => {
    const signal = new AbortController().signal;
    const ids = new Set([1, 2]);
    const model = { threshold: { input_token_limit: 32 } };
    const first = item({ src: "查看 data:image/png;base64," + "A".repeat(200) });
    const second = { ...item({ id: 2 }), src: "一\n二\n三\n \n四\n五\n六\n七" };
    expect(await build_translation_plan([first, second], {}, model, signal, ids)).toHaveLength(1);
    second.src += "\n八";
    expect(await build_translation_plan([first, second], {}, model, signal, ids)).toHaveLength(2);
  });

  it("专用模型按容量与文件切块，不附带前后文", async () => {
    const contexts = await build_translation_plan(
      [
        item({ src: "第一句。" }),
        item({ id: 2, src: "第二句。" }),
        item({ id: 3, src: "第三句。" }),
        item({ id: 4, src: "第四句。", file_path: "next.txt" }),
      ],
      { preceding_lines_threshold: 2, following_lines_threshold: 2 },
      { provider: "sakura", protocol: "openai-responses", threshold: { input_token_limit: 6 } },
      new AbortController().signal,
      new Set([1, 2, 3, 4]),
    );
    expect(contexts.map((c) => c.items.map((i) => i.id))).toEqual([[1, 2], [3], [4]]);
    expect(contexts.every((c) => !c.precedings.length && !c.followings.length)).toBe(true);
  });

  it("空正文仍按姓名计容，零上限时连空条目也逐条发送", async () => {
    const signal = new AbortController().signal;
    const ids = new Set([1, 2]);
    const names = [item({ name_src: "虎鉄" }), item({ id: 2, name_src: "美咲" })];
    expect(
      await build_translation_plan(names, {}, { threshold: { input_token_limit: 2 } }, signal, ids),
    ).toHaveLength(2);
    expect(
      await build_translation_plan(
        [item({}), item({ id: 2 })],
        {},
        { threshold: { input_token_limit: 0 } },
        signal,
        ids,
      ),
    ).toHaveLength(2);
  });

  it("不连续目标按真实首尾选取前后文，多行条目计为一条，阈值为 0 时清空前后文", async () => {
    const items = Array.from({ length: 9 }, (_, i) =>
      item({ id: i + 1, src: `${i + 1}。\n末行。` }),
    );
    const contexts = await build_translation_plan(
      items,
      { preceding_lines_threshold: 2, following_lines_threshold: 2 },
      { threshold: { input_token_limit: 8 } },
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

    const disabled = await build_translation_plan(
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
        const contexts = await build_translation_plan(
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

  it("仅选中首条且不取后文时，扫描其余条目仍可取消", async () => {
    const controller = new AbortController();
    const items = Array.from({ length: 3000 }, (_, i) => item({ id: i + 1 }));
    setImmediate(() => controller.abort(new Error("stop")));
    await expect(
      build_translation_plan(items, {}, {}, controller.signal, new Set([1])),
    ).rejects.toThrow("stop");
  });
});
