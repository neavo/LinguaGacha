import { describe, expect, it, vi } from "vitest";
import {
  AGENT_INPUT_HISTORY_LIMIT,
  AGENT_INPUT_HISTORY_STORAGE_KEY,
  read_agent_input_history,
  replace_agent_input_history,
  update_agent_input_history,
} from "./agent-input-history";

function create_storage(raw: string | null, setItem = vi.fn()) {
  const storage = {
    length: raw === null ? 0 : 1,
    clear: vi.fn(),
    getItem: vi.fn(() => raw),
    key: vi.fn(() => null),
    removeItem: vi.fn(),
    setItem,
  } satisfies Storage;
  return { storage, setItem };
}

describe("agent-input-history", () => {
  it("非法、未规范化或读取异常时降级为空数组且不回写", () => {
    for (const raw of [
      null,
      "{",
      JSON.stringify({}),
      JSON.stringify([[{ kind: "text", text: "旧消息" }]]),
      JSON.stringify([" \n "]),
      JSON.stringify([" 消息 "]),
    ]) {
      const { storage, setItem } = create_storage(raw);
      expect(read_agent_input_history(storage)).toEqual([]);
      expect(setItem).not.toHaveBeenCalled();
    }
    const { storage } = create_storage(null);
    storage.getItem = vi.fn(() => {
      throw new Error("unavailable");
    });
    expect(read_agent_input_history(storage)).toEqual([]);
  });

  it("读取和更新按容量裁剪最旧记录，去重保留最近位置，写入异常降级返回内存结果", () => {
    const full = Array.from({ length: AGENT_INPUT_HISTORY_LIMIT }, (_, i) => `消息 ${i}`);
    const repeated = full[5]!;
    expect(
      read_agent_input_history(create_storage(JSON.stringify([...full, repeated])).storage),
    ).toEqual([...full.filter((m) => m !== repeated), repeated]);

    const { storage, setItem } = create_storage(null);
    const updated = update_agent_input_history(storage, full, "最新消息");
    expect(updated).toEqual([...full.slice(1), "最新消息"]);
    expect(setItem).toHaveBeenCalledWith(AGENT_INPUT_HISTORY_STORAGE_KEY, JSON.stringify(updated));
    expect(update_agent_input_history(storage, ["第一条", "重复", "第三条"], "重复")).toEqual([
      "第一条",
      "第三条",
      "重复",
    ]);

    const failing = create_storage(
      null,
      vi.fn(() => {
        throw new Error("quota");
      }),
    );
    expect(update_agent_input_history(failing.storage, [], "新消息")).toEqual(["新消息"]);
  });

  it("替换历史移除旧正文并把新正文置于末尾，空值仅删除", () => {
    const { storage } = create_storage(null);
    expect(
      replace_agent_input_history(storage, ["第一条", "旧正文", "第三条"], "旧正文", "新正文"),
    ).toEqual(["第一条", "第三条", "新正文"]);
    expect(replace_agent_input_history(storage, ["第一条", "旧正文"], "旧正文", "")).toEqual([
      "第一条",
    ]);
  });
});
