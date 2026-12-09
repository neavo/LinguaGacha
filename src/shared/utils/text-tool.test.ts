import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  check_similarity_by_jaccard,
  decode_text_content,
  is_punctuation_character,
  iterate_utf8_lf_lines,
  split_by_punctuation,
} from "./text-tool";

const { chardet_detect_mock } = vi.hoisted(() => ({ chardet_detect_mock: vi.fn() }));
vi.mock("chardet", () => ({ detect: chardet_detect_mock }));

describe("文本工具", () => {
  beforeEach(() => chardet_detect_mock.mockReset());

  it("标点判断、切分、Jaccard 相似度与 UTF-8 流式分行语义正确", async () => {
    expect([
      is_punctuation_character("。"),
      is_punctuation_character("♥"),
      is_punctuation_character("你"),
    ]).toEqual([true, true, false]);
    expect(split_by_punctuation("A,B.C", false)).toEqual(["A", "B", "C"]);
    expect(split_by_punctuation("A B，C\u3000D", true)).toEqual(["A", "B", "C", "D"]);
    expect(split_by_punctuation("，， !! \u3000", true)).toEqual([]);
    expect(check_similarity_by_jaccard("ab", "bc")).toBeCloseTo(1 / 3);
    expect(check_similarity_by_jaccard("", "")).toBe(0);

    const content = new TextEncoder().encode("甲\u2028乙\r\n丙\u2029丁\n尾");
    async function* chunks() {
      yield content.slice(0, 1);
      yield content.slice(1, 7);
      yield content.slice(7);
    }
    const lines: string[] = [];
    for await (const line of iterate_utf8_lf_lines(chunks())) lines.push(line);
    expect(lines).toEqual(["甲\u2028乙", "丙\u2029丁", "尾"]);
  });

  it("解码优先级：BOM > 声明编码 > 严格 UTF-8 > chardet 探测，失败显式报错", async () => {
    for (const bytes of [
      [0xef, 0xbb, 0xbf, 0x68, 0x69],
      [0xff, 0xfe, 0x68, 0x00, 0x69, 0x00],
      [0xfe, 0xff, 0x00, 0x68, 0x00, 0x69],
      [0xff, 0xfe, 0x00, 0x00, 0x68, 0x00, 0x00, 0x00, 0x69, 0x00, 0x00, 0x00],
      [0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x68, 0x00, 0x00, 0x00, 0x69],
    ]) {
      expect(
        await decode_text_content(new Uint8Array(bytes), { declaredEncoding: "windows-1252" }),
      ).toBe("hi");
    }

    expect(await decode_text_content(new TextEncoder().encode("魔女"))).toBe("魔女");
    expect(
      await decode_text_content(new Uint8Array([0xe9]), { declaredEncoding: "windows-1252" }),
    ).toBe("é");
    expect(chardet_detect_mock).not.toHaveBeenCalled();

    expect(
      await decode_text_content(new TextEncoder().encode("hello"), {
        declaredEncoding: "unsupported",
      }),
    ).toBe("hello");
    await expect(
      decode_text_content(new Uint8Array([0xe9]), { declaredEncoding: "utf-8" }),
    ).rejects.toBeInstanceOf(TypeError);

    chardet_detect_mock.mockReturnValueOnce("windows-1252");
    expect(await decode_text_content(new Uint8Array([0xe9]))).toBe("é");

    for (const bad of [null, "unsupported"] as const) {
      chardet_detect_mock.mockReturnValueOnce(bad);
      await expect(decode_text_content(new Uint8Array([0xe9]))).rejects.toBeInstanceOf(TypeError);
    }

    const probe_error = new Error("boom");
    chardet_detect_mock.mockImplementationOnce(() => {
      throw probe_error;
    });
    await expect(decode_text_content(new Uint8Array([0xe9]))).rejects.toBe(probe_error);
  });
});
